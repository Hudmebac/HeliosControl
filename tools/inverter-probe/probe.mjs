#!/usr/bin/env node
/**
 * GivEnergy local access probe.
 *
 * Answers one question: how can this machine talk to the inverter without the
 * cloud? It is read-only. It sends no credentials and writes nothing to the
 * inverter.
 *
 * It looks for two things on your local network:
 *
 *   1. Port 8899 - the Modbus TCP service on the GivEnergy WiFi/Ethernet
 *      dongle. If this is open, we can read the inverter directly with no
 *      cloud API calls at all.
 *   2. Port 8099 - a GivTCP REST service. If that is running, we read from it
 *      instead, which is simpler and already handles register decoding.
 *
 * Usage:
 *   node probe.mjs                 scan your local /24 networks
 *   node probe.mjs 192.168.1       scan one specific subnet
 *   node probe.mjs 192.168.1.50    check a single host
 */

import net from 'node:net';
import os from 'node:os';

const MODBUS_PORT = 8899;
const GIVTCP_PORT = 8099;
const CONNECT_TIMEOUT_MS = 400;
const CONCURRENCY = 64;

function isIPv4(address) {
  return net.isIPv4(address);
}

function probePort(host, port, timeoutMs = CONNECT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;

    const finish = (open) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}

/** Run tasks with a bounded number in flight. */
async function pool(items, limit, worker) {
  const results = [];
  let index = 0;

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index++];
      results.push(await worker(current));
    }
  });

  await Promise.all(runners);
  return results;
}

function localSubnets() {
  const subnets = new Map();

  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family !== 'IPv4' || address.internal) continue;
      const octets = address.address.split('.');
      if (octets.length !== 4) continue;
      subnets.set(`${octets[0]}.${octets[1]}.${octets[2]}`, {
        subnet: `${octets[0]}.${octets[1]}.${octets[2]}`,
        ownAddress: address.address,
      });
    }
  }

  return [...subnets.values()];
}

function buildHosts(args) {
  if (args.length > 0) {
    const target = args[0];
    if (isIPv4(target)) {
      return { hosts: [target], note: `single host ${target}` };
    }
    if (/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(target)) {
      return {
        hosts: Array.from({ length: 254 }, (_, i) => `${target}.${i + 1}`),
        note: `subnet ${target}.0/24`,
      };
    }
    console.error(`Not a recognised IPv4 address or /24 prefix: ${target}`);
    process.exit(1);
  }

  const subnets = localSubnets();
  if (subnets.length === 0) {
    console.error('No IPv4 network interfaces found. Is this machine online?');
    process.exit(1);
  }

  const hosts = [];
  for (const { subnet } of subnets) {
    for (let i = 1; i <= 254; i++) hosts.push(`${subnet}.${i}`);
  }

  return {
    hosts,
    note: subnets.map((s) => `${s.subnet}.0/24 (this machine ${s.ownAddress})`).join(', '),
  };
}

async function describeGivTcp(host) {
  try {
    const response = await fetch(`http://${host}:${GIVTCP_PORT}/REST1/api`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!response.ok) return `HTTP ${response.status}`;

    const body = await response.json();
    const calls = Array.isArray(body)
      ? body
      : Array.isArray(body?.api)
        ? body.api
        : Array.isArray(body?.calls)
          ? body.calls
          : null;

    if (calls) {
      const names = calls
        .map((entry) => (typeof entry === 'string' ? entry : entry?.name ?? entry?.call))
        .filter(Boolean);
      return names.length ? `available calls: ${names.slice(0, 12).join(', ')}` : 'responding';
    }
    return 'responding';
  } catch (error) {
    return `reachable but not answering REST1 (${error.code ?? error.name})`;
  }
}

async function identifyModbus(host) {
  // Optional: only works if the user has installed the library.
  let library;
  try {
    library = await import('givenergy-modbus');
  } catch {
    return 'library not installed - run "npm i givenergy-modbus" in this folder to identify it';
  }

  try {
    const identity = await library.GivEnergyInverter.identify({ host });
    return `serial ${identity.serialNumber ?? 'unknown'}, model ${identity.model ?? 'unknown'}`;
  } catch (error) {
    return `port open but identify failed (${error.message})`;
  }
}

async function main() {
  const { hosts, note } = buildHosts(process.argv.slice(2));

  console.log('GivEnergy local access probe (read-only)\n');
  console.log(`Scanning: ${note}`);
  console.log(`Hosts: ${hosts.length}, ports: ${MODBUS_PORT} (inverter), ${GIVTCP_PORT} (GivTCP)\n`);

  const started = Date.now();

  const [modbusHits, givtcpHits] = await Promise.all([
    pool(hosts, CONCURRENCY, async (host) => ((await probePort(host, MODBUS_PORT)) ? host : null)),
    pool(hosts, CONCURRENCY, async (host) => ((await probePort(host, GIVTCP_PORT)) ? host : null)),
  ]);

  const modbusHosts = modbusHits.filter(Boolean);
  const givtcpHosts = givtcpHits.filter(Boolean);
  const seconds = ((Date.now() - started) / 1000).toFixed(1);

  console.log(`Scan finished in ${seconds}s\n`);

  if (modbusHosts.length === 0 && givtcpHosts.length === 0) {
    console.log('Nothing found.');
    console.log('\nIf you expected the inverter to appear:');
    console.log('  - confirm it is powered on and joined to the same network as this PC');
    console.log('  - if the app runs in Docker or a VM with bridge networking, run the probe');
    console.log('    on the host machine instead');
    console.log('  - Windows Firewall may need to allow Node.js on private networks');
    console.log('  - check the router for the inverter/dongle IP and run:');
    console.log('      node probe.mjs 192.168.1.50');
    return;
  }

  if (modbusHosts.length > 0) {
    console.log(`Inverter Modbus on port ${MODBUS_PORT}:`);
    for (const host of modbusHosts) {
      const detail = await identifyModbus(host);
      console.log(`  ${host}  ${detail}`);
    }
    console.log('\n  Direct Modbus is available. Only one client can hold this port at a');
    console.log('  time, so do not also run GivTCP against the same inverter.\n');
  }

  if (givtcpHosts.length > 0) {
    console.log(`GivTCP on port ${GIVTCP_PORT}:`);
    for (const host of givtcpHosts) {
      console.log(`  ${host}  ${await describeGivTcp(host)}`);
    }
    console.log('\n  GivTCP is already bridging this inverter. Reading from it is the');
    console.log('  most robust option and needs no register mapping on our side.\n');
  }

  console.log('Send this output back and I will wire the appropriate source into');
  console.log('Helios Command Centre. No credentials are used or stored by this probe.');
}

main().catch((error) => {
  console.error('Probe failed:', error);
  process.exit(1);
});
