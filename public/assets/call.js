'use strict';
// Shared by the client page and the provider page.
//
// Call      - the WebRTC connections. Every person connects directly to every
//             other person (a "mesh"); audio and video are encrypted between
//             browsers and never pass through the server.
// CallView  - draws the video tiles, the shared screen and the buttons.

const QUALITY = {
  low: { label: 'Low (480p)', width: 854, height: 480, frameRate: 24, bitrate: 800000 },
  medium: { label: 'Medium (720p)', width: 1280, height: 720, frameRate: 30, bitrate: 1800000 },
  high: { label: 'High (1080p)', width: 1920, height: 1080, frameRate: 30, bitrate: 3500000 },
};

const CHAT_TEXT_LIMIT = 4000;
const CHAT_FILE_LIMIT = 100 * 1024 * 1024;
const CHAT_CHUNK = 16 * 1024;

// "host" (same network), "srflx" (direct across the internet) or "relay".
function routeType(candidate) {
  if (candidate.type) return candidate.type;
  const match = / typ (\w+)/.exec(candidate.candidate || '');
  return match ? match[1] : 'unknown';
}

// Voice is sent at up to 64 kbps instead of the browser's usual 32 or so:
// clearer speech for very little extra bandwidth.
const AUDIO_BITRATE = 64000;

// Adds that rate to the other side's description of its Opus audio, which is
// how a browser is told how much it may send.
function fullerVoice(sdp) {
  const opus = /a=rtpmap:(\d+) opus\/48000/i.exec(sdp || '');
  if (!opus) return sdp;
  const line = new RegExp(`a=fmtp:${opus[1]} ([^\\r\\n]*)`);
  if (!line.test(sdp)) return sdp;
  return sdp.replace(line, (whole, params) => {
    const kept = params.split(';').filter((part) => part && !/^\s*maxaveragebitrate=/.test(part));
    return `a=fmtp:${opus[1]} ${[...kept, `maxaveragebitrate=${AUDIO_BITRATE}`].join(';')}`;
  });
}

// Microphone and camera pictures for the provider's buttons on a client's
// picture. A diagonal line is drawn across when it is off, so the state can
// be told by shape as well as by colour.
function controlIcon(what) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const shape = document.createElementNS(NS, 'path');
  shape.setAttribute(
    'd',
    what === 'mic'
      ? 'M12 14a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v5a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2z'
      : 'M17 10.5V7a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-3.5l4 4v-11l-4 4z',
  );
  const slash = document.createElementNS(NS, 'line');
  slash.setAttribute('class', 'slash');
  slash.setAttribute('x1', '4');
  slash.setAttribute('y1', '4');
  slash.setAttribute('x2', '20');
  slash.setAttribute('y2', '20');
  svg.append(shape, slash);
  return svg;
}

function setControl(button, on, label) {
  button.classList.toggle('on', on);
  button.classList.toggle('off', !on);
  button.setAttribute('aria-label', label);
  button.title = label;
}

// Turns the browser's camera names into ones a person can choose from.
// Phones report names like "camera2 1, facing front"; webcams often carry a
// hardware code such as "(046d:0825)" on the end.
function tidyCameraNames(labels) {
  const tidy = labels.map((label) => {
    const raw = String(label || '').trim();
    if (!raw) return 'Camera';
    const lens = /ultra[\s-]*wide/i.test(raw) ? ' (ultra wide)' : /tele/i.test(raw) ? ' (telephoto)' : /\bwide\b/i.test(raw) ? ' (wide)' : '';
    if (/front|user|selfie/i.test(raw)) return 'Front camera';
    if (/back|rear|environment/i.test(raw)) return `Back camera${lens}`;
    return raw.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '').trim() || 'Camera';
  });
  // Number any that ended up with the same name: "Back camera", "Back camera 2".
  const seen = new Map();
  return tidy.map((name) => {
    const count = (seen.get(name) || 0) + 1;
    seen.set(name, count);
    return count === 1 ? name : `${name} ${count}`;
  });
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// A file name chosen by the other person: keep it a plain name.
function cleanFileName(name) {
  const clean = String(name || '').replace(/[^\p{L}\p{N} ._()-]/gu, '_').trim().slice(0, 120);
  return clean || 'file';
}

class Call {
  constructor({ send, onChange }) {
    this.send = send; // (message) => void, sends over the websocket
    this.onChange = onChange || (() => {});
    // Session settings chosen by the provider (see Settings on their page).
    this.settings = { videoCodec: 'vp9', noiseSuppression: true, echoCancellation: true };
    this.locks = { audio: false, video: false }; // set by the provider during a session
    this.onChat = () => {}; // set by CallView; called when the chat changes
    this.messages = []; // chat lives only in this page's memory
    this.peers = new Map();
    this.local = null; // camera + microphone stream
    this.screenTrack = null;
    this.iceServers = [];
    this.state = { audio: false, video: false, screen: false };
    this.quality = 'medium';
    try {
      const saved = localStorage.getItem('videoQuality2');
      if (QUALITY[saved]) this.quality = saved;
    } catch {
      /* storage unavailable: use the default */
    }
  }

  // Picture quality of the camera video this person sends to everyone else.
  // Lower settings use less internet bandwidth and suit slow connections.
  async setQuality(level) {
    if (!QUALITY[level]) return;
    this.quality = level;
    try {
      localStorage.setItem('videoQuality2', level);
    } catch {
      /* not remembered for next time, still applied now */
    }
    const preset = QUALITY[level];
    const wanted = { width: { ideal: preset.width }, height: { ideal: preset.height }, frameRate: { ideal: preset.frameRate } };
    let track = this.track('video');
    if (track) {
      try {
        await track.applyConstraints(wanted);
      } catch {
        /* the camera cannot do this size; it keeps the closest it has */
      }
      // Some cameras and browsers ignore a size change while the camera is
      // running. If the picture is still smaller than asked for, reopen the
      // camera at the new size and swap it in.
      if ((track.getSettings().height || 0) < preset.height) track = await this.reopenCamera(track, wanted);
    }
    for (const peer of this.peers.values()) this.applyBitrate(peer);
    this.onChange();
  }

  // ------------------------------------------------------- switching camera
  // How many cameras this device has (a phone's front and back, or two
  // webcams). The switch button only appears when there is more than one.
  async cameraCount() {
    try {
      return (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === 'videoinput').length;
    } catch {
      return 0;
    }
  }

  // True when the camera in use faces away from the person (a phone's back
  // camera), so their own picture should not be shown mirrored.
  rearCamera() {
    const track = this.track('video');
    if (!track) return false;
    return track.getSettings().facingMode === 'environment' || /back|rear|environment/i.test(track.label);
  }

  // The cameras on this device, with readable names, for the camera list.
  async cameraList() {
    let devices = [];
    try {
      devices = (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === 'videoinput' && device.deviceId);
    } catch {
      return [];
    }
    const track = this.track('video');
    const currentId = track ? track.getSettings().deviceId : null;
    const names = tidyCameraNames(devices.map((device) => device.label));
    return devices.map((device, index) => ({ deviceId: device.deviceId, label: names[index], current: device.deviceId === currentId }));
  }

