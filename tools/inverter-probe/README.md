# GivEnergy local access probe

A read-only diagnostic that tells us how Helios Command Centre can read your
inverter **without the GivEnergy cloud API**.

It sends no credentials, writes nothing to the inverter, and makes no internet
requests.

## What it looks for

| Port | What it is | What it means for us |
| --- | --- | --- |
| 8899 | Modbus TCP on the GivEnergy WiFi/Ethernet dongle | We can read the inverter directly. Zero cloud calls, no monthly limit. |
| 8099 | GivTCP REST service | A local bridge is already running. Simpler and more robust to read from. |

## Run it

Requires Node.js 18 or newer (`node -v` to check). No packages needed.

```bash
cd tools/inverter-probe
node probe.mjs
```

Other forms:

```bash
node probe.mjs 192.168.1        # scan one subnet
node probe.mjs 192.168.1.50     # check one host
```

## Getting the inverter identified

The probe confirms a port is open. To also report the serial number and model,
install the local Modbus library (needs Node 22+):

```bash
cd tools/inverter-probe
npm init -y
npm i givenergy-modbus
node probe.mjs
```

If the library is not installed, the probe still works — it just reports the
open port without identifying the hardware.

## If nothing is found

- Confirm the inverter is powered and on the same network as this PC.
- Run it on the **host** machine, not inside Docker or a VM with bridged
  networking.
- Windows Firewall may prompt to allow Node.js on private networks.
- Look up the inverter's IP in your router, then target it directly:
  `node probe.mjs 192.168.1.50`

## What to send back

The full console output. That tells us which of the two sources to build
against, and whether the dongle is reachable at all.
