'use strict';
(() => {
  const { Call, CallView, openSocket, watchSocket, attachCameraMenu } = window.Telehealth;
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
    $('locationAsk').hidden = true;
    $('askBox').hidden = true;
    $('callBanner').hidden = true;
    stopConnecting();
    closeDeviceTest();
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

  // ------------------------------------------------------ location request
  // The provider asked where this person is. Nothing is sent unless they
  // press "Share my location" and then allow it in the browser's own prompt.
  function askLocation() {
    $('locationStatus').textContent = '';
    $('locationYes').disabled = false;
    $('locationNo').disabled = false;
    $('locationAsk').hidden = false;
    $('locationYes').focus();
  }
  // ------------------------------------------------ connecting to the call
  // After being admitted, a pop-up stays up until the call to the provider
  // connects. If that takes too long, it changes to ask the person to try
  // again and, failing that, to phone the practice.
  let connecting = false;
  let troubleTimer = null;

  function startConnecting(info) {
    if (!info) return;
    connecting = true;
    $('connectTitle').textContent = 'Connecting…';
    $('connectText').textContent = info.message;
    $('connectCall').hidden = true;
    $('connectRetry').hidden = true;
    $('connectBox').hidden = false;
    clearTimeout(troubleTimer);
    troubleTimer = setTimeout(() => {
      if (!connecting) return;
      $('connectTitle').textContent = 'Trouble connecting';
      $('connectText').textContent = 'Sorry, we are having trouble starting the session. Please try again.';
      if (info.phone) {
        $('connectPhone').textContent = info.phone;
        $('connectPhone').href = `tel:${info.phone.replace(/[^0-9+*#]/g, '')}`;
        $('connectName').textContent = info.name;
        $('connectCall').hidden = false;
      }
      $('connectRetry').hidden = false;
      $('connectRetry').focus();
    }, info.seconds * 1000);
    checkConnected();
  }

  function checkConnected() {
    if (!connecting || !call) return;
    const peers = [...call.peers.values()];
    // Connected means the provider can be seen and heard (or, if the provider's
    // page is briefly away, anyone else in the session).
    const provider = peers.find((peer) => peer.role === 'provider');
    if (provider ? provider.connected : peers.some((peer) => peer.connected)) stopConnecting();
  }

  function stopConnecting() {
    connecting = false;
    clearTimeout(troubleTimer);
    $('connectBox').hidden = true;
  }
  $('connectRetry').addEventListener('click', () => location.reload());

  // ---------------------------------------------- provider's session controls
  let selfId = null; // this person's id in the session
  let bannerTimer = null;

  function banner(text) {
    $('callBanner').textContent = text;
    $('callBanner').hidden = false;
    clearTimeout(bannerTimer);
    bannerTimer = setTimeout(() => ($('callBanner').hidden = true), 8000);
  }

  // The provider cannot turn a microphone or camera on; they can only ask.
  let asking = null;
  function askToTurnOn(what) {
    asking = what;
    $('askTitle').textContent = what === 'mic' ? 'Unmute your microphone?' : 'Turn on your camera?';
    $('askText').textContent = what === 'mic' ? 'Your provider is asking you to unmute.' : 'Your provider is asking you to turn your camera on.';
    $('askYes').textContent = what === 'mic' ? 'Unmute' : 'Turn on camera';
    $('callBanner').hidden = true;
    $('askBox').hidden = false;
    $('askYes').focus();
  }
  $('askYes').addEventListener('click', () => {
    if (call && asking === 'mic') call.setMic(true);
    if (call && asking === 'camera') call.setCamera(true);
    $('askBox').hidden = true;
  });
  $('askNo').addEventListener('click', () => ($('askBox').hidden = true));

  function answerLocation(answer) {
    if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: 'location', ...answer }));
  }
  $('locationNo').addEventListener('click', () => {
    answerLocation({ ok: false, reason: 'declined' });
    $('locationAsk').hidden = true;
  });
  $('locationYes').addEventListener('click', () => {
    if (!navigator.geolocation) {
      answerLocation({ ok: false, reason: 'unavailable' });
      $('locationStatus').textContent = 'This device cannot share its location. Please tell your provider where you are.';
      $('locationYes').disabled = true;
      $('locationNo').textContent = 'Close';
      return;
    }
    $('locationYes').disabled = true;
    $('locationStatus').textContent = 'Finding your location… your browser may ask for permission.';
    navigator.geolocation.getCurrentPosition(
      (position) => {
        answerLocation({ ok: true, lat: position.coords.latitude, lon: position.coords.longitude, accuracy: position.coords.accuracy });
        $('locationStatus').textContent = 'Your location was shared with your provider.';
        setTimeout(() => ($('locationAsk').hidden = true), 1800);
      },
      (error) => {
        // Code 1 means they said no in the browser's own prompt.
        answerLocation({ ok: false, reason: error.code === 1 ? 'declined' : 'unavailable' });
        $('locationStatus').textContent =
          error.code === 1
            ? 'Location was not shared. If you change your mind, ask your provider to request it again.'
            : 'Your location could not be found. Please tell your provider where you are.';
        $('locationNo').textContent = 'Close';
      },
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 },
    );
  });

  // ------------------------------------------------ waiting room controls
  // Mute, Stop camera and Switch camera work exactly as they do in the
  // session, and whatever is chosen here carries into the session.
  let cameraMenuReady = false;
  let testInfo = null; // where the connection helper is, from the server

  function renderWaitControls() {
    if (!call) return;
    const mic = $('waitMic');
    mic.disabled = !call.track('audio');
    mic.textContent = call.state.audio ? 'Mute' : 'Unmute';
    mic.classList.toggle('off', !call.state.audio);
    mic.setAttribute('aria-pressed', String(!call.state.audio));
    const camera = $('waitCamera');
    camera.disabled = !call.track('video');
    camera.textContent = call.state.video ? 'Stop camera' : 'Start camera';
    camera.classList.toggle('off', !call.state.video);
    camera.setAttribute('aria-pressed', String(!call.state.video));
    // A back camera is shown as it is; only the front one is mirrored.
    $('preview').classList.toggle('rear', call.rearCamera());
    $('preview').classList.toggle('stopped', !call.state.video);
    if (!$('deviceTest').hidden) renderDeviceTest();
  }
  $('waitMic').addEventListener('click', () => call && call.setMic(!call.state.audio));
  $('waitCamera').addEventListener('click', () => call && call.setCamera(!call.state.video));

  // ----------------------------------------------------------- device test
  // Checks camera, microphone, speakers and the connection before the visit.
  // Everything stays on this device; nothing is recorded or sent anywhere.
  let meter = null; // { audio, timer } while the microphone level is shown
  let heardVoice = false;
  let speaker = 'untested'; // 'untested' | 'asked' | 'ok' | 'problem'
  let connection = 'untested'; // 'untested' | 'checking' | 'ok' | 'problem' | 'skipped'

  function setRow(id, state, text) {
    const row = $(id);
    row.dataset.state = state; // 'ok' | 'problem' | 'wait'
    row.querySelector('.test-mark').textContent = state === 'ok' ? '✓' : state === 'problem' ? '!' : '…';
    row.querySelector('p').textContent = text;
  }

  function renderDeviceTest() {
    if (!call) return;
    // Camera
    const video = call.track('video');
    if (!video) setRow('testCamera', 'problem', 'No camera was found, or this page was not allowed to use it. You can still join with sound only.');
    else if (!call.state.video) setRow('testCamera', 'wait', 'Your camera is stopped. Press Start camera to test it.');
    else if (video.readyState !== 'live' || video.muted) setRow('testCamera', 'problem', 'The camera is not sending a picture. Another app may be using it.');
    else setRow('testCamera', 'ok', 'Your camera is working. Check the picture above.');
    // Microphone
    const audio = call.track('audio');
    $('micLevel').hidden = !audio || !call.state.audio;
    if (!audio) setRow('testMic', 'problem', 'No microphone was found, or this page was not allowed to use it.');
    else if (!call.state.audio) setRow('testMic', 'wait', 'You are muted. Press Unmute to test your microphone.');
    else if (heardVoice) setRow('testMic', 'ok', 'Your microphone is picking up sound.');
    else setRow('testMic', 'wait', 'Say a few words. The bar should move as you speak.');
    // Speakers
    if (speaker === 'ok') setRow('testSpeaker', 'ok', 'Your speakers are working.');
    else if (speaker === 'problem') setRow('testSpeaker', 'problem', 'Check that the volume is up and the right speakers or headphones are selected, then try again.');
    else setRow('testSpeaker', 'wait', 'Play the sound to check that you can hear.');
    // Connection
    if (connection === 'ok') setRow('testConnection', 'ok', 'Your network can reach the video service.');
    else if (connection === 'problem') setRow('testConnection', 'problem', 'Your network may be blocking video calls. If the visit does not connect, try another network (such as mobile data) or turn off any VPN.');
    else if (connection === 'skipped') setRow('testConnection', 'wait', 'The connection could not be checked from here.');
    else setRow('testConnection', 'wait', 'Checking…');
  }

  function startMeter() {
    stopMeter();
    const track = call && call.track('audio');
    if (!track) return;
    try {
      const audio = new AudioContext();
      const analyser = audio.createAnalyser();
      analyser.fftSize = 512;
      audio.createMediaStreamSource(new MediaStream([track])).connect(analyser);
      const samples = new Uint8Array(analyser.fftSize);
      const timer = setInterval(() => {
        analyser.getByteTimeDomainData(samples);
        let peak = 0;
        for (const sample of samples) peak = Math.max(peak, Math.abs(sample - 128));
        const level = Math.min(100, Math.round((peak / 128) * 250));
        $('micLevel').value = call.state.audio ? level : 0;
        if (call.state.audio && level > 12 && !heardVoice) {
          heardVoice = true;
          renderDeviceTest();
        }
      }, 100);
      meter = { audio, timer };
    } catch {
      /* the level bar just stays empty */
    }
  }

  function stopMeter() {
    if (!meter) return;
    clearInterval(meter.timer);
    meter.audio.close().catch(() => {});
    meter = null;
  }

  // Can this network reach the connection helper? Asks it for this device's
  // public address, the same first step a real call takes.
  async function checkConnection() {
    if (!testInfo || !testInfo.stunPort || !window.RTCPeerConnection) return 'skipped';
    const local = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    const hosts = local ? [testInfo.lanHost].filter(Boolean) : [...new Set([location.hostname, testInfo.publicHost].filter(Boolean))];
    if (!hosts.length) return 'skipped';
    const pc = new RTCPeerConnection({ iceServers: [{ urls: hosts.map((host) => `stun:${host}:${testInfo.stunPort}`) }] });
    try {
      const reached = new Promise((resolve) => {
        pc.addEventListener('icecandidate', (event) => {
          if (event.candidate && / typ srflx/.test(event.candidate.candidate)) resolve('ok');
          if (!event.candidate) resolve('problem'); // finished without reaching it
        });
        setTimeout(() => resolve('problem'), 8000);
      });
      pc.createDataChannel('test');
      await pc.setLocalDescription(await pc.createOffer());
      return await reached;
    } catch {
      return 'skipped';
    } finally {
      pc.close();
    }
  }

  function closeDeviceTest() {
    stopMeter();
    $('deviceTest').hidden = true;
    $('waitTest').textContent = 'Test devices';
    $('waitTest').setAttribute('aria-expanded', 'false');
  }

  $('waitTest').addEventListener('click', async () => {
    if (!$('deviceTest').hidden) return closeDeviceTest();
    $('deviceTest').hidden = false;
    $('waitTest').textContent = 'Close test';
    $('waitTest').setAttribute('aria-expanded', 'true');
    heardVoice = false;
    speaker = 'untested';
    $('speakerAsk').hidden = true;
    startMeter();
    renderDeviceTest();
    if (connection !== 'ok') {
      connection = 'checking';
      renderDeviceTest();
      connection = await checkConnection();
      renderDeviceTest();
    }
  });

  $('speakerPlay').addEventListener('click', () => {
    try {
      const audio = new AudioContext();
      const volume = audio.createGain();
      volume.connect(audio.destination);
      // Three rising notes, easy to recognise.
      [523, 659, 784].forEach((frequency, index) => {
        const tone = audio.createOscillator();
        const start = audio.currentTime + index * 0.3;
        tone.frequency.value = frequency;
        tone.connect(volume);
        volume.gain.setValueAtTime(0.25, start);
        volume.gain.exponentialRampToValueAtTime(0.001, start + 0.28);
        tone.start(start);
        tone.stop(start + 0.28);
      });
      setTimeout(() => audio.close().catch(() => {}), 1500);
    } catch {
      /* asked below either way */
    }
    speaker = 'asked';
    $('speakerAsk').hidden = false;
    renderDeviceTest();
  });
  $('speakerYes').addEventListener('click', () => {
    speaker = 'ok';
    $('speakerAsk').hidden = true;
    renderDeviceTest();
  });
  $('speakerNo').addEventListener('click', () => {
    speaker = 'problem';
    $('speakerAsk').hidden = true;
    renderDeviceTest();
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
      onChange: () => {
        checkConnected();
        if (view) view.render();
        renderWaitControls();
      },
    });
    const stream = await call.startMedia();
    $('preview').srcObject = stream;
    $('previewNote').textContent = call.state.video
      ? 'This is how you will appear.'
      : call.state.audio
        ? 'No camera found. You will join with sound only.'
        : 'No camera or microphone available. You will be able to watch and listen only.';

    if (!cameraMenuReady) {
      cameraMenuReady = true;
      attachCameraMenu({ button: $('waitFlip'), container: $('waitCameraSlot'), call: { cameraCount: () => call.cameraCount(), cameraList: () => call.cameraList(), switchCamera: (id) => call.switchCamera(id) } });
    }
    renderWaitControls();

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
        testInfo = message.test || null;
        show('waiting');
        break;
      case 'wait-msg':
        showWaitingMessage(message);
        break;
      case 'locks':
        // The provider muted someone or turned a camera off (or lifted that).
        if (message.id === selfId) {
          const before = call.locks;
          call.applyLocks(message.locks);
          if (message.locks.audio && !before.audio) banner('Your provider muted your microphone.');
          if (message.locks.video && !before.video) banner('Your provider turned off your camera.');
        } else {
          call.setPeerLocks(message.id, message.locks);
        }
        break;
      case 'ask':
        askToTurnOn(message.what);
        break;
      case 'location-request':
        askLocation();
        break;
      case 'wait-limit':
        $('waitNote').textContent = 'Please wait a moment before sending more messages.';
        break;
      case 'error':
        finish('Unable to join', message.text);
        break;
      case 'admitted':
        call.setIce(message.ice);
        closeDeviceTest();
        view = new CallView($('call'), call, { selfName: name });
        selfId = message.self;
        startConnecting(message.connect);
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
