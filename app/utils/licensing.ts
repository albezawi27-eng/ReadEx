'use client';

import { useSyncExternalStore } from 'react';
import { getSetting, setSetting } from '@/app/utils/db';

// ---------------------------------------------------------------------------
// Time passes. One Payhip licence key unlocks EVERYTHING for a period:
// big uploads, full mindmaps, and downloads. The Worker (not the browser)
// owns the clock and the device list, so clearing the browser changes
// nothing: the same key just gets entered again.
//
// Buying: the three buttons open Payhip's checkout with a random token on the
// link. Payhip tells the Worker when the payment completes, and this file asks
// the Worker for the key and activates it. The buyer never copies anything.
// The "enter a key" box stays as the fallback for other devices and for
// anyone whose key arrives only by email.
// ---------------------------------------------------------------------------

// One entry per Payhip product. The url is the normal product page; the
// checkout link is built from it (see checkoutUrl), so a product code is the
// only thing needed here. Prices are labels only: the real charge is the
// Payhip product price, so both must be changed together.
export const BUY_LINKS = [
  { label: '1 day', price: '$1', url: 'https://payhip.com/b/vYSeW' },
  { label: '7 days', price: '$5', url: 'https://payhip.com/b/yFoR3' },
  { label: '30 days', price: '$10', url: 'https://payhip.com/b/lQe60' },
];

export const MAX_DEVICES = 5; // display only; the Worker enforces this
export const FREE_UPLOAD_MB = 50; // without a pass
export const FREE_PREVIEW_PAGES = 1; // mindmap pages without a pass

// Existing exports (annotated PDF) stay free unless you flip this.
export const GATE_EXISTING_EXPORTS = false;

const VERIFY_URL = '/api/verify-license';
const VERIFY_FALLBACK_URL = 'https://readex.kitab1.workers.dev/api/verify-license';
const CLAIM_URL = '/api/claim';
// The same address on the Worker's own host, used only if the site's host
// refuses the call (for example a Cloudflare challenge page instead of JSON).
const CLAIM_FALLBACK_URL = 'https://readex.kitab1.workers.dev/api/claim';
const PASS_SETTING = 'passKey';
const DEVICE_SETTING = 'passDeviceId';
const CLAIM_SETTING = 'passClaimId';
const PENDING_SETTING = 'passPurchaseStartedAt';
const SERVER_CHECK_EVERY_MS = 60_000;
const PENDING_MAX_AGE_MS = 2 * 60 * 60 * 1000; // ignore a purchase started over 2 hours ago

export interface PassState {
  active: boolean;
  expiresAt: number | null;
  key: string | null;
  offline: boolean; // server unreachable, trusting the local expiry
}

export type PassReason =
  | 'invalid_key'
  | 'refunded_or_disabled'
  | 'expired'
  | 'device_limit'
  | 'not_activated'
  | 'device_not_registered'
  | 'bad_request'
  | 'upstream'
  | 'network';

export type ActivateResult =
  | { ok: true; expiresAt: number }
  | { ok: false; reason: PassReason; expiresAt?: number };

// What came back when we asked the Worker whether a purchase landed.
export type ClaimResult =
  | { status: 'none' } // no payment for this browser yet
  | { status: 'activated'; expiresAt: number } // key collected and pass turned on
  | { status: 'no_key'; email: string } // paid, but Payhip sent no key: use the email
  | { status: 'error'; reason: PassReason };

// --- shared store: every component that calls usePass() stays in sync ------

let snapshot: PassState = { active: false, expiresAt: null, key: null, offline: false };
const listeners = new Set<() => void>();

