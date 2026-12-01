/**
 * Eye Of Ru Enterprises — Authenticated Concierge Sync Proxy
 * Endpoint: POST /api/concierge-sync
 *
 * Security controls:
 * 1. Protected by Cloudflare Access JWT verification in `functions/_middleware.js`
 *    (defense-in-depth check on `context.data.authenticatedEmail`).
 * 2. Strict action allowlist — blocks administrative/internal GAS routes.
 * 3. Server-side tenant isolation (`CLIENT_NAME` is hardcoded, never caller-controlled).
 * 4. Injects server-side `GAS_WEBHOOK_SECRET` and verified operator email (`submittedBy`).
 */

const CLIENT_NAME = 'Eye Of Ru Enterprises';
const ALLOWED_ACTIONS = new Set([
  'GET_STAGING_QUEUE',
  'GET_LEADS',
  'UPDATE_LEAD_STATUS',
  'UPLOAD_ASSET',
  'SUBMIT_STAGING_REQUEST'
]);
const ALLOWED_LEAD_STATUSES = new Set(['New Lead', 'Contacted', 'Qualified', 'Closed']);

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow, noarchive'
};

function jsonReply(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: JSON_HEADERS });
}

export async function onRequestPost(context) {
  try {
    // Defense-in-depth: require verified Cloudflare Access identity from _middleware.js
    const authenticatedEmail = context.data?.authenticatedEmail;
    if (!authenticatedEmail) {
      return jsonReply({ status: 'UNAUTHORIZED', message: 'Authentication required.' }, 401);
    }

    const gasWebhookUrl = context.env?.GAS_WEBHOOK_URL;
    const gasWebhookSecret = context.env?.GAS_WEBHOOK_SECRET;
    if (!gasWebhookUrl || !gasWebhookSecret) {
      return jsonReply({ status: 'ERROR', message: 'Concierge sync backend is not configured.' }, 503);
    }

    let body;
    try {
      body = await context.request.json();
    } catch (_err) {
      return jsonReply({ status: 'ERROR', message: 'Malformed JSON body.' }, 400);
    }

    const action = String(body?.action || '').trim();
    if (!ALLOWED_ACTIONS.has(action)) {
      return jsonReply({ status: 'ERROR', message: 'Action is not permitted from the Concierge UI.' }, 403);
    }

    // Build strictly allowlisted server-side payload per action
    const gasPayload = {
      apiSecret: gasWebhookSecret,
      action,
      clientName: CLIENT_NAME,
      clientId: CLIENT_NAME
    };

    if (action === 'GET_STAGING_QUEUE' || action === 'GET_LEADS') {
      gasPayload.includeArchived = false;
      gasPayload.limit = Math.min(Math.max(parseInt(body.limit, 10) || 100, 1), 250);
    } else if (action === 'UPDATE_LEAD_STATUS') {
      const newStatus = String(body.newStatus || '').trim();
      if (!ALLOWED_LEAD_STATUSES.has(newStatus)) {
        return jsonReply({ status: 'ERROR', message: 'Invalid lead status.' }, 400);
      }
      gasPayload.rowIndex = Number.isInteger(body.rowIndex) ? body.rowIndex : parseInt(body.rowIndex, 10) || undefined;
      gasPayload.newStatus = newStatus;
      gasPayload.email = String(body.email || '').trim().slice(0, 254);
      gasPayload.timestamp = String(body.timestamp || '').trim().slice(0, 64);
    } else if (action === 'UPLOAD_ASSET') {
      if (typeof body.base64Data !== 'string' || !body.base64Data.trim()) {
        return jsonReply({ status: 'ERROR', message: 'Missing asset payload.' }, 400);
      }
      gasPayload.fileName = String(body.fileName || 'asset.jpg').slice(0, 180);
      gasPayload.fileType = String(body.fileType || 'image/jpeg').slice(0, 64);
      gasPayload.fileSize = Number(body.fileSize) || 0;
      gasPayload.base64Data = body.base64Data;
    } else if (action === 'SUBMIT_STAGING_REQUEST') {
      gasPayload.targetSection = String(body.targetSection || 'General Site Content').slice(0, 120);
      gasPayload.field = String(body.field || 'Content Revision').slice(0, 180);
      gasPayload.currentValue = String(body.currentValue || '[Production Baseline]').slice(0, 8000);
      gasPayload.proposedValue = String(body.proposedValue || '').slice(0, 8000);
      gasPayload.clientRationale = String(body.clientRationale || '').slice(0, 2000);
      gasPayload.isExpedited = Boolean(body.isExpedited);
      gasPayload.sla = String(body.sla || 'Standard').slice(0, 80);
      gasPayload.flaggedStatus = String(body.flaggedStatus || 'PENDING_REVIEW').slice(0, 32);
      gasPayload.submittedBy = authenticatedEmail;
      gasPayload.photoCount = Number(body.photoCount) || 0;
      gasPayload.photoNames = Array.isArray(body.photoNames)
        ? body.photoNames.slice(0, 10).map((n) => String(n).slice(0, 180))
        : [];
    }

    const gasResp = await fetch(gasWebhookUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(gasPayload)
    });

    if (!gasResp.ok) {
      return jsonReply({ status: 'ERROR', message: 'Upstream ledger unavailable.' }, 502);
    }

    const gasData = await gasResp.json().catch(() => null);
    if (!gasData) {
      return jsonReply({ status: 'ERROR', message: 'Invalid upstream ledger response.' }, 502);
    }

    return jsonReply(gasData, gasData.status === 'UNAUTHORIZED' ? 502 : 200);
  } catch (_err) {
    return jsonReply({ status: 'ERROR', message: 'Concierge synchronization error.' }, 500);
  }
}

export async function onRequest() {
  return jsonReply({ status: 'ERROR', message: 'Method not allowed.' }, 405);
}
