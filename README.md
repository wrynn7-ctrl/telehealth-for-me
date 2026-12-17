# Telehealth for Me

A private video-visit app that runs in the browser and is hosted on your own Windows computer.

- **Clients** open one link, type their name and land in a waiting room. They see nobody and nobody sees them, except you.
- **You** sign in at `/provider`, see who is waiting, and admit (or turn away) each person.
- Sessions can be one-on-one or a small group (up to 8 people including you).
- Anyone in the session can share their screen.
- Audio, video, screen sharing, chat messages and files travel encrypted directly between the browsers. They do not pass through the server, and nothing is recorded or stored.

Setting up or moving the server? [DEPLOY.md](DEPLOY.md) lists what it needs from the machine: ports, firewall, storage, backups and how to run it.

## What "HIPAA compliant" means here

No software is HIPAA compliant on its own. Compliance depends on how you run it, and it is your responsibility as the covered entity. This app supplies the technical safeguards; the checklist below covers the parts only you can do.

**What the app does**

| Safeguard | How |
| --- | --- |
| Encryption in transit | HTTPS for every page; audio/video encrypted browser-to-browser (WebRTC DTLS-SRTP) |
| Access control | Password-protected provider page; clients can do nothing until you admit them |
| Automatic logoff | An open provider page signs out after 60 idle minutes (nobody in session or waiting, no activity); a closed page's sign-in ends after 15 minutes; every sign-in ends after 12 hours regardless |
| Sign-in protection | Password stored only as a salted scrypt hash; optional two-factor codes from an authenticator app; lockout after 5 wrong attempts in 15 minutes |
| Audit log | `data/audit.log` records sign-ins, failed sign-ins, admissions, removals and session ends, timed in the server computer's time zone |
| Minimum data | No client accounts, no recordings, no chat history. Client names live in memory only while they are connected and are never written to disk, including the audit log |
| No third parties | No analytics, no outside scripts or fonts, and a built-in STUN server so no outside company is involved in connecting calls |

**What you must do**

- [ ] Turn on BitLocker (full-disk encryption) on the host computer and use a strong Windows password with screen lock.
- [ ] Keep Windows, Node.js and Caddy up to date.
- [ ] Use a long, unique provider password that you use nowhere else.
- [ ] Turn on two-factor sign-in (see below).
- [ ] Keep the computer physically secure, and review `data/audit.log` periodically.
- [ ] Complete your own HIPAA risk analysis and document this system in it.
- [ ] Get client consent for telehealth as your licensing board and state require.
- [ ] If you add any outside service that touches visit traffic (a tunnel, a hosted TURN relay), sign a Business Associate Agreement with it first.

## Setup on Windows

You need a domain name (about $12/year) and access to your router's settings.

### 1. Install the software

1. Install **Node.js LTS** from <https://nodejs.org>.
2. Download **Caddy** for Windows from <https://caddyserver.com/download> and put `caddy.exe` in this folder.
3. Double-click **`Telehealth.bat`**. A black window opens and stays open; that window is the server. The first time, it installs one dependency and asks you to choose your provider password (at least 12 characters) and the name clients will see for you.

To change the password later, open a terminal in this folder and run `npm run setup`, then restart `Telehealth.bat`.

### 2. Point your domain at your computer

1. At your domain registrar, create an **A record** (for example `visits.yourdomain.com`) pointing to your home or office public IP address. If your internet provider changes your IP from time to time, use your registrar's or router's Dynamic DNS feature to keep it current.
2. In your router, forward these ports to the host computer:
   - **TCP 80** and **TCP 443** (the web pages; port 80 is needed to issue the HTTPS certificate)
   - **UDP 3478** and **TCP 3478** (lets browsers connect audio and video, directly or through the built-in relay; the TCP one is for clients whose network blocks UDP)
3. Allow the same ports through Windows Defender Firewall (Windows usually prompts the first time each program runs; choose "Allow").

### 3. Turn on HTTPS

1. Open `Caddyfile` in Notepad and replace `visits.example.com` with your domain.
2. Double-click `Telehealth.bat`. It starts Caddy for you in a second, minimized window titled "Telehealth HTTPS - Caddy", and Caddy obtains the HTTPS certificate on its own. (If Caddy is already running, it is left alone.)

