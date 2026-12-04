'use client';

import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { useTheme, getThemeClasses } from '@/app/context/ThemeContext';
import {
  activatePass,
  forgetPass,
  usePass,
  BUY_LINKS,
  MAX_DEVICES,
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
            <div className="grid grid-cols-3 gap-2 mb-3">
              {BUY_LINKS.map((link) => (
                <a
                  key={link.label}
                  href={link.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`text-center px-2 py-2 rounded-lg text-sm font-semibold ${themeClasses.button}`}
                >
                  {link.price}
                  <span className="block text-xs font-normal opacity-80">{link.label}</span>
                </a>
              ))}
            </div>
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