function subscribePass(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function getPassSnapshot(): PassState {
  return snapshot;
}

function setSnapshot(next: PassState): void {
  snapshot = next;
  listeners.forEach((fn) => fn());
}

export function usePass(): PassState {
  return useSyncExternalStore(subscribePass, getPassSnapshot, getPassSnapshot);
}

// --- storage ----------------------------------------------------------------

interface StoredPass {
  key: string;
  expiresAt: number;
}

async function loadStored(): Promise<StoredPass | null> {
  const raw = await getSetting(PASS_SETTING);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredPass;
    return typeof parsed.key === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

async function storePass(record: StoredPass): Promise<void> {
  await setSetting(PASS_SETTING, JSON.stringify(record));
}

export async function getDeviceId(): Promise<string> {
  let id = await getSetting(DEVICE_SETTING);
  if (!id) {
    id = crypto.randomUUID();
    await setSetting(DEVICE_SETTING, id);
  }
  return id;
}

// --- worker calls -----------------------------------------------------------

interface VerifyResponse {
  valid: boolean;
  reason?: PassReason;
  expiresAt?: number;
  days?: number;
  devicesUsed?: number;
  maxDevices?: number;
}

async function callWorker(
  key: string,
  deviceId: string,
  activate: boolean
): Promise<{ status: 'ok'; data: VerifyResponse } | { status: 'network' } | { status: 'upstream' }> {
  const body = JSON.stringify({ licenseKey: key, deviceId, activate });
  let lastError: 'network' | 'upstream' = 'network';
  // The site's own address first, then the Worker's own host, which is used
  // when the site's host answers with something other than JSON (for example a
  // Cloudflare challenge page).
  for (const url of [VERIFY_URL, VERIFY_FALLBACK_URL]) {
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
    } catch {
      lastError = 'network';
      continue;
    }
    if (res.status >= 500) {
      lastError = 'upstream';
      continue;
    }
    try {
      return { status: 'ok', data: (await res.json()) as VerifyResponse };
    } catch {
      lastError = 'upstream';
      continue;
    }
  }
  return { status: lastError };
}

// --- public API ---------------------------------------------------------------

// Entering a key. The Worker checks it with Payhip, starts (or reads) the
// clock, and registers this browser as a device.
export async function activatePass(rawKey: string): Promise<ActivateResult> {
  const key = rawKey.trim();
  if (!key) return { ok: false, reason: 'invalid_key' };
  const deviceId = await getDeviceId();
  const result = await callWorker(key, deviceId, true);
  if (result.status === 'network') return { ok: false, reason: 'network' };
  if (result.status === 'upstream') return { ok: false, reason: 'upstream' };
  const data = result.data;
  if (!data.valid) {
    return { ok: false, reason: data.reason ?? 'invalid_key', expiresAt: data.expiresAt };
  }
  const expiresAt = data.expiresAt ?? 0;
  await storePass({ key, expiresAt });
  setSnapshot({ active: true, expiresAt, key, offline: false });
  return { ok: true, expiresAt };
}

let lastServerCheck = 0;

// Refreshes the shared pass state. Talks to the Worker at most once a minute
// unless force is set; before a download we force it so a refunded key stops
// working right away. Offline, a locally cached unexpired pass is trusted.
export async function refreshPass(opts?: { force?: boolean }): Promise<PassState> {
  const stored = await loadStored();
  if (!stored) {
    setSnapshot({ active: false, expiresAt: null, key: null, offline: false });
    return snapshot;
  }
  if (!opts?.force && Date.now() - lastServerCheck < SERVER_CHECK_EVERY_MS) {
    setSnapshot({
      active: stored.expiresAt > Date.now(),
      expiresAt: stored.expiresAt,
      key: stored.key,
      offline: false,
    });
    return snapshot;
  }
  const deviceId = await getDeviceId();
  const result = await callWorker(stored.key, deviceId, false);
  if (result.status !== 'ok') {
    setSnapshot({
      active: stored.expiresAt > Date.now(),
      expiresAt: stored.expiresAt,
      key: stored.key,
      offline: true,
    });
    return snapshot;
  }
  lastServerCheck = Date.now();
  const data = result.data;
  if (data.valid) {
    const expiresAt = data.expiresAt ?? stored.expiresAt;
    await storePass({ key: stored.key, expiresAt });
    setSnapshot({ active: true, expiresAt, key: stored.key, offline: false });
  } else if (data.reason === 'expired') {
    setSnapshot({ active: false, expiresAt: data.expiresAt ?? stored.expiresAt, key: stored.key, offline: false });
  } else if (data.reason === 'device_not_registered') {
    // This browser lost its slot (or was never registered). The key is kept
    // so the owner can re-activate it here, which counts toward the cap.
    setSnapshot({ active: false, expiresAt: data.expiresAt ?? stored.expiresAt, key: stored.key, offline: false });
  } else {
    // refunded, disabled or unknown: drop it locally
    await setSetting(PASS_SETTING, '');
    setSnapshot({ active: false, expiresAt: null, key: null, offline: false });
  }
  return snapshot;
}

// Removes the local copy only. The server keeps the device registered until
// the pass expires; re-entering the key re-registers this browser.
export async function forgetPass(): Promise<void> {
  await setSetting(PASS_SETTING, '');
  setSnapshot({ active: false, expiresAt: null, key: null, offline: false });
}

export function formatTimeLeft(expiresAt: number | null): string {
  if (!expiresAt) return '';
  const ms = expiresAt - Date.now();
  if (ms <= 0) return 'expired';
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 1) return `${Math.max(1, Math.floor(ms / 60_000))} min left`;
  if (hours < 48) return `${hours} h left`;
  return `${Math.ceil(hours / 24)} days left`;
}

