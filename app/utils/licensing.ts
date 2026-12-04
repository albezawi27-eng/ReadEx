'use client';

import { useSyncExternalStore } from 'react';
import { getSetting, setSetting } from '@/app/utils/db';

// ---------------------------------------------------------------------------
// Time passes. One Payhip licence key unlocks EVERYTHING for a period:
// big uploads, full mindmaps, and downloads. The Worker (not the browser)
// owns the clock and the device list, so clearing the browser changes
// nothing: the same key just gets entered again.
// ---------------------------------------------------------------------------

// One entry per Payhip product. Replace the REPLACE_* codes once the three
// products exist (see the setup steps).
export const BUY_LINKS = [
  { label: '1 day', price: '$5', url: 'https://payhip.com/b/vYSeW' },
  { label: '7 days', price: '$20', url: 'https://payhip.com/b/yFoR3' },
  { label: '30 days', price: '$40', url: 'https://payhip.com/b/lQe60' },
];

export const MAX_DEVICES = 5; // display only; the Worker enforces this
export const FREE_UPLOAD_MB = 50; // without a pass
export const FREE_PREVIEW_PAGES = 1; // mindmap pages without a pass

// Existing exports (annotated PDF) stay free unless you flip this.
export const GATE_EXISTING_EXPORTS = false;

const VERIFY_URL = '/api/verify-license';
const PASS_SETTING = 'passKey';
const DEVICE_SETTING = 'passDeviceId';
const SERVER_CHECK_EVERY_MS = 60_000;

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
  let res: Response;
  try {
    res = await fetch(VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ licenseKey: key, deviceId, activate }),
    });
  } catch {
    return { status: 'network' };
  }
  if (res.status >= 500) return { status: 'upstream' };
  try {
    return { status: 'ok', data: (await res.json()) as VerifyResponse };
  } catch {
    return { status: 'upstream' };
  }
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
