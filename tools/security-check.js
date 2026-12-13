'use strict';
/*
 * Telehealth security check — run this against YOUR OWN server.
 *
 *   node tools/security-check.js https://telehealth.yourdomain.com
 *
 * It checks the things a reviewer would look at first: HTTPS and security
 * headers, sign-in lockout and cross-site protection, path traversal, the
 * WebSocket door, and the relay port (UDP 3478). It only makes a handful of
 * requests and cleans up after itself; it does not flood or attack.
 *
 * Options:
 *   --relay-host HOST   where the relay (UDP 3478) is, if not the web host
 *   --relay-port N      relay UDP port (default 3478)
 *   --lockout           also prove the sign-in lockout triggers. This sends 6
 *                       wrong passwords, which locks sign-ins from THIS
 *                       computer's address for 15 minutes — so do not run it
 *                       right before seeing a client from here.
 *   --flood             also prove one address cannot fill the waiting room
 *                       (tries 12 entries, then closes them). Harmless, but
 *                       your phone may buzz, so avoid during a real visit.
 *
 * Run it from a computer on the same network you serve clients from, or from
 * anywhere on the internet. It never needs your password and stores nothing.
 */
const https = require('https');
const http = require('http');
const dgram = require('dgram');
const crypto = require('crypto');
const { URL } = require('url');

const args = process.argv.slice(2);
const target = args.find((a) => !a.startsWith('--'));
const opt = (name) => args.includes('--' + name);
const val = (name, fallback) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

if (!target) {
  console.error('Usage: node tools/security-check.js https://your-domain [--relay-host H] [--relay-port 3478] [--lockout] [--flood]');
  process.exit(2);
}
let base;
try {
  base = new URL(target);
} catch {
  console.error('That does not look like a URL. Example: https://telehealth.yourdomain.com');
  process.exit(2);
}

const results = [];
const pass = (name, detail) => results.push(['PASS', name, detail]);
const warn = (name, detail) => results.push(['WARN', name, detail]);
const fail = (name, detail) => results.push(['FAIL', name, detail]);
const info = (name, detail) => results.push(['INFO', name, detail]);

