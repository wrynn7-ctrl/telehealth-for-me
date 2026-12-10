'use strict';
(() => {
  const { Call, CallView, openSocket, watchSocket } = window.Telehealth;
  const $ = (id) => document.getElementById(id);
  let idleSignOutMs = 60 * 60 * 1000; // the server sends the configured value
  const BASE_TITLE = document.title;

  let socket = null;
  let view = null;
  let waiting = [];
  let knownWaiting = new Set();
  let reconnects = 0;
  let stopped = false;
  let lastActivity = Date.now();
  let lastSignature = '';
  let serverDiag = null; // what the server reports about its relay
  let lastMemberSignature = '';
  let pendingAdmit = null;
  let checkConnection = () => {};

  const send = (message) => socket && socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify(message));
  const call = new Call({ send, onChange: () => render() });

  // On a phone the waiting room and settings sit in a panel that slides over
  // the video, opened with this button.
  function renderSideToggle() {
    const open = document.body.classList.contains('side-open');
    const button = $('sideToggle');
    button.textContent = open ? 'Close' : waiting.length ? `Waiting room (${waiting.length})` : 'Waiting room';
    button.classList.toggle('attention', !open && waiting.length > 0);
    button.setAttribute('aria-expanded', String(open));
  }
  $('sideToggle').addEventListener('click', () => {
    document.body.classList.toggle('side-open');
    renderSideToggle();
  });

  // ------------------------------------------------------------- rendering
  function personRow(name, detail, buttons) {
    const item = document.createElement('li');
    const text = document.createElement('div');
    text.className = 'person';
    const strong = document.createElement('strong');
    strong.textContent = name;
    const small = document.createElement('span');
    small.textContent = detail;
    text.append(strong, small);
    const actions = document.createElement('div');
    actions.className = 'person-actions';
    for (const [label, className, onClick] of buttons) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.className = className;
      button.setAttribute('aria-label', `${label} ${name}`);
      button.addEventListener('click', onClick);
      actions.append(button);
    }
    item.append(text, actions);
    return item;
  }

  function waitedFor(since) {
    const minutes = Math.floor((Date.now() - since) / 60000);
    return minutes < 1 ? 'Just arrived' : `Waiting ${minutes} min`;
  }

  function render() {
    if (view) view.render();

    renderWaitingList();
    renderMemberList();
  }

  // Each list is only rebuilt when its own content changed, so a button is
  // never swapped out from under a tap (for example when someone else's
  // connection state changes at that moment).
  function renderWaitingList() {
    const signature = JSON.stringify(waiting.map((person) => [person.id, waitedFor(person.since)]));
    if (signature === lastSignature) return;
    lastSignature = signature;

    $('waitingList').replaceChildren(
      ...waiting.map((person) =>
        personRow(person.name, waitedFor(person.since), [
          ['Admit', 'primary', (event) => {
            // A new visit starts with an empty chat on the provider's screen.
            if (call.peers.size === 0) call.clearChat();
            // Show that the tap registered. If the connection turns out to
            // be dead, it is rebuilt and the admit is sent again by itself.
            const button = event.currentTarget;
            button.disabled = true;
            button.textContent = 'Admitting…';
            pendingAdmit = { id: person.id, until: Date.now() + 20000, sentOn: socket };
            send({ t: 'admit', id: person.id });
            checkConnection();
            setTimeout(() => {
              if (!button.isConnected) return;
              button.disabled = false;
              button.textContent = 'Admit';
            }, 8000);
          }],
          ['Turn away', '', () => confirm(`Turn ${person.name} away?`) && send({ t: 'deny', id: person.id })],
        ]),
      ),
    );
    $('waitingEmpty').hidden = waiting.length > 0;
    $('waitingCount').hidden = waiting.length === 0;
    $('waitingCount').textContent = String(waiting.length);
    document.title = waiting.length ? `(${waiting.length} waiting) ${BASE_TITLE}` : BASE_TITLE;
    renderSideToggle();

  }

  function renderMemberList() {
    const signature = JSON.stringify([...call.peers.values()].map((peer) => [peer.id, peer.connected, call.diagnose(peer)]));
    if (signature === lastMemberSignature) return;
    lastMemberSignature = signature;
    const members = [...call.peers.values()];
    $('memberList').replaceChildren(
      ...members.map((peer) =>
        personRow(peer.name, peer.connected ? 'Connected' : call.diagnose(peer) || 'Not connected yet', [
          ['Remove', '', () => confirm(`Remove ${peer.name} from the session?`) && send({ t: 'remove', id: peer.id })],
        ]),
      ),
    );
    $('membersEmpty').hidden = members.length > 0;
    $('endSession').hidden = members.length === 0;
  }

  // ---------------------------------------------------------- notifications
  // Pop-up notifications from the browser, so arrivals and security alerts
  // are noticed even when this tab is in the background.
  const canNotify = 'Notification' in window;

  function desktopNotify(title, body) {
    if (!canNotify || Notification.permission !== 'granted') return;
    try {
      const note = new Notification(title, { body, tag: title });
      note.addEventListener('click', () => {
        window.focus();
        note.close();
      });
    } catch {
      /* the list, chime and tab title still update */
    }
  }

  function refreshNotifyButton() {
    const button = $('desktopAlerts');
    if (!canNotify) return;
    button.hidden = Notification.permission === 'granted';
    button.disabled = Notification.permission === 'denied';
    if (Notification.permission === 'denied') button.textContent = 'Notifications are blocked in this browser';
  }

  $('desktopAlerts').addEventListener('click', async () => {
    await Notification.requestPermission();
    refreshNotifyButton();
    desktopNotify('Notifications are on', 'You will be told when someone enters the waiting room.');
  });
  refreshNotifyButton();

  function showAlert(text, time) {
    const item = document.createElement('li');
    item.textContent = `${new Date(time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} – ${text}`;
    $('alertList').prepend(item);
    while ($('alertList').children.length > 5) $('alertList').lastChild.remove();
    $('alerts').hidden = false;
  }

  $('alertDismiss').addEventListener('click', () => {
    $('alertList').replaceChildren();
    $('alerts').hidden = true;
  });

  async function showActivity() {
    try {
      const response = await fetch('/api/activity');
      if (!response.ok) return;
      const info = await response.json();
      const when = (entry) => `${new Date(entry.time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} from ${entry.where}`;
      const lines = [info.previous ? `Previous sign-in: ${when(info.previous)}.` : 'No earlier sign-in on record.'];
      if (info.failedBefore) lines.push(`${info.failedBefore} failed attempt${info.failedBefore === 1 ? '' : 's'} before this sign-in.`);
      $('activity').textContent = lines.join(' ');
      $('activity').classList.toggle('warn', info.failedBefore > 0);
    } catch {
      /* not critical */
    }
  }
  showActivity();

  function chime() {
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
      /* sound is a nicety; the list and tab title still update */
    }
  }

  function overlay(title, text, buttonLabel) {
    stopped = true;
    call.close();
    $('overlayTitle').textContent = title;
    $('overlayText').textContent = text;
    $('overlayButton').textContent = buttonLabel;
    $('overlay').hidden = false;
  }

  // ------------------------------------------------------------- messages
  function onMessage(message) {
    switch (message.t) {
      case 'hello':
        reconnects = 0;
        if (message.clientLink) $('clientLink').value = message.clientLink;
        serverDiag = message.diag || null;
        if (message.pageIdleMinutes > 0) idleSignOutMs = message.pageIdleMinutes * 60 * 1000;
        call.setIce(message.ice);
        showSettings();
        if (!view) view = new CallView($('call'), call, { selfName: message.name });
        for (const peer of message.peers) call.addPeer(peer, true);
        call.announce();
        break;
      case 'waiting-list': {
        const arrivals = message.list.filter((person) => !knownWaiting.has(person.id));
        waiting = message.list;
        // Finish an admit that was tapped just before the connection dropped.
        if (pendingAdmit && Date.now() < pendingAdmit.until && pendingAdmit.sentOn !== socket && waiting.some((person) => person.id === pendingAdmit.id)) {
          pendingAdmit.sentOn = socket;
          send({ t: 'admit', id: pendingAdmit.id });
        }
        knownWaiting = new Set(waiting.map((person) => person.id));
        if (arrivals.length) {
          chime();
          // No name in the pop-up: Windows keeps notifications in its history.
          desktopNotify('Someone is in your waiting room', 'Open the Telehealth tab to admit them.');
        }
        render();
        break;
      }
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
      case 'alert':
        showAlert(message.text, message.time);
        desktopNotify('Telehealth security alert', message.text);
        chime();
        break;
      case 'full':
        // Shown at the top of the panel so it cannot be missed on a phone.
        pendingAdmit = null;
        showAlert(message.text, Date.now());
        lastSignature = '';
        render();
        break;
      case 'setting':
        call.applySetting(message.key, message.value);
        showSettings();
        if (message.key === 'videoCodec') setTimeout(showCodecsInUse, 3000);
        break;
      case 'notice':
        $('notice').textContent = message.text;
        break;
      default:
    }
  }

  function connect() {
    const current = openSocket('?role=provider');
    socket = current;
    let handled = false;
    const lost = (code) => {
      if (handled || stopped) return;
      handled = true;
      watcher.stop();
      call.hangUpAll();
      waiting = [];
      render();
      if (code === 4001) {
        return overlay('Opened in another window', 'The provider page was opened somewhere else, so this one was disconnected.', 'Use this window instead');
      }
      // Signed out, or sign-in no longer valid: the reload shows the sign-in page.
      if (code === 4003 || ++reconnects > 5) return location.reload();
      $('notice').textContent = 'Connection lost. Reconnecting…';
      setTimeout(connect, code === 0 ? 0 : 2000);
    };
    current.addEventListener('message', (event) => socket === current && !handled && onMessage(JSON.parse(event.data)));
    current.addEventListener('close', (event) => lost(event.code));
    current.addEventListener('open', () => ($('notice').textContent = ''));
    // A connection the phone dropped silently: close it and reconnect at once.
    const watcher = watchSocket(current, () => {
      try {
        current.close();
      } catch {
        /* already gone */
      }
      lost(0);
    });
    checkConnection = watcher.check;
  }

  // -------------------------------------------------------------- buttons
  async function signOut() {
    stopped = true;
    call.close();
    try {
      await fetch('/api/logout', { method: 'POST' });
    } finally {
      location.reload();
    }
  }

  $('signOut').addEventListener('click', signOut);

  // ------------------------------------------------------------- settings
  // One pop-up for session settings; new settings get a new block inside it.
  async function showCodecsInUse() {
    if ($('settings').hidden) return;
    const inUse = await call.codecsInUse();
    $('codecInUse').textContent = inUse.length
      ? 'In use now: ' + inUse.map((entry) => `${entry.name}: ${entry.codec || 'connecting…'}`).join(', ')
      : 'Nobody is in session, so nothing is being sent yet.';
  }
  $('settingsButton').addEventListener('click', () => {
    $('settings').hidden = false;
    $('codecSelect').focus();
    showCodecsInUse();
  });
  $('settingsClose').addEventListener('click', () => ($('settings').hidden = true));
  $('detailsShow').addEventListener('click', async () => {
    $('detailsText').value = 'Reading…';
    $('detailsText').hidden = false;
    $('detailsCopy').hidden = false;
    $('detailsText').value = (await call.connectionReport()) + '\n\nserver: ' + JSON.stringify(serverDiag, null, 1);
  });
  $('detailsCopy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('detailsText').value);
      $('detailsCopy').textContent = 'Copied';
    } catch {
      $('detailsText').select();
    }
  });
  function showSettings() {
    $('codecSelect').value = call.settings.videoCodec;
    $('noiseSuppression').checked = call.settings.noiseSuppression;
    $('echoCancellation').checked = call.settings.echoCancellation;
  }
  $('codecSelect').addEventListener('change', () => {
    $('codecInUse').textContent = 'Switching…';
    send({ t: 'set', key: 'videoCodec', value: $('codecSelect').value });
  });
  for (const key of ['noiseSuppression', 'echoCancellation']) {
    $(key).addEventListener('change', () => send({ t: 'set', key, value: $(key).checked }));
  }
  $('endSession').addEventListener('click', () => confirm('End the session for everyone?') && send({ t: 'end' }));
  $('overlayButton').addEventListener('click', () => location.reload());
  $('clientLink').value = `${location.origin}/`;
  $('copyLink').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('clientLink').value);
      $('notice').textContent = 'Link copied.';
    } catch {
      $('clientLink').select();
    }
  });

  // Sign out automatically when the page sits unused with nobody in session
  // and nobody waiting.
  for (const type of ['pointerdown', 'keydown', 'pointermove']) {
    window.addEventListener(type, () => (lastActivity = Date.now()), { passive: true });
  }
  // Someone whose video connection never came up, or has been gone for five
  // minutes (a closed laptop, a phone tab left in the background), is taken
  // out of the session so they do not use up a place. They can rejoin.
  const STALE_MS = 5 * 60 * 1000;
  setInterval(() => {
    if (stopped) return;
    renderMemberList(); // shows the reason once someone has failed to connect
    for (const peer of call.peers.values()) {
      if (peer.lostAt && Date.now() - peer.lostAt > STALE_MS) send({ t: 'remove', id: peer.id, reason: 'stale' });
    }
  }, 5000);

  setInterval(() => {
    if (stopped) return;
    if (call.peers.size || waiting.length) lastActivity = Date.now();
    else if (Date.now() - lastActivity > idleSignOutMs) signOut();
    render(); // refreshes the "Waiting 3 min" text
  }, 30 * 1000);

  // ---------------------------------------------------------------- start
  call.startMedia().then(() => {
    render();
    connect();
  });
})();
