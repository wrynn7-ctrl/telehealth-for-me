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
  const locations = new Map(); // per client: the state of a location request, from the server
  const waitUi = new Map(); // per waiting person: is the conversation open, and the unsent draft
  const waitSeen = new Map(); // per waiting person: how many of their messages have been read
  let quickMessage = ''; // the provider's one-tap waiting-room message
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
    renderSideCollapse();
  }

  // On a computer the side panel can be tucked away with the arrow tab on
  // its edge, giving the video the full window. The choice is remembered.
  function renderSideCollapse() {
    const hidden = document.body.classList.contains('side-hidden');
    const tab = $('sideCollapse');
    // While hidden, the tab shows how many people are waiting.
    const count = hidden && waiting.length ? ` ${waiting.length}` : '';
    tab.firstElementChild.textContent = (hidden ? '›' : '‹') + count;
    tab.classList.toggle('attention', hidden && waiting.length > 0);
    tab.setAttribute('aria-expanded', String(!hidden));
    tab.setAttribute('aria-label', hidden ? (waiting.length ? `Show side panel, ${waiting.length} waiting` : 'Show side panel') : 'Hide side panel');
    tab.title = hidden ? 'Show the side panel' : 'Hide the side panel';
  }
  function setSideHidden(hidden) {
    document.body.classList.toggle('side-hidden', hidden);
    try {
      localStorage.setItem('sidePanelHidden', hidden ? 'yes' : 'no');
    } catch {
      /* not remembered for next time */
    }
    renderSideCollapse();
  }
  $('sideCollapse').addEventListener('click', () => setSideHidden(!document.body.classList.contains('side-hidden')));
  try {
    if (localStorage.getItem('sidePanelHidden') === 'yes') document.body.classList.add('side-hidden');
  } catch {
    /* storage unavailable: start with the panel showing */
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
    // Forget locations of people who are no longer waiting or in session.
    for (const id of [...locations.keys()]) {
      if (!call.peers.has(id) && !waiting.some((person) => person.id === id)) locations.delete(id);
    }

    renderWaitingList();
    renderMemberList();
  }

  // Each list is only rebuilt when its own content changed, so a button is
  // never swapped out from under a tap (for example when someone else's
  // connection state changes at that moment).
  function renderWaitingList() {
    // Opening a conversation counts as having read it.
    for (const person of waiting) {
      if ((waitUi.get(person.id) || {}).open) waitSeen.set(person.id, clientCount(person));
    }
    const signature = JSON.stringify([
      waiting.map((person) => [person.id, waitedFor(person.since), person.thread.length, !!(waitUi.get(person.id) || {}).open, unread(person), locations.get(person.id) || null]),
      !!(waitUi.get('all') || {}).open,
      quickMessage,
    ]);
    if (signature === lastSignature) return;
    lastSignature = signature;

    // Rebuilding must not lose what is being typed, or where the cursor is.
    const active = document.activeElement;
    const typingIn = active && active.dataset ? active.dataset.waitInput : null;
    const cursor = typingIn ? active.selectionStart : 0;

    $('waitingList').replaceChildren(...waiting.map(waitingRow));

    // One box for a message to everyone who is waiting.
    const all = $('waitingAll');
    all.hidden = waiting.length === 0;
    const allUi = uiFor('all');
    const allButton = document.createElement('button');
    allButton.type = 'button';
    allButton.textContent = allUi.open ? 'Close' : 'Message everyone waiting';
    allButton.addEventListener('click', () => {
      allUi.open = !allUi.open;
      renderWaitingList();
    });
    all.replaceChildren(allButton);
    if (allUi.open) {
      const panel = document.createElement('div');
      panel.className = 'wait-panel';
      const heading = document.createElement('div');
      heading.className = 'wait-panel-head';
      heading.textContent = 'Message to everyone waiting';
      panel.append(heading, composer('all', 'Message to everyone waiting'));
      all.append(panel);
    }

    if (typingIn) {
      const again = document.querySelector(`[data-wait-input="${CSS.escape(typingIn)}"]`);
      if (again) {
        again.focus();
        again.setSelectionRange(cursor, cursor);
      }
    }

    $('waitingEmpty').hidden = waiting.length > 0;
    $('waitingCount').hidden = waiting.length === 0;
    $('waitingCount').textContent = String(waiting.length);
    document.title = waiting.length ? `(${waiting.length} waiting) ${BASE_TITLE}` : BASE_TITLE;
    renderSideToggle();
  }

  // ------------------------------------------------------ location request
  // Ask a client where they are, for example when they are not at home, so
  // help can be sent to the right place in an emergency. They have to agree
  // on their own screen. The answer is shown here and nowhere else.
  function locationBlock(id, name) {
    const location = locations.get(id);
    const block = document.createElement('div');
    block.className = 'location';
    const ask = (label) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.setAttribute('aria-label', `${label} for ${name}`);
      button.addEventListener('click', () => send({ t: 'request-location', id }));
      return button;
    };
    if (!location) {
      const button = ask('Request location');
      button.className = 'location-request';
      block.append(button);
      return block;
    }
    const time = new Date(location.time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const status = document.createElement('div');
    status.className = 'location-status';
    if (location.status === 'requested') status.textContent = `Location requested at ${time}. Waiting for them to answer…`;
    if (location.status === 'declined') status.textContent = `They chose not to share their location (${time}).`;
    if (location.status === 'unavailable') status.textContent = `Their device could not provide a location (${time}).`;
    block.append(status);
    const actions = document.createElement('div');
    actions.className = 'location-actions';
    if (location.status === 'shared') {
      block.classList.add('location-shared');
      status.textContent = `Location shared at ${time}`;
      const where = document.createElement('div');
      where.className = 'location-where';
      const coords = `${location.lat.toFixed(5)}, ${location.lon.toFixed(5)}`;
      where.textContent = coords + (location.accuracy !== null ? ` · within about ${describeDistance(location.accuracy)}` : '');
      block.append(where);
      const map = document.createElement('a');
      map.href = `https://www.google.com/maps?q=${location.lat},${location.lon}`;
      map.target = '_blank';
      map.rel = 'noopener noreferrer';
      map.textContent = 'Open in maps';
      map.title = 'Opens Google Maps at these coordinates in a new tab';
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.textContent = 'Copy';
      copy.setAttribute('aria-label', `Copy coordinates for ${name}`);
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(coords);
          copy.textContent = 'Copied';
        } catch {
          /* the coordinates are on screen to read out */
        }
      });
      actions.append(map, copy);
    }
    actions.append(ask('Ask again'));
    block.append(actions);
    return block;
  }

  function describeDistance(metres) {
    if (metres < 1000) return `${Math.max(1, Math.round(metres))} m (${Math.round(metres * 3.281)} ft)`;
    return `${(metres / 1000).toFixed(1)} km (${(metres / 1609).toFixed(1)} mi)`;
  }

  // ------------------------------------------------- waiting room messages
  // Notes to and from one person who is waiting. Each conversation is
  // private to that person; people waiting never see each other.
  const clientCount = (person) => person.thread.filter((entry) => entry.from === 'client').length;
  const unread = (person) => clientCount(person) - (waitSeen.get(person.id) || 0);

  function uiFor(id) {
    if (!waitUi.has(id)) waitUi.set(id, { open: false, draft: '' });
    return waitUi.get(id);
  }

  function sendWaiting(id, text) {
    const clean = text.trim();
    if (!clean) return;
    send({ t: 'wait-msg', id, text: clean });
    uiFor(id).draft = '';
    if (id === 'all') {
      $('notice').textContent = 'Sent to everyone waiting.';
      lastSignature = '';
      renderWaitingList();
    }
  }

  // The typing box, Send button and one-tap messages for one conversation.
  function composer(id, label) {
    const ui = uiFor(id);
    const box = document.createElement('div');
    box.className = 'wait-compose';
    const form = document.createElement('form');
    form.className = 'wait-row';
    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 500;
    input.autocomplete = 'off';
    input.value = ui.draft;
    input.dataset.waitInput = id;
    input.setAttribute('aria-label', label);
    input.placeholder = 'Type a message';
    input.addEventListener('input', () => (ui.draft = input.value));
    const button = document.createElement('button');
    button.type = 'submit';
    button.className = 'primary';
    button.textContent = 'Send';
    form.append(input, button);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      sendWaiting(id, input.value);
      input.value = '';
    });
    box.append(form);
    if (quickMessage) {
      const quick = document.createElement('button');
      quick.type = 'button';
      quick.className = 'wait-quick';
      quick.title = 'Send this message now';
      const tag = document.createElement('span');
      tag.textContent = 'Send: ';
      quick.append(tag, quickMessage);
      quick.setAttribute('aria-label', `Send: ${quickMessage}`);
      quick.addEventListener('click', () => sendWaiting(id, quickMessage));
      box.append(quick);
    }
    return box;
  }

  function waitingRow(person) {
    const ui = uiFor(person.id);
    const fresh = unread(person);
    const row = personRow(person.name, waitedFor(person.since), [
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
    ]);
    // Chat sits on its own line under Admit / Turn away.
    const chatButton = document.createElement('button');
    chatButton.type = 'button';
    chatButton.className = 'wait-chat-toggle' + (fresh > 0 && !ui.open ? ' attention' : '');
    chatButton.textContent = ui.open ? 'Close chat' : fresh > 0 ? `Chat (${fresh} new)` : 'Chat';
    chatButton.setAttribute('aria-label', `${chatButton.textContent} with ${person.name}`);
    chatButton.setAttribute('aria-expanded', String(ui.open));
    chatButton.addEventListener('click', () => {
      ui.open = !ui.open;
      renderWaitingList();
    });
    row.append(chatButton);
    row.append(locationBlock(person.id, person.name));
    if (ui.open) {
      // The conversation is boxed off so it reads as separate from the
      // Admit / Turn away buttons above it.
      const panel = document.createElement('div');
      panel.className = 'wait-panel';
      const heading = document.createElement('div');
      heading.className = 'wait-panel-head';
      heading.textContent = `Chat with ${person.name}`;
      panel.append(heading);
      row.append(panel);
      if (person.thread.length) {
        const thread = document.createElement('ul');
        thread.className = 'wait-thread';
        for (const entry of person.thread) {
          const item = document.createElement('li');
          item.className = entry.from === 'provider' ? 'wait-mine' : 'wait-theirs';
          const who = document.createElement('span');
          who.className = 'wait-who';
          const time = new Date(entry.time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
          who.textContent = `${entry.from === 'provider' ? (entry.everyone ? 'You, to everyone' : 'You') : person.name} · ${time}`;
          const text = document.createElement('span');
          text.textContent = entry.text;
          item.append(who, text);
          thread.append(item);
        }
        panel.append(thread);
        setTimeout(() => (thread.scrollTop = thread.scrollHeight), 0);
      } else {
        const empty = document.createElement('p');
        empty.className = 'wait-empty';
        empty.textContent = 'No messages yet.';
        panel.append(empty);
      }
      panel.append(composer(person.id, `Message to ${person.name}`));
    }
    return row;
  }

  function renderMemberList() {
    const signature = JSON.stringify([...call.peers.values()].map((peer) => [peer.id, peer.connected, call.diagnose(peer), locations.get(peer.id) || null]));
    if (signature === lastMemberSignature) return;
    lastMemberSignature = signature;
    const members = [...call.peers.values()];
    $('memberList').replaceChildren(
      ...members.map((peer) => {
        const row = personRow(peer.name, peer.connected ? 'Connected' : call.diagnose(peer) || 'Not connected yet', [
          ['Remove', '', () => confirm(`Remove ${peer.name} from the session?`) && send({ t: 'remove', id: peer.id })],
        ]);
        if (peer.role === 'client') row.append(locationBlock(peer.id, peer.name));
        return row;
      }),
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
    // Alerts live in the side panel, so bring it back if it was tucked away.
    if (document.body.classList.contains('side-hidden')) setSideHidden(false);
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
        $('waitHeading').value = message.waitingHeading || '';
        showConnection(message.connection);
        quickMessage = message.waitingMessage || '';
        $('quickMessage').value = quickMessage;
        if (message.pageIdleMinutes > 0) idleSignOutMs = message.pageIdleMinutes * 60 * 1000;
        call.setIce(message.ice);
        showSettings();
        if (!view) {
          view = new CallView($('call'), call, {
            selfName: message.name,
            // The round microphone and camera buttons on each client's picture.
            controls: {
              force: (id, what) => send({ t: 'force', id, what }),
              ask: (id, what) => send({ t: 'ask', id, what }),
            },
          });
        }
        for (const peer of message.peers) call.addPeer(peer, true);
        call.announce();
        break;
      case 'waiting-list': {
        const arrivals = message.list.filter((person) => !knownWaiting.has(person.id));
        // A new message from someone waiting: same alert as an arrival.
        const before = new Map(waiting.map((person) => [person.id, clientCount(person)]));
        const wrote = message.list.some((person) => before.has(person.id) && clientCount(person) > before.get(person.id));
        waiting = message.list;
        for (const person of waiting) {
          if (person.location) locations.set(person.id, person.location);
        }
        for (const id of [...waitUi.keys()]) if (id !== 'all' && !waiting.some((person) => person.id === id)) waitUi.delete(id);
        for (const id of [...waitSeen.keys()]) if (!waiting.some((person) => person.id === id)) waitSeen.delete(id);
        if (wrote) {
          chime();
          desktopNotify('New waiting-room message', 'Open the Telehealth tab to read it.');
        }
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
      case 'locks':
        call.setPeerLocks(message.id, message.locks);
        break;
      case 'location-update':
        if (message.location) locations.set(message.id, message.location);
        else locations.delete(message.id);
        if (message.location && message.location.status === 'shared') chime();
        render();
        break;
      case 'session-time':
        // Elapsed time from the server, so a page refresh does not reset it.
        sessionStart = message.elapsed === null ? null : Date.now() - message.elapsed;
        showSessionTime();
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
      case 'waiting-heading':
        $('waitHeading').value = message.text;
        $('waitHeadingSaved').textContent = 'Saved.';
        break;
      case 'connection-settings':
        showConnection(message.connection);
        $('connectSaved').textContent = 'Saved.';
        break;
      case 'waiting-message':
        quickMessage = message.text;
        $('quickMessage').value = quickMessage;
        $('quickSaved').textContent = 'Saved.';
        renderWaitingList();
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

  // --------------------------------------------------------- session timer
  // Counts up from when the first client was admitted. Only the provider
  // sees it.
  let sessionStart = null;

  function showSessionTime() {
    const timer = $('sessionTimer');
    timer.hidden = sessionStart === null;
    if (sessionStart === null) return;
    const total = Math.max(0, Math.floor((Date.now() - sessionStart) / 1000));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = String(total % 60).padStart(2, '0');
    timer.textContent = hours ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}` : `${minutes}:${seconds}`;
  }
  setInterval(showSessionTime, 250); // often enough that the seconds never look late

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
  // Connection settings: the connecting message and the backup contact.
  function showConnection(connection) {
    if (!connection) return;
    $('connectMessage').value = connection.raw.message;
    $('connectMessage').placeholder = connection.defaults.message;
    $('contactName').value = connection.raw.name;
    $('contactName').placeholder = connection.defaults.name;
    $('contactPhone').value = connection.raw.phone;
    $('troubleSeconds').value = connection.raw.seconds;
  }
  $('connectSave').addEventListener('click', () => {
    $('connectSaved').textContent = '';
    send({ t: 'set-connection', message: $('connectMessage').value, name: $('contactName').value, phone: $('contactPhone').value, seconds: Number($('troubleSeconds').value) });
  });

  $('waitHeadingSave').addEventListener('click', () => {
    $('waitHeadingSaved').textContent = '';
    send({ t: 'set-waiting-heading', text: $('waitHeading').value });
  });
  $('quickSave').addEventListener('click', () => {
    $('quickSaved').textContent = '';
    send({ t: 'set-waiting-message', text: $('quickMessage').value });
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

  // Tells the provider when this page will sign itself out: the time of
  // their last mouse, keyboard or touch activity plus the idle allowance.
  function showIdleNotice() {
    if (stopped) return;
    let text;
    if (call.peers.size || waiting.length) {
      text = 'You stay signed in while someone is in session or waiting.';
    } else {
      const at = new Date(lastActivity + idleSignOutMs).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      text = `With no activity, you will be signed out at ${at}.`;
    }
    if ($('idleNotice').textContent !== text) $('idleNotice').textContent = text;
  }
  setInterval(showIdleNotice, 2000);
  showIdleNotice();

  // ---------------------------------------------------------------- start
  call.startMedia().then(() => {
    render();
    connect();
  });

  // Brighter, larger buttons on clients' pictures, for people who find red
  // and green hard to tell apart. Remembered on this device.
  try {
    $('vividIcons').checked = localStorage.getItem('vividIcons') === 'yes';
  } catch {
    /* storage unavailable: standard colours */
  }
  document.body.classList.toggle('vivid-icons', $('vividIcons').checked);
  $('vividIcons').addEventListener('change', () => {
    document.body.classList.toggle('vivid-icons', $('vividIcons').checked);
    try {
      localStorage.setItem('vividIcons', $('vividIcons').checked ? 'yes' : 'no');
    } catch {
      /* not remembered for next time */
    }
  });
})();