// --- small HTTP(S) helper that returns status, headers and body -----------
function request(method, url, { headers = {}, body, rejectUnauthorized = true } = {}) {
  const u = new URL(url);
  const lib = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      u,
      { method, headers, rejectUnauthorized, servername: u.hostname, timeout: 15000 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'), socket: res.socket }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

// --- 1. HTTPS, certificate, headers ---------------------------------------
async function checkWeb() {
  if (base.protocol !== 'https:') {
    fail('HTTPS', `You gave an ${base.protocol} URL. Clients must use https. Test the https address.`);
    return null;
  }
  let res;
  try {
    res = await request('GET', base.origin + '/');
  } catch (err) {
    if (err.code === 'ERR_TLS_CERT_ALTNAME_INVALID' || /certificate/i.test(err.message)) {
      fail('Certificate', `The certificate is not valid for this name (${err.message}). Clients will see a warning.`);
    } else {
      fail('Reachable', `Could not reach ${base.origin}: ${err.message}. Is the server and Caddy running, and the domain pointed here?`);
    }
    return null;
  }
  pass('Reachable over HTTPS', `GET / returned ${res.status}`);

  const cert = res.socket && res.socket.getPeerCertificate && res.socket.getPeerCertificate();
  if (cert && cert.issuer) {
    const selfSigned = cert.issuer.CN === cert.subject.CN && !cert.issuerCertificate;
    if (selfSigned) warn('Certificate', 'The certificate looks self-signed. A public domain should use the Caddy/Let\'s Encrypt certificate so clients see no warning.');
    else pass('Certificate', `Issued by ${cert.issuer.O || cert.issuer.CN}`);
  }

  // Security headers on the landing page.
  const h = res.headers;
  const want = {
    'content-security-policy': (v) => /default-src/.test(v),
    'x-content-type-options': (v) => /nosniff/i.test(v),
    'x-frame-options': (v) => /deny|sameorigin/i.test(v),
    'referrer-policy': () => true,
    'permissions-policy': () => true,
  };
  for (const [name, ok] of Object.entries(want)) {
    if (h[name] && ok(h[name])) pass(`Header ${name}`, h[name].slice(0, 60));
    else fail(`Header ${name}`, h[name] ? `unexpected value: ${h[name]}` : 'missing');
  }
  if (/max-age=\d+/.test(h['strict-transport-security'] || '')) pass('Header strict-transport-security', h['strict-transport-security']);
  else warn('Header strict-transport-security', 'missing — browsers won\'t pin HTTPS');

  if ((h['set-cookie'] || []).length) warn('Cookie on /', 'The landing page set a cookie; it should not.');
  return res;
}

// --- 2. HTTP should redirect to HTTPS -------------------------------------
async function checkHttpRedirect() {
  try {
    const res = await request('GET', 'http://' + base.host + '/', {});
    if (res.status >= 300 && res.status < 400 && /^https:/.test(res.headers.location || '')) {
      pass('HTTP redirects to HTTPS', `${res.status} -> ${res.headers.location}`);
    } else {
      warn('HTTP redirect', `Plain http returned ${res.status} (expected a redirect to https).`);
    }
  } catch (err) {
    info('HTTP redirect', `Plain http not reachable (${err.message}). That is fine if port 80 is closed, but Caddy needs it to renew the certificate.`);
  }
}

// --- 3. Path traversal on static files ------------------------------------
async function checkTraversal() {
  const tries = ['/assets/../server/server.js', '/assets/..%2fserver/config.js', '/../server/config.js'];
  let leaked = false;
  for (const p of tries) {
    try {
      const res = await request('GET', base.origin + p);
      if (res.status === 200 && /scrypt|require\(|config/.test(res.body)) {
        leaked = true;
        fail('Path traversal', `${p} returned server source.`);
      }
    } catch {
      /* ignore */
    }
  }
  if (!leaked) pass('Path traversal blocked', 'Server files are not reachable through /assets paths.');
}

// --- 4. Sign-in: cross-site refused, wrong password refused, no cookie -----
async function checkLogin() {
  // Cross-site (bad Origin) should be refused.
  try {
    const res = await request('POST', base.origin + '/api/login', {
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ password: 'x' }),
    });
    if (res.status === 403) pass('Cross-site sign-in blocked', 'A request from another site is refused (CSRF protection).');
    else fail('Cross-site sign-in', `Expected 403, got ${res.status}.`);
  } catch (err) {
    warn('Cross-site sign-in', err.message);
  }

  // Wrong password with correct Origin: 401 and no session cookie.
  try {
    const res = await request('POST', base.origin + '/api/login', {
      headers: { 'Content-Type': 'application/json', Origin: base.origin },
      body: JSON.stringify({ password: 'definitely-not-the-password' }),
    });
    if (res.status === 401) pass('Wrong password refused', '401, as expected.');
    else warn('Wrong password', `Expected 401, got ${res.status}.`);
    if ((res.headers['set-cookie'] || []).some((c) => /sid=/.test(c))) fail('Session cookie', 'A session cookie was set despite a wrong password.');
    else pass('No cookie on failure', 'No session was granted for a wrong password.');
  } catch (err) {
    warn('Wrong password', err.message);
  }

  // Settings endpoints must require a signed-in session.
  for (const path of ['/api/activity', '/api/2fa', '/api/phone']) {
    try {
      const res = await request('GET', base.origin + path);
      if (res.status === 401) pass(`${path} needs sign-in`, '401 without a session.');
      else fail(`${path}`, `Expected 401 without a session, got ${res.status}.`);
    } catch (err) {
      warn(path, err.message);
    }
  }
}

// --- 5. Sign-in lockout (opt-in; locks this IP for 15 min) -----------------
async function checkLockout() {
  let locked = false;
  for (let i = 0; i < 6; i++) {
    try {
      const res = await request('POST', base.origin + '/api/login', {
        headers: { 'Content-Type': 'application/json', Origin: base.origin },
        body: JSON.stringify({ password: 'wrong-' + i }),
      });
      if (res.status === 429) locked = true;
    } catch {
      /* ignore */
    }
  }
  if (locked) pass('Lockout works', 'Repeated wrong passwords from one address are blocked (429). It will clear in 15 minutes.');
  else fail('Lockout', 'Six wrong passwords did not trigger a 429 lockout.');
}

// --- 6. WebSocket door: cross-site refused, provider role needs sign-in ----
function wsUpgrade(path, extraHeaders) {
  return new Promise((resolve) => {
    const key = crypto.randomBytes(16).toString('base64');
    const headers = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Key': key,
      'Sec-WebSocket-Version': '13',
      ...extraHeaders,
    };
    const u = new URL(base.origin + path);
    const req = https.request(u, { method: 'GET', headers, timeout: 15000 });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve({ upgraded: true, status: res.statusCode });
    });
    req.on('response', (res) => resolve({ upgraded: false, status: res.statusCode }));
    req.on('error', (err) => resolve({ error: err.message }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ error: 'timed out' });
    });
    req.end();
  });
}