// --- automatic purchase -----------------------------------------------------

// A random token that travels with the checkout link. Payhip echoes it back in
// its webhook, so the Worker knows which browser paid and can hand it the key.
export async function getClaimId(): Promise<string> {
  let id = await getSetting(CLAIM_SETTING);
  if (!id) {
    id = crypto.randomUUID();
    await setSetting(CLAIM_SETTING, id);
  }
  return id;
}

// https://payhip.com/b/CODE  ->  https://payhip.com/buy?link=CODE&metadata[rid]=TOKEN
// The /buy link skips Payhip's product page, and the token is what makes the
// pass switch on by itself after payment.
export function checkoutUrl(productUrl: string, claimId: string): string {
  const code = String(productUrl || '').trim().replace(/\/+$/, '').split('/').pop() || '';
  return (
    'https://payhip.com/buy?link=' + encodeURIComponent(code) +
    '&metadata[rid]=' + encodeURIComponent(claimId)
  );
}

// Remembered when a buy button is clicked, so a normal page load does not ask
// the Worker for a purchase that was never started.
export async function markPurchaseStarted(): Promise<void> {
  await setSetting(PENDING_SETTING, String(Date.now()));
}

async function fetchClaim(rid: string): Promise<Response | null> {
  const query = '?rid=' + encodeURIComponent(rid);
  for (const url of [CLAIM_URL + query, CLAIM_FALLBACK_URL + query]) {
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (res.ok) return res;
    } catch {
      // try the next address
    }
  }
  return null;
}

async function claimOnce(): Promise<ClaimResult> {
  const rid = await getClaimId();
  const res = await fetchClaim(rid);
  if (!res) return { status: 'error', reason: 'network' };
  let data: { ready?: boolean; licenseKey?: string; email?: string };
  try {
    data = (await res.json()) as { ready?: boolean; licenseKey?: string; email?: string };
  } catch {
    return { status: 'error', reason: 'upstream' };
  }
  if (!data.ready) return { status: 'none' };
  if (!data.licenseKey) {
    // Paid, but the payment notice carried no key. The key is in the email.
    await setSetting(PENDING_SETTING, '');
    return { status: 'no_key', email: data.email || '' };
  }
  const result = await activatePass(data.licenseKey);
  if (!result.ok) return { status: 'error', reason: result.reason };
  await setSetting(PENDING_SETTING, '');
  // Fresh token for the next purchase, so an old one cannot be replayed.
  await setSetting(CLAIM_SETTING, crypto.randomUUID());
  return { status: 'activated', expiresAt: result.expiresAt };
}

// Asks the Worker whether the payment for this browser has landed. Safe to
// call any time: it does nothing unless a buy button was clicked recently.
// tries > 1 waits a little between attempts, because Payhip's notice can
// arrive a second or two after the buyer is back on the page.
export async function claimPurchasedPass(opts?: { tries?: number; gapMs?: number }): Promise<ClaimResult> {
  const started = Number(await getSetting(PENDING_SETTING)) || 0;
  if (!started || Date.now() - started > PENDING_MAX_AGE_MS) return { status: 'none' };
  const tries = Math.max(1, Math.min(10, opts?.tries ?? 1));
  const gapMs = Math.max(500, opts?.gapMs ?? 2500);
  let last: ClaimResult = { status: 'none' };
  for (let i = 0; i < tries; i++) {
    last = await claimOnce();
    if (last.status !== 'none') return last;
    if (i < tries - 1) await new Promise((resolve) => setTimeout(resolve, gapMs));
  }
  return last;
}
