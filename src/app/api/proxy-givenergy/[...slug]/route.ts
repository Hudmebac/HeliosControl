
import { type NextRequest, NextResponse } from 'next/server';
import { usageStore } from '@/lib/api-usage-store';
import { classifyEndpoint, isReadOnlyCall } from '@/lib/api-usage-core';

const GIVENERGY_API_TARGET_BASE = 'https://api.givenergy.cloud/v1';

// Helper function to handle responses from GivEnergy API
async function handleGivEnergyResponse(apiResponse: Response, targetUrl: string): Promise<NextResponse> {
  if (!apiResponse.ok) {
    let errorPayload: { error?: string; message?: string; details?: any; data?: any } = {};
    try {
      errorPayload = await apiResponse.json();
    } catch (parseError) {
      // If JSON parsing fails, construct error payload from status
      errorPayload = {
        error: `GivEnergy API error: ${apiResponse.status} ${apiResponse.statusText}.`,
        details: `Target response status: ${apiResponse.status}. Response body was not valid JSON or was empty. URL: ${targetUrl}`
      };
    }
    // Ensure errorPayload is an object and has a message/error
    if (typeof errorPayload !== 'object' || errorPayload === null) {
      errorPayload = { error: String(errorPayload) }; // Convert non-object to string error
    }
    if (!errorPayload.error && !errorPayload.message) {
      errorPayload.error = `GivEnergy API request failed with status ${apiResponse.status} for URL: ${targetUrl}.`;
    }
    // If the original error from GivEnergy was within a "data" object (e.g. for POST commands)
    if (errorPayload.data && (errorPayload.data.error || errorPayload.data.message)) {
        errorPayload = { ...errorPayload.data, originalStatus: apiResponse.status };
    }


    return NextResponse.json(errorPayload, { status: apiResponse.status });
  }

  // Handle 204 No Content success (common for POST commands like settings writes)
  if (apiResponse.status === 204) {
    return NextResponse.json({ success: true, message: 'Command accepted by GivEnergy (204 No Content).', originalStatus: apiResponse.statusText }, { status: 200 });
  }

  const contentType = apiResponse.headers.get('content-type');
  if (contentType && contentType.includes('application/json')) {
    try {
      const successData = await apiResponse.json();
      // For POST commands, GivEnergy might wrap success in `data: {success: true, message: "..."}`
      // For GETs, it's usually `data: {...actual_data...}`
      // The proxy should just return the whole JSON structure.
      return NextResponse.json(successData, { status: apiResponse.status });
    } catch (jsonError) {
      console.error('Error parsing JSON from successful GivEnergy response:', jsonError, 'URL:', targetUrl);
      return NextResponse.json({ success: true, message: 'Command accepted, but response parsing failed (e.g. empty or malformed JSON).', originalStatus: apiResponse.statusText }, { status: apiResponse.status });
    }
  } else {
    // For non-JSON success responses (e.g., plain text or other types if any)
    const textData = await apiResponse.text();
    return NextResponse.json({ success: true, message: 'Command accepted by GivEnergy (non-JSON response).', data: textData, originalStatus: apiResponse.statusText }, { status: apiResponse.status });
  }
}

/**
 * Refuse a read once the monthly allowance is spent.
 *
 * This is the enforcement point. The browser's own guard can be side-stepped
 * by another tab, another device or a fresh profile, but every cloud call
 * passes through here, and the tally is shared. Commands are exempt on
 * purpose; see `isReadOnlyCall`.
 */