async function checkWebSocket() {
  const bad = await wsUpgrade('/ws', { Origin: 'https://evil.example' });
  if (bad.status === 403) pass('Cross-site WebSocket blocked', 'A socket from another site is refused.');
  else if (bad.upgraded) fail('Cross-site WebSocket', 'A socket from another origin was accepted.');
  else warn('Cross-site WebSocket', `Got status ${bad.status || bad.error}.`);

  const prov = await wsUpgrade('/ws?role=provider', { Origin: base.origin });
  if (prov.status === 401) pass('Provider socket needs sign-in', 'Provider role is refused without a session.');
  else if (prov.upgraded) fail('Provider socket', 'A provider socket was accepted with no sign-in.');
  else warn('Provider socket', `Got status ${prov.status || prov.error}.`);
}

// --- 7. Relay / STUN on UDP 3478 ------------------------------------------
function stunBinding(host, port) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const msg = Buffer.alloc(20);
    msg.writeUInt16BE(0x0001, 0); // Binding request
    msg.writeUInt16BE(0x0000, 2); // length 0
    msg.writeUInt32BE(0x2112a442, 4); // magic cookie
    crypto.randomBytes(12).copy(msg, 8);
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      try {
        sock.close();
      } catch {
        /* ignore */
      }
      resolve(r);
    };
    sock.on('message', (reply) => finish({ ok: reply.readUInt16BE(0) === 0x0101 }));
    sock.on('error', (err) => finish({ error: err.message }));
    setTimeout(() => finish({ timeout: true }), 5000);
    sock.send(msg, port, host, (err) => {
      if (err) finish({ error: err.message });
    });
  });
}

// A TURN Allocate with no credentials must be refused (not an open relay).
function turnAllocateNoAuth(host, port) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const tid = crypto.randomBytes(12);
    // Allocate request (0x0003) with REQUESTED-TRANSPORT = UDP (17).
    const attr = Buffer.alloc(8);
    attr.writeUInt16BE(0x0019, 0); // REQUESTED-TRANSPORT
    attr.writeUInt16BE(0x0004, 2);
    attr.writeUInt8(17, 4); // UDP
    const msg = Buffer.alloc(20 + attr.length);
    msg.writeUInt16BE(0x0003, 0);
    msg.writeUInt16BE(attr.length, 2);
    msg.writeUInt32BE(0x2112a442, 4);
    tid.copy(msg, 8);
    attr.copy(msg, 20);
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      try {
        sock.close();
      } catch {
        /* ignore */
      }
      resolve(r);
    };
    sock.on('message', (reply) => {
      const type = reply.readUInt16BE(0);
      // 0x0113 = Allocate error response. 0x0103 = Allocate success.
      finish({ type });
    });
    sock.on('error', (err) => finish({ error: err.message }));
    setTimeout(() => finish({ timeout: true }), 5000);
    sock.send(msg, port, host, (err) => {
      if (err) finish({ error: err.message });
    });
  });
}

// The relay also listens on TCP, for networks that block UDP. Sends the same
// "what is my address?" question over TCP.
function relayTcpReachable(host, port) {
  return new Promise((resolve) => {
    const socket = require('net').connect({ host, port, timeout: 5000 });
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(result);
    };
    socket.on('connect', () => {
      const msg = Buffer.alloc(20);
      msg.writeUInt16BE(0x0001, 0);
      msg.writeUInt32BE(0x2112a442, 4);
      crypto.randomBytes(12).copy(msg, 8);
      socket.write(msg);
    });
    socket.on('data', (reply) => finish({ ok: reply.length >= 20 && reply.readUInt16BE(0) === 0x0101 }));
    socket.on('timeout', () => finish({ ok: false }));
    socket.on('error', () => finish({ ok: false }));
    setTimeout(() => finish({ ok: false }), 6000);
  });
}

