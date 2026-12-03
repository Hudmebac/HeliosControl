# Helios Command Centre ↔ Helios Control contract

How the two parts talk. **Command Centre** runs on the home PC, reads the
inverter locally and serves this API. **Helios Control** is the UI, used at home
and (through a tunnel) away.

The point of the split: a local refresh costs **no GivEnergy API calls**, so it
is not limited by the monthly allowance.

```
Inverter (Modbus 8899 or GivTCP 8099)
        │
        ▼
Helios Command Centre  ──HTTP/JSON──▶  Helios Control
  (home PC, always on)                 (browser, home or away)
```

## Transport

| Item | Requirement |
| --- | --- |
| Base URL | Configurable in Helios Control, e.g. `http://192.168.1.10:8080` |
| Format | JSON (`Content-Type: application/json`) |
| Auth | `Authorization: Bearer <token>` on every endpoint, including the LAN |
| Cache | `Cache-Control: no-store` — readings must never be cached by the browser |
| CORS | Must allow the Helios Control origin(s) and the `Authorization` header |

`OPTIONS` preflights will be sent because of the `Authorization` header, so the
service must answer them with the CORS headers:

```
Access-Control-Allow-Origin: <the app's origin>
Access-Control-Allow-Headers: Authorization, Content-Type
Access-Control-Allow-Methods: GET, OPTIONS
```

Origins to allow in practice: the local dev address (`http://localhost:3000`)
and the deployed app origin.

## `GET /api/health`

Used by the **Test connection** button. Cheap — it should not poll the
inverter.

```json
{
  "status": "ok",
  "source": "modbus",
  "inverter": { "serial": "SA1234A567", "model": "hybrid_gen3" },
  "version": "1.0.0"
}
```

`source` is `"modbus"` or `"givtcp"`. Any 2xx with valid JSON is treated as
healthy.

## `GET /api/snapshot`

The live reading. This is the only endpoint Helios Control calls today.

Return the same shape Helios Control already renders (`RealTimeData` in
`src/lib/types.ts`), so no translation is needed:

```json
{
  "homeConsumption": { "value": 0.42, "unit": "kW" },
  "solarGeneration": { "value": 1.85, "unit": "kW" },
  "battery": {
    "value": 76,
    "unit": "%",
    "percentage": 76,
    "rawPowerWatts": -640,
    "energyKWh": 7.6,
    "capacityKWh": 10.2
  },
  "grid": { "value": 0.11, "unit": "kW", "flow": "importing" },
  "evCharger": {
    "value": "N/A",
    "unit": "kW",
    "status": "Disconnected",
    "rawStatus": "available",
    "sessionKWhDelivered": 0
  },
  "timestamp": 1764777600000,
  "rawHomeConsumptionWatts": 420,
  "rawSolarPowerWatts": 1850,
  "rawGridPowerWatts": -110,
  "rawBatteryPowerWattsFromAPI": -640,
  "inferredRawBatteryPowerWatts": -620,
  "today": {
    "solar": 4.21,
    "gridImport": 0.83,
    "gridExport": 1.44,
    "batteryCharge": 2.1,
    "batteryDischarge": 1.7,
    "consumption": 5.02,
    "acCharge": 0
  }
}
```

Rules that matter:

- `grid.flow` is `"importing"`, `"exporting"` or `"idle"`.
- `grid.rawGridPowerWatts`: **negative = importing**, positive = exporting.
- `battery.rawPowerWatts`: **negative = charging**, positive = discharging.
- `value` on `homeConsumption` / `solarGeneration` / `grid` is in kW.
- `timestamp` is epoch milliseconds of the reading.
- `evCharger` may be omitted when no charger exists; the app substitutes an
  "unavailable" card.
- `mock: true` means the reading is **simulated** — the service is running its
  mock source, not reading an inverter. The app must say so rather than present
  the numbers as live. Absent means real.
- `today` totals are kWh and may be omitted.

Helios Control validates that `battery.percentage` is a number and that `grid`
and `homeConsumption` exist, and rejects anything else with a clear message
rather than rendering a blank dashboard.

### When there is no live reading

If the reading is older than the service is willing to call live, answer:

