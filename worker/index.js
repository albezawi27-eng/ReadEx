// Cloudflare Worker: serves the static site and one API route.
//   POST /api/verify-license  { licenseKey, deviceId, activate }
//
// Time-pass model: one key unlocks everything for a period.
// The Worker asks Payhip which product the key belongs to, starts the clock
// the first time the key is activated, and remembers the expiry and the
// browsers it is used on in KV. Clearing a browser never resets the clock.
//
// Secrets (wrangler secret put ...): PAYHIP_SECRET_DAY, PAYHIP_SECRET_WEEK,
// PAYHIP_SECRET_MONTH - the product secret key of each Payhip product.
// Vars (wrangler.json): PRODUCT_LINK_DAY / _WEEK / _MONTH (the product codes),
// PAYHIP_API_BASE (leave as https://payhip.com; overridden locally for tests).
// KV binding: LICENSES.

const MAX_DEVICES = 5; // a pass key can be active on this many browsers at once
const DAY_MS = 24 * 60 * 60 * 1000;

const TIERS = [
  { secretName: 'PAYHIP_SECRET_DAY', linkName: 'PRODUCT_LINK_DAY', days: 1 },
  { secretName: 'PAYHIP_SECRET_WEEK', linkName: 'PRODUCT_LINK_WEEK', days: 7 },
  { secretName: 'PAYHIP_SECRET_MONTH', linkName: 'PRODUCT_LINK_MONTH', days: 30 },
];

const KEY_RE = /^[A-Za-z0-9-]{8,80}$/;
const DEVICE_RE = /^[A-Za-z0-9-]{8,64}$/;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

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
  return parsed && parsed.data ? parsed.data : null;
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
    if (!data) continue;
    if (data.enabled !== true) {
      console.log('verify-license: ' + tier.secretName + ' recognised it but it is disabled');
      return { error: 'refunded_or_disabled' };
    }
    const want = linkCode(env[tier.linkName]);
    const got = linkCode(data.product_link);
    if (want && got && want !== got) {
      // Secret match is authoritative; a mismatch here means the wrangler var
      // is stale or mis-typed. Log it (product codes are public) and accept.
      console.log('verify-license: var ' + want + ' != payhip ' + got + ' (accepted, secret wins)');
    }
    return { tier, data };
  }
  return { error: 'invalid_key' };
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/verify-license') return handleVerify(request, env);
    if (url.pathname.startsWith('/api/')) return json({ error: 'not_found' }, 404);
    return env.ASSETS.fetch(request);
  },
};
