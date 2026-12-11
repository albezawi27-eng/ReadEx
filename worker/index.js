// Cloudflare Worker: serves the static site and three API routes.
//   POST /api/verify-license   { licenseKey, deviceId, activate }
//   POST /api/payhip-webhook   (called by Payhip when a payment completes)
//   GET  /api/claim?rid=...    (the buyer's browser picks up its key here)
//
// Time-pass model: one key unlocks everything for a period.
// The Worker asks Payhip which product the key belongs to, starts the clock
// the first time the key is activated, and remembers the expiry and the
// browsers it is used on in KV. Clearing a browser never resets the clock.
//
// Automatic purchase: the checkout link carries a random token (metadata[rid]).
// When Payhip reports the payment, the key is stored against that token for a
// few minutes, and the browser that started the checkout collects it and
// activates it by itself. No copy and paste. If anything fails, the emailed
// key still works in the pass box exactly as before.
//
// Secrets (wrangler secret put ...): PAYHIP_SECRET_DAY, PAYHIP_SECRET_WEEK,
// PAYHIP_SECRET_MONTH - the product secret key of each Payhip product,
// and PAYHIP_API_KEY - the account API key from Payhip's Developer settings.
// Vars (wrangler.json): PRODUCT_LINK_DAY / _WEEK / _MONTH (the product codes),
// PAYHIP_API_BASE (leave as https://payhip.com; overridden locally for tests).
// KV binding: LICENSES.

const MAX_DEVICES = 5; // a pass key can be active on this many browsers at once
const DAY_MS = 24 * 60 * 60 * 1000;
const CLAIM_TTL_SECONDS = 21600; // how long a paid key waits to be collected (6 hours)

const TIERS = [
  { secretName: 'PAYHIP_SECRET_DAY', linkName: 'PRODUCT_LINK_DAY', days: 1 },
  { secretName: 'PAYHIP_SECRET_WEEK', linkName: 'PRODUCT_LINK_WEEK', days: 7 },
  { secretName: 'PAYHIP_SECRET_MONTH', linkName: 'PRODUCT_LINK_MONTH', days: 30 },
];

const KEY_RE = /^[A-Za-z0-9-]{8,80}$/;
const DEVICE_RE = /^[A-Za-z0-9-]{8,64}$/;
const CLAIM_RE = /^[A-Za-z0-9-]{16,64}$/;

function json(body, status = 200, extraHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: Object.assign(
      { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      extraHeaders || {}
    ),
  });
}

// The claim endpoint is read-only and returns nothing without the exact random
// token, so it can be called from the site's own pages even when they are
// served from a different host.
const CORS = { 'Access-Control-Allow-Origin': '*' };