async function checkRelay() {
  const host = val('relay-host', base.hostname);
  const port = Number(val('relay-port', '3478'));
  const bind = await stunBinding(host, port);
  if (bind.ok) {
    pass('Relay reachable (STUN)', `UDP ${host}:${port} answered a STUN request — clients on hard networks can connect.`);
  } else if (bind.timeout) {
    fail('Relay unreachable', `No answer on UDP ${host}:${port}. Forward UDP ${port} on the router and allow it in Windows Firewall, or calls will hang on "Connecting…" for some clients.`);
    return;
  } else {
    warn('Relay', `UDP ${host}:${port}: ${bind.error || 'no response'}`);
    return;
  }
  const tcp = await relayTcpReachable(host, port);
  if (tcp.ok) pass('Relay reachable over TCP', `TCP ${host}:${port} answered — clients on networks that block UDP can still connect.`);
  else warn('Relay not reachable over TCP', `No answer on TCP ${host}:${port}. Calls still work for most people over UDP, but clients on networks that block UDP (some hospitals, schools and offices) cannot connect. Forward TCP ${port} on the router and allow it in Windows Firewall.`);
  const alloc = await turnAllocateNoAuth(host, port);
  if (alloc.type === 0x0113) pass('Relay requires credentials', 'An unauthenticated relay request was refused (not an open relay).');
  else if (alloc.type === 0x0103) fail('Open relay', 'The relay granted an allocation with no credentials — anyone could use it for bandwidth. This should not happen.');
  else if (alloc.timeout) info('Relay auth', 'No answer to the credential test; the STUN check above still passed.');
  else info('Relay auth', `Unexpected relay response (type 0x${(alloc.type || 0).toString(16)}).`);
}

// --- 8. Waiting-room flood (opt-in) ---------------------------------------
async function checkFlood() {
  const WebSocket = require('ws');
  const sockets = [];
  let accepted = 0;
  const open = (i) =>
    new Promise((resolve) => {
      const ws = new WebSocket(base.origin.replace('https', 'wss') + '/ws', { origin: base.origin });
      sockets.push(ws);
      ws.on('open', () => {
        ws.send(JSON.stringify({ t: 'knock', name: 'SecTest ' + i }));
      });
      ws.on('message', (data) => {
        let m;
        try {
          m = JSON.parse(data);
        } catch {
          return;
        }
        if (m.t === 'waiting') accepted++;
        if (m.t === 'error') resolve(); // room full
        resolve();
      });
      ws.on('error', () => resolve());
      setTimeout(resolve, 4000);
    });
  // Try 12 from this one address: the server allows 5 people waiting per
  // address, and 8 entries per address per minute.
  for (let i = 0; i < 12; i++) await open(i);
  for (const ws of sockets) {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }
  if (accepted <= 5) {
    pass('Waiting-room entries limited', `Only ${accepted} of 12 attempts from this address got into the waiting room; the rest were refused.`);
  } else {
    warn('Waiting-room flood', `${accepted} of 12 attempts from one address got into the waiting room (expected at most 5). If you are behind a proxy other than Caddy on the same computer, check "trustedProxies" in data/config.json.`);
  }
}

// --- run ------------------------------------------------------------------
(async () => {
  console.log(`\nTelehealth security check — target ${base.origin}\n`);
  const landing = await checkWeb();
  if (landing) {
    await checkHttpRedirect();
    await checkTraversal();
    await checkLogin();
    await checkWebSocket();
    if (opt('lockout')) await checkLockout();
    else info('Lockout', 'Skipped. Add --lockout to prove it (it locks this address out for 15 minutes).');
    if (opt('flood')) await checkFlood();
    else info('Waiting-room flood', 'Skipped. Add --flood to test it (briefly fills the waiting room).');
  }
  await checkRelay();

  const width = Math.max(...results.map((r) => r[1].length));
  console.log('');
  for (const [level, name, detail] of results) {
    const tag = { PASS: ' PASS', WARN: ' WARN', FAIL: ' FAIL', INFO: ' .   ' }[level];
    console.log(`${tag}  ${name.padEnd(width)}  ${detail || ''}`);
  }
  const fails = results.filter((r) => r[0] === 'FAIL').length;
  const warns = results.filter((r) => r[0] === 'WARN').length;
  console.log(`\n${fails} failed, ${warns} warnings, ${results.filter((r) => r[0] === 'PASS').length} passed.`);
  console.log('This checks the outside of your server. It cannot see host security (disk encryption,');
  console.log('Windows account, malware) or your password strength — those stay on the README checklist.\n');
  process.exit(fails ? 1 : 0);
})().catch((err) => {
  console.error('The check could not finish:', err.message);
  process.exit(2);
});