  // Switches to the chosen camera. Phones cannot run two cameras at once, so
  // the current one is closed first; if the chosen one cannot be opened, the
  // one that was in use is reopened.
  switchCamera(deviceId) {
    this.cameraWork = (this.cameraWork || Promise.resolve()).then(() => this.openCamera(deviceId)).catch(() => {});
    return this.cameraWork;
  }

  async openCamera(deviceId) {
    const old = this.track('video');
    if (!old || !deviceId) return;
    const before = old.getSettings();
    if (before.deviceId === deviceId) return;
    const preset = QUALITY[this.quality];
    const size = { width: { ideal: preset.width }, height: { ideal: preset.height }, frameRate: { ideal: preset.frameRate } };
    const enabled = old.enabled; // a stopped camera stays stopped
    const requests = [
      { ...size, deviceId: { exact: deviceId } },
      // Last resort: the camera that was in use.
      before.deviceId ? { ...size, deviceId: { exact: before.deviceId } } : { ...size, facingMode: 'user' },
    ];

    old.stop();
    this.local.removeTrack(old);
    let fresh = null;
    for (const video of requests) {
      try {
        fresh = (await navigator.mediaDevices.getUserMedia({ video })).getVideoTracks()[0];
        break;
      } catch {
        /* try the next request */
      }
    }
    if (!fresh) {
      this.state.video = false;
      return this.announce();
    }
    fresh.enabled = enabled;
    this.local.addTrack(fresh);
    for (const peer of this.peers.values()) {
      if (!peer.senders) continue;
      peer.senders.video.replaceTrack(fresh).catch(() => {});
      this.applyBitrate(peer);
    }
    this.onChange();
  }

  async reopenCamera(old, wanted) {
    const before = old.getSettings();
    let stream;
    try {
      const device = before.deviceId ? { deviceId: { exact: before.deviceId } } : { facingMode: 'user' };
      stream = await navigator.mediaDevices.getUserMedia({ video: { ...wanted, ...device } });
    } catch {
      return old;
    }
    const fresh = stream.getVideoTracks()[0];
    if ((fresh.getSettings().height || 0) <= (before.height || 0)) {
      fresh.stop(); // the camera really has nothing bigger
      return old;
    }
    fresh.enabled = old.enabled;
    this.local.removeTrack(old);
    this.local.addTrack(fresh);
    for (const peer of this.peers.values()) if (peer.senders) peer.senders.video.replaceTrack(fresh).catch(() => {});
    old.stop();
    return fresh;
  }

  // Tells the connection how much to send. This works even when the camera
  // itself would not change size: the picture is shrunk before sending.
  applyBitrate(peer) {
    if (!peer.senders) return;
    const preset = QUALITY[this.quality];
    const sender = peer.senders.video;
    const parameters = sender.getParameters();
    if (!parameters.encodings || !parameters.encodings.length) return;
    const track = this.track('video');
    const height = (track && track.getSettings().height) || preset.height;
    parameters.encodings[0].maxBitrate = preset.bitrate;
    parameters.encodings[0].maxFramerate = preset.frameRate;
    parameters.encodings[0].scaleResolutionDownBy = Math.max(1, height / preset.height);
    sender.setParameters(parameters).catch(() => {});

    // Voice: allow the fuller-sounding rate.
    const voice = peer.senders.audio.getParameters();
    if (voice.encodings && voice.encodings.length) {
      voice.encodings[0].maxBitrate = AUDIO_BITRATE;
      peer.senders.audio.setParameters(voice).catch(() => {});
    }
  }

  // A setting the provider changed during the session.
  applySetting(key, value) {
    this.settings[key] = value;
    if (key === 'videoCodec') this.setVideoCodec(value);
    else this.applyAudioProcessing();
  }

  // Switches the microphone's noise suppression and echo cancellation to
  // match the session settings. Browsers often cannot change these on a live
  // microphone, so if a plain change does not take, the microphone is
  // reopened with the new setting and swapped into every connection.
  applyAudioProcessing() {
    this.audioWork = (this.audioWork || Promise.resolve()).then(() => this.matchAudioProcessing()).catch(() => {});
    return this.audioWork;
  }

