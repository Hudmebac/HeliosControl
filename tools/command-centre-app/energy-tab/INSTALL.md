# Energy tab — `energy-tab` branch

The tab, the nav entry, the title and the service startup are a single commit on
top of Command Centre's `main` (`6f25771`). It touches only:

```
src/main/energy-server.mjs        new  (the local inverter service)
src/main/energy-view.html         new  (the status page it serves)
src/main/main.js                  start/stop the service, token, no silent mock
src/main/ipc.js                   +10  the one channel the tab needs
src/main/preload.js               +3   bridge for that channel
src/renderer/index.html           +1   sidebar entry
src/renderer/js/app.js            +3   view import, VIEWS, TITLES
src/renderer/js/api.js            +3   client side of that channel
src/renderer/js/views/energy.js   new  the Energy view
```

## Apply it as a branch

```bat
curl -L -o "%TEMP%\energy-tab.patch" ^
  https://raw.githubusercontent.com/Hudmebac/HeliosControl/main/tools/command-centre-app/energy-tab/energy-tab.patch

cd /d F:\HeliosCommandCentre
git status                      rem must be clean
git checkout -b energy-tab
git am "%TEMP%\energy-tab.patch"
npm start
```

Then, if you want it on GitHub:

```bat
git push -u origin energy-tab
```

If `git am` complains about identity, set it once:
`git config user.name "Hudmebac"` / `git config user.email "you@example.com"`.

## Nothing is simulated behind your back

- With no inverter configured the service **does not start**, and the tab says
  so. There is no fallback to invented numbers, and the server has no implicit
  mock mode any more: no `mode`, no `inverterHost`, no `givtcpUrl` is an error,
  not a simulation.
- The app never serves simulated data: `"mode": "mock"` is ignored, so Helios
  Control always retrieves real readings from this service.
- `node src/main/energy-server.mjs --mock` still exists as a standalone dry run.
  Its readings carry `mock: true`, so the page shows a red **Simulated** pill and
  Helios Control shows a "Simulated data" alert rather than believing them.

## Where the token lives

In the OS secret store with your other credentials — DPAPI on Windows, under the
label `energy-service-token`. There is no token file. If Windows cannot encrypt,
the token is generated for that run and only kept in memory; the log says so.

The Energy tab gets its address and token from the main process, so there is
nothing to type. To point Helios Control at the service, press **Copy token** in
the tab (it goes to the clipboard) and paste it into Settings → Data Source →
Command Centre alongside `http://<pc-ip>:8484`.

## Turn on real readings

Add to the app's settings (`data/state.json`, key `settings.energy`):

```json
"energy": {
  "inverterHost": "192.168.1.50",
  "mode": "modbus",
  "inverterSerial": "FA2411G150",
  "port": 8484,
  "refreshSeconds": 15
}
```

`inverterSerial` is optional but worth setting: readings whose serial does not
match are **refused** rather than shown, so a second inverter on the LAN — or a
simulated source — can never be mistaken for yours. The log and `/api/health`
name the serial that disagreed.

or, if GivTCP already owns the dongle:

```json
"energy": { "givtcpUrl": "http://192.168.1.50:8099", "mode": "givtcp" }
```

Only one client may talk to port 8899: stop GivTCP if you use `modbus`.

### Schedules (timed charge / discharge / export) read locally

Helios Control asks these pages' schedules from the cloud, which is what a
throttled key blocks. Command Centre can answer instead, but only through
GivTCP — the Modbus source supplies live readings and nothing else:

- GivTCP running on the PC with its web API reachable, e.g.
  `http://127.0.0.1:8099` (set `givtcpUrl` above rather than `inverterHost`);
- `inverterSerial` set, so the serial is known before any cloud call succeeds.

With that, `/api/presets/timed-charge`, `/api/presets/timed-discharge` and
`/api/presets/timed-export` return the same shape as GivEnergy's own presets
endpoint, and the pages use them when the cloud refuses. Without GivTCP the
service answers `501` and the app falls back to the cloud for those pages.
Saving a schedule still goes to the cloud in this version.

From outside the house, put a tunnel in front of 8484 (Cloudflare Tunnel or
Tailscale) and use the tunnel's HTTPS address in Helios Control.

## If the tab is blank

| Symptom | Cause |
| --- | --- |
| "The energy service is not running" | Nothing configured yet — see above |
| "Could not reach the energy service" | Did not start, or 8484 is taken; the log names the reason |
| `500` in the frame | `energy-view.html` was not copied beside the server |
| Numbers never change | The inverter is not answering; the page shows **Stale** and the last reading's age |
| Red **Simulated** pill | `mode: "mock"` — that data is generated |
| Test connection says `via mock — inverter MOCK000000` | No `inverterHost`/`givtcpUrl` is set, so nothing is being read |
| `inverter … not FA2411G150` in the log | Something else answered the address (wrong host, GivTCP on another inverter, or a mock source) |

### Battery options and writing schedules back

The Battery Options page and the "apply" button on the schedule pages write to
the inverter through Command Centre. Writes are **off by default**, because the
service is reachable on your LAN:

```json
"energy": {
  "givtcpUrl": "http://127.0.0.1:8099",
  "mode": "givtcp",
  "inverterSerial": "FA2411G150",
  "allowWrites": true
}
```

- `GET /api/battery-options` reads reserve, charge target and discharge target
  from GivTCP (`Battery_Reserve`, `Charge_Target_SOC`, `Discharge_Target_SOC`).
- `POST /api/battery-options` writes those three registers.
- `POST /api/presets/{id}` writes the charge or discharge slots; unused slots are
  written as `00:00-00:00`, which is how GivEnergy disables one.
- With `allowWrites` absent the service answers **403** and says which setting to
  change; nothing is written.

### Check the register names before trusting local reads or writes

```bat
curl -H "Authorization: Bearer <token>" http://127.0.0.1:8484/api/givtcp/keys
```

Reads the inverter through GivTCP once and reports, for all 23 register names the
service uses (charge and discharge slots 1-3, both enable flags, and the three
battery options):

- `foundCount` / `expectedCount` - how many it found.
- `found` - each register with `foundAs` (the key `/readData` used), `write` (the
  name a write sends) and `viaAlias`. A register found only through an alias such
  as `battery_pause_soc` counts as found, because the readers try every alias.
- `missing` - registers no alias matches; anything needing these fails.
- `availableKeys` - every key `/readData` returned, so the right names can be
  matched up by eye.

A name reported under a different spelling is the important case: reads ignore
case and still work, but a write sends the name as written here, so it can be
refused. Send me `found` and `availableKeys` and the mapping can be corrected.

In Helios Control the same check is Settings -> Data Source -> **Check GivTCP
register names**.
