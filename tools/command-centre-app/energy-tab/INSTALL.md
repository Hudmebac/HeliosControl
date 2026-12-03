# Energy tab for Helios Command Centre

Adds a **side tab** that shows live inverter readings from the local energy
service. Five minutes of pasting, no dependency changes.

## 1. Copy three files

From the Helios Control repo, `tools/command-centre-server/`:

| File | Goes to |
| --- | --- |
| `energy-server.js` | `src\main\energy-server.js` |
| `energy-view.html` | `src\main\energy-view.html` (must sit beside the server) |
| `energy.js` (this folder) | `src\renderer\js\views\energy.js` |

## 2. Start the service from the main process

In `src\main\main.js`, near the other startup work:

```js
import { startEnergyServer } from './energy-server.js';

const energy = await startEnergyServer({
  port: 8484,
  mode: 'modbus',            // 'mock' to try it without an inverter
  inverterHost: '192.168.1.50', // the GivEnergy dongle on the LAN
  staleAfterSeconds: 60,
});
// console.log(`Energy service on ${energy.url} token ${energy.token}`);
```

and on quit, before the app exits:

```js
await energy.close();
```

`src/main/energy-server.js` and `energy-view.html` must be packaged together —
`build.files` already includes `src/**/*`, so this needs no change. See
`tools/command-centre-server/README.md` for the register/adapter rules
(one client on port 8899 only).

## 3. Add the nav button

`src\renderer\index.html`, inside `<nav class="nav">`, after **Dashboards**:

```html
<button class="nav-item" data-nav="energy"><span class="nav-glyph">⚡</span>Energy</button>
```

## 4. Register the view

`src\renderer\js\app.js`:

```js
import * as energyView from './views/energy.js';   // with the other view imports
```

```js
const VIEWS = {
  dashboard: dashboardView,
  energy: energyView,        // <- add
  devices: devicesView,
  ...
};
```

```js
const TITLES = {
  dashboard: 'Dashboards',
  energy: 'Energy',          // <- add
  devices: 'Devices',
  ...
};
```

## 5. First run

```bat
cd /d F:\HeliosCommandCentre
npm start
```

Open **Energy**. The page asks for the token once — the same token the service
printed, or the one Helios Control uses — and remembers it. To skip the prompt,
put it in the URL box:

```
http://127.0.0.1:8484/view?token=<token>
```

That URL field is remembered per machine, so a second PC can point at
`http://192.168.1.10:8484/view` instead.

## What the tab shows

Home, solar, grid and battery power; today's totals; and the service's own
health (source, age of the reading, last error). It refreshes every 5 s and
marks a stale reading with a banner instead of blanking.

## If it is blank

| Symptom | Cause |
| --- | --- |
| "Could not load …" | Service not started, or the port differs from `port:` above |
| Token prompt keeps returning | Token mismatch — copy it again from the service output |
| `500` in the frame | `energy-view.html` is not next to `energy-server.js` |
| Frame loads, no numbers | Inverter not answering — check the service's console output |
