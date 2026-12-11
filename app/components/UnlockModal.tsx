'use client';

import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTheme, getThemeClasses } from '@/app/context/ThemeContext';
import {
  activatePass,
  forgetPass,
  usePass,
  BUY_LINKS,
  MAX_DEVICES,
  checkoutUrl,
  getClaimId,
  markPurchaseStarted,
  claimPurchasedPass,
  PassReason,
} from '@/app/utils/licensing';

interface UnlockModalProps {
  onClose: () => void;
  onUnlocked: () => void;
}

function errorFor(reason: PassReason, expiresAt?: number): string {
  switch (reason) {
    case 'invalid_key':
      return 'That key was not recognised. Check it and try again.';
    case 'refunded_or_disabled':
      return 'That key was refunded or disabled, so it no longer works.';
    case 'expired':
      return `That pass expired${expiresAt ? ` on ${new Date(expiresAt).toLocaleDateString()}` : ''}. Buy a new pass to keep going.`;
    case 'device_limit':
      return `That key is already active on ${MAX_DEVICES} browsers. Use it on one of those, or buy another pass.`;
    case 'bad_request':
      return 'That does not look like a licence key.';
    case 'upstream':
      return 'The licence service did not answer. Try again in a minute.';
    case 'network':
      return 'Could not reach the licence service. Check your connection.';
    default:
      return 'Activation failed. Try again.';
  }
}

