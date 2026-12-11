'use strict';
(() => {
  const { Call, CallView, openSocket, watchSocket } = window.Telehealth;
  const $ = (id) => document.getElementById(id);
  const screens = ['join', 'waiting', 'call', 'done'];
  let socket = null;
  let call = null;
  let view = null;
  let finished = false;

  function show(name) {
    for (const id of screens) $(id).hidden = id !== name;
    document.body.classList.toggle('in-call', name === 'call');
  }

  function finish(title, text) {
    if (finished) return;
    finished = true;
    if (call) call.close();
    if (socket) socket.close();
    $('preview').srcObject = null;
    $('waitMessages').replaceChildren();
    $('waitMessages').hidden = true;
    document.title = BASE_TITLE;
    $('doneTitle').textContent = title;
    $('doneText').textContent = text;
    show('done');
  }

  // ------------------------------------------------- waiting room messages
  // Notes between this person and the provider while waiting. Nobody else
  // in the waiting room can see them.
  const BASE_TITLE = document.title;

  function showWaitingMessage(message) {
    const mine = message.from === 'client';
    const item = document.createElement('li');
    item.className = mine ? 'wait-mine' : 'wait-theirs';
    const who = document.createElement('span');
    who.className = 'wait-who';
    who.textContent = `${mine ? 'You' : 'Your provider'} · ${new Date(message.time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
    const text = document.createElement('span');
    text.textContent = message.text;
    item.append(who, text);
    $('waitMessages').append(item);
    $('waitMessages').hidden = false;
    $('waitMessages').scrollTop = $('waitMessages').scrollHeight;
    if (!mine) {
      // Draw attention in case they are looking at another tab.
      if (document.visibilityState !== 'visible') document.title = `New message – ${BASE_TITLE}`;
      try {
        const audio = new AudioContext();
        const tone = audio.createOscillator();
        const volume = audio.createGain();
        tone.frequency.value = 660;
        volume.gain.setValueAtTime(0.15, audio.currentTime);
        volume.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.6);
        tone.connect(volume).connect(audio.destination);
        tone.start();
        tone.stop(audio.currentTime + 0.6);
        tone.addEventListener('ended', () => audio.close());
      } catch {
        /* the message is still shown */
      }
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') document.title = BASE_TITLE;
  });

  $('waitForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const text = $('waitInput').value.trim();
    if (!text || !socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ t: 'wait-msg', text }));
    $('waitInput').value = '';
    $('waitNote').textContent = 'Only your provider sees these messages. They are not saved.';
  });

  function supported() {
    return window.RTCPeerConnection && navigator.mediaDevices && navigator.mediaDevices.getUserMedia;
  }

  $('joinForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = $('name').value.trim();
    if (!name) return;
    if (!window.isSecureContext) {
      // Browsers only allow the camera and microphone on https:// pages.
      $('joinError').textContent = 'This page was opened without a secure connection, so the camera and microphone are blocked. Please use the https:// link from your provider.';
      $('joinError').hidden = false;
      return;
    }
    if (!supported()) {
      $('joinError').textContent = 'This browser cannot do video visits. Please use a current version of Chrome, Edge, Firefox or Safari.';
      $('joinError').hidden = false;
      return;
    }
    $('joinForm').querySelector('button').disabled = true;
    finished = false;

    call = new Call({
      send: (message) => socket && socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify(message)),
      onChange: () => view && view.render(),
    });
    const stream = await call.startMedia();
    $('preview').srcObject = stream;
    $('previewNote').textContent = call.state.video
      ? 'This is how you will appear.'
      : call.state.audio
        ? 'No camera found. You will join with sound only.'
        : 'No camera or microphone available. You will be able to watch and listen only.';

    socket = openSocket();
    socket.addEventListener('open', () => socket.send(JSON.stringify({ t: 'knock', name })));
    socket.addEventListener('message', (event) => onMessage(JSON.parse(event.data), name));
    const lost = () => finish('You were disconnected', 'The connection was lost. Return to the start to rejoin the waiting room.');
    socket.addEventListener('close', lost);
    watchSocket(socket, lost, 10000);
  });

  function onMessage(message, name) {
    switch (message.t) {
      case 'waiting':
        if (message.heading) $('waitingHeading').textContent = message.heading;
        show('waiting');
        break;
      case 'wait-msg':
        showWaitingMessage(message);
        break;
      case 'wait-limit':
        $('waitNote').textContent = 'Please wait a moment before sending more messages.';
        break;
      case 'error':
        finish('Unable to join', message.text);
        break;
      case 'admitted':
        call.setIce(message.ice);
        view = new CallView($('call'), call, { selfName: name });
        $('preview').srcObject = null;
        show('call');
        for (const peer of message.peers) call.addPeer(peer, true);
        call.announce();
        break;
      case 'setting':
        call.applySetting(message.key, message.value);
        break;
      case 'peer-joined':
        call.addPeer(message.peer, false);
        break;
      case 'peer-left':
        call.removePeer(message.id);
        break;
      case 'signal':
        call.handleSignal(message.from, message.data);
        break;
      case 'state':
        call.setPeerState(message.id, message.state);
        break;
      case 'denied':
        finish('Not admitted', 'Your provider was not able to bring you in. Please contact them directly.');
        break;
      case 'removed':
        if (message.reason === 'connection') {
          finish('You were disconnected', 'The video connection was lost. Return to the start to rejoin the waiting room.');
          break;
        }
      // falls through
      case 'ended':
        finish('Your visit has ended', 'Thank you. You can close this page.');
        break;
      default:
    }
  }

  $('leaveWaiting').addEventListener('click', () => finish('You left the waiting room', 'You can close this page.'));
  $('leaveCall').addEventListener('click', () => finish('You left the visit', 'You can close this page.'));
  $('again').addEventListener('click', () => location.reload());
})();
