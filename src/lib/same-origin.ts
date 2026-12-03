/**
 * Is this request from our own app, or from another site?
 *
 * Used by endpoints that change shared server state but have no auth layer in
 * front of them. A cross-site POST is not automatically harmless: a
 * `text/plain` body makes it a "simple" request, so no preflight stops it and
 * any page on the internet could send `{"action":"reset"}`.
 *
 * Browsers label their own requests with `Sec-Fetch-Site`; `Origin` against the
 * `Host` header covers anything that does not. A request carrying neither is
 * refused, which is the safe default for a write.
 */

/** Just the part of a request this needs, so it is trivial to test. */
export type RequestHeaders = { headers: { get(name: string): string | null } };

export function isSameOriginRequest(request: RequestHeaders): boolean {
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