// One verification attempt. 'minimal' sends exactly what a working curl
// sends; 'client' adds normal browser-ish headers.
async function payhipVerifyOnce(base, secret, licenseKey, variant) {
  const headers = { 'product-secret-key': secret };
  if (variant === 'client') {
    headers['Accept'] = 'application/json';
    headers['User-Agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ReadEx-Pass-Verifier/1.0';
  }
  const url = base + '/api/v2/license/verify?license_key=' + encodeURIComponent(licenseKey);
  const res = await fetch(url, { headers });
  const text = (await res.text()).trim();
  return { res, text, headerNames: Object.keys(headers).join(',') };
}

function parsePayhip(text) {
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  const data = parsed && parsed.data ? parsed.data : null;
  // Payhip answers a key it does not know, or a key that belongs to another
  // product, with an empty body or with {"data":[]}. An empty array is truthy
  // in JavaScript, so it used to be read as "this product knows the key, but
  // the key is switched off", and every key from another product (7 day, 30
  // day) was reported to the buyer as refunded or disabled. Only a real object
  // with fields counts as an answer about a key.
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (!Object.keys(data).length) return null;
  return data;
}

function oneLine(s) {
  return String(s || '').replace(/\s+/g, ' ').slice(0, 120);
}

// A product link can be written as the full URL or the bare code; compare codes.
function linkCode(s) {
  return String(s || '').trim().replace(/\/+$/, '').split('/').pop();
}

// Tries each product secret until one recognises the key. A product secret
// only verifies keys of its own product, so a match already proves the tier.
async function findTier(env, licenseKey) {
  const base = env.PAYHIP_API_BASE || 'https://payhip.com';
  let disabled = false;
  console.log('verify-license: base=' + base + ' key length=' + licenseKey.length);
  for (const tier of TIERS) {
    const secret = String(env[tier.secretName] || '').trim();
    if (!secret) {
      console.log('verify-license: ' + tier.secretName + ' not set, skipped');
      continue;
    }
    console.log('verify-license: ' + tier.secretName + ' set, secret length=' + secret.length);
    let data = null;
    for (const variant of ['minimal', 'client']) {
      let attempt;
      try {
        attempt = await payhipVerifyOnce(base, secret, licenseKey, variant);
      } catch (err) {
        console.log('verify-license: ' + tier.secretName + ' ' + variant + ' threw: ' + (err && err.message ? err.message : ''));
        continue;
      }
      const { res, text, headerNames } = attempt;
      data = parsePayhip(text);
      if (data) {
        console.log('verify-license: ' + tier.secretName + ' ' + variant + ' MATCHED (http ' + res.status + ')');
        break;
      }
      // Failure bodies carry no buyer data; response metadata is safe to log.
      console.log(
        'verify-license: ' + tier.secretName + ' ' + variant + ' no match, http ' + res.status +
        ', sent headers: ' + headerNames +
        ', cf-mitigated: ' + (res.headers.get('cf-mitigated') || '-') +
        ', server: ' + (res.headers.get('server') || '-') +
        ', body starts: ' + oneLine(text)
      );
    }
    const want = linkCode(env[tier.linkName]);
    const got = data ? linkCode(data.product_link) : '';
    // A key belongs to one product. If Payhip answers for a different product
    // code than this tier's, this tier's secret is not the key's product: keep
    // looking instead of stopping on the first reply.
    const owned = !!data && (!want || !got || want === got);
    if (!data) continue;
    if (!owned) {
      console.log('verify-license: ' + tier.secretName + ' answered for ' + (got || 'no product') + ', not ' + (want || '?') + ', moving on');
      continue;
    }
    if (data.enabled !== true) {
      console.log('verify-license: ' + tier.secretName + ' owns it but it is disabled');
      disabled = true;
      continue;
    }
    return { tier, data };
  }
  return { error: disabled ? 'refunded_or_disabled' : 'invalid_key' };
}

function ok(rec, tier) {
  return json({
    valid: true,
    expiresAt: rec.expiresAt,
    days: tier.days,
    devicesUsed: rec.devices.length,
    maxDevices: MAX_DEVICES,
  });
}

async function handleVerify(request, env) {
  if (request.method === 'OPTIONS') return json({ ok: true }, 200, CORS);
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ valid: false, reason: 'bad_request' }, 400);
  }
  const licenseKey = typeof body.licenseKey === 'string' ? body.licenseKey.trim() : '';
  const deviceId = typeof body.deviceId === 'string' ? body.deviceId : '';
  const activate = body.activate === true;
  if (!KEY_RE.test(licenseKey) || !DEVICE_RE.test(deviceId)) {
    return json({ valid: false, reason: 'bad_request' }, 400);
  }
  if (!env.LICENSES) return json({ error: 'not_configured' }, 500);

  let found;
  try {
    found = await findTier(env, licenseKey);
  } catch (err) {
    console.log('verify-license: upstream error ' + (err && err.message ? err.message : ''));
    return json({ error: 'upstream' }, 502);
  }
  // Logged without the key itself, visible with: npx wrangler tail readex
  console.log('verify-license:', found.error ? 'fail:' + found.error : 'ok:' + found.tier.days + 'd');
  if (found.error) return json({ valid: false, reason: found.error });

  const kvKey = 'pass:' + licenseKey;
  const now = Date.now();
  let rec = await env.LICENSES.get(kvKey, 'json');

  if (!rec) {
    // First activation anywhere: the clock starts now.
    if (!activate) return json({ valid: false, reason: 'not_activated' });
    rec = {
      expiresAt: now + found.tier.days * DAY_MS,
      devices: [deviceId],
      activatedAt: now,
      productLink: found.data.product_link || '',
    };
    await env.LICENSES.put(kvKey, JSON.stringify(rec));
    return ok(rec, found.tier);
  }

  if (now >= rec.expiresAt) {
    return json({ valid: false, reason: 'expired', expiresAt: rec.expiresAt });
  }
  if (!Array.isArray(rec.devices)) rec.devices = [];
  if (rec.devices.includes(deviceId)) return ok(rec, found.tier);
  if (!activate) return json({ valid: false, reason: 'device_not_registered', expiresAt: rec.expiresAt });
  if (rec.devices.length >= MAX_DEVICES) {
    return json({ valid: false, reason: 'device_limit', expiresAt: rec.expiresAt });
  }
  rec.devices.push(deviceId);
  await env.LICENSES.put(kvKey, JSON.stringify(rec));
  return ok(rec, found.tier);
}