export default function UnlockModal({ onClose, onUnlocked }: UnlockModalProps) {
  const { theme } = useTheme();
  const themeClasses = getThemeClasses(theme);
  const pass = usePass();
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [claimId, setClaimId] = useState('');
  const [waiting, setWaiting] = useState(false);
  const [notice, setNotice] = useState('');
  const [checking, setChecking] = useState(false);
  const startedRef = useRef(false);
  // Filled in by the polling effect below, so the "Check again" button can ask
  // for one immediate look without tearing the effect down.
  const recheckRef = useRef<() => void>(() => {});

  // Kept in a ref so the polling effect below can stay mounted once.
  const onUnlockedRef = useRef(onUnlocked);
  useEffect(() => {
    onUnlockedRef.current = onUnlocked;
  }, [onUnlocked]);

  // The token that goes on the checkout link, so Payhip's payment notice can
  // be matched to this browser.
  useEffect(() => {
    getClaimId()
      .then(setClaimId)
      .catch(() => {});
  }, []);

  // While this box is open, ask the Worker whether the payment landed, and
  // switch the pass on by itself when it did. The buyer pays in another tab, so
  // the timer alone is not enough: browsers slow background tabs to about one
  // timer a minute and can freeze them completely, and the payment notice can
  // land a second after the buyer is back. So the check also runs the moment
  // the tab comes back into view, it never gives up for good, and the box has a
  // "Check again" button so nobody is ever stuck behind a stopped check.
  useEffect(() => {
    let cancelled = false;
    let finished = false; // a final answer arrived: nothing left to ask for
    let inFlight = false;
    let fast = true;
    const FAST_MS = 5000;
    const SLOW_MS = 60_000;
    const SLOW_AFTER_MS = 10 * 60_000; // ten minutes of quick checks, then once a minute
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | null = null;

    const tick = async (tries: number): Promise<void> => {
      if (cancelled || finished || inFlight) return;
      inFlight = true;
      try {
        const result = await claimPurchasedPass({ tries, gapMs: 2000 });
        if (cancelled || finished) return;
        if (result.status === 'activated') {
          finished = true;
          onUnlockedRef.current();
          return;
        }
        if (result.status === 'no_key') {
          finished = true;
          setWaiting(false);
          setNotice(
            result.email
              ? `Payment received. Payhip sent your key to ${result.email}. Paste it below and it activates on this browser.`
              : 'Payment received. Your key is in the email Payhip sent you. Paste it below and it activates on this browser.'
          );
          return;
        }
        if (result.status === 'error') {
          if (result.reason === 'network' || result.reason === 'upstream') {
            // A dropped connection should not end the wait: try again later.
            setNotice('Still checking. The licence service did not answer just now, so we will keep trying.');
            return;
          }
          // The key arrived but could not be switched on (for example a device
          // limit). Say why, and leave the key box as the way in.
          finished = true;
          setWaiting(false);
          setError(errorFor(result.reason));
          return;
        }
        // No payment for this browser yet. After a while, say so plainly and
        // point at the button, instead of leaving the box looking frozen.
        if (startedRef.current && Date.now() - startedAt > 45_000) {
          setNotice('Still waiting for the payment to reach us. If you have already paid, press Check again.');
        }
        if (fast && Date.now() - startedAt > SLOW_AFTER_MS) fast = false;
      } finally {
        inFlight = false;
      }
    };

    const schedule = () => {
      if (cancelled || finished) return;
      timer = setTimeout(() => {
        void tick(1);
        schedule();
      }, fast ? FAST_MS : SLOW_MS);
    };

    const onVisible = () => {
      if (cancelled || finished || document.visibilityState !== 'visible') return;
      // The payment may have landed while the tab was hidden. Ask straight
      // away, a few times, rather than waiting for the next timer.
      fast = true;
      void tick(4);
    };

    recheckRef.current = () => {
      if (cancelled) return;
      // An earlier "paste the key from the email" is not the last word: the
      // notice may have arrived after it.
      finished = false;
      fast = true;
      setError('');
      setChecking(true);
      void tick(3).then(() => {
        if (!cancelled) setChecking(false);
      });
    };

    void tick(1);
    schedule();
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  const handleActivate = async () => {
    setBusy(true);
    setError('');
    const result = await activatePass(key);
    setBusy(false);
    if (result.ok) {
      onUnlocked();
      return;
    }
    setError(errorFor(result.reason, result.expiresAt));
  };

  // Rendered in a portal so page content with its own stacking context
  // (the library header) can never cover the modal or eat its clicks.
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div
        className={`w-full max-w-md rounded-2xl border p-5 shadow-xl ${themeClasses.border} ${themeClasses.card} ${themeClasses.text}`}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-lg font-bold mb-1">🔑 ReadEx pass</h2>
        <p className="text-sm opacity-80 mb-3">
          One key unlocks <strong>everything</strong> for its whole period, on every book:
          uploads of any size, full mindmaps (the free preview is 1 page), and clean PDF downloads.
          New features are being added all the time, and your pass unlocks those too,
          not just the ones listed here.
        </p>

        {pass.active && pass.expiresAt ? (
          <div className="text-sm p-3 rounded-lg bg-emerald-500/10 border border-emerald-500/30 mb-3">
            ✓ Pass active until{' '}
            <strong>{new Date(pass.expiresAt).toLocaleString()}</strong>
            {pass.offline ? ' (offline, last known state)' : ''}. It is already entered, nothing more to do.
            <button
              className="block mt-2 text-xs underline opacity-70"
              onClick={async () => {
                await forgetPass();
              }}
            >
              Forget the key on this browser (the pass keeps running on the server)
            </button>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-3 gap-2 mb-2">
              {BUY_LINKS.map((link) => (
                <a
                  key={link.label}
                  href={claimId ? checkoutUrl(link.url, claimId) : link.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => {
                    startedRef.current = true;
                    markPurchaseStarted().catch(() => {});
                    setWaiting(true);
                    setNotice('');
                  }}
                  className={`text-center px-2 py-2 rounded-lg text-sm font-semibold ${themeClasses.button}`}
                >
                  {link.price}
                  <span className="block text-xs font-normal opacity-80">{link.label}</span>
                </a>
              ))}
            </div>
            <p className="text-xs opacity-70 mb-1">
              {waiting
                ? 'Waiting for your payment… pay in the new tab and this box unlocks by itself. Nothing to copy.'
                : 'Pay in the new tab, then come back to this one. The pass switches on by itself in a few seconds.'}
            </p>
            {waiting && (
              <p className="text-xs mb-3">
                <button
                  onClick={() => recheckRef.current()}
                  disabled={checking}
                  className="underline font-medium disabled:opacity-50"
                >
                  {checking ? 'Checking…' : 'Check again'}
                </button>
              </p>
            )}
            {notice && <p className="text-xs mb-2 text-amber-600">{notice}</p>}
            <label className="text-xs font-medium opacity-70">Already have a key? Enter it once, here:</label>
            <input
              value={key}
              onChange={(e) => setKey(e.target.value)}
              placeholder="XXXXX-XXXXX-XXXXX-XXXXX"
              spellCheck={false}
              className={`w-full mt-1 mb-2 px-3 py-2 rounded-lg border text-sm bg-transparent ${themeClasses.border}`}
            />
            <button
              onClick={handleActivate}
              disabled={busy || !key.trim()}
              className={`w-full px-3 py-2 rounded-lg text-sm font-medium border ${themeClasses.border} ${themeClasses.hover} disabled:opacity-50`}
            >
              {busy ? 'Checking…' : 'Activate'}
            </button>
            {error && <p className="mt-2 text-xs text-red-600">{error}</p>}
          </>
        )}

        <button onClick={onClose} className="mt-3 text-xs opacity-70 underline">
          Close
        </button>
      </div>
    </div>,
    document.body
  );
}
