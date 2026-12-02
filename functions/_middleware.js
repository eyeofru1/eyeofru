/**
 * Eye Of Ru Enterprises — Cloudflare Pages Edge Auth Middleware
 *
 * Enforces Cloudflare Zero Trust (Access) RS256 JWT authentication on all internal
 * dashboard routes (/concierge, /concierge.html) and protected APIs
 * (/api/concierge-sync, /api/analytics).
 *
 * Fails CLOSED unless valid Cloudflare Access JWT is verified against
 * `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` (or explicit local dev opt-in
 * on localhost with `ALLOW_LOCAL_CONCIERGE=true`).
 */

const PROTECTED_PATHS = [
  '/concierge',
  '/concierge.html',
  '/api/concierge-sync',
  '/api/analytics'
];

let jwksCache = { keys: null, fetchedAt: 0, issuer: '' };
const JWKS_TTL_MS = 5 * 60 * 1000;

function isProtectedPath(pathname) {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  return PROTECTED_PATHS.some((prefix) => normalized === prefix || normalized.startsWith(prefix + '/'));
}

function base64UrlToUint8Array(input) {
  const base64 = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeBase64UrlJson(segment) {
  const bytes = base64UrlToUint8Array(segment);
  const text = new TextDecoder().decode(bytes);
  return JSON.parse(text);
}

function extractAccessJwt(request) {
  const headerToken = request.headers.get('CF-Access-Jwt-Assertion');
  if (headerToken && headerToken.trim()) {
    return headerToken.trim();
  }

  const cookieHeader = request.headers.get('Cookie') || '';
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.startsWith('CF_Authorization=')) {
      return decodeURIComponent(trimmed.slice('CF_Authorization='.length));
    }
  }
  return null;
}

async function fetchCloudflareAccessJwks(issuer, forceRefresh = false) {
  const now = Date.now();
  if (
    !forceRefresh &&
    jwksCache.keys &&
    jwksCache.issuer === issuer &&
    now - jwksCache.fetchedAt < JWKS_TTL_MS
  ) {
    return jwksCache.keys;
  }

  const resp = await fetch(`${issuer}/cdn-cgi/access/certs`, {
    headers: { Accept: 'application/json' }
  });
  if (!resp.ok) {
    throw new Error(`Unable to retrieve Cloudflare Access JWKS (${resp.status})`);
  }

  const data = await resp.json();
  if (!data || !Array.isArray(data.keys)) {
    throw new Error('Malformed Cloudflare Access JWKS payload');
  }

  jwksCache = { keys: data.keys, fetchedAt: now, issuer };
  return data.keys;
}

async function verifyCloudflareAccessJwt(token, teamDomain, expectedAud) {
  const segments = token.split('.');
  if (segments.length !== 3) return null;

  const [headerB64, payloadB64, signatureB64] = segments;
  const header = decodeBase64UrlJson(headerB64);
  const payload = decodeBase64UrlJson(payloadB64);

  if (header.alg !== 'RS256' || !header.kid) return null;

  const cleanDomain = String(teamDomain).trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const issuer = `https://${cleanDomain}`;

  if (payload.iss !== issuer) return null;

  const audList = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audList.includes(expectedAud)) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) return null;
  if (typeof payload.nbf === 'number' && payload.nbf > nowSec + 60) return null;

  let keys = await fetchCloudflareAccessJwks(issuer, false);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    // Retry once in case Cloudflare Access rotated signing keys
    keys = await fetchCloudflareAccessJwks(issuer, true);
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) return null;

  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );

  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const signatureBytes = base64UrlToUint8Array(signatureB64);
  const isValid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    signatureBytes,
    signingInput
  );

  return isValid ? payload : null;
}