### 4. Use it

- Your page: `https://visits.yourdomain.com/provider`
- Your clients' link: `https://visits.yourdomain.com/`

Both windows that `Telehealth.bat` opens (the server and Caddy) must stay open, and the computer must be awake (set Windows to never sleep while plugged in), whenever you see clients.

### Testing from another device on your own network

Opening `http://<this computer's address>:3000` from another device does not work, by design:

- The server only accepts connections from the computer it runs on, so the unencrypted port is never exposed.
- Browsers block the camera and microphone on any page that is not HTTPS (the one exception is `localhost` on the same computer).

To test on your network before your domain is ready, no Caddy needed:

1. Close the server window if it is open, then double-click **`Telehealth-LAN-test.bat`** instead of `Telehealth.bat`.
2. The window prints an address such as `https://192.168.1.50:8443/`. Open exactly that on the other device, including `https` and `:8443`.
3. The browser warns about the certificate once, because it is made by this computer rather than a public authority. Choose **Advanced**, then **Continue**.
4. If the page does not load at all, Windows Firewall is blocking it. Allow Node.js on Private networks when Windows asks.

Sign in as the provider on the host computer as usual (`http://localhost:3000/provider`).

This is for your own devices only. Clients should always use your real domain, which has a proper certificate and no warning. Use `Telehealth.bat` for real visits.

## Two-factor sign-in

With this on, signing in needs your password and a six-digit code from an authenticator app on your phone, so a stolen password alone is not enough.

1. On the server computer, sign in at `http://localhost:3000/provider`.
2. Under **Two-factor sign-in** in the left panel, click **Turn on**.
3. Scan the QR code with Google Authenticator, Microsoft Authenticator or Authy, then type the code the app shows.

Good to know:

- It can only be turned on or off from the server computer itself, never through your public address.
- Each code works once. If a code is refused, wait for the app to show the next one.
- The codes depend on the clock. Keep Windows set to automatic time.
- **Lost your phone?** On the server computer, open a terminal in this folder, run `npm run setup -- --disable-2fa`, restart `Telehealth.bat`, sign in with your password and set it up again.

## What clients can do while waiting

Under their camera preview, clients have four buttons:

- **Mute**, **Stop camera** and **Switch camera** work exactly as they do in a session, and whatever they choose carries in with them. Someone who mutes while waiting is still muted when admitted.
- **Test devices** opens a short check:
  - **Camera:** confirms a picture is being produced.
  - **Microphone:** a level bar that moves as they speak, and a tick once sound is picked up.
  - **Speakers:** plays three notes and asks whether they heard them.
  - **Connection:** checks that their network can reach your server's connection helper. A failure here is the same thing that leaves a call stuck on "Connecting…", so it warns them before the visit starts.

The test runs entirely on the client's device. Nothing is recorded, and you are not sent the results.

## Waiting room heading

Clients see "Welcome to the Copper Beech Counseling waiting room." at the top of the waiting room. Change the wording under **Settings → Waiting room → Heading clients see**.

## Waiting room messages

You can exchange short notes with people before admitting them.

- **Chat with one person:** click **Chat** on their row in the waiting room. They can reply, and a reply shows as **Chat (1 new)** with a chime.
- **Message everyone waiting:** the button above the list sends one note to all of them. Each person receives it privately.
- **One-tap message:** a ready-made note appears as a button under the typing box. It starts as "I will be with you in about 5 minutes. Thank you for your patience." Change the wording under **Settings → Waiting room messages**, or leave it empty for no button.
- **People waiting only ever talk to you.** They cannot see or message each other, and cannot see who else is waiting. Chat that everyone sees exists only inside a session.
- These notes pass through your server, because there is no direct connection to someone until they are admitted. They are held in memory only, never written to disk or the audit log, and are discarded when the person is admitted or leaves. They do not carry over into the session chat.
- Anyone with your link can reach the waiting room and write to you, so replies are limited to 300 characters, 6 a minute and 30 per wait.

## Requesting a client's location

When a client is somewhere other than home, you can ask them to share where they are, so help could be sent to the right place in an emergency.

