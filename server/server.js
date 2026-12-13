'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const configStore = require('./config');
const stun = require('./stun');
const { Relay } = require('./turn');
const totp = require('./totp');

const config = configStore.load();
if (!config.password) {
  console.error('No provider password has been set yet. Run "npm run setup" first.');
  process.exit(1);
}

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const AUDIT_FILE = path.join(configStore.DATA_DIR, 'audit.log');

const MAX_WAITING = 25;
const MAX_MEMBERS = 8;
const MAX_SOCKETS_PER_IP = 10;
const MAX_SOCKETS_TOTAL = 120; // every page open to this server, all addresses together
const MAX_HTTP_CONNECTIONS = 400;
const MAX_WAITING_PER_IP = 5; // people waiting from one internet address (one household)
const KNOCKS_PER_IP_PER_MIN = 8; // times one address may enter the waiting room in a minute
const IDENTIFY_SECONDS = 20; // a connection that has not asked to join by then is closed
const MAX_MESSAGES_PER_10S = 400;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILS_PER_IP = 5;
const LOGIN_MAX_FAILS_TOTAL = 30;
const PROVIDER_GRACE_MS = 60 * 1000;

// ---------------------------------------------------------------- audit log
// Records who-did-what for security review. Deliberately holds no client
// names and no client network addresses.
// The server computer's own clock time with its offset from UTC, for example
// "2026-12-03T14:05:09-05:00". The offset keeps entries unambiguous across
// daylight-saving changes.
function localTimestamp(date = new Date()) {
  const pad = (number) => String(Math.trunc(Math.abs(number))).padStart(2, '0');
  const offset = -date.getTimezoneOffset(); // minutes ahead of UTC
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${offset < 0 ? '-' : '+'}${pad(offset / 60)}:${pad(offset % 60)}`
  );
}

function audit(event, details) {
  const line = JSON.stringify({ time: localTimestamp(), event, ...details }) + '\n';
  fs.appendFile(AUDIT_FILE, line, { mode: 0o600 }, (err) => {
    if (err) console.error('Could not write audit log:', err.message);
  });
}

// ------------------------------------------------------------- static files
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const files = new Map();
(function loadPublic(dir, prefix) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) loadPublic(full, `${prefix}${entry.name}/`);
    else files.set(`${prefix}${entry.name}`, { body: fs.readFileSync(full), type: MIME[path.extname(entry.name)] || 'application/octet-stream' });
  }
})(PUBLIC_DIR, '/');

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; connect-src 'self'; media-src 'self' blob: mediastream:; img-src 'self' data:; " +
    "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(self), microphone=(self), display-capture=(self), geolocation=(self)',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
};

function send(res, status, body, headers) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}

function sendFile(res, name) {
  const file = files.get(name);
  if (!file) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
  send(res, 200, file.body, { 'Content-Type': file.type });
}

function sendJson(res, status, value) {
  send(res, status, JSON.stringify(value), { 'Content-Type': 'application/json; charset=utf-8' });
}

// ------------------------------------------------------------ request facts
function isLoopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

// Behind Caddy every connection comes from this machine, so the real caller
// is the last address Caddy appended to X-Forwarded-For.
function clientIp(req) {
  const remote = req.socket.remoteAddress || '';
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded && (isLoopback(remote) || trustedProxy(remote))) return String(forwarded).split(',').pop().trim();
  return remote;
}

// Caddy normally runs on this same computer. When it runs on another one
// (for example a test server in a VM behind the main server's Caddy), that
// computer's address is listed in "trustedProxies" so visitors are still
// told apart for lockouts and limits.
function trustedProxy(remote) {
  const list = Array.isArray(config.trustedProxies) ? config.trustedProxies : [];
  return list.includes(remote) || list.includes(remote.replace(/^::ffff:/, ''));
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('too large'));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// ------------------------------------------------------- provider sign-in
const sessions = new Map(); // sid -> { created, lastSeen }
const COOKIE = 'sid';

function sessionFor(req) {
  const sid = readCookie(req, COOKIE);
  if (!sid) return null;
  const session = sessions.get(sid);
  if (!session) return null;
  const now = Date.now();
  const expired =
    now - session.created > config.maxSessionHours * 3600 * 1000 || now - session.lastSeen > config.idleMinutes * 60 * 1000;
  if (expired) {
    sessions.delete(sid);
    audit('signin_expired');
    return null;
  }
  return { sid, session };
}

function cookieHeader(value, maxAgeSeconds) {
  return `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSeconds}`;
}

const loginFails = []; // { time, ip }

function loginBlocked(ip) {
  const cutoff = Date.now() - LOGIN_WINDOW_MS;
  while (loginFails.length && loginFails[0].time < cutoff) loginFails.shift();
  if (loginFails.length >= LOGIN_MAX_FAILS_TOTAL) return true;
  return loginFails.filter((fail) => fail.ip === ip).length >= LOGIN_MAX_FAILS_PER_IP;
}

// ------------------------------------------------------ sign-in activity
// Remembers the previous provider sign-in and failed attempts, so the
// provider page can show them and a signed-in provider is alerted live.
const ACTIVITY_FILE = path.join(configStore.DATA_DIR, 'activity.json');
let activity = { last: null, previous: null, failedSinceLast: 0, failedBeforeLast: 0 };
try {
  activity = { ...activity, ...JSON.parse(fs.readFileSync(ACTIVITY_FILE, 'utf8')) };
} catch {
  /* first run */
}

function saveActivity() {
  fs.writeFile(ACTIVITY_FILE, JSON.stringify(activity), { mode: 0o600 }, () => {});
}

function describeAddress(ip) {
  return isLoopback(ip) ? 'this server computer' : `internet address ${ip}`;
}

function alertProvider(text) {
  if (room.provider) sendTo(room.provider.ws, { t: 'alert', text, time: Date.now() });
}

function recordFailedSignin(ip) {
  activity.failedSinceLast += 1;
  saveActivity();
  alertProvider(`Failed provider sign-in attempt from ${describeAddress(ip)}.`);
  // At most one phone message per 10 minutes, so an attacker cannot flood it.
  if (Date.now() - lastFailedPush > 10 * 60 * 1000) {
    lastFailedPush = Date.now();
    phoneNotify('Telehealth security', `Failed provider sign-in attempt from ${describeAddress(ip)}.`, 'high');
  }
}

function recordSignin(ip) {
  alertProvider(`Someone just signed in as provider from ${describeAddress(ip)}. If that was not you, change your password now.`);
  phoneNotify('Telehealth security', `Provider sign-in from ${describeAddress(ip)}. If that was not you, change your password.`, 'default');
  activity.previous = activity.last;
  activity.failedBeforeLast = activity.failedSinceLast;
  activity.failedSinceLast = 0;
  activity.last = { time: Date.now(), where: describeAddress(ip) };
  saveActivity();
}

function handleActivity(req, res) {
  if (!sessionFor(req)) return sendJson(res, 401, { error: 'Please sign in again.' });
  sendJson(res, 200, { current: activity.last, previous: activity.previous, failedBefore: activity.failedBeforeLast, failedSince: activity.failedSinceLast });
}

let lastCodeStep = 0;

// Two-factor settings can only be changed from the host computer itself,
// never through the public address, so a stolen password alone is not enough
// to switch it off or enrol an attacker's phone.
function isHostComputer(req) {
  return isLoopback(req.socket.remoteAddress || '') && !req.headers['x-forwarded-for'];
}

// ---------------------------------------------------- phone notifications
// Sends short messages to the provider's phone through an ntfy server (the
// free ntfy app on iPhone and Android). Messages never contain client names
// or anything about a visit. The "topic" is a long random name that works
// like a private channel: only a phone subscribed to it receives messages.
let lastFailedPush = 0;

async function phoneSend(title, text, priority) {
  const phone = config.phone;
  if (!phone) return false;
  const response = await fetch(`${phone.server}/${phone.topic}`, {
    method: 'POST',
    body: text,
    headers: { Title: title, Priority: priority || 'default' },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`the notification service answered ${response.status}`);
  return true;
}

function phoneNotify(title, text, priority) {
  phoneSend(title, text, priority).catch((err) => console.error(`Phone notification not sent: ${err.message}`));
}

async function handlePhone(req, res, action) {
  const found = sessionFor(req);
  if (!found) return sendJson(res, 401, { error: 'Please sign in again.' });
  const local = isHostComputer(req);
  const status = () => ({ enabled: !!config.phone, local, topic: local && config.phone ? config.phone.topic : undefined, server: local && config.phone ? config.phone.server : undefined });
  if (action === 'status') return sendJson(res, 200, status());

  if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Request refused.' });
  if (!local) return sendJson(res, 403, { error: 'Phone notifications can only be changed on the server computer.' });

  if (action === 'enable') {
    if (!config.phone) {
      config.phone = { server: process.env.TELEHEALTH_NTFY_SERVER || 'https://ntfy.sh', topic: 'telehealth-' + totp.base32Encode(crypto.randomBytes(13)).toLowerCase() };
      configStore.save(config);
      audit('phone_notifications_on');
    }
    return sendJson(res, 200, status());
  }
  if (action === 'test') {
    try {
      await phoneSend('Telehealth', 'Test message. Phone notifications are working.', 'default');
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      return sendJson(res, 502, { error: `Could not send: ${err.message}. Check this computer's internet connection.` });
    }
  }
  if (action === 'disable') {
    delete config.phone;
    configStore.save(config);
    audit('phone_notifications_off');
    return sendJson(res, 200, status());
  }
  sendJson(res, 404, { error: 'Not found.' });
}