  async matchAudioProcessing() {
    const track = this.track('audio');
    if (!track) return;
    const want = { echoCancellation: this.settings.echoCancellation, noiseSuppression: this.settings.noiseSuppression, autoGainControl: true };
    const matches = (candidate) => {
      const now = candidate.getSettings();
      const echoOn = now.echoCancellation !== false && now.echoCancellation !== 'none';
      return (now.echoCancellation === undefined || echoOn === want.echoCancellation) && (now.noiseSuppression === undefined || now.noiseSuppression === want.noiseSuppression);
    };
    if (matches(track)) return;
    try {
      await track.applyConstraints(want);
    } catch {
      /* fall through to reopening the microphone */
    }
    if (matches(track)) return;
    // The browser shares one microphone feed between everything that has it
    // open, so the old feed has to be closed before a new one can use
    // different processing. That leaves a fraction of a second of silence.
    const deviceId = track.getSettings().deviceId;
    const enabled = track.enabled; // stay muted if muted
    track.stop();
    this.local.removeTrack(track);
    const attempts = [{ ...want, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) }, want, true];
    let fresh = null;
    for (const audio of attempts) {
      try {
        fresh = (await navigator.mediaDevices.getUserMedia({ audio })).getAudioTracks()[0];
        break;
      } catch {
        /* try the next, less specific request */
      }
    }
    if (!fresh) {
      // The microphone could not be reopened at all: show it as off.
      this.state.audio = false;
      return this.announce();
    }
    fresh.enabled = enabled;
    this.local.addTrack(fresh);
    for (const peer of this.peers.values()) if (peer.senders) peer.senders.audio.replaceTrack(fresh).catch(() => {});
    this.onChange();
  }

  setIce(ice) {
    ice = ice || {};
    // On the server computer itself the page is opened as "localhost", which
    // other devices cannot use; talk to the helper on the network address.
    const local = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    // Elsewhere, use the page's own name and also the server's numeric
    // address, so the helper is still found when a VPN or DNS filter on this
    // device stops the browser's video engine looking the name up.
    const hosts = local && ice.lanHost ? [ice.lanHost] : [...new Set([location.hostname, ice.publicHost].filter(Boolean))];
    const servers = [];
    if (ice.stunPort) servers.push({ urls: hosts.map((host) => `stun:${host}:${ice.stunPort}`) });
    if (ice.relay) {
      // UDP is tried first; TCP is the fallback for networks that block UDP.
      const transports = ice.relay.tcp ? ['udp', 'tcp'] : ['udp'];
      const urls = transports.flatMap((transport) => hosts.map((host) => `turn:${host}:${ice.relay.port}?transport=${transport}`));
      servers.push({ urls, username: ice.relay.username, credential: ice.relay.credential });
    }
    if (ice.turn) servers.push(ice.turn);
    this.iceServers = servers;
    this.relayOnly = !!ice.relayOnly;
    if (ice.settings) {
      Object.assign(this.settings, ice.settings);
      this.videoCodec = this.settings.videoCodec;
      this.applyAudioProcessing();
    }
    this.hasRelay = !!(ice.relay || ice.turn);
  }

  // Asks for the camera and microphone. Falls back to microphone only, and
  // finally to listen-only, so a missing camera never blocks a visit.
  async startMedia() {
    if (this.local) return this.local;
    const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    const preset = QUALITY[this.quality];
    const video = { width: { ideal: preset.width }, height: { ideal: preset.height }, frameRate: { ideal: preset.frameRate }, facingMode: 'user' };
    try {
      this.local = await navigator.mediaDevices.getUserMedia({ audio, video });
    } catch {
      try {
        this.local = await navigator.mediaDevices.getUserMedia({ audio });
      } catch {
        this.local = new MediaStream();
      }
    }
    this.state.audio = this.local.getAudioTracks().length > 0;
    this.state.video = this.local.getVideoTracks().length > 0;
    return this.local;
  }

  track(kind) {
    if (!this.local) return null;
    return (kind === 'audio' ? this.local.getAudioTracks() : this.local.getVideoTracks())[0] || null;
  }

  announce() {
    this.send({ t: 'state', ...this.state });
    this.onChange();
  }

  setMic(on) {
    const track = this.track('audio');
    if (!track) return;
    if (on && this.locks.audio) return; // muted by the provider
    track.enabled = on;
    this.state.audio = on;
    this.announce();
  }

  setCamera(on) {
    const track = this.track('video');
    if (!track) return;
    if (on && this.locks.video) return; // turned off by the provider
    track.enabled = on;
    this.state.video = on;
    this.announce();
  }

  // The provider muted this person or turned their camera off (or lifted
  // that). While a block is in place the matching button does nothing.
  applyLocks(locks) {
    this.locks = { audio: !!locks.audio, video: !!locks.video };
    if (this.locks.audio && this.state.audio) this.setMic(false);
    if (this.locks.video) {
      if (this.state.video) this.setCamera(false);
      this.stopScreen();
    }
    this.onChange();
  }

  setPeerLocks(id, locks) {
    const peer = this.peers.get(id);
    if (!peer) return;
    peer.locks = { audio: !!locks.audio, video: !!locks.video };
    this.onChange();
  }

  async startScreen() {
    if (this.screenTrack) return;
    if (this.locks.video) return;
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15 } }, audio: false });
    } catch {
      return; // the person closed the browser's picker
    }
    this.screenTrack = stream.getVideoTracks()[0];
    this.screenTrack.contentHint = 'detail';
    this.screenTrack.addEventListener('ended', () => this.stopScreen());
    for (const peer of this.peers.values()) peer.senders.screen.replaceTrack(this.screenTrack).catch(() => {});
    this.state.screen = true;
    this.announce();
  }

  stopScreen() {
    if (!this.screenTrack) return;
    this.screenTrack.stop();
    this.screenTrack = null;
    for (const peer of this.peers.values()) peer.senders.screen.replaceTrack(null).catch(() => {});
    this.state.screen = false;
    this.announce();
  }

  // Each connection carries three fixed lanes: microphone, camera, screen.
  // The screen lane stays empty until someone shares, so starting a screen
  // share never has to renegotiate the connection.
  addPeer(info, initiator) {
    this.removePeer(info.id);
    const pc = new RTCPeerConnection({ iceServers: this.iceServers, iceTransportPolicy: this.relayOnly ? 'relay' : 'all' });
    const peer = {
      id: info.id,
      name: info.name,
      role: info.role,
      state: info.state || { audio: true, video: true, screen: false },
      locks: info.locks || { audio: false, video: false },
      pc,
      initiator,
      pendingIce: [],
      senders: null,
      media: new MediaStream(),
      screen: new MediaStream(),
      connected: false,
      lostAt: Date.now(),
      iceErrors: [], // problems the browser reported reaching the helper
      myRoutes: new Set(), // kinds of network route this device offered
      theirRoutes: new Set(), // kinds the other device offered
    };
    this.peers.set(peer.id, peer);

    pc.addEventListener('icecandidate', (event) => {
      if (!event.candidate) return;
      peer.myRoutes.add(routeType(event.candidate));
      this.send({ t: 'signal', to: peer.id, data: { ice: event.candidate } });
    });
    pc.addEventListener('icecandidateerror', (event) => {
      if (peer.iceErrors.length < 6) peer.iceErrors.push(`${event.errorCode} ${event.errorText || ''} (${event.url || ''})`.trim());
    });
    pc.addEventListener('connectionstatechange', () => {
      peer.connected = pc.connectionState === 'connected';
      // When this person stopped being reachable (null while connected).
      if (peer.connected) peer.lostAt = null;
      else if (!peer.lostAt) peer.lostAt = Date.now();
      if (peer.connected) this.applyBitrate(peer);
      if (pc.connectionState === 'failed') {
        if (initiator) pc.restartIce();
        else this.send({ t: 'signal', to: peer.id, data: { restart: true } });
      }
      this.onChange();
    });

    if (initiator) {
      const lanes = [
        pc.addTransceiver(this.track('audio') || 'audio', { direction: 'sendrecv' }),
        pc.addTransceiver(this.track('video') || 'video', { direction: 'sendrecv' }),
        pc.addTransceiver(this.screenTrack || 'video', { direction: 'sendrecv' }),
      ];
      this.adoptLanes(peer, lanes);
      this.preferCodec(peer);
      this.adoptChannel(peer, pc.createDataChannel('chat'));
      pc.addEventListener('negotiationneeded', () => this.offer(peer));
    } else {
      pc.addEventListener('datachannel', (event) => this.adoptChannel(peer, event.channel));
    }
    this.onChange();
    return peer;
  }

  // ------------------------------------------------------------------ chat
  // Messages and files travel over the same encrypted browser-to-browser
  // connection as the video. They never pass through the server and are not
  // saved anywhere; they disappear when the page is closed.
  adoptChannel(peer, channel) {
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = 256 * 1024;
    peer.channel = channel;
    peer.sendQueue = Promise.resolve();
    channel.addEventListener('message', (event) => this.receive(peer, event.data));
    channel.addEventListener('open', () => this.onChat());
    channel.addEventListener('close', () => {
      this.failIncoming(peer);
      this.onChat();
    });
  }

  openPeers() {
    return [...this.peers.values()].filter((peer) => peer.channel && peer.channel.readyState === 'open');
  }

  addMessage(message) {
    message.id = message.id || `m${Date.now()}${Math.random().toString(36).slice(2, 8)}`;
    message.time = Date.now();
    this.messages.push(message);
    while (this.messages.length > 300) this.dropMessage(this.messages.shift());
    this.onChat(message);
    return message;
  }

  dropMessage(message) {
    if (message.url) URL.revokeObjectURL(message.url);
  }

  clearChat() {
    for (const message of this.messages) this.dropMessage(message);
    this.messages = [];
    this.onChat();
  }

  sendText(text) {
    const clean = String(text).trim().slice(0, CHAT_TEXT_LIMIT);
    const peers = this.openPeers();
    if (!clean || !peers.length) return false;
    for (const peer of peers) peer.channel.send(JSON.stringify({ type: 'text', text: clean }));
    this.addMessage({ kind: 'text', mine: true, text: clean });
    return true;
  }

  sendFile(file) {
    const peers = this.openPeers();
    if (!peers.length) return 'Nobody else is connected yet.';
    if (file.size > CHAT_FILE_LIMIT) return `That file is too large. The limit is ${formatSize(CHAT_FILE_LIMIT)}.`;
    if (file.size === 0) return 'That file is empty.';
    const message = this.addMessage({ kind: 'file', mine: true, name: file.name, size: file.size, progress: 0, status: 'sending' });
    let remaining = peers.length;
    let failed = false;
    for (const peer of peers) {
      // One file at a time per person, in the order they were chosen.
      peer.sendQueue = peer.sendQueue
        .then(() => this.pushFile(peer, file, message))
        .catch(() => (failed = true))
        .then(() => {
          if (--remaining > 0) return;
          message.status = failed ? 'failed' : 'sent';
          this.onChat(message);
        });
    }
    return '';
  }

  async pushFile(peer, file, message) {
    const channel = peer.channel;
    channel.send(JSON.stringify({ type: 'file-start', name: file.name, size: file.size }));
    for (let offset = 0; offset < file.size; offset += CHAT_CHUNK) {
      if (channel.readyState !== 'open') throw new Error('connection closed');
      if (channel.bufferedAmount > 1024 * 1024) {
        await new Promise((resolve) => channel.addEventListener('bufferedamountlow', resolve, { once: true }));
      }
      channel.send(await file.slice(offset, offset + CHAT_CHUNK).arrayBuffer());
      const progress = Math.min(1, (offset + CHAT_CHUNK) / file.size);
      if (progress - message.progress >= 0.02 || progress === 1) {
        message.progress = progress;
        this.onChat(message);
      }
    }
    channel.send(JSON.stringify({ type: 'file-end' }));
  }

  receive(peer, data) {
    if (typeof data !== 'string') {
      // A piece of the file this person is currently sending.
      const incoming = peer.incoming;
      if (!incoming) return;
      incoming.parts.push(data);
      incoming.received += data.byteLength;
      if (incoming.received > incoming.message.size) return this.failIncoming(peer);
      const progress = incoming.received / incoming.message.size;
      if (progress - incoming.message.progress >= 0.02 || progress === 1) {
        incoming.message.progress = progress;
        this.onChat(incoming.message);
      }
      return;
    }
    let note;
    try {
      note = JSON.parse(data);
    } catch {
      return;
    }
    if (note.type === 'text' && typeof note.text === 'string') {
      this.addMessage({ kind: 'text', from: peer.name, text: note.text.slice(0, CHAT_TEXT_LIMIT) });
    } else if (note.type === 'file-start') {
      this.failIncoming(peer);
      const size = Number(note.size);
      if (!Number.isFinite(size) || size <= 0 || size > CHAT_FILE_LIMIT) return;
      const message = this.addMessage({ kind: 'file', from: peer.name, name: cleanFileName(note.name), size, progress: 0, status: 'receiving' });
      peer.incoming = { message, parts: [], received: 0 };
    } else if (note.type === 'file-end' && peer.incoming) {
      const { message, parts, received } = peer.incoming;
      peer.incoming = null;
      if (received !== message.size) {
        message.status = 'failed';
      } else {
        // Always offered as a download, never opened inside this page.
        message.url = URL.createObjectURL(new Blob(parts, { type: 'application/octet-stream' }));
        message.status = 'received';
      }
      this.onChat(message);
    }
  }

  failIncoming(peer) {
    if (!peer.incoming) return;
    peer.incoming.message.status = 'failed';
    this.onChat(peer.incoming.message);
    peer.incoming = null;
  }

  // ----------------------------------------------------------- video codec
  // Asks the browser to prefer one video codec for the camera and the shared
  // screen. Every other codec stays on the list behind it, so a device that
  // cannot do the preferred one still connects with one both sides share.
  preferCodec(peer) {
    if (!peer.lanes || !window.RTCRtpReceiver || !RTCRtpReceiver.getCapabilities) return;
    const wanted = `video/${this.videoCodec || 'auto'}`;
    const all = RTCRtpReceiver.getCapabilities('video').codecs;
    const first = all.filter((codec) => codec.mimeType.toLowerCase() === wanted);
    const order = first.length ? [...first, ...all.filter((codec) => !first.includes(codec))] : [];
    for (const lane of [peer.lanes[1], peer.lanes[2]]) {
      try {
        lane.setCodecPreferences(order); // an empty list means "browser default"
      } catch {
        /* this browser cannot reorder codecs: it keeps its own default */
      }
    }
  }

  // The provider changed the codec during a session: apply it to everyone
  // and renegotiate the connections this side started.
  setVideoCodec(codec) {
    this.videoCodec = codec;
    for (const peer of this.peers.values()) {
      this.preferCodec(peer);
      if (peer.initiator) this.offer(peer);
    }
  }

  // Which codec is really being sent to each person, read from the browser.
  async codecsInUse() {
    const result = [];
    for (const peer of this.peers.values()) {
      let codec = '';
      try {
        const stats = await peer.senders.video.getStats();
        stats.forEach((entry) => {
          if (entry.type === 'outbound-rtp' && entry.codecId && stats.get(entry.codecId)) {
            codec = stats.get(entry.codecId).mimeType.replace(/^video\//i, '');
          }
        });
      } catch {
        /* not connected yet */
      }
      result.push({ name: peer.name, codec });
    }
    return result;
  }

  adoptLanes(peer, lanes) {
    peer.lanes = lanes;
    peer.senders = { audio: lanes[0].sender, video: lanes[1].sender, screen: lanes[2].sender };
    peer.media.addTrack(lanes[0].receiver.track);
    peer.media.addTrack(lanes[1].receiver.track);
    peer.screen.addTrack(lanes[2].receiver.track);
  }

  async offer(peer) {
    if (peer.offering || peer.pc.signalingState !== 'stable') return;
    peer.offering = true;
    try {
      await peer.pc.setLocalDescription();
      this.send({ t: 'signal', to: peer.id, data: { sdp: peer.pc.localDescription } });
    } catch (err) {
      console.error('Could not start connection', err);
    } finally {
      peer.offering = false;
    }
  }

  async handleSignal(from, data) {
    const peer = this.peers.get(from);
    if (!peer) return;
    const pc = peer.pc;
    try {
      if (data.sdp) {
        if (data.sdp.type === 'offer' && peer.initiator) return;
        if (data.sdp.type === 'answer' && !peer.initiator) return;
        await pc.setRemoteDescription({ type: data.sdp.type, sdp: fullerVoice(data.sdp.sdp) });
        if (data.sdp.type === 'offer') {
          if (!peer.senders) {
            const lanes = pc.getTransceivers();
            if (lanes.length !== 3) throw new Error('unexpected connection layout');
            const tracks = [this.track('audio'), this.track('video'), this.screenTrack];
            for (let i = 0; i < 3; i++) {
              lanes[i].direction = 'sendrecv';
              if (tracks[i]) await lanes[i].sender.replaceTrack(tracks[i]);
            }
            this.adoptLanes(peer, lanes);
          }
          this.preferCodec(peer);
          await pc.setLocalDescription();
          this.send({ t: 'signal', to: peer.id, data: { sdp: pc.localDescription } });
        }
        for (const candidate of peer.pendingIce.splice(0)) await pc.addIceCandidate(candidate);
        this.onChange();
      } else if (data.ice) {
        peer.theirRoutes.add(routeType(data.ice));
        if (pc.remoteDescription) await pc.addIceCandidate(data.ice);
        else peer.pendingIce.push(data.ice);
      } else if (data.restart && peer.initiator) {
        pc.restartIce();
      }
    } catch (err) {
      console.error('Connection problem', err);
    }
  }

  // A technical snapshot of every connection, for troubleshooting. It names
  // people only as "provider" or "client", never by name.
  async connectionReport() {
    const lines = [
      `time ${new Date().toISOString()}`,
      `page ${location.protocol}//${location.host}`,
      `helpers ${JSON.stringify(this.iceServers.map((server) => server.urls))}`,
      `relayOnly ${!!this.relayOnly}  codec ${this.settings.videoCodec}`,
    ];
    if (!this.peers.size) lines.push('nobody else is in the session');
    for (const peer of this.peers.values()) {
      const pc = peer.pc;
      lines.push('');
      lines.push(`--- ${peer.role}, ${peer.initiator ? 'I called them' : 'they called me'}`);
      lines.push(`state: connection=${pc.connectionState} ice=${pc.iceConnectionState} gathering=${pc.iceGatheringState} signaling=${pc.signalingState}`);
      lines.push(`routes offered: mine=[${[...peer.myRoutes]}] theirs=[${[...peer.theirRoutes]}]`);
      for (const error of peer.iceErrors) lines.push(`helper error: ${error}`);
      try {
        const stats = await pc.getStats();
        const show = (c) => (c ? `${c.candidateType}/${c.protocol}${c.relayProtocol ? '(' + c.relayProtocol + ')' : ''} ${c.address || c.ip || '?'}:${c.port}` : '?');
        stats.forEach((entry) => {
          if (entry.type === 'transport') lines.push(`transport: dtls=${entry.dtlsState} ice=${entry.iceState || '?'}`);
        });
        stats.forEach((entry) => {
          if (entry.type === 'local-candidate') lines.push(`mine:   ${show(entry)}`);
        });
        stats.forEach((entry) => {
          if (entry.type === 'remote-candidate') lines.push(`theirs: ${show(entry)}`);
        });
        const pairs = [];
        stats.forEach((entry) => {
          if (entry.type === 'candidate-pair') pairs.push(entry);
        });
        for (const pair of pairs.slice(0, 40)) {
          lines.push(
            `pair ${pair.state}${pair.nominated ? ' NOMINATED' : ''}: ${show(stats.get(pair.localCandidateId))} -> ${show(stats.get(pair.remoteCandidateId))}` +
              ` sent=${pair.requestsSent || 0} answered=${pair.responsesReceived || 0}`,
          );
        }
      } catch (err) {
        lines.push(`could not read details: ${err.message}`);
      }
    }
    return lines.join('\n');
  }

  // Plain-language reason a person is still not connected, worked out from
  // which kinds of route each device managed to offer. Empty when connected
  // or when it is too early to tell.
  diagnose(peer) {
    if (peer.connected || !peer.lostAt || Date.now() - peer.lostAt < 12000) return '';
    if (!this.hasRelay) return 'No relay is running on the server, so some networks cannot connect.';
    const mine = peer.myRoutes.has('relay');
    const theirs = peer.theirRoutes.has('relay');
    const fix = 'On the server, UDP port 3478 must be forwarded on the router and allowed in Windows Firewall.';
    // The browser itself says when it could not even look the server up.
    if (!mine && peer.iceErrors.some((error) => /lookup/i.test(error))) {
      return `This device could not look up the server's address for video. A VPN or DNS filter on this device is the usual cause; try with it off.`;
    }
    if (!mine && !theirs) return `Neither device could reach the server's relay. ${fix}`;
    if (!theirs) return `${peer.name}'s device could not reach the server's relay. ${fix}`;
    if (!mine) return `This device could not reach the server's relay. ${fix}`;
    return 'Both devices reached the relay but still could not connect. Ask them to reload the page and rejoin.';
  }

  setPeerState(id, state) {
    const peer = this.peers.get(id);
    if (!peer) return;
    peer.state = state;
    this.onChange();
  }

  removePeer(id) {
    const peer = this.peers.get(id);
    if (!peer) return;
    this.failIncoming(peer);
    peer.pc.close();
    this.peers.delete(id);
    this.onChange();
    this.onChat();
  }

  // Hangs up on everyone but keeps the camera running (used between visits).
  hangUpAll() {
    for (const id of [...this.peers.keys()]) this.removePeer(id);
  }

  // Hangs up and switches the camera, microphone and screen share off.
  close() {
    this.hangUpAll();
    if (this.screenTrack) this.screenTrack.stop();
    this.screenTrack = null;
    if (this.local) for (const track of this.local.getTracks()) track.stop();
    this.local = null;
    this.state = { audio: false, video: false, screen: false };
    this.locks = { audio: false, video: false };
    this.clearChat();
  }
}

