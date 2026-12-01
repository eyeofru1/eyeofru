/**
 * Eye Of Ru Enterprises — Verified Lead Submission Proxy
 * Endpoint: POST /api/lead
 *
 * Security controls:
 * 1. Verifies Cloudflare Turnstile token server-side via siteverify (fail-closed).
 * 2. Validates required inquiry fields and input size limits.
 * 3. Keeps GAS_WEBHOOK_URL and GAS_WEBHOOK_SECRET strictly server-side.
 * 4. Hardcodes tenant clientName/clientId so callers cannot write to other clients.
 */

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow'
};

const MAX_BODY_BYTES = 24 * 1024;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function jsonReply(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: JSON_HEADERS });
}

export async function onRequestPost(context) {
  try {
    const turnstileSecret = context.env?.TURNSTILE_SECRET_KEY;
    const gasWebhookUrl = context.env?.GAS_WEBHOOK_URL;
    const gasWebhookSecret = context.env?.GAS_WEBHOOK_SECRET;

    if (!turnstileSecret || !gasWebhookUrl || !gasWebhookSecret) {
      return jsonReply(
        {
          status: 'ERROR',
          message: 'Lead submission service is temporarily unavailable. Please email contact@eyeofruenterprisesllc.com directly.'
        },
        503
      );
    }

    const rawBody = await context.request.text();
    if (!rawBody || rawBody.length > MAX_BODY_BYTES) {
      return jsonReply({ status: 'ERROR', message: 'Invalid or oversized inquiry payload.' }, 400);
    }

    let body;
    try {
      body = JSON.parse(rawBody);
    } catch (_parseErr) {
      return jsonReply({ status: 'ERROR', message: 'Malformed JSON request.' }, 400);
    }

    const fullName = String(body.fullName || body.name || '').trim();
    const email = String(body.email || '').trim();
    const entity = String(body.entity || '').trim();
    const phone = String(body.phone || '').trim();
    const scope = String(body.scope || 'Comprehensive Modernization Review').trim();
    const message = String(body.message || '').trim();
    const turnstileToken = String(body.turnstileToken || body['cf-turnstile-response'] || '').trim();

    if (!fullName || !email || !entity || !message) {
      return jsonReply({ status: 'ERROR', message: 'Please complete all required fields.' }, 400);
    }

    if (!EMAIL_REGEX.test(email) || email.length > 254) {
      return jsonReply({ status: 'ERROR', message: 'Please enter a valid business email address.' }, 400);
    }

    if (fullName.length > 150 || entity.length > 150 || phone.length > 40 || scope.length > 150 || message.length > 5000) {
      return jsonReply({ status: 'ERROR', message: 'One or more fields exceed the maximum allowed length.' }, 400);
    }

    if (!turnstileToken) {
      return jsonReply(
        { status: 'ERROR', message: 'Please complete the Cloudflare verification check before submitting.' },
        400
      );
    }

    // 1. Server-Side Cloudflare Turnstile Verification
    const verifyForm = new URLSearchParams();
    verifyForm.set('secret', turnstileSecret);
    verifyForm.set('response', turnstileToken);
    const clientIp = context.request.headers.get('CF-Connecting-IP');
    if (clientIp) {
      verifyForm.set('remoteip', clientIp);
    }

    const verifyResp = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: verifyForm.toString()
    });

    if (!verifyResp.ok) {
      return jsonReply(
        { status: 'ERROR', message: 'Verification service could not be reached. Please try again.' },
        502
      );
    }

    const verifyResult = await verifyResp.json();
    if (!verifyResult || verifyResult.success !== true) {
      return jsonReply(
        { status: 'ERROR', message: 'Human verification failed or expired. Please complete the check and retry.' },
        403
      );
    }

    // 2. Forward Verified Lead to Hardened Google Apps Script Webhook
    const subject = `${entity} — ${scope || 'Modernization Review Request'}`;
    const gasPayload = {
      apiSecret: gasWebhookSecret,
      action: 'SUBMIT_LEAD',
      clientName: 'Eye Of Ru Enterprises',
      clientId: 'eye-of-ru-enterprises',
      timestamp: new Date().toISOString(),
      fullName,
      name: fullName,
      email,
      phone,
      entity,
      scope,
      subject,
      message,
      turnstileVerified: true
    };

    const gasResp = await fetch(gasWebhookUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(gasPayload)
    });

    if (!gasResp.ok) {
      return jsonReply(
        { status: 'ERROR', message: 'Unable to record inquiry right now. Please try again or email contact@eyeofruenterprisesllc.com.' },
        502
      );
    }

    const gasData = await gasResp.json().catch(() => null);
    if (!gasData || gasData.status !== 'SUCCESS') {
      return jsonReply(
        { status: 'ERROR', message: 'Unable to confirm inquiry delivery. Please try again shortly.' },
        502
      );
    }

    return jsonReply({ status: 'SUCCESS', leadLogged: true }, 200);
  } catch (_err) {
    return jsonReply(
      { status: 'ERROR', message: 'An unexpected error occurred while processing your request.' },
      500
    );
  }
}

export async function onRequest() {
  return jsonReply({ status: 'ERROR', message: 'Method not allowed.' }, 405);
}