function buildDeniedResponse(isApi, status, message) {
  const baseHeaders = {
    'Cache-Control': 'private, no-store',
    'X-Robots-Tag': 'noindex, nofollow, noarchive'
  };

  if (isApi) {
    return new Response(JSON.stringify({ status: 'UNAUTHORIZED', message }), {
      status,
      headers: { ...baseHeaders, 'Content-Type': 'application/json' }
    });
  }

  return new Response(
    `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="robots" content="noindex,nofollow"><title>Access Restricted</title></head><body style="font-family:system-ui,sans-serif;background:#0d0f12;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;text-align:center;"><div><h1 style="color:#e5be7d;font-size:20px;">Authorized Access Required</h1><p style="color:#94a3b8;font-size:14px;max-width:440px;">${message}</p><p><a href="/" style="color:#e5be7d;">Return to Eye Of Ru Enterprises</a></p></div></body></html>`,
    {
      status,
      headers: { ...baseHeaders, 'Content-Type': 'text/html; charset=UTF-8' }
    }
  );
}

const CANONICAL_PUBLIC_ORIGIN = 'https://www.eyeofruenterprisesllc.com';
const PAGES_PROD_HOST = 'eyeofruenterprisesllc.pages.dev';
const PUBLIC_CUSTOM_HOSTS = new Set([
  'www.eyeofruenterprisesllc.com',
  'eyeofruenterprisesllc.com'
]);

export async function onRequest(context) {
  const url = new URL(context.request.url);
  const method = context.request.method.toUpperCase();
  const protectedRoute = isProtectedPath(url.pathname);
  const isApi = url.pathname.startsWith('/api/');

  // 1. Canonical Public Host Redirect: eyeofruenterprisesllc.pages.dev -> https://www.eyeofruenterprisesllc.com (301)
  if (
    !protectedRoute &&
    !isApi &&
    url.hostname === PAGES_PROD_HOST &&
    (method === 'GET' || method === 'HEAD')
  ) {
    return Response.redirect(`${CANONICAL_PUBLIC_ORIGIN}${url.pathname}${url.search}`, 301);
  }

  if (!protectedRoute) {
    return context.next();
  }

  // 2. Route /concierge navigations on custom domain to Zero Trust Access-gated .pages.dev host
  if (!isApi && PUBLIC_CUSTOM_HOSTS.has(url.hostname) && (method === 'GET' || method === 'HEAD')) {
    return Response.redirect(`https://${PAGES_PROD_HOST}${url.pathname}${url.search}`, 302);
  }

  const isLocalhost = url.hostname === 'localhost' || url.hostname === '127.0.0.1';

  // Explicit opt-in bypass strictly for local development (never active on production hosts)
  if (isLocalhost && context.env?.ALLOW_LOCAL_CONCIERGE === 'true') {
    context.data.authenticatedEmail = 'local-dev@eyeofruenterprisesllc.com';
    const resp = await context.next();
    const headers = new Headers(resp.headers);
    headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
    headers.set('Cache-Control', 'private, no-store');
    return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers });
  }

  const teamDomain = context.env?.CF_ACCESS_TEAM_DOMAIN;
  const expectedAud = context.env?.CF_ACCESS_AUD;

  // Fail closed when Cloudflare Zero Trust Access environment variables are not configured
  if (!teamDomain || !expectedAud) {
    return buildDeniedResponse(
      isApi,
      503,
      'This administrative console is locked until Cloudflare Zero Trust Access is configured.'
    );
  }

  const jwt = extractAccessJwt(context.request);
  if (!jwt) {
    return buildDeniedResponse(
      isApi,
      401,
      'Authentication via Cloudflare Access is required to access this resource.'
    );
  }

  try {
    const claims = await verifyCloudflareAccessJwt(jwt, teamDomain, expectedAud);
    if (!claims) {
      return buildDeniedResponse(
        isApi,
        403,
        'Your Cloudflare Access session could not be verified. Please sign in again.'
      );
    }

    context.data.authenticatedEmail = claims.email || claims.sub || 'authorized-operator';
    const resp = await context.next();
    const headers = new Headers(resp.headers);
    headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
    headers.set('Cache-Control', 'private, no-store');
    return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers });
  } catch (_err) {
    return buildDeniedResponse(
      isApi,
      403,
      'Unable to verify Cloudflare Access credentials.'
    );
  }
}