const SELF_VIEWS = {
  pip: 'My picture: small corner',
  tile: 'My picture: full size',
  off: 'My picture: hidden',
};

const PIP_MARGIN = 8; // gap kept between the small picture and the edges

class CallView {
  // root must contain the markup from call section of the page:
  // [data-stage], [data-stage-video], [data-stage-label], [data-tiles],
  // [data-mic], [data-camera], [data-share], [data-sound], [data-selfview],
  // [data-quality]
  // `controls`, given on the provider's page only, adds a microphone and a
  // camera button to each client's picture: { force(id, what), ask(id, what) }.
  constructor(root, call, { selfName, controls }) {
    this.controls = controls || null;
    this.notes = new Map(); // short-lived messages shown on a person's picture
    this.root = root;
    this.call = call;
    this.selfName = selfName;
    this.tiles = new Map();
    this.pinned = null; // 'self' or a person's id: whose face is shown large
    // How your own picture is shown on your own screen (others see you
    // either way): 'pip' = small picture in the corner (the default),
    // 'tile' = a full tile beside everyone else, 'off' = not shown.
    this.selfView = 'pip';
    try {
      const saved = localStorage.getItem('selfViewMode');
      if (SELF_VIEWS[saved]) this.selfView = saved;
    } catch {
      /* storage unavailable: keep the default */
    }
    this.emptyNote = document.createElement('p');
    this.emptyNote.className = 'tiles-note';
    this.emptyNote.textContent = 'Nobody else is in the session yet.';
    root.querySelector('[data-tiles]').append(this.emptyNote);
    this.q = (name) => root.querySelector(`[data-${name}]`);

    this.q('mic').addEventListener('click', () => call.setMic(!call.state.audio));
    this.q('camera').addEventListener('click', () => call.setCamera(!call.state.video));
    // "Switch camera" only shows on devices with more than one camera. It
    // opens a list of the cameras to pick from.
    attachCameraMenu({ button: this.q('flip'), container: root, call });
    const share = this.q('share');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) share.hidden = true;
    share.addEventListener('click', () => (call.state.screen ? call.stopScreen() : call.startScreen()));
    const selfview = this.q('selfview');
    for (const [value, label] of Object.entries(SELF_VIEWS)) selfview.add(new Option(label, value));
    selfview.value = this.selfView;
    selfview.addEventListener('change', () => {
      this.selfView = selfview.value;
      try {
        localStorage.setItem('selfViewMode', this.selfView);
      } catch {
        /* not remembered for next time */
      }
      this.render();
    });
    const quality = this.q('quality');
    for (const [value, preset] of Object.entries(QUALITY)) quality.add(new Option(`Quality: ${preset.label}`, value));
    quality.value = call.quality;
    quality.addEventListener('change', () => call.setQuality(quality.value));
    this.q('stage').addEventListener('click', () => {
      this.pinned = null;
      this.render();
    });
    this.setupChat();
    // On phones the buttons are tucked behind a "Menu" button so the video
    // can fill the screen.
    this.q('menu-toggle').addEventListener('click', () => this.openMenu(!this.root.classList.contains('menu-open')));
    this.q('sound').addEventListener('click', () => {
      this.q('sound').hidden = true;
      for (const video of root.querySelectorAll('video')) video.play().catch(() => {});
    });
  }

  makeTile(id, name, isSelf, role) {
    const tile = document.createElement('div');
    tile.className = 'tile' + (isSelf ? ' tile-self' : '');
    const video = document.createElement('video');
    video.autoplay = true;
    video.playsInline = true;
    video.muted = isSelf;
    video.addEventListener('resize', () => this.render()); // keeps the "720p" readout current
    const avatar = document.createElement('div');
    avatar.className = 'avatar';
    avatar.textContent = (name.trim()[0] || '?').toUpperCase();
    const label = document.createElement('div');
    label.className = 'tile-label';
    const status = document.createElement('div');
    status.className = 'tile-status';
    tile.append(video, avatar, label, status);
    let buttons = null;
    if (this.controls && !isSelf && role === 'client') {
      // Small round buttons: green while on, red while off. Pressing a green
      // one turns that off for the person; pressing a red one asks them to
      // turn it back on, which only they can do.
      const bar = document.createElement('div');
      bar.className = 'tile-controls';
      buttons = {};
      for (const what of ['mic', 'camera']) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'tile-control';
        button.append(controlIcon(what));
        for (const type of ['click', 'keydown', 'pointerdown']) button.addEventListener(type, (event) => event.stopPropagation());
        button.addEventListener('click', () => {
          const peer = this.call.peers.get(id);
          if (!peer) return;
          const on = what === 'mic' ? peer.state.audio && !peer.locks.audio : peer.state.video && !peer.locks.video;
          const thing = what === 'mic' ? 'unmute' : 'start their camera';
          if (on) this.controls.force(id, what);
          else {
            this.controls.ask(id, what);
            this.note(id, `Asked to ${thing}`);
          }
        });
        buttons[what] = button;
        bar.append(button);
      }
      tile.append(bar);
      tile.classList.add('has-controls');
    }
    // Click (or Enter) on a person to show them large; again to go back.
    tile.tabIndex = 0;
    tile.setAttribute('role', 'button');
    const toggle = () => {
      this.pinned = this.pinned === id ? null : id;
      this.render();
    };
    tile.addEventListener('click', (event) => {
      // The click that ends a drag of the small picture is not a click.
      if (isSelf && this.pipDragged) return void (this.pipDragged = false);
      toggle(event);
    });
    if (isSelf) this.makeDraggable(tile);
    tile.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      toggle();
    });
    this.q('tiles').append(tile);
    const entry = { tile, video, avatar, label, status, buttons };
    this.tiles.set(id, entry);
    return entry;
  }

  // " · 720p": the size of the picture actually arriving.
  sizeOf(video, videoOn) {
    return videoOn && video.videoHeight ? ` · ${Math.min(video.videoWidth, video.videoHeight)}p` : '';
  }

  play(video) {
    const attempt = video.play();
    if (attempt) attempt.catch((err) => {
      // The browser blocked sound until the person clicks something.
      if (err.name === 'NotAllowedError' && !video.muted) {
        this.q('sound').hidden = false;
        this.openMenu(true); // make sure the button is seen on a phone
      }
    });
  }

  // ----------------------------------------- dragging the small self picture
  // The position is kept as a fraction of the free space, so it stays put in
  // proportion when the window is resized or the phone is turned.
  makeDraggable(tile) {
    this.pipPos = null; // { x, y } from 0 to 1, or null for the default corner
    try {
      const saved = JSON.parse(localStorage.getItem('selfViewPosition'));
      if (saved && saved.x >= 0 && saved.x <= 1 && saved.y >= 0 && saved.y <= 1) this.pipPos = { x: saved.x, y: saved.y };
    } catch {
      /* no saved position */
    }
    let start = null;
    tile.addEventListener('pointerdown', (event) => {
      if (this.selfView !== 'pip' || event.button > 0) return;
      const box = tile.getBoundingClientRect();
      start = { x: event.clientX, y: event.clientY, left: box.left, top: box.top, moved: false };
    });
    tile.addEventListener('pointermove', (event) => {
      if (!start) return;
      const dx = event.clientX - start.x;
      const dy = event.clientY - start.y;
      if (!start.moved && Math.hypot(dx, dy) < 6) return; // a tap, not a drag
      if (!start.moved) {
        start.moved = true;
        tile.setPointerCapture(event.pointerId);
        tile.classList.add('dragging');
      }
      const area = this.root.getBoundingClientRect();
      const freeX = Math.max(1, area.width - tile.offsetWidth - PIP_MARGIN * 2);
      const freeY = Math.max(1, area.height - tile.offsetHeight - PIP_MARGIN * 2);
      this.pipPos = {
        x: Math.min(1, Math.max(0, (start.left + dx - area.left - PIP_MARGIN) / freeX)),
        y: Math.min(1, Math.max(0, (start.top + dy - area.top - PIP_MARGIN) / freeY)),
      };
      this.placePip(tile);
    });
    const end = () => {
      if (!start) return;
      if (start.moved) {
        this.pipDragged = true;
        setTimeout(() => (this.pipDragged = false), 0); // in case no click follows
        tile.classList.remove('dragging');
        try {
          localStorage.setItem('selfViewPosition', JSON.stringify(this.pipPos));
        } catch {
          /* not remembered for next time */
        }
      }
      start = null;
    };
    tile.addEventListener('pointerup', end);
    tile.addEventListener('pointercancel', end);
    window.addEventListener('resize', () => this.placePip(tile));
  }

  placePip(tile) {
    const dragged = this.selfView === 'pip' && this.pipPos;
    if (!dragged) {
      // Default corner (or not a small picture at all): let the stylesheet decide.
      for (const side of ['left', 'top', 'right', 'bottom']) tile.style.removeProperty(side);
      return;
    }
    const freeX = Math.max(0, this.root.clientWidth - tile.offsetWidth - PIP_MARGIN * 2);
    const freeY = Math.max(0, this.root.clientHeight - tile.offsetHeight - PIP_MARGIN * 2);
    tile.style.left = `${PIP_MARGIN + this.pipPos.x * freeX}px`;
    tile.style.top = `${PIP_MARGIN + this.pipPos.y * freeY}px`;
    tile.style.right = 'auto';
    tile.style.bottom = 'auto';
  }

  // Shows a short message on someone's picture for a few seconds.
  note(id, text) {
    this.notes.set(id, text);
    this.render();
    setTimeout(() => {
      if (this.notes.get(id) === text) this.notes.delete(id);
      this.render();
    }, 4000);
  }

  openMenu(yes) {
    this.root.classList.toggle('menu-open', yes);
    this.q('menu-toggle').setAttribute('aria-expanded', String(yes));
    this.renderChatState();
  }

  // ------------------------------------------------------------------ chat
  setupChat() {
    const call = this.call;
    this.chatRows = new Map();
    this.unread = 0;
    const panel = this.q('chat');
    const input = this.q('chat-input');
    const picker = this.q('chat-file');
    const open = (yes) => {
      panel.hidden = !yes;
      this.root.classList.toggle('chat-open', yes);
      if (yes) {
        this.unread = 0;
        input.focus();
        this.q('chat-list').scrollTop = this.q('chat-list').scrollHeight;
      }
      this.renderChatState();
    };
    this.q('chat-toggle').addEventListener('click', () => open(panel.hidden));
    this.q('chat-close').addEventListener('click', () => open(false));
    this.q('chat-form').addEventListener('submit', (event) => {
      event.preventDefault();
      if (call.sendText(input.value)) input.value = '';
    });
    this.q('chat-attach').addEventListener('click', () => picker.click());
    picker.addEventListener('change', () => {
      const problems = [...picker.files].map((file) => call.sendFile(file)).filter(Boolean);
      this.q('chat-note').textContent = problems[0] || '';
      picker.value = '';
    });
    call.onChat = (message) => {
      if (message && !message.mine && panel.hidden && !this.chatRows.has(message.id)) this.unread += 1;
      this.renderChat();
    };
    this.renderChat();
  }

  renderChatState() {
    const connected = this.call.openPeers().length > 0;
    for (const name of ['chat-input', 'chat-send', 'chat-attach']) this.q(name).disabled = !connected;
    this.q('chat-input').placeholder = connected ? 'Type a message' : 'Nobody else is connected yet';
    const toggle = this.q('chat-toggle');
    toggle.textContent = this.unread ? `Chat (${this.unread} new)` : 'Chat';
    toggle.classList.toggle('attention', this.unread > 0);
    toggle.classList.toggle('on', !this.q('chat').hidden);
    const menu = this.q('menu-toggle');
    const open = this.root.classList.contains('menu-open');
    menu.textContent = open ? 'Hide menu' : this.unread ? `Menu (${this.unread} new)` : 'Menu';
    menu.classList.toggle('attention', !open && this.unread > 0);
  }

  renderChat() {
    const list = this.q('chat-list');
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    const live = new Set(this.call.messages.map((message) => message.id));
    for (const [id, row] of this.chatRows) {
      if (!live.has(id)) {
        row.item.remove();
        this.chatRows.delete(id);
      }
    }
    for (const message of this.call.messages) {
      let row = this.chatRows.get(message.id);
      if (!row) {
        const item = document.createElement('li');
        item.className = message.mine ? 'chat-mine' : 'chat-theirs';
        const who = document.createElement('div');
        who.className = 'chat-who';
        const time = new Date(message.time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        who.textContent = `${message.mine ? 'You' : message.from} · ${time}`;
        const body = document.createElement('div');
        body.className = 'chat-body';
        item.append(who, body);
        list.append(item);
        row = { item, body };
        this.chatRows.set(message.id, row);
      }
      if (message.kind === 'text') {
        row.body.textContent = message.text;
      } else {
        const percent = `${Math.round(message.progress * 100)}%`;
        const status = {
          sending: `Sending… ${percent}`,
          sent: 'Sent',
          receiving: `Receiving… ${percent}`,
          received: '',
          failed: 'Did not arrive',
        }[message.status];
        const title = document.createElement('strong');
        title.textContent = message.name;
        const detail = document.createElement('span');
        detail.textContent = ` (${formatSize(message.size)}) ${status}`;
        row.body.replaceChildren(title, detail);
        if (message.url) {
          const link = document.createElement('a');
          link.href = message.url;
          link.download = message.name;
          link.textContent = 'Save file';
          link.className = 'chat-save';
          row.body.append(link);
        }
      }
    }
    this.q('chat-empty').hidden = this.call.messages.length > 0;
    if (atBottom) list.scrollTop = list.scrollHeight;
    this.renderChatState();
  }

  render() {
    const call = this.call;
    const wanted = new Set(['self', ...call.peers.keys()]);
    for (const [id, entry] of this.tiles) {
      if (!wanted.has(id)) {
        entry.tile.remove();
        this.tiles.delete(id);
      }
    }

    // Own picture.
    const self = this.tiles.get('self') || this.makeTile('self', this.selfName, true);
    if (call.local && self.video.srcObject !== call.local) {
      self.video.srcObject = call.local;
      this.play(self.video);
    }
    // Own label: the size being sent, which is the camera's size capped by
    // the chosen quality.
    const sending = Math.min(self.video.videoHeight, self.video.videoWidth, QUALITY[call.quality].height);
    // The small corner picture has room for a short label only.
    self.label.textContent = `${this.selfView === 'pip' ? 'You' : `${this.selfName} (you)`}${call.state.video && sending ? ` · ${sending}p` : ''}`;
    self.tile.classList.toggle('no-video', !call.state.video);
    self.status.textContent = call.state.audio ? '' : 'Muted';
    self.tile.hidden = this.selfView === 'off';
    self.tile.classList.toggle('tile-pip', this.selfView === 'pip');
    this.placePip(self.tile);
    this.emptyNote.hidden = !(this.selfView !== 'tile' && call.peers.size === 0);
    if (!wanted.has(this.pinned) || (this.pinned === 'self' && this.selfView === 'off')) this.pinned = null;

    // Everyone else.
    let sharer = null;
    for (const peer of call.peers.values()) {
      const entry = this.tiles.get(peer.id) || this.makeTile(peer.id, peer.name, false, peer.role);
      const locks = peer.locks || {};
      if (entry.video.srcObject !== peer.media) {
        entry.video.srcObject = peer.media;
        this.play(entry.video);
      }
      entry.label.textContent = `${peer.name}${this.sizeOf(entry.video, peer.state.video)}`;
      // When the provider has muted someone or turned their camera off, every
      // device in the session also stops playing that sound or picture
      // itself, so it holds even if that person's own page misbehaves.
      const micOn = peer.state.audio && !locks.audio;
      const cameraOn = peer.state.video && !locks.video;
      entry.video.muted = !!locks.audio;
      entry.tile.classList.toggle('no-video', !cameraOn);
      const note = this.notes.get(peer.id);
      entry.status.textContent = !peer.connected ? 'Connecting…' : note ? note : micOn ? '' : locks.audio ? 'Muted by provider' : 'Muted';
      if (entry.buttons) {
        setControl(entry.buttons.mic, micOn, micOn ? `Mute ${peer.name}` : `Ask ${peer.name} to unmute`);
        setControl(entry.buttons.camera, cameraOn, cameraOn ? `Turn off ${peer.name}'s camera` : `Ask ${peer.name} to start their camera`);
      }
      if (peer.state.screen && !locks.video && !sharer) sharer = peer;
    }

    // The large area above the tiles: a shared screen if there is one,
    // otherwise the person chosen by clicking their picture.
    const stage = this.q('stage');
    const stageVideo = this.q('stage-video');
    const stageLabel = this.q('stage-label');
    let source = null;
    let label = call.state.screen ? 'You are sharing your screen' : '';
    if (sharer) {
      source = sharer.screen;
      label = `${sharer.name} is sharing their screen`;
    } else if (this.pinned) {
      const peer = call.peers.get(this.pinned);
      const name = peer ? peer.name : `${this.selfName} (you)`;
      const videoOn = peer ? peer.state.video && !(peer.locks || {}).video : call.state.video;
      source = peer ? (videoOn ? peer.media : null) : call.local;
      label = [label, videoOn ? name : `${name} – camera off`].filter(Boolean).join(' · ');
    }
    if (stageVideo.srcObject !== source) {
      stageVideo.srcObject = source;
      if (source) this.play(stageVideo);
    }
    stageVideo.hidden = !source;
    stageVideo.classList.toggle('mirror', !sharer && this.pinned === 'self' && !call.rearCamera());
    stage.classList.toggle('stage-person', !sharer && !!this.pinned);
    stageLabel.textContent = label;
    stage.hidden = !source && !call.state.screen;
    this.root.classList.toggle('has-stage', !stage.hidden);
    for (const [id, entry] of this.tiles) {
      const large = !sharer && this.pinned === id;
      entry.tile.classList.toggle('pinned', large);
      entry.tile.setAttribute('aria-pressed', String(large));
      entry.tile.title = large ? 'Click to return to the normal view' : 'Click to show large';
    }

    // Buttons.
    const mic = this.q('mic');
    mic.disabled = !call.track('audio') || call.locks.audio;
    mic.textContent = call.locks.audio ? 'Muted by provider' : call.state.audio ? 'Mute' : 'Unmute';
    mic.classList.toggle('off', !call.state.audio);
    mic.setAttribute('aria-pressed', String(!call.state.audio));
    const camera = this.q('camera');
    camera.disabled = !call.track('video') || call.locks.video;
    camera.textContent = call.locks.video ? 'Camera off by provider' : call.state.video ? 'Stop camera' : 'Start camera';
    camera.classList.toggle('off', !call.state.video);
    camera.setAttribute('aria-pressed', String(!call.state.video));
    // A back camera shows the room as it is; only the front one is mirrored.
    const selfTile = this.tiles.get('self');
    if (selfTile) selfTile.tile.classList.toggle('rear', call.rearCamera());
    const share = this.q('share');
    share.disabled = call.locks.video;
    share.textContent = call.state.screen ? 'Stop sharing' : 'Share screen';
    share.classList.toggle('on', call.state.screen);
  }
}

