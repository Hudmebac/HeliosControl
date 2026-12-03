# Energy tab — `energy-tab` branch

The tab, the nav entry, the title and the service startup are a single commit on
top of Command Centre's `main` (`6f25771`). It touches only:

```
src/main/energy-server.mjs        new  (the local inverter service)
src/main/energy-view.html         new  (the status page it serves)
src/main/main.js                  +79  start/stop the service, stable token
src/renderer/index.html           +1   sidebar entry
src/renderer/js/app.js            +3   view import, VIEWS, TITLES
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

## What happens on start

- The service listens on `0.0.0.0:8484` (LAN-visible, bearer token required).
- **Mock mode until configured** — with no `settings.energy.inverterHost` or
  `givtcpUrl` the numbers are simulated, so the tab has something to show. The
  log says so on every start.
- The token is generated once and kept in `data/energy-token.txt` (override the
  data directory with `HELIOS_DATA_DIR`). The Energy tab asks for it once.
- Failures are logged, never fatal: a busy port or a missing adapter still lets
  Commands Centre open.

## Turn on real readings

Add to the app's settings (`data/state.json`, key `settings.energy`):

```json
"energy": {
  "inverterHost": "192.168.1.50",
  "mode": "modbus",
  "port": 8484,
  "refreshSeconds": 15
}
```

or, if GivTCP already owns the dongle:

```json
"energy": { "givtcpUrl": "http://192.168.1.50:8099", "mode": "givtcp" }
```

Only one client may talk to port 8899: stop GivTCP if you use `modbus`.

## Pointing Helios Control at it

Settings → Data Source → Command Centre, address `http://<pc-ip>:8484`, token
from `data/energy-token.txt`. From outside the house, put a tunnel in front of
8484 (Cloudflare Tunnel or Tailscale) and use the tunnel's HTTPS address.

## If the tab is blank

| Symptom | Cause |
| --- | --- |
| "Could not load …" | Service did not start — check the log line, and that 8484 is free |
| Token prompt returns | Token differs from `data/energy-token.txt` |
| `500` in the frame | `energy-view.html` was not copied beside the server |
| Numbers never change | Simulated data — no inverter configured yet |
