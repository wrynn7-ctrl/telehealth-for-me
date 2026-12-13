'use strict';
// The built-in relay (a small TURN server, RFCs 5389 and 5766).
//
// When two browsers cannot connect directly, each asks this relay for a
// temporary address on this computer and sends its audio and video there;
// the relay passes it on to the other person. Everything it carries is
// already encrypted between the two browsers, so it cannot see or hear a
// visit. It listens on one port, over both UDP and TCP (TCP gets through
// networks that block UDP).
//
// Nobody can use it without a password. Each person is given their own
// username and password when they join, and they stop working after a set
// number of hours, so a copied password is useless later.
//
// Only what browsers need is implemented: IPv4, UDP between relay and peer.
const crypto = require('crypto');
const dgram = require('dgram');
const net = require('net');

const MAGIC_COOKIE = 0x2112a442;
const REALM = 'telehealth';

// Message types are a method plus a class.
const METHOD = { BINDING: 0x001, ALLOCATE: 0x003, REFRESH: 0x004, SEND: 0x006, DATA: 0x007, CREATE_PERMISSION: 0x008, CHANNEL_BIND: 0x009 };
const CLASS = { REQUEST: 0x000, INDICATION: 0x010, SUCCESS: 0x100, ERROR: 0x110 };
const ATTR = {
  USERNAME: 0x0006,
  MESSAGE_INTEGRITY: 0x0008,
  ERROR_CODE: 0x0009,
  CHANNEL_NUMBER: 0x000c,
  LIFETIME: 0x000d,
  XOR_PEER_ADDRESS: 0x0012,
  DATA: 0x0013,
  REALM: 0x0014,
  NONCE: 0x0015,
  XOR_RELAYED_ADDRESS: 0x0016,
  REQUESTED_ADDRESS_FAMILY: 0x0017,
  REQUESTED_TRANSPORT: 0x0019,
  XOR_MAPPED_ADDRESS: 0x0020,
};

const DEFAULT_LIFETIME = 600; // seconds an allocation lasts unless refreshed
const MAX_LIFETIME = 3600;
const PERMISSION_MS = 5 * 60 * 1000;
const CHANNEL_MS = 10 * 60 * 1000;
const NONCE_MS = 60 * 60 * 1000;

// Limits, so the relay cannot be used to exhaust this computer.
const MAX_ALLOCATIONS = 400; // in total
const MAX_ALLOCATIONS_PER_USER = 48; // one person in a full group session on a device with several networks
const MAX_PERMISSIONS = 64; // peers one allocation may talk to
const MAX_TCP_CLIENTS = 200;
const MAX_TCP_PER_ADDRESS = 40;
const TCP_NEW_MS = 30 * 1000; // a TCP connection that has not been given a relay address by then is closed
const TCP_IDLE_MS = 15 * 60 * 1000; // longer than an allocation lasts, so a quiet spare route is not cut off
const MAX_TCP_BUFFER = 256 * 1024; // unsent data waiting for a slow device, per connection
const UNAUTH_PER_10S = 200; // password challenges sent to one address (a household starting a group call needs a few dozen)
const SOCKET_BUFFER = 1024 * 1024; // room for a burst of video packets

// ------------------------------------------------------------ wire format
function parse(buffer) {
  if (buffer.length < 20 || buffer[0] & 0xc0) return null;
  if (buffer.readUInt32BE(4) !== MAGIC_COOKIE) return null;
  const length = buffer.readUInt16BE(2);
  if (length % 4 || length + 20 !== buffer.length) return null;
  const type = buffer.readUInt16BE(0);
  const message = { type, method: type & 0x3eef, class: type & 0x0110, id: buffer.subarray(8, 20), attrs: new Map(), peers: [], integrityAt: -1, raw: buffer };
  let at = 20;
  while (at + 4 <= buffer.length) {
    const kind = buffer.readUInt16BE(at);
    const size = buffer.readUInt16BE(at + 2);
    if (at + 4 + size > buffer.length) return null;
    const value = buffer.subarray(at + 4, at + 4 + size);
    if (kind === ATTR.MESSAGE_INTEGRITY) {
      if (size !== 20) return null;
      message.integrityAt = at;
      message.attrs.set(kind, value);
      break; // nothing after it is trusted
    }
    if (kind === ATTR.XOR_PEER_ADDRESS) message.peers.push(value);
    if (!message.attrs.has(kind)) message.attrs.set(kind, value);
    at += 4 + size + ((4 - (size % 4)) % 4);
  }
  return message;
}