// The "Switch camera" button and its list of cameras. Used in the session
// and in the client's waiting room. The button stays hidden on devices with
// only one camera.
function attachCameraMenu({ button, container, call }) {
  const showButton = async () => (button.hidden = (await call.cameraCount()) < 2);
  const menu = document.createElement('div');
  menu.className = 'camera-menu';
  menu.hidden = true;
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Choose a camera');
  container.append(menu);
  const closeMenu = () => {
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
  };
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-expanded', 'false');
  button.addEventListener('click', async () => {
    if (!menu.hidden) return closeMenu();
    const cameras = await call.cameraList();
    const title = document.createElement('div');
    title.className = 'camera-menu-title';
    title.textContent = 'Choose a camera';
    menu.replaceChildren(title);
    for (const camera of cameras) {
      const item = document.createElement('button');
      item.type = 'button';
      item.setAttribute('role', 'menuitemradio');
      item.setAttribute('aria-checked', String(camera.current));
      item.className = camera.current ? 'current' : '';
      item.textContent = camera.label;
      item.addEventListener('click', async () => {
        closeMenu();
        button.disabled = true;
        await call.switchCamera(camera.deviceId);
        button.disabled = false;
      });
      menu.append(item);
    }
    menu.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    const first = menu.querySelector('button.current') || menu.querySelector('button');
    if (first) first.focus();
  });
  document.addEventListener('pointerdown', (event) => {
    if (!menu.hidden && !menu.contains(event.target) && event.target !== button) closeMenu();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !menu.hidden) {
      closeMenu();
      button.focus();
    }
  });
  showButton();
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', showButton);
}

