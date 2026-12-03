/**
 * The shared GivEnergy API usage tally.
 *
 * GET  -> current month's counters, budget and remaining allowance
 * POST -> { action: "set-budget", budget } | { action: "reset" }
 *
 * Read by every browser, which is the point: the allowance belongs to the
 * account, not to a device.
 */

import { NextResponse } from 'next/server';
import { usageStore } from '@/lib/api-usage-store';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' } as const;

function forbidden(): NextResponse {
  return NextResponse.json(
    { error: 'Cross-origin requests are not allowed.' },
    { status: 403, headers: NO_STORE }
  );
}

/**
 * Writes must come from this app.
 *
 * There is no auth layer in front of this endpoint, and a cross-site POST is
 * not automatically harmless: a `text/plain` body makes it a "simple" request,
 * so no preflight stops it and any page on the internet could send
 * `{"action":"reset"}` to wipe the shared counter and defeat the cap. Browsers
 * label their own requests with `Sec-Fetch-Site`; `Origin` covers anything that
 * does not. Requests with neither are rejected.
 *
 * Reads need no guard: a cross-origin GET cannot be read without CORS headers,
 * which this endpoint does not send.
 */
function isSameOrigin(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site');
  if (site) return site === 'same-origin';

  const origin = request.headers.get('origin');
  const host = request.headers.get('host');
  if (!origin || !host) return false;

  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json(await usageStore.snapshot(), { headers: NO_STORE });
}

export async function POST(request: Request): Promise<NextResponse> {
  if (!isSameOrigin(request)) return forbidden();

  // A second, cheap barrier: a cross-site "simple" request cannot set this.
  if (!(request.headers.get('content-type') ?? '').includes('application/json')) {
    return NextResponse.json(
      { error: 'Expected a JSON body.' },
      { status: 415, headers: NO_STORE }
    );
  }

  let body: { action?: unknown; budget?: unknown } = {};
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400, headers: NO_STORE });
  }

  if (body.action === 'set-budget') {
    return NextResponse.json(await usageStore.setBudget(Number(body.budget)), {
      headers: NO_STORE,
    });
  }

  if (body.action === 'reset') {
    return NextResponse.json(await usageStore.reset(), { headers: NO_STORE });
  }

  return NextResponse.json(
    { error: 'Unknown action. Expected "set-budget" or "reset".' },
    { status: 400, headers: NO_STORE }
  );
}