// --- automatic purchase: Payhip webhook -> waiting key -> buyer's browser ---

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// Constant-time-ish compare, so a wrong signature cannot be guessed byte by byte.
function sameSecret(a, b) {
  const x = String(a || '');
  const y = String(b || '');
  if (x.length !== y.length || x.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

// The claim token can arrive in a few shapes depending on how Payhip builds
// the payload: an object, a JSON string, or a flat "metadata[rid]" key. Accept
// all of them rather than guessing one.
function metaToken(event) {
  const meta = event && event.metadata;
  if (meta && typeof meta === 'object') {
    if (meta.rid) return String(meta.rid).trim();
  }
  if (typeof meta === 'string' && meta.trim()) {
    try {
      const parsed = JSON.parse(meta);
      if (parsed && parsed.rid) return String(parsed.rid).trim();
    } catch {
      // not JSON, fall through
    }
  }
  const flat = event && event['metadata[rid]'];
  if (flat) return String(flat).trim();
  return '';
}

// Payhip signs every webhook with sha256(account API key), the same value each
// time. Matching it proves the sender knows the key; the secret URL is the
// other half of the check.
async function handlePayhipWebhook(request, env) {
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  if (!env.LICENSES) return json({ error: 'not_configured' }, 500);
  const apiKey = String(env.PAYHIP_API_KEY || '').trim();
  if (!apiKey) {
    console.log('webhook: PAYHIP_API_KEY is not set, so every payment notice is refused');
    return json({ error: 'not_configured' }, 500);
  }
  const raw = await request.text();
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return json({ error: 'bad_request' }, 400);
  }
  const expected = await sha256Hex(apiKey);
  const signatureOk = sameSecret(expected, String(event.signature || '').toLowerCase());
  if (!signatureOk) {
    console.log('webhook: signature did not match, ignored');
    return json({ error: 'bad_signature' }, 401);
  }
  if (event.type !== 'paid') {
    console.log('webhook: ' + String(event.type || 'unknown') + ' ignored');
    return json({ ok: true, ignored: String(event.type || '') });
  }
  const rid = metaToken(event);
  if (!CLAIM_RE.test(rid)) {
    // A payment that did not start from a ReadEx checkout link. Nothing to do:
    // the buyer still gets the key by email.
    console.log('webhook: paid without a claim token, nothing to deliver');
    return json({ ok: true, ignored: 'no_token' });
  }
  const items = Array.isArray(event.items) ? event.items : [];
  let licenseKey = '';
  const productKeys = [];
  for (const item of items) {
    if (!item) continue;
    if (item.product_key) productKeys.push(String(item.product_key));
    if (!licenseKey && typeof item.license_key === 'string' && item.license_key.trim()) {
      licenseKey = item.license_key.trim();
    }
  }
  const record = {
    licenseKey,
    email: typeof event.email === 'string' ? event.email : '',
    transactionId: typeof event.id === 'string' ? event.id : '',
    productKeys,
    createdAt: Date.now(),
  };
  await env.LICENSES.put('claim:' + rid, JSON.stringify(record), { expirationTtl: CLAIM_TTL_SECONDS });
  console.log(
    'webhook: claim stored for a paid order, licence key in payload: ' + (licenseKey ? 'yes' : 'NO') +
    ', products: ' + (productKeys.join(',') || '-')
  );
  return json({ ok: true });
}

// The buyer's browser asks once every few seconds while it waits. The token is
// a random 128-bit value that only that browser holds, and it expires above.
async function handleClaim(request, env) {
  if (request.method === 'OPTIONS') return json({ ok: true }, 200, CORS);
  if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, CORS);
  if (!env.LICENSES) return json({ error: 'not_configured' }, 500, CORS);
  const rid = new URL(request.url).searchParams.get('rid') || '';
  if (!CLAIM_RE.test(rid)) return json({ error: 'bad_request' }, 400, CORS);
  const rec = await env.LICENSES.get('claim:' + rid, 'json');
  if (!rec) return json({ ready: false }, 200, CORS);
  return json(
    {
      ready: true,
      licenseKey: typeof rec.licenseKey === 'string' ? rec.licenseKey : '',
      email: typeof rec.email === 'string' ? rec.email : '',
    },
    200,
    CORS
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/verify-license') return handleVerify(request, env);
    if (url.pathname === '/api/payhip-webhook') return handlePayhipWebhook(request, env);
    if (url.pathname === '/api/claim') return handleClaim(request, env);
    if (url.pathname.startsWith('/api/')) return json({ error: 'not_found' }, 404);
    return env.ASSETS.fetch(request);
  },
};