function attribute(kind, value) {
  const padded = Buffer.alloc(4 + value.length + ((4 - (value.length % 4)) % 4));
  padded.writeUInt16BE(kind, 0);
  padded.writeUInt16BE(value.length, 2);
  value.copy(padded, 4);
  return padded;
}

function xorAddress(address, port) {
  const value = Buffer.alloc(8);
  value[1] = 0x01; // IPv4
  value.writeUInt16BE(port ^ (MAGIC_COOKIE >>> 16), 2);
  const parts = address.split('.').map(Number);
  value.writeUInt32BE(((((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0) ^ MAGIC_COOKIE) >>> 0, 4);
  return value;
}

function readXorAddress(value) {
  if (!value || value.length !== 8 || value[1] !== 0x01) return null;
  const port = value.readUInt16BE(2) ^ (MAGIC_COOKIE >>> 16);
  if (port === 0) return null;
  const number = (value.readUInt32BE(4) ^ MAGIC_COOKIE) >>> 0;
  return { address: [number >>> 24, (number >>> 16) & 255, (number >>> 8) & 255, number & 255].join('.'), port };
}

function uint32(number) {
  const value = Buffer.alloc(4);
  value.writeUInt32BE(number >>> 0, 0);
  return value;
}

function errorCode(code, reason) {
  const text = Buffer.from(reason);
  const value = Buffer.alloc(4 + text.length);
  value[2] = Math.floor(code / 100);
  value[3] = code % 100;
  text.copy(value, 4);
  return attribute(ATTR.ERROR_CODE, value);
}

// Builds a message; with a key it is signed so the browser knows it is genuine.
function build(type, id, attrs, key) {
  const body = Buffer.concat(attrs);
  const header = Buffer.alloc(20);
  header.writeUInt16BE(type, 0);
  header.writeUInt16BE(body.length + (key ? 24 : 0), 2);
  header.writeUInt32BE(MAGIC_COOKIE, 4);
  id.copy(header, 8);
  const unsigned = Buffer.concat([header, body]);
  if (!key) return unsigned;
  return Buffer.concat([unsigned, attribute(ATTR.MESSAGE_INTEGRITY, crypto.createHmac('sha1', key).update(unsigned).digest())]);
}

function signatureMatches(message, key) {
  if (message.integrityAt < 0) return false;
  const signed = Buffer.from(message.raw.subarray(0, message.integrityAt));
  signed.writeUInt16BE(message.integrityAt - 20 + 24, 2);
  const expected = crypto.createHmac('sha1', key).update(signed).digest();
  return crypto.timingSafeEqual(expected, message.attrs.get(ATTR.MESSAGE_INTEGRITY));
}

// The relay will not pass traffic to addresses that are never another
// person's device: this computer's own internal address, broadcast and so on.
function peerAllowed(address) {
  const first = Number(address.split('.')[0]);
  if (first === 0 || first === 127 || first >= 224) return false;
  if (address.startsWith('169.254.')) return false;
  return true;
}

// ----------------------------------------------------------------- relay
class Relay {
  // address: this computer's network address, used for the relay sockets.
  // port: the UDP and TCP port to listen on.
  // credentialHours: how long each issued username and password work.
  constructor({ address, port, credentialHours = 12, log = () => {} }) {
    this.address = address;
    this.port = port;
    this.credentialMs = credentialHours * 3600 * 1000;
    this.log = log;
    this.secret = crypto.randomBytes(32); // new at every start; never leaves this process
    this.allocations = new Map(); // "udp|tcp:address:port" of the client -> allocation
    this.perUser = new Map();
    this.challenges = new Map(); // address -> password challenges sent recently
    this.tcpClients = new Set();
    this.tcpPerAddress = new Map();
    this.tcp = false;
  }

  // A username and password for one person. The username carries its own
  // expiry time and the password is derived from it with this server's
  // secret, so nothing has to be stored and nobody can make their own.
  issueCredentials() {
    const username = `${Math.floor((Date.now() + this.credentialMs) / 1000)}:${crypto.randomBytes(9).toString('base64url')}`;
    return { username, credential: this.passwordFor(username) };
  }

  passwordFor(username) {
    return crypto.createHmac('sha256', this.secret).update(`user:${username}`).digest('base64url');
  }

  // The signing key for a username, or null if it was not issued here or has expired.
  keyFor(username) {
    const match = /^(\d{1,12}):[A-Za-z0-9_-]{6,40}$/.exec(username);
    if (!match || Number(match[1]) * 1000 < Date.now()) return null;
    return crypto.createHash('md5').update(`${username}:${REALM}:${this.passwordFor(username)}`).digest();
  }

  nonce() {
    const stamp = Date.now().toString(36);
    return `${stamp}.${crypto.createHmac('sha256', this.secret).update(`nonce:${stamp}`).digest('base64url').slice(0, 22)}`;
  }

  nonceValid(nonce) {
    const [stamp, mac] = String(nonce).split('.');
    if (!stamp || !mac) return false;
    const expected = crypto.createHmac('sha256', this.secret).update(`nonce:${stamp}`).digest('base64url').slice(0, 22);
    const given = Buffer.from(mac);
    const wanted = Buffer.from(expected);
    if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) return false;
    return Date.now() - parseInt(stamp, 36) < NONCE_MS;
  }

  start() {
    this.udp = dgram.createSocket({ type: 'udp4', recvBufferSize: SOCKET_BUFFER, sendBufferSize: SOCKET_BUFFER });
    this.udp.on('message', (data, remote) => {
      const client = { key: `udp:${remote.address}:${remote.port}`, address: remote.address, port: remote.port, send: (out) => this.udp.send(out, remote.port, remote.address, () => {}) };
      this.receive(client, data);
    });
    this.udp.on('error', (err) => this.log(`UDP ${this.port}: ${err.message}`));
    this.udp.bind(this.port);

    this.server = net.createServer((socket) => this.acceptTcp(socket));
    this.server.on('error', (err) => {
      this.tcp = false;
      this.log(`TCP ${this.port} is not available (${err.message}); the relay is working over UDP only.`);
    });
    this.server.listen(this.port, () => (this.tcp = true));

    this.timer = setInterval(() => this.sweep(), 10 * 1000);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    for (const allocation of [...this.allocations.values()]) this.release(allocation);
    for (const socket of this.tcpClients) socket.destroy();
    if (this.udp) this.udp.close();
    if (this.server) this.server.close();
  }

  // ------------------------------------------------------------ TCP side
  acceptTcp(socket) {
    const address = (socket.remoteAddress || '').replace(/^::ffff:/, '');
    const count = this.tcpPerAddress.get(address) || 0;
    if (!address.includes('.') || this.tcpClients.size >= MAX_TCP_CLIENTS || count >= MAX_TCP_PER_ADDRESS) return socket.destroy();
    this.tcpClients.add(socket);
    this.tcpPerAddress.set(address, count + 1);
    socket.setNoDelay(true);
    socket.setTimeout(TCP_NEW_MS, () => socket.destroy());

    const client = {
      key: `tcp:${address}:${socket.remotePort}`,
      address,
      port: socket.remotePort,
      tcp: true,
      socket,
      send: (out) => {
        // A device that cannot keep up loses packets, like it would over UDP,
        // so one slow connection can never fill this computer's memory.
        if (socket.destroyed || socket.writableLength > MAX_TCP_BUFFER) return;
        socket.write(out);
      },
    };
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      // Over TCP messages arrive joined together; split them back apart.
      while (pending.length >= 4) {
        const channelData = (pending[0] & 0xc0) === 0x40;
        if (!channelData && pending[0] & 0xc0) return socket.destroy();
        // Media before a relay address was given: not a browser (for example a web request sent to this port).
        if (channelData && !this.allocations.has(client.key)) return socket.destroy();
        const body = pending.readUInt16BE(2);
        const size = channelData ? 4 + body + ((4 - (body % 4)) % 4) : 20 + body;
        if (pending.length < size) break;
        this.receive(client, channelData ? pending.subarray(0, 4 + body) : pending.subarray(0, size));
        pending = pending.subarray(size);
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      this.tcpClients.delete(socket);
      const left = (this.tcpPerAddress.get(address) || 1) - 1;
      if (left > 0) this.tcpPerAddress.set(address, left);
      else this.tcpPerAddress.delete(address);
      const allocation = this.allocations.get(client.key);
      if (allocation) this.release(allocation);
    });
  }

  // ------------------------------------------------------- from a browser
  receive(client, data) {
    // Whatever arrives from the internet, a bad packet must never be able to
    // stop the server that sessions are running on.
    try {
      if (data.length < 4) return;
      if ((data[0] & 0xc0) === 0x40) return this.channelData(client, data);
      const message = parse(data);
      if (message) this.handle(client, message);
    } catch (err) {
      this.log(`could not handle a message: ${err.message}`);
    }
  }

  handle(client, message) {
    if (message.class === CLASS.INDICATION) {
      if (message.method === METHOD.SEND) this.sendIndication(client, message);
      return;
    }
    if (message.class !== CLASS.REQUEST) return;

    // "What is my public address?" needs no password.
    if (message.method === METHOD.BINDING) {
      return client.send(build(METHOD.BINDING | CLASS.SUCCESS, message.id, [attribute(ATTR.XOR_MAPPED_ADDRESS, xorAddress(client.address, client.port))]));
    }
    if (![METHOD.ALLOCATE, METHOD.REFRESH, METHOD.CREATE_PERMISSION, METHOD.CHANNEL_BIND].includes(message.method)) return;

    // Everything else needs a valid username and password.
    const fail = (code, reason, key, extra = []) => client.send(build(message.method | CLASS.ERROR, message.id, [errorCode(code, reason), ...extra], key));
    const challenge = (code, reason) => {
      const sent = this.challenges.get(client.address) || 0;
      if (sent >= UNAUTH_PER_10S) return; // stay silent to someone hammering the door
      this.challenges.set(client.address, sent + 1);
      fail(code, reason, null, [attribute(ATTR.REALM, Buffer.from(REALM)), attribute(ATTR.NONCE, Buffer.from(this.nonce()))]);
    };
    const username = message.attrs.has(ATTR.USERNAME) ? message.attrs.get(ATTR.USERNAME).toString('utf8') : null;
    if (message.integrityAt < 0) return challenge(401, 'Unauthorized');
    if (!username || !message.attrs.has(ATTR.REALM) || !message.attrs.has(ATTR.NONCE)) return fail(400, 'Bad Request');
    if (!this.nonceValid(message.attrs.get(ATTR.NONCE).toString('utf8'))) return challenge(438, 'Stale Nonce');
    const key = this.keyFor(username);
    if (!key || !signatureMatches(message, key)) return challenge(401, 'Unauthorized');

    const allocation = this.allocations.get(client.key);
    const ok = (attrs) => client.send(build(message.method | CLASS.SUCCESS, message.id, attrs, key));

    if (message.method === METHOD.ALLOCATE) return this.allocate(client, message, username, key, allocation, ok, fail);
    if (!allocation || allocation.username !== username) return fail(437, 'Allocation Mismatch', key);

    if (message.method === METHOD.REFRESH) {
      const asked = message.attrs.has(ATTR.LIFETIME) && message.attrs.get(ATTR.LIFETIME).length === 4 ? message.attrs.get(ATTR.LIFETIME).readUInt32BE(0) : DEFAULT_LIFETIME;
      const lifetime = asked === 0 ? 0 : Math.min(Math.max(asked, DEFAULT_LIFETIME), MAX_LIFETIME);
      if (lifetime === 0) this.release(allocation);
      else allocation.expires = Date.now() + lifetime * 1000;
      return ok([attribute(ATTR.LIFETIME, uint32(lifetime))]);
    }

    if (message.method === METHOD.CREATE_PERMISSION) {
      const peers = message.peers.map(readXorAddress);
      if (!peers.length || peers.includes(null)) return fail(400, 'Bad Request', key);
      if (!peers.every((peer) => peerAllowed(peer.address))) return fail(403, 'Forbidden', key);
      const added = peers.filter((peer) => !allocation.permissions.has(peer.address)).length;
      if (allocation.permissions.size + added > MAX_PERMISSIONS) return fail(508, 'Insufficient Capacity', key);
      for (const peer of peers) allocation.permissions.set(peer.address, Date.now() + PERMISSION_MS);
      return ok([]);
    }

    // ChannelBind: a shorthand number for one peer, so media packets carry
    // four bytes of overhead instead of thirty-six.
    const numberValue = message.attrs.get(ATTR.CHANNEL_NUMBER);
    const peer = readXorAddress(message.peers[0]);
    if (!numberValue || numberValue.length !== 4 || !peer) return fail(400, 'Bad Request', key);
    const number = numberValue.readUInt16BE(0);
    if (number < 0x4000 || number > 0x7ffe) return fail(400, 'Bad Request', key);
    if (!peerAllowed(peer.address)) return fail(403, 'Forbidden', key);
    const target = `${peer.address}:${peer.port}`;
    const existing = allocation.channels.get(number);
    const numberForPeer = allocation.channelOf.get(target);
    if ((existing && existing.target !== target) || (numberForPeer !== undefined && numberForPeer !== number)) return fail(400, 'Bad Request', key);
    if (!existing && allocation.permissions.size >= MAX_PERMISSIONS && !allocation.permissions.has(peer.address)) return fail(508, 'Insufficient Capacity', key);
    allocation.channels.set(number, { target, address: peer.address, port: peer.port, expires: Date.now() + CHANNEL_MS });
    allocation.channelOf.set(target, number);
    allocation.permissions.set(peer.address, Date.now() + PERMISSION_MS);
    return ok([]);
  }

  allocate(client, message, username, key, existing, ok, fail) {
    if (existing) {
      // The same request sent twice (the first answer was lost): answer again.
      if (existing.request.equals(message.id)) return ok(existing.answer);
      return fail(437, 'Allocation Mismatch', key);
    }
    const transport = message.attrs.get(ATTR.REQUESTED_TRANSPORT);
    if (!transport || transport.length !== 4) return fail(400, 'Bad Request', key);
    if (transport[0] !== 17) return fail(442, 'Unsupported Transport Protocol', key); // UDP only
    const family = message.attrs.get(ATTR.REQUESTED_ADDRESS_FAMILY);
    if (family && family[0] !== 0x01) return fail(440, 'Address Family not Supported', key);
    const mine = this.perUser.get(username) || 0;
    if (this.allocations.size >= MAX_ALLOCATIONS || mine >= MAX_ALLOCATIONS_PER_USER) return fail(486, 'Allocation Quota Reached', key);

    const asked = message.attrs.has(ATTR.LIFETIME) && message.attrs.get(ATTR.LIFETIME).length === 4 ? message.attrs.get(ATTR.LIFETIME).readUInt32BE(0) : DEFAULT_LIFETIME;
    const lifetime = Math.min(Math.max(asked, DEFAULT_LIFETIME), MAX_LIFETIME);
    const allocation = {
      client,
      username,
      request: Buffer.from(message.id),
      answer: null,
      expires: Date.now() + lifetime * 1000,
      permissions: new Map(), // peer address -> expiry
      channels: new Map(), // number -> { target, address, port, expires }
      channelOf: new Map(), // "address:port" -> number
      socket: dgram.createSocket({ type: 'udp4', recvBufferSize: SOCKET_BUFFER, sendBufferSize: SOCKET_BUFFER }),
    };
    // Counted from now, so a burst of requests cannot slip past the limits
    // while the sockets are still opening.
    this.allocations.set(client.key, allocation);
    this.perUser.set(username, mine + 1);

    allocation.socket.on('error', () => {
      if (!allocation.answer) fail(508, 'Insufficient Capacity', key);
      this.release(allocation);
    });
    allocation.socket.on('message', (data, peer) => {
      try {
        this.fromPeer(allocation, data, peer);
      } catch (err) {
        this.log(`could not pass on a packet: ${err.message}`);
      }
    });
    allocation.socket.bind(0, this.address, () => {
      if (this.allocations.get(client.key) !== allocation) return;
      allocation.answer = [
        attribute(ATTR.XOR_RELAYED_ADDRESS, xorAddress(this.address, allocation.socket.address().port)),
        attribute(ATTR.LIFETIME, uint32(lifetime)),
        attribute(ATTR.XOR_MAPPED_ADDRESS, xorAddress(client.address, client.port)),
      ];
      ok(allocation.answer);
      if (client.socket) client.socket.setTimeout(TCP_IDLE_MS);
    });
  }

  release(allocation) {
    if (this.allocations.get(allocation.client.key) !== allocation) return;
    this.allocations.delete(allocation.client.key);
    const left = (this.perUser.get(allocation.username) || 1) - 1;
    if (left > 0) this.perUser.set(allocation.username, left);
    else this.perUser.delete(allocation.username);
    try {
      allocation.socket.close();
    } catch {
      /* never opened */
    }
  }

  // ------------------------------------------------------- passing media
  sendIndication(client, message) {
    const allocation = this.allocations.get(client.key);
    const peer = readXorAddress(message.peers[0]);
    const data = message.attrs.get(ATTR.DATA);
    if (!allocation || !allocation.answer || !peer || !data) return;
    if (!((allocation.permissions.get(peer.address) || 0) > Date.now())) return;
    allocation.socket.send(data, peer.port, peer.address, () => {});
  }

  channelData(client, data) {
    const allocation = this.allocations.get(client.key);
    if (!allocation || !allocation.answer) return;
    const size = data.readUInt16BE(2);
    if (4 + size > data.length) return;
    const channel = allocation.channels.get(data.readUInt16BE(0));
    if (!channel || channel.expires < Date.now()) return;
    allocation.socket.send(data.subarray(4, 4 + size), channel.port, channel.address, () => {});
  }

  fromPeer(allocation, data, peer) {
    // Only peers this person's browser has named may send anything back.
    if (!((allocation.permissions.get(peer.address) || 0) > Date.now())) return;
    const number = allocation.channelOf.get(`${peer.address}:${peer.port}`);
    const channel = number === undefined ? null : allocation.channels.get(number);
    if (channel && channel.expires > Date.now()) {
      const padding = allocation.client.tcp ? (4 - (data.length % 4)) % 4 : 0;
      const out = Buffer.alloc(4 + data.length + padding);
      out.writeUInt16BE(number, 0);
      out.writeUInt16BE(data.length, 2);
      data.copy(out, 4);
      return allocation.client.send(out);
    }
    allocation.client.send(
      build(METHOD.DATA | CLASS.INDICATION, crypto.randomBytes(12), [attribute(ATTR.XOR_PEER_ADDRESS, xorAddress(peer.address, peer.port)), attribute(ATTR.DATA, data)]),
    );
  }

  sweep() {
    const now = Date.now();
    this.challenges.clear();
    for (const allocation of [...this.allocations.values()]) {
      if (allocation.expires < now) {
        this.release(allocation);
        continue;
      }
      for (const [address, expires] of allocation.permissions) if (expires < now) allocation.permissions.delete(address);
      for (const [number, channel] of allocation.channels) {
        if (channel.expires < now) {
          allocation.channels.delete(number);
          allocation.channelOf.delete(channel.target);
        }
      }
    }
  }

  stats() {
    return { allocations: this.allocations.size, tcp: this.tcp, tcpClients: this.tcpClients.size };
  }
}

module.exports = { Relay, parse, build, attribute, ATTR, METHOD, CLASS };