- **Asking:** click **Request location** on their row, in the waiting room or in the session. Nothing is requested unless you click it.
- **On their side:** a box explains that you are asking and why, with **Share my location** and **Not now**. If they agree, their browser shows its own permission prompt as well.
- **What you see:** the time it was shared, the coordinates, and how accurate they are, with **Copy** and **Open in maps**. If they decline, or their device cannot provide a location, the row says so. **Ask again** sends a fresh request.
- **Who sees it:** only you. In a group session, other participants never receive it.
- **How long it is kept:** in memory until that client leaves, then forgotten. It is never written to disk. The audit log notes that a request was made and how it was answered, without the coordinates.
- **Open in maps** opens Google Maps at those coordinates in a new tab. That sends the coordinates, but not the client's name, to Google. Use **Copy** if you would rather not.
- Accuracy depends on the client's device: a phone with GPS is usually within a few metres, a desktop computer may only be accurate to the neighbourhood or town. The figure shown tells you which.

## Hiding the side panel

On a computer, the arrow tab halfway down the edge of the left panel hides it, so the video fills the whole window. Click the tab again to bring the panel back.

- While the panel is hidden, the tab turns green and shows how many people are waiting.
- A security alert brings the panel back by itself.
- The choice is remembered on that computer.

## Muting a client or turning off their camera

During a session, each client's picture on your screen has two small round buttons in its top-left corner: a microphone and a camera. They are **green** while that is on and **red with a line through it** while it is off.

- **Press a green button** to mute that person or turn their camera off straight away. They see a message saying you did it, and they cannot turn it back on themselves. Turning a camera off also stops their screen share. Everyone else's device stops playing that person's sound or picture as well.
- **Press a red button** to ask them to turn it back on. They get a question on their screen ("Your provider is asking you to unmute") and choose **Unmute** or **Not now**. You can never switch someone's microphone or camera on for them; only they can.

Once you have asked, the block is lifted, so they can also turn it back on later with their own button. If a client muted themselves, the button is red too, and pressing it asks them in the same way. Clients do not have these buttons and cannot mute each other.

If red and green are hard to tell apart, open **Settings** and turn on **High-visibility buttons**. The buttons become larger and as vivid as possible, with a bold line through anything that is off. This is remembered on that device.

The audit log notes that a participant was muted, had their camera turned off, or was asked to turn something on. As always, no names are written.

## If a client's call will not connect

After you admit someone, they see a pop-up while their call connects: "Connecting to (your name), thank you for your patience." It closes by itself as soon as they can see and hear you.

If the call has still not connected after 30 seconds, the pop-up changes to:

> Sorry, we are having trouble starting the session. Please try again. If you are unable to connect after 3 tries, please call (number) to speak with (name) directly.

with a **Try again** button that takes them back to the start to rejoin. On a phone, the number can be tapped to call.

Under **Settings → Connection settings** you can change:

- the connecting message (leave it empty for the standard one);
- who to call (leave it empty to use your name; a group practice might put "the front desk" or "technical support");
- their phone number (with no number, clients are only asked to try again);
- how many seconds to wait before the troubleshooting message appears (10 to 300).

## Session timer

A small timer in the top right corner of your video area counts up from the moment you admit the first client, and disappears when the last client leaves or you end the session. Only you see it. Refreshing the provider page does not reset it, and admitting more people to a group does not restart it.

## Chat and files

During a session, anyone can click **Chat** to send messages and files.

- Messages and files go to **everyone in the session**. In a group, there is no private message to one person.
- They travel over the same encrypted browser-to-browser connection as the video. They never pass through the server and are not stored anywhere.
- A received file shows a **Save file** link; nothing is saved to the computer until the person clicks it. Files can be up to 100 MB each.
- A client's chat is gone when they leave. Yours stays on screen after the session ends, so you can still save a file, and is cleared when you admit the first person of the next visit.
- Someone who joins partway through does not see earlier messages.
- If you need a record of what was said or sent, save or copy it during the visit into your own records system.

## Settings on the provider page

The **Settings** button at the bottom of the left panel opens session settings.

- **Video codec** – the video format everyone in a session is asked to use. The default is VP9, which gives a sharper picture than VP8 at the same connection speed. H.264 is easiest on phones; AV1 gives the best quality but needs a recent, fast device. A change applies to everyone in the session immediately and is kept for future sessions. A device that cannot use the chosen codec falls back to one it shares with the other person, and the pop-up shows which codec is really in use for each person.
- **Noise suppression** – filters background noise on everyone's microphone. On by default. Turn it off if quiet speech or the ends of sentences are being cut off.
- **Echo cancellation** – stops people hearing their own voice come back. On by default. Only turn it off when everyone in the session is wearing headphones.

