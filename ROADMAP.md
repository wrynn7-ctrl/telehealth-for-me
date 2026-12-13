# Ideas and to-do list

Nothing here is built or scheduled. It is a list of things to consider, grouped by theme. Effort is a rough guess: **S** = an evening, **M** = a few days, **L** = a real project.

## 1. Waiting room messages

- [x] **Message one person in the waiting room** (S). Provider types a short note to a single waiting client, for example "Running five minutes late". Shown on their waiting screen.
- [x] **Quick replies** (S). One-tap canned messages: "I'll be with you shortly", "Running 5 / 10 minutes late", "Please check your camera".
- [x] **Client can reply** (S). Optional. Lets a client say "I need to reschedule" without being admitted. Needs a length limit and a rate limit, since anyone with the link can reach the waiting room.
- [x] **Message everyone waiting** (S). One note to all waiting clients, for example "The office is closing early today".

Design note: before someone is admitted there is no browser-to-browser connection, so these messages have to pass through the server. They would be encrypted in transit and held in memory only, never written to disk, but unlike in-session chat they are not end-to-end.

## 2. What a good telehealth platform has that this one lacks

### Before the session
- [x] **Device check for clients** (M). Test camera, microphone and speakers, and whether the relay is reachable, before entering the waiting room. Prevents most "can you hear me?" starts.
- [ ] **Consent notice at check-in** (S). On hold pending research into the right way to do it. Open questions: what wording the state and licensing board require; whether consent should be a tick box at every visit or collected once and kept on file; and whether the record needs to name the client, which this app avoids storing. A first version was built and then removed (see the git history: "Add a consent notice clients must agree to at check-in"), so it can be restored and adapted once the approach is decided.
- [x] **Request a client's location** (S). The provider can ask a client to share their GPS location, with the client's agreement, for when they are not at home. Shown to the provider only and not stored. (No callback number: that lives in the EHR.)
- [ ] **Custom waiting room** (S). Practice name, a welcome message, and what to do if the provider is late.

### During the session
- [x] **Choose a camera from a list** (S). Pressing **Switch camera** opens a pop-up listing the available cameras by name, and the person picks one. Replaces the current behaviour of cycling to the next camera each press.
- [x] **Session timer** (S). Elapsed time for the provider, counting up in the top right corner.
- [ ] **Session timer alert** (S). An optional quiet alert at a set point (for example 45 minutes).
- [ ] **Connection quality indicator** (M). Show when someone's connection is weak, and say whose.
- [ ] **Audio-only fallback** (M). On a poor connection, drop video automatically and keep the voice.
- [ ] **Rejoin without re-admitting** (M). A client who drops for a few seconds comes straight back instead of returning to the waiting room.
- [x] **Provider controls** (S). Round microphone and camera buttons on each client's picture: green while on, red while off. The provider can mute someone or turn their camera off, and can ask them to turn it back on, but can never turn it on for them. A "High-visibility buttons" setting helps with colour blindness.
- [ ] **Raise hand** (S). A "raise hand" button for clients in group sessions.
- [ ] **Do not disturb** (S). Silence waiting-room chimes during a session while still showing the count.
- [ ] **Private chat in groups** (M). Message one participant instead of everyone.
- [x] **Backup phone number on failure** (S). A pop-up while the call connects; if it has not connected after a set time, the client is asked to try again and, after 3 tries, to call a contact. Message, contact name, phone number and wait are under Settings → Connection settings.

### Reliability
- [x] **Relay over TCP** (L). The relay now listens on TCP 3478 as well as UDP, so clients on networks that block UDP can connect.
- [ ] **Relay on port 443** (L). A few networks only let web traffic (ports 80 and 443) out. Reaching those needs the relay to share port 443 with Caddy (a custom Caddy build) or a second internet address.
- [x] **Replace the relay component** (M). The unmaintained `node-turn` library is gone; the relay is now part of this project (`server/turn.js`), with no extra program to install. coturn was the first choice but has no official Windows build.
- [ ] **Built-in dynamic DNS updater** (M). Keep the domain pointed at a changing home address without a separate program.
- [ ] **Server-offline alert** (S). A phone notification if the server stops or the domain stops resolving.
- [ ] **Update check** (S). Tell the provider when a newer version exists.