```
503 Service Unavailable
{
  "error": "No live reading from the inverter; the last one is 4 minutes old.",
  "detail": "Inverter connection lost: socket hang up",
  "stale": true,
  "ageSeconds": 240,
  "lastReading": { ...the snapshot above... }
}
```

`lastReading.timestamp` must stay the time the inverter produced it; never
re-stamp it as now. Helios Control treats this as **stale data, not an error**:
it renders `lastReading` with a "showing the last reading" banner, so a brief
inverter outage does not blank the dashboard. Without `stale: true` and a
`lastReading` that looks like a snapshot, a 503 is shown as an error.

## Polling

Helios Control polls `/api/snapshot` at the interval chosen in Settings
(1–30 minutes) and pauses while its tab is hidden. Reading it more than once a
second is unnecessary.

Command Centre should keep its own copy fresh (reading the inverter every
10–30 s) and answer `/api/snapshot` from that cache, so the browser never waits
on hardware and several clients share one inverter read.

## Not implemented yet

These are deliberately out of scope for the first cut, but the shape is
reserved so we can add them without changing the app:

| Endpoint | Purpose |
| --- | --- |
| `GET /api/history/energy-flows?start&end&grouping&types` | Replaces the cloud energy-flows query for the History and Financials pages |
| `GET /api/presets/{id}` / `POST /api/presets/{id}` | Timed charge / discharge / export, currently via the cloud API |
| `POST /api/ev-charger/{action}` | EV charger commands — likely to stay cloud-only, since the charger is an OCPP device rather than a Modbus one |

## Security note

The token is held in the browser's local storage so the away-from-home view can
reach the service. That makes it a bearer credential: use HTTPS on the tunnel,
keep the token long and random, and rotate it in Command Centre if a device is
lost.

## Schedules: `GET /api/presets/{presetId}`

`presetId` is `timed-charge`, `timed-discharge` or `timed-export`. The answer
mirrors GivEnergy's own preset endpoint, so a client can use either source
without a second code path:

```json
{ "data": { "enabled": true, "slots": [
  { "start_time": "00:30", "end_time": "04:30", "percent_limit": 100 }
] }, "source": "givtcp" }
```

- `501` when the service cannot read schedules — the Modbus source supplies live
  readings only, and a mock service never invents a schedule.
- `404` for any other presetId.
- `502` when GivTCP itself fails; the body names the detail.
- Reads only. Writing a schedule back to the inverter is not part of this
  contract yet, so a client that edits schedules must use the cloud.

## Battery options: `GET|POST /api/battery-options`

```json
{ "data": { "reservePercent": 8, "chargeTargetPercent": 95, "dischargeTargetPercent": 10 }, "source": "givtcp" }
```

`GET` reads, `POST` writes the same shape back and returns the re-read values.
`501` without GivTCP; `403` when the service has writes disabled
(`settings.energy.allowWrites`), which is the default.

## Writing a schedule: `POST /api/presets/{presetId}`

Body is a preset (`{ "enabled": true, "slots": [...] }`), the reply is the preset
as stored. `403` when writes are disabled, `501` without GivTCP, `502` when
GivTCP refuses. Register names are sent in GivTCP's own casing
(`Charge_start_time_slot_1`, `Discharge_enable`, …).

## Diagnostics: `GET /api/givtcp/keys`

Answers which register names the service can actually see:

```json
{ "data": { "expectedCount": 23, "foundCount": 22,
  "found": { "battery_reserve": {
    "foundAs": "battery_pause_soc", "write": "Battery_Reserve",
    "viaAlias": true, "value": 8 } },
  "missing": ["discharge_target_soc"], "availableKeyCount": 412,
  "availableKeys": ["..."] },
  "source": "givtcp" }
```

The list of registers, each one's read aliases and its write name come from a
single table in the service, which the readers and writers also use, so the
report cannot drift from what the code actually does.

`foundAs` is the key `/readData` actually used and `viaAlias` says it was reached
through a non-canonical alias. Reads are case-insensitive, writes are not, so a
`foundAs` that differs from `write` is a read that works and a write that may be
refused. `501` without GivTCP, `502` when `/readData` fails.