The two sound switches apply to everyone in the session immediately (with a split-second gap in sound while each microphone restarts) and are kept for future sessions. Voice is always sent at high quality (up to 64 kbps).

## Notifications

- **Someone enters the waiting room:** a chime, a count in the browser tab, and a desktop pop-up. For the pop-up, click **Turn on desktop notifications** on the provider page once and choose Allow. The pop-up never includes the client's name, because Windows keeps notifications in its history.
- **Someone signs in as provider, or fails to, while you are signed in:** a red alert at the top of the left panel, plus a pop-up.
- **Sign-in activity** in the left panel shows when and from where the previous sign-in happened, and how many failed attempts came before your current one.

The three above need the provider page to be open. For alerts when you are away from the computer, use phone notifications.

### Phone notifications

Sends a message to your phone when someone enters the waiting room, when someone signs in as provider, and on failed sign-in attempts (at most one every 10 minutes). It works whether or not the provider page is open.

1. Install the free **ntfy** app on your phone (App Store or Google Play).
2. On the server computer, sign in at `http://localhost:3000/provider` and under **Phone notifications** click **Turn on**.
3. In the ntfy app, subscribe to the topic name shown on screen.
4. Click **Send test message** and check that it arrives.

What to know before turning it on:

- Messages travel through ntfy.sh, an outside service. They never contain a client's name or anything about a visit, only text such as "Someone is in your waiting room."
- The topic name works like a password: anyone who has it can read those messages. It is only shown on the server computer.
- It can only be turned on or off from the server computer.

## A typical visit

1. Sign in at `/provider` and allow the camera and microphone.
2. When a client opens your link and enters their name, they appear under **Waiting room**. You hear a chime and the browser tab shows the count.
3. Click **Admit**. Admit more people for a group session.
4. Use **Share screen** as needed. Clients can share too.
5. Click anyone's picture (including your own) to show them large; click again to go back. Your own picture appears as a small picture in the corner by default. The **My picture** menu switches between small corner, full size beside everyone else, and hidden; others see you the same either way, and the choice is remembered on that device. **Stop camera** is what stops others seeing you.
6. Use the **Quality** menu (Low 480p, Medium 720p, High 1080p) to set the quality of the video you send. Each person sets their own. Lower settings help on slow connections. Each picture's label shows the size actually arriving (for example `Alice · 360p`), so you can see the change take effect within a few seconds. The setting is an upper limit: the browser automatically sends a smaller picture when the connection or computer cannot keep up.
7. Click **End session for everyone** when done, then **Sign out** at the end of the day.

If you refresh the page or briefly lose your connection, clients stay in the session for one minute while you reconnect.

## Good to know

