# Command Centre energy service

One file that reads the inverter and serves it over HTTP, so Helios Control can
show live data at home or away without spending GivEnergy API calls.

| File | What it is |
| --- | --- |
| `energy-server.js` | The service. No required dependencies. |
| `energy-view.html` | The status page served at `/view`. |
| `energy-server.test.mjs` | Self-test: runs the service and drives it with Helios Control's real client. |

Copy `energy-server.js` **and** `energy-view.html` into `src/main/` — the service
reads the page from disk next to itself, and answers with a clear 500 if it is
missing. It implements
`docs/command-centre-contract.md` from the Helios Control repo.

## Try it now, without an inverter

```bash
node energy-server.js --mock
```

It prints a URL and a token. Paste both into Helios Control → Settings → Data
Source → Command Centre, then **Test connection**. Mock data is simulated but
moves like a real house: solar follows daylight, the battery absorbs the surplus
and the grid takes the remainder.

## The view

`GET /view` serves a self-contained status page: home, solar, grid and battery
power, today's totals, and the service's own health (source, age of the reading,
last error). It refreshes every 5 s, pauses while hidden, and shows a banner over
the last reading when the reading goes stale rather than blanking.

Open it in any browser on the PC or phone:

```
http://192.168.1.10:8484/view?token=<token>
```

The page stores the token and strips it from the address bar, so reloading does
not need it again.

Without touching Command Centre at all, **`Open Energy View.bat <token>`** opens
it as a frameless app window (Edge `--app`, falling back to the default browser):

```bat
"Open Energy View.bat" <token>
"Open Energy View.bat" <token> 192.168.1.10:8484
```

For the proper side tab, point a `BrowserView` at the same URL — no node
integration, and no CSP changes to the renderer:

```js
const view = new BrowserView({
  webPreferences: { contextIsolation: true, sandbox: true },
});
mainWindow.setBrowserView(view);
view.setBounds({ x: 0, y: 0, width: 340, height: 620 });
view.webContents.loadURL(`${energy.url}/view?token=${encodeURIComponent(energy.token)}`);
```

## Wire it into Command Centre

In `src/main/main.js`:

```js
import { startEnergyServer } from './energy-server.js';

// Keep the token in your existing DPAPI vault so it survives a restart.
const energy = await startEnergyServer({
  token: storedToken,            // or omit to generate a fresh one
  port: 8484,
  mode: 'modbus',                // 'mock' | 'modbus' | 'givtcp'
  inverterHost: '192.168.1.50',  // the dongle, for modbus
  staleAfterSeconds: 60,         // default: 3 refresh intervals, min 60
});
console.log(`Energy service on ${energy.url}`);
```

On quit:

```js
await energy.close();
```

Show `energy.url` and `energy.token` in the new side tab, with a copy button and
a "new token" action (`crypto.randomBytes(24).toString('base64url')`).
It listens on `0.0.0.0` so your phone can reach it on the LAN — Windows will ask
once to allow Node/Electron through the firewall; allow it on **private**
networks only.

## Reading the inverter

### Modbus, port 8899 (direct)

```bash
npm install givenergy-modbus     # Node 22+; Electron 45 bundles Node 22
node energy-server.js --modbus 192.168.1.50
```

The service loads that library only in modbus mode, so mock and GivTCP modes
still have zero dependencies. It handles the dongle's non-standard framing,
60-register aligned reads, heartbeats and reconnects for you.

Sanity checks, from the registers it decodes:

| Reading | Register |
| --- | --- |
| Battery state of charge | IR 59 |
| Battery power, + charging / − discharging at the register | IR 52 |
| Grid power, + export / − import | IR 30 |
| Solar power | IR 18 + IR 20 |
| House load | IR 42 |
| Today: solar / import / export | IR 17+19 / 26 / 25 |
| Today: battery charge / discharge / AC charge | IR 36 / 37 / 35 |

Two things will save you an evening:

- **One client only.** The dongle cannot serve two TCP connections. Do not run
  this while GivTCP is also pointed at the same inverter.
- **Packaged app.** If you get *"needs the givenergy-modbus package"* only after
  `electron-builder`, the dependency did not make it into the build — check that
  `files` in your build config includes `node_modules`.

### GivTCP, port 8099 (if it is already running)

```bash
node energy-server.js --givtcp http://192.168.1.50:8099
```

This is the easier option when GivTCP already owns port 8899: it has done the
register decoding and dongle quirks already. Field names are found by name
anywhere in the response, so GivTCP's version-to-version nesting differences
(`Power.Power.x` vs `Power.x`) do not matter.

If charge and discharge look inverted, pass `batterySign: 'positive-charge'`
to `startEnergyServer` (or check the sign convention of your GivTCP version).

## From away from home

Put the service behind a tunnel — Cloudflare Tunnel, Tailscale, or similar —
rather than port-forwarding 8484 to the internet. The token is a bearer
credential stored in the browser, so:

- terminate TLS at the tunnel,
- use a long random token,
- rotate it in Command Centre if a device is lost.

Restrict `allowedOrigins` to your app origins (`['https://…']` instead of the
default `['*']`) once you are not debugging.

## Endpoints

| Route | Purpose |
| --- | --- |
| `GET /api/health` | Cheap. Source, serial/model, plus `status`, `stale`, `ageSeconds` and `lastError`. Never reads the inverter. |
| `GET /api/snapshot` | The live reading, from the warm cache. **503 once it is older than `staleAfterSeconds`.** |
| `GET /view` | The status page. No auth: it contains no reading and no token. |
| `GET /` | Service name and version, no auth. |

All `/api/*` routes need `Authorization: Bearer <token>`, answer `OPTIONS`
preflights, and send `Cache-Control: no-store`.

The service reads the inverter every `refreshSeconds` (default 15) and answers
from that cache, so several browsers share one read and none of them wait on
hardware.

## When the inverter goes quiet

Every reading is stamped with **when the inverter produced it**, not when the
service was asked for it. That matters because the Modbus library keeps handing
back its last snapshot after the socket drops — so "the read succeeded" is not
the same as "the reading is live".

| Age of the reading | What happens |
| --- | --- |
| Under `staleAfterSeconds` | `/api/snapshot` returns 200 with `ageSeconds`. |
| Over it | `/api/snapshot` returns **503** with `stale: true`, the `lastReading`, and the cause in `detail`. |
| Always | `/api/health` reports `degraded`, `stale: true`, `ageSeconds` and `lastError`, so an uptime monitor notices too. |

A stale reading is never re-stamped as fresh: two requests a minute apart return
the same `lastReading.timestamp`.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| Helios Control says *rejected the access token* | Token mismatch — copy it again from the side tab. |
| *Could not reach Command Centre* | Service not running, wrong IP/port, or a firewall. |
| Works on the PC, not the phone | Wrong address — use the PC's LAN IP, not `localhost`. |
| 503 *No reading yet* | The inverter has not answered since startup; `detail` has the reason. |
| 503 *No live reading* | The connection dropped. The body carries `lastReading` and the error in `detail`. |
| Health says `degraded` | The reading is older than `staleAfterSeconds`. |
| CORS error in the browser | Add the app's origin to `allowedOrigins`. |

## Not implemented

History, presets and EV charger commands are deliberately out of scope: the
contract reserves those routes, and EV commands are likely to stay cloud-only.
