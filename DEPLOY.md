# Deploying Telehealth for Me

For whoever sets up the server this runs on. You should not need to read the code. The [README](README.md) covers day-to-day use.

## 1. At a glance

| | |
|---|---|
| **What it does** | Browser video visits for a therapy practice: a waiting room only the provider sees, then encrypted calls between browsers. |
| **Host or virtual machine** | Not decided yet for the new server. Today it runs directly on a Windows PC. It is internet-facing, so a virtual machine isolates it best from the other projects; if it goes in one, see "In a virtual machine" in section 4. |
| **Operating system** | Windows (in daily use) or Ubuntu (run by hand on a test virtual machine). Needs Node.js 18 or newer; developed on Node.js 22. Which one the new server uses: not decided yet. |
| **Runs as** | Any ordinary user; it needs no administrator rights. Which user on the new server: not decided yet. Caddy needs permission to listen on ports 80 and 443. |
| **Memory, disk, graphics** | Small: one Node.js process and one Caddy process. Not measured; expect well under 1 GB of memory and under 200 MB of disk. No graphics card. |
| **Bandwidth** | Calls that go through the built-in relay use this machine's internet connection in both directions, a few megabits per person. |

**Ports**

| Port | Protocol | Program | Who must reach it |
|---|---|---|---|
| 80 | TCP | Caddy | Internet (needed to issue the HTTPS certificate; redirects to 443) |
| 443 | TCP | Caddy | Internet (the web pages and the live connection to them) |
| 3478 | UDP | Node.js | Internet (connection helper and relay for audio and video) |
| 3478 | TCP | Node.js | Internet (the same relay, for clients whose network blocks UDP) |
| 3000 | TCP | Node.js | This machine only (Caddy passes requests to it). Listens on `127.0.0.1`. |
| 2019 | TCP | Caddy | This machine only (Caddy's own control port) |
| random high ports | UDP | Node.js | Nothing from the internet. The relay opens these on the machine's own network address and reaches them itself. Devices on the home network may use them. |

**Outbound internet access it needs**

- DNS lookups (it looks up its own domain name to learn the public address).
- Let's Encrypt, from Caddy, to issue and renew the certificate.
- UDP to clients' devices, for calls.
- `https://ntfy.sh`, only if the provider turns on phone notifications. Messages contain no client names.
- `github.com` and `registry.npmjs.org`, only when installing or updating.

## 2. Before installing

- **Git** and **Node.js 18 or newer** (with `npm`).
- **Caddy** (<https://caddyserver.com/download>). On Windows, put `caddy.exe` in the project folder.
- The domain name pointing at the server's public address: `telehealth.copperbeechcounseling.org`. It is kept current by a dynamic DNS service through a CNAME record; that updater is not part of this project. `copperbeechcounseling.com` is also owned and redirects to the `.org` name.
- Access to the router, to forward ports.
- A fixed address for the machine on the home network (today `192.168.50.100`).

## 3. Installing

```
git clone https://github.com/wrynn7-ctrl/telehealth-for-me.git
cd telehealth-for-me
npm install --omit=dev
npm run setup
```

`npm run setup` asks for the provider password (at least 12 characters) and the name clients will see. To run it without prompts, set `TELEHEALTH_PASSWORD` and `TELEHEALTH_PROVIDER_NAME` in the environment for that one command.

Then put the domain in the `Caddyfile` in the project folder, replacing `visits.example.com`:

```
telehealth.copperbeechcounseling.org {
	reverse_proxy 127.0.0.1:3000
}
```

The redirect for the `.com` name lives in the current server's own `Caddyfile`, which is not in this repository; copy that file from the current server.

On Windows, double-clicking `Telehealth.bat` does all of the above except the `Caddyfile` edit, then starts both programs.

**Moving from the current server:** copy the whole `data` folder and the `Caddyfile` across instead of running `npm run setup`. That keeps the password, two-factor sign-in and settings.

## 4. Network and firewall

**Router:** forward TCP 80, TCP 443, UDP 3478 and TCP 3478 to this machine. No other forwards.

**Firewall on the machine:** allow those same four inbound. Do not open 3000 or 2019.

**Certificates:** Caddy gets and renews them from Let's Encrypt by itself. It needs ports 80 and 443 reachable from the internet and stores the certificates in its own data folder.

**One Caddy for the whole machine:** only one program can own ports 80 and 443. If another project also needs them, run a single Caddy with one site block per domain, not one Caddy per project.

**Keep it away from:**

- **A VPN on the same machine.** Mullvad breaks calls unless `node` and `caddy` are excluded from the tunnel (split tunnelling). Tailscale and virtual-machine network adapters are ignored automatically.
- **The wrong network adapter.** At start, the server prints which adapter and address the relay is using. If it is wrong, set `lanAddress` in `data/config.json`.

**In a virtual machine** (this is how the test copy is set up):

- Give the virtual machine a bridged network adapter so it has its own address on the home network.
- In `data/config.json` set `"host": "0.0.0.0"`, `"publicUrl"` to the full `https://` address, and `"trustedProxies"` to the address of the machine running Caddy (the test copy uses `["192.168.50.100"]`).
- Caddy on the host passes the domain to the virtual machine's address on port 3000.
- Forward UDP and TCP 3478 on the router to the virtual machine, not the host.
- Two copies cannot share port 3478. The test copy, at `testtelehealth.copperbeechcounseling.org`, uses `"stunPort": 3479`, with UDP and TCP 3479 forwarded to it.

## 5. What it stores

Everything it writes is in the `data` folder inside the project (or the folder named by the `TELEHEALTH_DATA` environment variable). The folder is not in Git.

| File | Holds | If lost |
|---|---|---|
| `data/config.json` | Settings, the password hash, the two-factor secret, the phone-notification topic | Run `npm run setup` again, then set up two-factor sign-in, phone notifications and the Settings page again. No client data is lost. |
| `data/audit.log` | A line per event (sign-ins, admissions, removals, settings changes) with times. No names, messages or locations. It grows slowly and is never trimmed. | The history is gone. Keep it if the practice relies on it as a record. |
| `data/activity.json` | When and from where the last sign-ins happened | Nothing of consequence; it is recreated. |
| `data/lan-cert.json` | A self-made certificate for the home-network test mode | Recreated when that mode is next used. |
| `Caddyfile` | The domain names | Retype it (section 3). |
| Caddy's own data folder | The HTTPS certificates | Caddy fetches new ones. |

**Back up:** the `data` folder and the `Caddyfile`. Treat the backup as sensitive because of `config.json`.

**Deliberately not stored:** recordings, client names, chat messages, files sent in chat, waiting-room messages and locations. These exist only in memory and are gone when the person leaves or the server stops.

## 6. Running it

| | Windows | Ubuntu |
|---|---|---|
| **Start** | Double-click `Telehealth.bat` (starts Caddy too) | `npm start` in the project folder, and `caddy run --config Caddyfile` |
| **Stop** | Close the server window; `taskkill /im caddy.exe /f` for Caddy | `Ctrl+C` in each |
| **Start at boot** | Not set up; it is started by hand each day | Not decided yet; there is no service file in this repository |

- **Status:** `curl -I http://127.0.0.1:3000/` should answer `200`. From another computer, `node tools/security-check.js https://telehealth.copperbeechcounseling.org` checks the web pages, HTTPS and the relay from outside.
- **Logs:** the server prints to its own window (nothing is written to a log file unless you redirect it). A healthy start includes `Connection helper (STUN + relay) listening on UDP and TCP 3478` and `Relay self-test: OK`. The event history is `data/audit.log`.
- **Changing the Caddyfile while Caddy runs:** `caddy reload --config Caddyfile`.
- A restart ends any visit in progress and empties the waiting room.

## 7. Updating

```
git pull
npm install --omit=dev
```

Then stop and start the server. It reads its files only at start, so a restart is required. `main` is the version used with real clients; other branches are work in progress.

## 8. Secrets and configuration

All in `data/config.json`, readable only by the user that runs the server. Never commit this file or paste it anywhere.

| Value | What it is |
|---|---|
| `password` | The provider password, stored only as a scrypt hash. Changed with `npm run setup`. |
| `totp` | The two-factor sign-in secret. Present only if it is turned on. `npm run setup -- --disable-2fa` removes it if the phone is lost. |
| `phone` | The ntfy server and topic name for phone notifications. The topic works like a password. Present only if turned on. |
| `turn` | Details of an outside relay, including its secret. Not used today (`null`). |

Relay passwords and sign-in sessions are created fresh at each start and exist only in memory.

The remaining values in that file are ordinary settings; the table at the end of the README lists each one. Most are changed from the Settings button on the provider page.

Environment variables, all optional: `TELEHEALTH_DATA` (where the data folder is), `TELEHEALTH_PASSWORD` and `TELEHEALTH_PROVIDER_NAME` (for setup without prompts), `TELEHEALTH_NTFY_SERVER` (a different notification server).

## 9. Sharing the machine

- **Ports it must own:** 3478 (UDP and TCP) and 3000 (TCP, this machine only). Caddy owns 80, 443 and 2019. It does not use 8765.
- **The dictation server** (host, graphics card, TCP 8765, home network only): this project never connects to it and needs nothing from it. It does not use the graphics card.
- **Isolation that is needed:** this project is reachable from the internet, so port 8765 must not be reachable from wherever this runs. If this runs in a virtual machine, block the virtual machine's address from reaching the host's port 8765 in the host firewall. If this runs on the host, the dictation server must not listen on an address the internet can reach, and 8765 must never be forwarded on the router or added to Caddy.
- **The relay cannot be used to reach it:** it passes UDP only and refuses the machine's internal (`127.x`) addresses; the dictation server is TCP.
- **The other web server:** if it also needs ports 80 and 443, it shares the single Caddy (section 4). It needs nothing else from this project.

## 10. Checked and not checked

**Run on a real machine**

- Install, daily start with `Telehealth.bat`, Caddy with a real certificate, and real client visits on the Windows PC.
- UDP 3478 forwarded and working, including through the built-in relay.
- Updating with `git pull` and a restart, on Windows and on the Ubuntu test virtual machine.
- Running by hand on Ubuntu in a virtual machine behind the host's Caddy.
- `tools/security-check.js` against the live server (before the relay was replaced).

**Not checked**

- Starting at boot or running as a service, on either system.
- A fresh install on Ubuntu from the steps in section 3 exactly as written.
- Whether TCP 3478 is forwarded and reachable on the live server.
- Restoring from a backup, and moving the `data` folder to a new machine.
- Running alongside the dictation server or the other web server.
- Memory and disk use; the figures in section 1 are estimates.
- Running on the host of the new server versus in a virtual machine there: not decided yet.