async function handleTwoFactor(req, res, action) {
  const found = sessionFor(req);
  if (!found) return sendJson(res, 401, { error: 'Please sign in again.' });
  found.session.lastSeen = Date.now();
  const local = isHostComputer(req);
  if (action === 'status') return sendJson(res, 200, { enabled: !!config.totp, local });

  if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Request refused.' });
  if (!local) return sendJson(res, 403, { error: 'Two-factor settings can only be changed on the server computer, at http://localhost:' + config.port + '/provider' });

  let body = {};
  try {
    body = JSON.parse((await readBody(req, 4096)) || '{}');
  } catch {
    return sendJson(res, 400, { error: 'Request refused.' });
  }

  if (action === 'start') {
    if (config.totp) return sendJson(res, 409, { error: 'Two-factor sign-in is already on.' });
    const secret = totp.newSecret();
    found.session.pendingSecret = secret;
    const qr = require('qrcode-generator')(0, 'M');
    qr.addData(totp.uri(secret, config.providerName));
    qr.make();
    const svg = qr.createSvgTag({ cellSize: 4, margin: 4, scalable: true });
    return sendJson(res, 200, { secret, image: 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64') });
  }
  if (action === 'confirm') {
    const secret = found.session.pendingSecret;
    const step = secret ? totp.verify(secret, body.code) : null;
    if (step === null) return sendJson(res, 400, { error: 'That code is not right. Check the app and try again.' });
    delete found.session.pendingSecret;
    config.totp = { secret };
    lastCodeStep = step;
    configStore.save(config);
    audit('two_factor_on');
    return sendJson(res, 200, { enabled: true });
  }
  if (action === 'disable') {
    if (!config.totp) return sendJson(res, 200, { enabled: false });
    const step = totp.verify(config.totp.secret, body.code);
    if (step === null) return sendJson(res, 400, { error: 'That code is not right.' });
    delete config.totp;
    configStore.save(config);
    audit('two_factor_off');
    return sendJson(res, 200, { enabled: false });
  }
  sendJson(res, 404, { error: 'Not found.' });
}

async function handleLogin(req, res) {
  const ip = clientIp(req);
  if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Request refused.' });
  if (loginBlocked(ip)) {
    audit('signin_blocked', { ip });
    return sendJson(res, 429, { error: 'Too many wrong passwords. Try again in 15 minutes.' });
  }
  let password = '';
  let code = '';
  try {
    ({ password, code } = JSON.parse(await readBody(req, 4096)));
  } catch {
    return sendJson(res, 400, { error: 'Request refused.' });
  }
  if (typeof password !== 'string' || !configStore.verifyPassword(password, config.password)) {
    loginFails.push({ time: Date.now(), ip });
    recordFailedSignin(ip);
    audit('signin_failed', { ip });
    return sendJson(res, 401, { error: 'Wrong password.' });
  }
  if (config.totp) {
    // Second step: the six-digit code from the authenticator app.
    if (code === undefined || code === null || code === '') return sendJson(res, 401, { needCode: true });
    const step = totp.verify(config.totp.secret, code);
    if (step === null || step <= lastCodeStep) {
      loginFails.push({ time: Date.now(), ip });
    recordFailedSignin(ip);
      audit('signin_failed_code', { ip });
      return sendJson(res, 401, { needCode: true, error: 'That code is not right. Wait for a new code and try again.' });
    }
    lastCodeStep = step; // each code works once
  }
  const sid = crypto.randomBytes(32).toString('base64url');
  sessions.set(sid, { created: Date.now(), lastSeen: Date.now() });
  audit('signin', { ip });
  recordSignin(ip);
  send(res, 200, JSON.stringify({ ok: true }), {
    'Content-Type': 'application/json; charset=utf-8',
    'Set-Cookie': cookieHeader(sid, config.maxSessionHours * 3600),
  });
}

function handleLogout(req, res) {
  if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Request refused.' });
  const found = sessionFor(req);
  if (found) {
    sessions.delete(found.sid);
    audit('signout');
    endSession('signout');
    if (room.provider) room.provider.ws.close(4003, 'signed out');
  }
  send(res, 200, JSON.stringify({ ok: true }), {
    'Content-Type': 'application/json; charset=utf-8',
    'Set-Cookie': cookieHeader('', 0),
  });
}

// --------------------------------------------------------------------- http
function handleRequest(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (url.pathname === '/') return sendFile(res, '/index.html');
    if (url.pathname === '/provider') {
      const found = sessionFor(req);
      if (found) found.session.lastSeen = Date.now();
      return sendFile(res, found ? '/provider.html' : '/login.html');
    }
    if (url.pathname === '/api/2fa') return handleTwoFactor(req, res, 'status');
    if (url.pathname === '/api/activity') return handleActivity(req, res);
    if (url.pathname === '/api/phone') return handlePhone(req, res, 'status');
    if (url.pathname.startsWith('/assets/')) return sendFile(res, url.pathname);
    return send(res, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
  }
  if (req.method === 'POST' && url.pathname === '/api/login') return handleLogin(req, res);
  if (req.method === 'POST' && url.pathname === '/api/logout') return handleLogout(req, res);
  if (req.method === 'POST' && url.pathname.startsWith('/api/2fa/')) return handleTwoFactor(req, res, url.pathname.slice(9));
  if (req.method === 'POST' && url.pathname.startsWith('/api/phone/')) return handlePhone(req, res, url.pathname.slice(11));
  send(res, 405, 'Method not allowed', { 'Content-Type': 'text/plain; charset=utf-8' });
}
const server = http.createServer(handleRequest);

// --------------------------------------------------------------------- room
// One room. People in `waiting` are visible to the provider only and cannot
// exchange anything with anyone. People in `members` are in the live session.
const room = {
  waiting: new Map(), // id -> { id, ws, name, since }
  members: new Map(), // id -> { id, ws, name, role, state }
  provider: null, // the member entry of the connected provider
  graceTimer: null,
};

function sendTo(ws, message) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
}

function publicMember(member) {
  return { id: member.id, name: member.name, role: member.role, state: member.state, locks: member.locks || { audio: false, video: false } };
}

function broadcast(message, exceptId) {
  for (const member of room.members.values()) if (member.id !== exceptId) sendTo(member.ws, message);
}

function pushWaitingList() {
  if (!room.provider) return;
  const list = [...room.waiting.values()].map(({ id, name, since, thread, location }) => ({ id, name, since, thread, location: location || null }));
  sendTo(room.provider.ws, { t: 'waiting-list', list });
}

// The address clients should use: the domain in the Caddyfile (or the
// publicUrl setting), not whatever address the provider's own browser is on.
function clientLink() {
  if (config.publicUrl) return String(config.publicUrl).replace(/\/*$/, '/');
  try {
    const caddyfile = fs.readFileSync(path.join(__dirname, '..', 'Caddyfile'), 'utf8');
    for (const line of caddyfile.split('\n')) {
      const match = line.match(/^\s*(?:https?:\/\/)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)\s*(?:,[^{]*)?\{/i);
      if (match && match[1].toLowerCase() !== 'visits.example.com') return `https://${match[1].toLowerCase()}/`;
    }
  } catch {
    /* no Caddyfile: the page falls back to its own address */
  }
  return null;
}

// Session settings the provider changes from the Settings pop-up. Each has
// a check for acceptable values; anything else is ignored.
const VIDEO_CODECS = ['vp9', 'vp8', 'h264', 'av1', 'auto'];
const SESSION_SETTINGS = {
  videoCodec: (value) => VIDEO_CODECS.includes(value),
  noiseSuppression: (value) => typeof value === 'boolean',
  echoCancellation: (value) => typeof value === 'boolean',
};

function sessionSettings() {
  const out = {};
  for (const [key, valid] of Object.entries(SESSION_SETTINGS)) {
    out[key] = valid(config[key]) ? config[key] : configStore.DEFAULTS[key];
  }
  return out;
}

let builtInRelay = null;
let relayCheck = 'not run yet';

// Asks the relay "are you there?" on the address it was given, from this
// same computer. A failure here means the relay is not answering at all,
// which no router or firewall setting outside this PC can fix.
function relaySelfTest(address) {
  const probe = require('dgram').createSocket('udp4');
  const request = Buffer.alloc(20);
  request.writeUInt16BE(0x0001, 0);
  request.writeUInt32BE(0x2112a442, 4);
  crypto.randomBytes(12).copy(request, 8);
  let finished = false;
  const finish = (result) => {
    if (finished) return;
    finished = true;
    relayCheck = result;
    try {
      probe.close();
    } catch {
      /* already closed */
    }
    if (result === 'ok') console.log('    Relay self-test: OK (it answers on this computer).');
    else console.error(`    Relay self-test FAILED on ${address}:${config.stunPort} (${result}). Calls that need the relay will not connect.`);
  };
  probe.on('message', (reply) => finish(reply.readUInt16BE(0) === 0x0101 ? 'ok' : 'unexpected reply'));
  probe.on('error', (err) => finish(err.message));
  probe.send(request, config.stunPort, address, (err) => err && finish(err.message));
  setTimeout(() => finish('no answer'), 3000).unref();
}

// This computer's address on the local network (for example 192.168.1.50).
// A computer can have several network adapters (Hyper-V, VPNs and virtual
// machines each add one). The right one is the adapter Windows uses to reach
// the internet, found by asking which address an outgoing connection would
// leave from; nothing is actually sent. Until that answer arrives, or if it
// cannot be found, the first real adapter is used. "lanAddress" in
// config.json overrides both.
let routedAddress = null;

// Choosing the adapter the relay sits on. It must be the real network
// adapter, the one the router forwards to:
//  - never a VPN adapter (Mullvad, WireGuard, ...), even when the VPN owns
//    the internet route;
//  - a Hyper-V "vEthernet" adapter only when it is the one carrying the
//    internet route (Hyper-V moves the PC's real address onto one of those
//    when an external switch is set up), otherwise it is a private switch.
const VPN_ADAPTER = /mullvad|wireguard|^wg|openvpn|nordlynx|proton|tailscale|zerotier|vpn|^tun|^tap|^utun/i;
const VM_ADAPTER = /vethernet|virtualbox|vmware|hyper-v|docker|wsl|host-only|loopback/i;

function networkAdapters() {
  const adapters = [];
  for (const [name, entries] of Object.entries(require('os').networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      const kind = VPN_ADAPTER.test(name) ? 'vpn' : VM_ADAPTER.test(name) ? 'virtual' : entry.address.startsWith('169.254.') ? 'unconfigured' : 'real';
      adapters.push({ name, address: entry.address, kind, route: entry.address === routedAddress });
    }
  }
  return adapters;
}

function lanAddress() {
  if (config.lanAddress) return config.lanAddress;
  const adapters = networkAdapters();
  const pick = (test) => (adapters.find(test) || {}).address;
  return (
    pick((adapter) => adapter.route && adapter.kind !== 'vpn' && adapter.kind !== 'unconfigured') ||
    pick((adapter) => adapter.kind === 'real') ||
    pick((adapter) => adapter.kind === 'virtual') ||
    routedAddress ||
    pick(() => true) ||
    null
  );
}

function findRoutedAddress() {
  return new Promise((resolve) => {
    const probe = require('dgram').createSocket('udp4');
    const done = () => {
      try {
        probe.close();
      } catch {
        /* already closed */
      }
      resolve();
    };
    probe.on('error', done);
    try {
      probe.connect(53, '192.0.2.1', () => {
        const address = probe.address().address;
        if (address && address !== '0.0.0.0' && !isLoopback(address)) routedAddress = address;
        done();
      });
    } catch {
      done();
    }
    setTimeout(done, 1000).unref();
  });
}

// The numeric internet address of this server, looked up from its own domain
// name. Browsers are given it alongside the name, because a VPN or DNS filter
// on someone's device can stop the browser's video engine looking the name
// up even though the page itself loaded. Rechecked every few minutes so it
// follows a dynamic address.
let publicAddress = null;

async function refreshPublicAddress() {
  const link = clientLink();
  if (!link) return;
  const dns = require('dns').promises;
  let host;
  try {
    host = new URL(link).hostname;
  } catch {
    return;
  }
  if (/^[\d.]+$/.test(host)) return void (publicAddress = host);
  try {
    publicAddress = (await dns.resolve4(host))[0] || publicAddress;
  } catch {
    try {
      publicAddress = (await dns.lookup(host, 4)).address || publicAddress;
    } catch {
      /* keep the last known address */
    }
  }
}

// Server-side facts for the provider's "connection details" report.
function serverDiagnostics() {
  return {
    relay: builtInRelay ? 'on' : 'off',
    relayAddress: lanAddress(),
    publicAddress,
    addressFromConfig: !!config.lanAddress,
    relaySelfTest: relayCheck,
    relayTcp: builtInRelay ? (builtInRelay.tcp ? 'on' : 'off') : 'n/a',
    port: config.stunPort,
    adapters: networkAdapters().map((adapter) => `${adapter.name}=${adapter.address}(${adapter.kind}${adapter.route ? ',route' : ''})`),
  };
}

function iceConfig() {
  const ice = { stunPort: config.stunPort || 0, turn: null, relay: null, lanHost: lanAddress(), publicHost: publicAddress, relayOnly: !!config.relayOnly, settings: sessionSettings() };
  // Each person gets their own relay username and password, which stop
  // working after a set number of hours.
  if (builtInRelay) ice.relay = { port: config.stunPort, tcp: builtInRelay.tcp, ...builtInRelay.issueCredentials() };
  const turn = config.turn;
  if (turn && turn.urls && turn.secret) {
    // Short-lived TURN credentials (coturn "use-auth-secret" scheme).
    const username = `${Math.floor(Date.now() / 1000) + 6 * 3600}:telehealth`;
    const credential = crypto.createHmac('sha1', turn.secret).update(username).digest('base64');
    ice.turn = { urls: turn.urls, username, credential };
  } else if (turn && turn.urls && turn.username) {
    ice.turn = { urls: turn.urls, username: turn.username, credential: turn.credential };
  }
  return ice;
}

function cleanName(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
}

// ------------------------------------------------------ location requests
// The provider can ask a client to share their location, for example when
// the client is not at home, so help can be sent to the right place in an
// emergency. The client has to agree, on their own screen and again in their
// browser's permission prompt. The location goes to the provider only, never
// to other people in a group. It is held in memory until that client leaves
// and is never written to disk; the audit log notes that a request was made
// and answered, without the coordinates.
function findClient(id) {
  const waiting = room.waiting.get(id);
  if (waiting) return waiting;
  const member = room.members.get(id);
  return member && member.role === 'client' ? member : null;
}

function sendLocation(person) {
  if (room.provider) sendTo(room.provider.ws, { t: 'location-update', id: person.id, location: person.location || null });
}

function receiveLocation(ctx, message) {
  const person = findClient(ctx.id);
  // Only an answer to a request is accepted; a client cannot push a location.
  if (!person || !person.location || person.location.status !== 'requested') return;
  const number = (value, min, max) => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
  if (message.ok === true && number(message.lat, -90, 90) && number(message.lon, -180, 180)) {
    person.location = {
      status: 'shared',
      time: Date.now(),
      lat: Math.round(message.lat * 1e6) / 1e6,
      lon: Math.round(message.lon * 1e6) / 1e6,
      accuracy: number(message.accuracy, 0, 1e7) ? Math.round(message.accuracy) : null,
    };
    audit('location_shared', { person: person.id });
  } else {
    person.location = { status: message.reason === 'declined' ? 'declined' : 'unavailable', time: Date.now() };
    audit(person.location.status === 'declined' ? 'location_declined' : 'location_unavailable', { person: person.id });
  }
  sendLocation(person);
}

// --------------------------------------------------- waiting room messages
// Short notes between the provider and one person who is waiting. They pass
// through this server because there is no direct connection until someone is
// admitted. They are kept in memory only, never written to disk or the audit
// log, and are discarded when the person is admitted or leaves.
const WAIT_PROVIDER_TEXT = 500;
const WAIT_CLIENT_TEXT = 300;
const WAIT_QUICK_TEXT = 200;
const WAIT_THREAD_MAX = 60;
const WAIT_PER_MINUTE = 6; // per waiting person
const WAIT_CLIENT_TOTAL = 30; // per waiting person, per visit to the waiting room
let lastWaitingPush = 0;

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function addWaitingMessage(person, entry) {
  person.thread.push(entry);
  while (person.thread.length > WAIT_THREAD_MAX) person.thread.shift();
  sendTo(person.ws, { t: 'wait-msg', from: entry.from, text: entry.text, time: entry.time });
}

// What someone is told on entering the waiting room: the heading, and where
// the connection helper is so their device test can check it can be reached.
// No relay password is included; that is only given on admission.
function waitingNotice(ctx) {
  return {
    t: 'waiting',
    heading: waitingHeading(),
    test: { stunPort: config.stunPort || 0, publicHost: publicAddress, lanHost: ctx && ctx.onHost ? lanAddress() : null },
  };
}

function waitingHeading() {
  return cleanText(typeof config.waitingHeading === 'string' ? config.waitingHeading : '', 120) || 'You are in the waiting room';
}

// What a client is shown while their call connects, and whom to phone if it
// will not. `raw` is what the provider typed; `shown` is what clients get.
function connectionSettings() {
  const text = (value, max) => cleanText(typeof value === 'string' ? value : '', max);
  const phone = text(config.contactPhone, 30).replace(/[^0-9+()\-. xX#*]/g, '').trim();
  const seconds = Math.min(Math.max(Math.round(Number(config.troubleSeconds)) || 30, 10), 300);
  const raw = { message: text(config.connectingMessage, 200), name: text(config.contactName, 60), phone, seconds };
  return {
    raw,
    defaults: { message: `Connecting to ${config.providerName}, thank you for your patience.`, name: config.providerName },
    shown: { message: raw.message || `Connecting to ${config.providerName}, thank you for your patience.`, name: raw.name || config.providerName, phone, seconds },
  };
}

function waitingMessage() {
  return cleanText(typeof config.waitingMessage === 'string' ? config.waitingMessage : '', WAIT_QUICK_TEXT);
}

function endSession(reason) {
  for (const member of [...room.members.values()]) {
    if (member.role === 'provider') continue;
    room.members.delete(member.id);
    sendTo(member.ws, { t: 'ended' });
    member.ws.close(4000, 'session ended');
    if (room.provider) sendTo(room.provider.ws, { t: 'peer-left', id: member.id });
  }
  audit('session_ended', { reason });
  syncSessionClock();
}

// The session clock starts when the first client is admitted and stops when
// the last one leaves. It is kept here, not in the provider's page, so a
// page refresh does not restart it. Only the provider is told the time.
function syncSessionClock() {
  const hasClients = [...room.members.values()].some((member) => member.role === 'client');
  if (hasClients && !room.sessionStart) room.sessionStart = Date.now();
  if (!hasClients) room.sessionStart = null;
  if (room.provider) sendTo(room.provider.ws, { t: 'session-time', elapsed: room.sessionStart ? Date.now() - room.sessionStart : null });
}

function removeMember(id) {
  const member = room.members.get(id);
  if (!member) return;
  room.members.delete(id);
  broadcast({ t: 'peer-left', id });
  syncSessionClock();
  if (room.provider === member) {
    room.provider = null;
    // Give the provider a minute to come back (page refresh, brief network
    // drop) before closing the session on the clients.
    clearTimeout(room.graceTimer);
    room.graceTimer = setTimeout(() => {
      if (room.provider) return;
      endSession('provider_absent');
      for (const person of room.waiting.values()) sendTo(person.ws, waitingNotice(person.ctx));
    }, PROVIDER_GRACE_MS);
  }
}

function joinAsProvider(ctx) {
  if (room.provider) {
    const old = room.provider;
    room.members.delete(old.id);
    room.provider = null;
    broadcast({ t: 'peer-left', id: old.id });
    sendTo(old.ws, { t: 'replaced' });
    old.ws.close(4001, 'opened elsewhere');
  }
  clearTimeout(room.graceTimer);
  const member = { id: ctx.id, ws: ctx.ws, name: config.providerName, role: 'provider', state: { audio: true, video: true, screen: false } };
  const peers = [...room.members.values()].map(publicMember);
  room.members.set(member.id, member);
  room.provider = member;
  ctx.stage = 'member';
  sendTo(ctx.ws, { t: 'hello', self: member.id, name: member.name, ice: iceConfig(), peers, pageIdleMinutes: config.pageIdleMinutes, clientLink: clientLink(), diag: serverDiagnostics(), waitingMessage: waitingMessage(), waitingHeading: waitingHeading(), connection: connectionSettings() });
  broadcast({ t: 'peer-joined', peer: publicMember(member) }, member.id);
  pushWaitingList();
  syncSessionClock();
  // Locations already shared by people in the session (after a page refresh).
  for (const person of room.members.values()) if (person.role === 'client' && person.location) sendLocation(person);
}

function handleProviderCommand(ctx, message) {
  switch (message.t) {
    case 'admit': {
      const person = room.waiting.get(message.id);
      if (!person) return;
      if (room.members.size >= MAX_MEMBERS) {
        return sendTo(ctx.ws, { t: 'full', text: `The session is full (${MAX_MEMBERS - 1} people plus you). Remove someone under "In session" first.` });
      }
      room.waiting.delete(person.id);
      const member = { id: person.id, ws: person.ws, name: person.name, role: 'client', state: { audio: true, video: true, screen: false }, location: person.location || null };
      const peers = [...room.members.values()].map(publicMember);
      room.members.set(member.id, member);
      person.ctx.stage = 'member';
      sendTo(member.ws, { t: 'admitted', self: member.id, ice: iceConfig(), peers, connect: connectionSettings().shown });
      broadcast({ t: 'peer-joined', peer: publicMember(member) }, member.id);
      pushWaitingList();
      audit('admitted', { person: member.id });
      syncSessionClock();
      return;
    }
    case 'deny': {
      const person = room.waiting.get(message.id);
      if (!person) return;
      room.waiting.delete(person.id);
      sendTo(person.ws, { t: 'denied' });
      person.ws.close(4002, 'not admitted');
      pushWaitingList();
      audit('turned_away', { person: person.id });
      return;
    }
    case 'remove': {
      const member = room.members.get(message.id);
      if (!member || member.role === 'provider') return;
      const stale = message.reason === 'stale';
      sendTo(member.ws, { t: 'removed', reason: stale ? 'connection' : 'provider' });
      removeMember(member.id);
      member.ws.close(4000, 'removed');
      audit(stale ? 'removed_not_connected' : 'removed', { person: member.id });
      return;
    }
    case 'end':
      endSession('provider');
      return;
    case 'force': {
      // Mute a participant or turn their camera off. It stays off until the
      // provider asks them to turn it back on; the provider can never turn
      // someone's microphone or camera on.
      const member = room.members.get(message.id);
      if (!member || member.role !== 'client' || !['mic', 'camera'].includes(message.what)) return;
      member.locks = { audio: false, video: false, ...member.locks };
      if (message.what === 'mic') {
        member.locks.audio = true;
        member.state = { ...member.state, audio: false };
      } else {
        member.locks.video = true;
        member.state = { ...member.state, video: false, screen: false };
      }
      broadcast({ t: 'locks', id: member.id, locks: member.locks });
      broadcast({ t: 'state', id: member.id, state: member.state }, member.id);
      audit(message.what === 'mic' ? 'participant_muted' : 'participant_camera_stopped', { person: member.id });
      return;
    }
    case 'ask': {
      // Ask a participant to unmute or start their camera. This lifts the
      // provider's block; the participant decides whether to do it.
      const member = room.members.get(message.id);
      if (!member || member.role !== 'client' || !['mic', 'camera'].includes(message.what)) return;
      member.locks = { audio: false, video: false, ...member.locks };
      if (message.what === 'mic') member.locks.audio = false;
      else member.locks.video = false;
      broadcast({ t: 'locks', id: member.id, locks: member.locks });
      sendTo(member.ws, { t: 'ask', what: message.what });
      audit(message.what === 'mic' ? 'asked_to_unmute' : 'asked_to_start_camera', { person: member.id });
      return;
    }
    case 'request-location': {
      // Ask one client (waiting or in session) to share where they are.
      const person = findClient(message.id);
      if (!person) return;
      person.location = { status: 'requested', time: Date.now() };
      sendTo(person.ws, { t: 'location-request' });
      audit('location_requested', { person: person.id });
      sendLocation(person);
      return;
    }
    case 'wait-msg': {
      // A note to one person in the waiting room, or to everyone waiting.
      const text = cleanText(message.text, WAIT_PROVIDER_TEXT);
      if (!text) return;
      const everyone = message.id === 'all';
      const targets = everyone ? [...room.waiting.values()] : [room.waiting.get(message.id)].filter(Boolean);
      for (const person of targets) addWaitingMessage(person, { from: 'provider', text, time: Date.now(), everyone });
      if (targets.length) pushWaitingList();
      return;
    }
    case 'set-waiting-message': {
      // The provider's own one-tap waiting-room message (empty = none).
      if (typeof message.text !== 'string') return;
      config.waitingMessage = cleanText(message.text, WAIT_QUICK_TEXT);
      configStore.save(config);
      audit('setting_changed', { setting: 'waitingMessage' });
      sendTo(ctx.ws, { t: 'waiting-message', text: config.waitingMessage });
      return;
    }
    case 'set-connection': {
      // The connecting message, and the contact shown if a call will not connect.
      for (const key of ['message', 'name', 'phone']) if (typeof message[key] !== 'string') return;
      config.connectingMessage = message.message;
      config.contactName = message.name;
      config.contactPhone = message.phone;
      config.troubleSeconds = Number(message.seconds) || 30;
      const cleaned = connectionSettings();
      Object.assign(config, { connectingMessage: cleaned.raw.message, contactName: cleaned.raw.name, contactPhone: cleaned.raw.phone, troubleSeconds: cleaned.raw.seconds });
      configStore.save(config);
      audit('setting_changed', { setting: 'connection' });
      sendTo(ctx.ws, { t: 'connection-settings', connection: cleaned });
      return;
    }
    case 'set-waiting-heading': {
      // The heading at the top of the client's waiting room. People already
      // waiting see the change straight away.
      if (typeof message.text !== 'string') return;
      config.waitingHeading = cleanText(message.text, 120);
      configStore.save(config);
      audit('setting_changed', { setting: 'waitingHeading' });
      for (const person of room.waiting.values()) sendTo(person.ws, waitingNotice(person.ctx));
      sendTo(ctx.ws, { t: 'waiting-heading', text: waitingHeading() });
      return;
    }
    case 'set': {
      // A provider setting: saved, and applied at once to everyone in session.
      const valid = SESSION_SETTINGS[message.key];
      if (!valid || !valid(message.value)) return;
      config[message.key] = message.value;
      configStore.save(config);
      audit('setting_changed', { setting: message.key, value: message.value });
      broadcast({ t: 'setting', key: message.key, value: message.value });
      return;
    }
    default:
  }
}

function handleMessage(ctx, message) {
  if (!message || typeof message.t !== 'string') return;
  // Pages ask "are you still there?" to notice a connection that a phone
  // silently dropped while the browser was in the background.
  if (message.t === 'ping') return sendTo(ctx.ws, { t: 'pong' });

  if (ctx.stage === 'new' && ctx.role === 'client') {
    if (message.t !== 'knock') return;
    const name = cleanName(message.name);
    if (!name) return sendTo(ctx.ws, { t: 'error', text: 'Please enter your name.' });
    // One address cannot fill the waiting room or keep re-entering it.
    const recent = (knocks.get(ctx.ip) || []).filter((time) => Date.now() - time < 60 * 1000);
    recent.push(Date.now());
    knocks.set(ctx.ip, recent);
    let fromHere = 0;
    for (const person of room.waiting.values()) if (person.ctx.ip === ctx.ip) fromHere++;
    if (recent.length > KNOCKS_PER_IP_PER_MIN || fromHere >= MAX_WAITING_PER_IP) {
      if (recent.length === KNOCKS_PER_IP_PER_MIN + 1 || fromHere >= MAX_WAITING_PER_IP) audit('waiting_room_limit', { ip: ctx.ip });
      sendTo(ctx.ws, { t: 'error', text: 'Too many people have tried to join from your internet connection. Please wait a minute and try again.' });
      return ctx.ws.close(4004, 'too many from one address');
    }
    if (room.waiting.size >= MAX_WAITING) {
      sendTo(ctx.ws, { t: 'error', text: 'The waiting room is full. Please try again in a few minutes.' });
      return ctx.ws.close(4004, 'waiting room full');
    }
    ctx.stage = 'waiting';
    room.waiting.set(ctx.id, { id: ctx.id, ws: ctx.ws, name, since: Date.now(), ctx, thread: [], sent: [] });
    sendTo(ctx.ws, waitingNotice(ctx));
    pushWaitingList();
    audit('entered_waiting_room', { person: ctx.id });
    phoneNotify('Telehealth', 'Someone is in your waiting room.', 'high');
    return;
  }

  // Someone in the waiting room writing to the provider. It goes to the
  // provider only: people waiting can never see or message each other.
  // A client answering the provider's request for their location, from the
  // waiting room or the session.
  if (ctx.role === 'client' && message.t === 'location') return receiveLocation(ctx, message);

  if (ctx.stage === 'waiting') {
    if (message.t !== 'wait-msg') return;
    const person = room.waiting.get(ctx.id);
    const text = cleanText(message.text, WAIT_CLIENT_TEXT);
    if (!person || !text) return;
    const now = Date.now();
    person.sent = person.sent.filter((time) => now - time < 60 * 1000);
    if (person.sent.length >= WAIT_PER_MINUTE || person.thread.filter((entry) => entry.from === 'client').length >= WAIT_CLIENT_TOTAL) {
      return sendTo(ctx.ws, { t: 'wait-limit' });
    }
    person.sent.push(now);
    addWaitingMessage(person, { from: 'client', text, time: now });
    pushWaitingList();
    if (now - lastWaitingPush > 2 * 60 * 1000) {
      lastWaitingPush = now;
      phoneNotify('Telehealth', 'Someone in your waiting room sent you a message.', 'default');
    }
    return;
  }

  // Everything below is only for people inside the live session.
  if (ctx.stage !== 'member') return;
  const self = room.members.get(ctx.id);
  if (!self) return;

  if (message.t === 'signal') {
    const target = room.members.get(message.to);
    if (!target || target === self || typeof message.data !== 'object' || message.data === null) return;
    return sendTo(target.ws, { t: 'signal', from: self.id, data: message.data });
  }
  if (message.t === 'state') {
    // Someone the provider has muted or whose camera the provider turned off
    // cannot report themselves as back on.
    const locks = self.locks || {};
    self.state = { audio: !!message.audio && !locks.audio, video: !!message.video && !locks.video, screen: !!message.screen && !locks.video };
    return broadcast({ t: 'state', id: self.id, state: self.state }, self.id);
  }
  if (ctx.role === 'provider') handleProviderCommand(ctx, message);
}

// --------------------------------------------------------------- websockets
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
const socketsPerIp = new Map();
const knocks = new Map(); // address -> times it recently entered the waiting room

function handleUpgrade(req, socket, head) {
  const refuse = (status) => {
    socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  };
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/ws') return refuse('404 Not Found');
  if (!sameOrigin(req)) return refuse('403 Forbidden');

  const ip = clientIp(req);
  if ((socketsPerIp.get(ip) || 0) >= MAX_SOCKETS_PER_IP) return refuse('429 Too Many Requests');
  // The overall limit never shuts out the provider.
  if (wss.clients.size >= MAX_SOCKETS_TOTAL && url.searchParams.get('role') !== 'provider') return refuse('503 Service Unavailable');

  let role = 'client';
  let sid = null;
  if (url.searchParams.get('role') === 'provider') {
    const found = sessionFor(req);
    if (!found) return refuse('401 Unauthorized');
    role = 'provider';
    sid = found.sid;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    socketsPerIp.set(ip, (socketsPerIp.get(ip) || 0) + 1);
    const ctx = { id: crypto.randomBytes(9).toString('base64url'), ws, role, sid, ip, stage: 'new', opened: Date.now(), alive: true, messages: 0, onHost: isHostComputer(req) };
    ws.ctx = ctx;

    ws.on('pong', () => (ctx.alive = true));
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      if (++ctx.messages > MAX_MESSAGES_PER_10S) return ws.close(4005, 'too many messages');
      let message;
      try {
        message = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      handleMessage(ctx, message);
    });
    ws.on('close', () => {
      const count = (socketsPerIp.get(ip) || 1) - 1;
      if (count > 0) socketsPerIp.set(ip, count);
      else socketsPerIp.delete(ip);
      if (room.waiting.delete(ctx.id)) pushWaitingList();
      if (room.members.has(ctx.id)) {
        removeMember(ctx.id);
        if (role === 'client') audit('left', { person: ctx.id });
      }
    });
    ws.on('error', () => {});

    if (role === 'provider') joinAsProvider(ctx);
  });
}
server.on('upgrade', handleUpgrade);
server.maxConnections = MAX_HTTP_CONNECTIONS;

// Every 10 seconds: drop dead connections, reset message budgets, and keep
// the provider's sign-in alive only while their page is actually open.
setInterval(() => {
  for (const [ip, times] of knocks) {
    const recent = times.filter((time) => Date.now() - time < 60 * 1000);
    if (recent.length) knocks.set(ip, recent);
    else knocks.delete(ip);
  }
  for (const ws of wss.clients) {
    const ctx = ws.ctx;
    if (!ctx) continue;
    ctx.messages = 0;
    // A page connects at the moment someone asks to join, so a connection
    // that stays silent is not a real visitor.
    if (ctx.role === 'client' && ctx.stage === 'new' && Date.now() - ctx.opened > IDENTIFY_SECONDS * 1000) {
      ws.close(4006, 'did not join');
      continue;
    }
    if (ctx.role === 'provider') {
      const session = sessions.get(ctx.sid);
      const tooOld = !session || Date.now() - session.created > config.maxSessionHours * 3600 * 1000;
      if (tooOld) {
        sendTo(ws, { t: 'signed-out' });
        ws.close(4003, 'signed out');
        continue;
      }
      session.lastSeen = Date.now();
    }
    ctx.ticks = (ctx.ticks || 0) + 1;
    if (ctx.ticks % 3 === 0) {
      if (!ctx.alive) {
        ws.terminate();
        continue;
      }
      ctx.alive = false;
      ws.ping();
    }
  }
}, 10 * 1000).unref();

// -------------------------------------------------------------------- start
server.listen(config.port, config.host, () => {
  console.log(`Telehealth server listening on http://${config.host}:${config.port}`);
  console.log('Clients must reach it through HTTPS (see README: Caddy setup).');
});

if (config.stunPort) findRoutedAddress().then(startRelay);
refreshPublicAddress();
setInterval(refreshPublicAddress, 5 * 60 * 1000).unref();

// The connection helper on port 3478 (UDP, and TCP for networks that block
// UDP). It does two jobs:
//  - STUN: tells a browser its public address, so two browsers can try to
//    connect directly.
//  - TURN: when a direct connection is impossible (most mobile networks, and
//    this computer talking to its own router), it passes the still-encrypted
//    audio/video between the two browsers. It cannot see or hear any of it.
// Only people admitted to the session are given a password for the relay:
// each their own, and it stops working after some hours (see turn.js).
function startRelay() {
  const address = lanAddress();
  if (config.builtInRelay === false || !address) {
    stun.start(config.stunPort, (err) => console.error(`STUN server problem on UDP ${config.stunPort}: ${err.message}`));
    return console.log(`STUN server listening on UDP ${config.stunPort} (relay off)`);
  }
  try {
    const relay = new Relay({
      address,
      port: config.stunPort,
      credentialHours: Math.max(config.maxSessionHours, 1),
      log: (problem) => console.error(`Relay problem: ${problem}`),
    });
    relay.start();
    builtInRelay = relay;
    console.log(`Connection helper (STUN + relay) listening on UDP and TCP ${config.stunPort}, using this computer's address ${address}`);
    for (const adapter of networkAdapters()) {
      const note = adapter.address === address ? 'USED' : adapter.kind === 'real' ? 'not used' : `ignored (${adapter.kind})`;
      console.log(`    network adapter "${adapter.name}" ${adapter.address}${adapter.route ? ' [internet route]' : ''}: ${note}`);
    }
    console.log('    If the wrong adapter is used, set "lanAddress" in data/config.json to the right address.');
    setTimeout(() => relaySelfTest(address), 1500).unref();
  } catch (err) {
    builtInRelay = null;
    console.error(`Relay could not start (${err.message}); falling back to STUN only.`);
    stun.start(config.stunPort, () => {});
  }
}

// ------------------------------------------------- local network test mode
// Started by Telehealth-LAN-test.bat. Lets your own devices on the same
// network reach the app over HTTPS before a domain is set up. The certificate
// is made by this computer, so browsers show a warning once. Not for clients.
if (process.env.TELEHEALTH_LAN === '1') startLanTest();

function startLanTest() {
  const https = require('https');
  const os = require('os');
  const port = Number(process.env.TELEHEALTH_LAN_PORT) || 8443;
  const addresses = Object.values(os.networkInterfaces())
    .flat()
    .filter((entry) => entry && entry.family === 'IPv4' && !entry.internal)
    .map((entry) => entry.address);
  if (!addresses.length) {
    console.log('\nLocal network test: this computer has no network address, so nothing was started.');
    return;
  }

  // Reuse the certificate while the computer's addresses stay the same, so
  // the browser warning only has to be accepted once per device.
  const certFile = path.join(configStore.DATA_DIR, 'lan-cert.json');
  let cert = null;
  try {
    cert = JSON.parse(fs.readFileSync(certFile, 'utf8'));
    if (cert.addresses.join() !== addresses.join() || cert.expires < Date.now()) cert = null;
  } catch {
    cert = null;
  }
  if (!cert) {
    const altNames = [{ type: 2, value: 'localhost' }, ...addresses.map((ip) => ({ type: 7, ip }))];
    const made = require('selfsigned').generate([{ name: 'commonName', value: 'Telehealth local test' }], {
      keySize: 2048,
      days: 90,
      algorithm: 'sha256',
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames },
      ],
    });
    cert = { addresses, expires: Date.now() + 80 * 24 * 3600 * 1000, key: made.private, cert: made.cert };
    fs.writeFileSync(certFile, JSON.stringify(cert), { mode: 0o600 });
  }

  const lan = https.createServer({ key: cert.key, cert: cert.cert, minVersion: 'TLSv1.2' }, handleRequest);
  lan.on('upgrade', handleUpgrade);
  lan.maxConnections = MAX_HTTP_CONNECTIONS;
  lan.on('error', (err) => console.error(`Local network test could not start on port ${port}: ${err.message}`));
  lan.listen(port, '0.0.0.0', () => {
    console.log('\nLocal network test is ON. On another device on this network, open:');
    for (const ip of addresses) console.log(`    https://${ip}:${port}/`);
    console.log('The browser will warn about the certificate once: choose Advanced, then Continue.');
    console.log('If the page does not load at all, allow Node.js through Windows Firewall (Private networks).');
  });
}

audit('server_started');