async function allowanceRefusal(slugPath: string, method: string): Promise<NextResponse | null> {
  if (!isReadOnlyCall(slugPath, method)) return null;

  const usage = await usageStore.snapshot();
  if (!usage.exhausted) return null;

  return NextResponse.json(
    {
      error: `Monthly GivEnergy API allowance used up (${usage.total.toLocaleString()} of ${usage.budget.toLocaleString()} calls). Reads are paused until the counter resets or the allowance is raised in Settings; commands still work.`,
      budget: usage.budget,
      total: usage.total,
    },
    { status: 429, headers: { 'Cache-Control': 'no-store' } }
  );
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string[] }> }
): Promise<NextResponse> {
  // Next.js 15 hands route params in as a promise.
  const { slug } = await params;
  const slugPath = (slug ?? []).join('/');
  const requestUrl = new URL(request.url);
  const searchParams = requestUrl.search;

  const targetUrl = `${GIVENERGY_API_TARGET_BASE}/${slugPath}${searchParams}`;
  const authToken = request.headers.get('Authorization');

  if (!authToken) {
    return NextResponse.json({ error: 'Authorization header missing' }, { status: 401 });
  }

  const refusal = await allowanceRefusal(slugPath, request.method);
  if (refusal) return refusal;

  try {
    const apiResponse = await fetch(targetUrl, {
      method: 'GET',
      headers: {
        'Authorization': authToken,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
    });
    // Count the call where it actually reaches GivEnergy. The tally lives on
    // the server, so every device draws from the same monthly allowance.
    await usageStore.record(classifyEndpoint(slugPath, request.method));
    return await handleGivEnergyResponse(apiResponse, targetUrl);
  } catch (error: any) {
    console.error(`[PROXY GET /${slugPath}] Exception:`, error);
    return NextResponse.json({ error: 'Proxy GET request failed', details: error.message, path: `/${slugPath}` }, { status: 500 });
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string[] }> }
): Promise<NextResponse> {
  // Next.js 15 hands route params in as a promise.
  const { slug } = await params;
  const slugPath = (slug ?? []).join('/');
  let targetUrl = `${GIVENERGY_API_TARGET_BASE}/${slugPath}`; // Changed to let
  const authToken = request.headers.get('Authorization');

  if (!authToken) {
    return NextResponse.json({ error: 'Authorization header missing' }, { status: 401 });
  }

  const refusal = await allowanceRefusal(slugPath, request.method);
  if (refusal) return refusal;

  const contentType = request.headers.get('Content-Type');
  let requestBody: any = null;

  if (contentType && contentType.includes('application/json')) {
    try {
      if (request.body) {
        const rawBodyText = await request.text();
        if (rawBodyText.trim() !== "") {
            requestBody = JSON.parse(rawBodyText);
        } else {
            requestBody = null;
        }
      }
    } catch (error) {
      console.error(`[PROXY POST /${slugPath}] Error parsing JSON body:`, error, 'URL:', targetUrl);
      return NextResponse.json({ error: 'Invalid JSON body provided', path: `/${slugPath}` }, { status: 400 });
    }
  } else if (request.body && (!contentType || !contentType.includes('application/json'))) {
    console.warn(`[PROXY POST /${slugPath}] POST request to ${targetUrl} received with body but Content-Type is not 'application/json'. Actual: ${contentType}`);
  }

  // Special handling for /ev-charger/{uuid}/commands/set-active-schedule/{schedule_id}
  const setActiveScheduleMatch = slugPath.match(/^ev-charger\/([a-f0-9-]+)\/commands\/set-active-schedule\/(\d+)$/);
  if (setActiveScheduleMatch && request.method === 'POST') {
    const chargerUuid = setActiveScheduleMatch[1];
    const scheduleId = setActiveScheduleMatch[2];

    // The actual GivEnergy endpoint for this is /ev-charger/{uuid}/command/set-active-schedule
    // and the schedule ID is passed in the body as { "id": scheduleId }
    const specificTargetUrl = `${GIVENERGY_API_TARGET_BASE}/ev-charger/${chargerUuid}/commands/set-active-schedule`;
    const specificRequestBody = { id: parseInt(scheduleId, 10) };

    // Update targetUrl and requestBody for the fetch request
    targetUrl = specificTargetUrl;
    requestBody = specificRequestBody;

    console.log(`[PROXY POST /${slugPath}] Handling set-active-schedule for charger ${chargerUuid} with schedule ID ${scheduleId}`);
  }


  try {
    const apiResponse = await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Authorization': authToken,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: requestBody ? JSON.stringify(requestBody) : null,
    });
    await usageStore.record(classifyEndpoint(slugPath, request.method));
    return await handleGivEnergyResponse(apiResponse, targetUrl);
  } catch (error: any) {
    console.error(`[PROXY POST /${slugPath}] Exception during processing:`, error);
    if (error.name) console.error(`[PROXY POST /${slugPath}] Error Name: ${error.name}`);
    if (error.message) console.error(`[PROXY POST /${slugPath}] Error Message: ${error.message}`);
    
    const errorMessageDetail = (error.message && (error.message.toLowerCase().startsWith('fetch failed') || error.message.includes('ENOTFOUND') || error.message.includes('ECONNREFUSED'))) ?
      `Proxy POST request failed to connect to target API at ${targetUrl}. Detail: ${error.message}` :
      `Proxy POST request to ${targetUrl} failed due to an unexpected error. Detail: ${error.message}`;
    
    return NextResponse.json({ error: 'Proxy POST request failed', details: errorMessageDetail, path: `/${slugPath}` }, { status: 500 });
  }
}