// Opens the websocket to the server on the same address as the page.
function openSocket(query) {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return new WebSocket(`${scheme}//${location.host}/ws${query || ''}`);
}

// Phones put a page to sleep when the screen locks or another app is opened,
// and the connection to the server can die without the page being told. This
// asks the server "are you there?" regularly and whenever the page comes back
// to the front, and calls onDead if no answer arrives in time.
function watchSocket(socket, onDead, waitMs) {
  let stopped = false;
  let heard = false;
  socket.addEventListener('message', () => (heard = true));
  const check = () => {
    if (stopped || socket.readyState !== WebSocket.OPEN) return;
    heard = false;
    try {
      socket.send('{"t":"ping"}');
    } catch {
      /* treated as no answer below */
    }
    setTimeout(() => {
      if (stopped || heard) return;
      stop();
      onDead();
    }, waitMs || 5000);
  };
  const whenVisible = () => document.visibilityState === 'visible' && check();
  const interval = setInterval(whenVisible, 15000);
  document.addEventListener('visibilitychange', whenVisible);
  window.addEventListener('pageshow', check);
  window.addEventListener('online', check);
  function stop() {
    stopped = true;
    clearInterval(interval);
    document.removeEventListener('visibilitychange', whenVisible);
    window.removeEventListener('pageshow', check);
    window.removeEventListener('online', check);
  }
  socket.addEventListener('close', stop);
  return { check, stop };
}

window.Telehealth = { Call, CallView, openSocket, watchSocket, attachCameraMenu };