### Security (from the earlier review)
- [x] **Limit waiting-room knocks** (S). One address can have 5 people waiting and enter 8 times a minute.
- [x] **Relay password per person** (S). Everyone gets their own relay username and password, which expire after `maxSessionHours`.
- [x] **Cap total connections** (S). 120 open pages at most, silent connections closed after about 20 seconds.
- [ ] **Optional per-appointment links** (M). One-time links that expire, for providers who want them.
- [ ] **Independent security review** (L, costs money). Worth doing before recommending this to other clinicians.

### Accessibility and reach
- [ ] **Other languages** (M). Move all on-screen text into one file so it can be translated.
- [ ] **Keyboard and screen-reader pass** (M). A proper accessibility check of both pages.
- [ ] **Live captions** (L). See the plug-in list; hard to do without sending audio to an outside service.

### Deliberately left out
- **Recording.** Stored recordings are the single biggest liability in telehealth. Recommend never adding it to the core.
- **Scheduling, billing, intake forms, notes.** These belong in a practice-management system. At most, a plug-in could link out to one.

## 3. Optional modules

The goal: extra features live in the project but outside the core app, are written by the project owner, and are **off unless switched on**. A provider who never uses a whiteboard never loads a line of whiteboard code.

This is not a plug-in marketplace. There is no way to install a module from somewhere else. Someone who wants their own module has to copy (fork) the project and add it to their own copy.

- [ ] **Module layout** (M). A `modules/` folder in the project; each module is its own folder with its script, styles and a short description. The core app does not depend on any of them.
- [ ] **On/off switches** (S). A list in Settings (and `config.json`) of which modules are on. Everything is off by default. A module that is off is not sent to anyone's browser.
- [ ] **Attachment points in the core** (L). A small, fixed set of places a module can add to:
  - a button in the call controls
  - a panel beside or over the video
  - a section in the Settings pop-up
  - something on the waiting-room screen
  - its own messages over the existing encrypted browser-to-browser channel, so module data stays off the server like chat does
- [ ] **Per-module settings** (S).
- [ ] **Keep modules out of the core's way** (M). The core must work identically with every module off, and a broken module must not be able to stop a session from connecting.
- [ ] **First module as the template** (S). Something small, such as the session timer, to prove the layout before building larger ones.

### Module ideas
- [ ] Whiteboard / shared drawing
- [ ] Background blur or virtual background (hides a home office)
- [ ] Shared document or worksheet viewer (PDF both sides can see)
- [ ] Screen annotation while sharing
- [ ] Breathing or grounding exercise timer
- [ ] Simple games for child and play therapy
- [ ] Mood or symptom check-in scale at the start of a session
- [ ] Live captions

## 4. Making it easy for other therapists to install

### Packaging
- [ ] **Windows installer** (L). One download that installs Node.js, Caddy and the app, adds the firewall rules, and sets everything to start with Windows.
- [ ] **Run as a Windows service** (M). No command windows to keep open; restarts by itself after a crash or reboot.
- [ ] **Docker version** (M). For people with a NAS, mini PC or Linux box: one file that runs the app and Caddy together.
- [ ] **First-run setup page** (M). A wizard in the browser for domain, password, provider name and two-factor, replacing hand-editing of `config.json` and the `Caddyfile`.
- [ ] **Built-in connection check** (M). "Is my router set up correctly?" button that runs the security check and explains each failure. Would have saved most of the troubleshooting done on this project.
- [ ] **VPN and virtual-adapter warning** (S). Detect a VPN on the server at start-up and explain the split-tunnelling steps.
- [ ] **One-click update** (M).

### Before sharing it
- [ ] **Choose a licence** (S). The project is currently marked "UNLICENSED", which legally means nobody else may use it. MIT or AGPL are the usual choices; they differ in whether others must share their changes.
- [ ] **Plain disclaimer** (S). The software provides safeguards; each provider is responsible for their own HIPAA compliance, risk analysis and host security.
- [ ] **Setup guide for non-technical readers** (M). Domain, router, dynamic DNS, VPN and firewall, with screenshots.
- [ ] **Commit the automated tests** (M). The browser tests used during development live outside the project. Others need them to change the code safely.
- [ ] **Decide on support** (no code). Other people's routers and VPNs will generate questions. Decide whether that is an issue tracker, a short FAQ, or "as is".
- [ ] **Multiple providers or rooms** (L). A group practice would want one install with a room per clinician. This changes the core design and is only worth it if someone asks.