- **Built-in relay.** Many networks, including most mobile data connections, stop two browsers from connecting directly. The server includes a relay on port 3478 that passes the audio and video along in that case. The relay only handles encrypted data and cannot see or hear a visit. It needs the UDP 3478 port forward and firewall rule from the setup steps; without them, calls from outside your network stay on "Connecting…". Relayed calls use this computer's internet connection in both directions.
- **Relay over TCP.** The relay also listens on TCP 3478. Some hospital, school and office networks block UDP completely; a client there is carried over TCP instead, automatically. This needs TCP 3478 forwarded and allowed too. A network that only lets web traffic (ports 80 and 443) out still cannot connect.
- **Relay passwords.** Nobody can use the relay without a password. Each person is given their own when they are admitted (the provider when signing in), and it stops working after `maxSessionHours`. People in the waiting room are not given one. The relay is part of this project (`server/turn.js`) and needs no extra program.
- **Limits against misuse.** One internet address can have at most 5 people in the waiting room and can enter it 8 times a minute; the waiting room holds 25 in total; the server accepts 120 open pages at once (the provider is never shut out); and a connection that does not ask to join within about 20 seconds is closed. A real household or group never comes near these.
- **Hiding internet addresses.** In a direct call, each side's browser can technically see the other's internet address. Setting `"relayOnly": true` in `data/config.json` sends every call through the relay so clients never see each other's addresses.
- **Group size.** Each person sends their video to every other person, so groups above about 6 need good upload speeds all round.
- **Phones.** Clients can join from a phone browser. A **Switch camera** button appears on any device with more than one camera. It opens a list of the cameras, named plainly ("Front camera", "Back camera", or the webcam's name), with a tick on the one in use; pick one to switch. On a phone the video fills the whole screen and the buttons sit behind a **Menu** button at the bottom; on the provider page the waiting room and settings open from a **Waiting room** button at the top. Screen sharing is not available on most phone browsers, so that button is hidden there.
- **Testing on the host computer itself.** `Telehealth.bat` opens `http://localhost:3000/provider` in your browser for you; `http://localhost:3000/` is the client page. Both work without Caddy for a quick check.

## Checking your server's security

`tools/security-check.js` tests the outside of your running server: HTTPS and security headers, the HTTP-to-HTTPS redirect, sign-in protections, path traversal, the WebSocket door, and the relay port. Run it from any computer (your own network is ideal) once the server and Caddy are running:

```
node tools/security-check.js https://telehealth.yourdomain.com
```

It never needs your password and changes nothing. Two deeper checks are off by default:

- `--lockout` proves the wrong-password lockout fires. It sends 6 bad passwords, which blocks sign-ins **from the computer you run it on** for 15 minutes, so don't run it right before seeing a client from that computer.
- `--flood` tries to enter the waiting room 12 times to prove one address is cut off at 5. Avoid during a real visit.

The relay check uses UDP 3478 by default; pass `--relay-host` / `--relay-port` if yours differ. The relay is also checked over TCP; a `WARN` there means TCP 3478 isn't forwarded, which only affects clients on networks that block UDP. A `FAIL` on the relay almost always means UDP 3478 isn't forwarded on the router or allowed in Windows Firewall — the usual cause of calls stuck on "Connecting…".

This only sees your server from the outside. It cannot judge the host computer's security (disk encryption, the Windows account, malware) or your password strength; those stay on the checklist above.

## Settings

Stored in `data/config.json` (created by setup). Restart the server after editing.

| Setting | Default | Meaning |
| --- | --- | --- |
| `port` | `3000` | Local port Caddy forwards to |
| `host` | `127.0.0.1` | Keep this so the unencrypted port is never reachable from outside |
| `stunPort` | `3478` | Port (UDP and TCP) of the built-in connection helper (STUN and relay); `0` turns it off |
| `builtInRelay` | `true` | Built-in relay on the `stunPort`; `false` leaves only STUN |
| `relayOnly` | `false` | `true` sends every call through the relay |
| `lanAddress` | `null` | This computer's network address for the relay; `null` detects it. Set it if the server window prints the wrong one (possible with Hyper-V or a VPN) |
| `turn` | `null` | Optional extra TURN relay, e.g. `{ "urls": ["turn:host:3478"], "secret": "..." }` |
| `providerName` | `Provider` | Name clients see for you |
| `trustedProxies` | `[]` | Addresses of other computers running Caddy in front of this server (only for setups where Caddy is on a different machine) |
| `videoCodec` | `vp9` | Preferred video codec (`vp9`, `vp8`, `h264`, `av1`, `auto`); normally changed from the Settings button |
| `noiseSuppression` | `true` | Microphone noise filtering for everyone; normally changed from the Settings button |
| `echoCancellation` | `true` | Microphone echo cancellation for everyone; normally changed from the Settings button |
| `startupUrl` | `null` | Page `Telehealth.bat` opens at start; `null` opens `http://localhost:3000/provider` |
| `publicUrl` | `null` | Client link shown on the provider page; `null` uses the domain in the `Caddyfile` |
| `pageIdleMinutes` | `60` | Idle time before an open provider page signs itself out. The sidebar shows the time this will happen |
| `idleMinutes` | `15` | How long a sign-in lasts after the provider page is closed |
| `maxSessionHours` | `12` | Longest a sign-in can last |

## How it is put together

```
server/server.js   web pages, sign-in, waiting room, call setup messages
server/stun.js     tiny built-in STUN server
server/setup.js    sets the provider password
public/            the pages clients and the provider see
data/              your config and audit log (created on first run, never committed)
```
