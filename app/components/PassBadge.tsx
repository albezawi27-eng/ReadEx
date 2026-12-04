'use client';

import React, { useEffect, useState } from 'react';
import { useTheme, getThemeClasses } from '@/app/context/ThemeContext';
import { usePass, refreshPass, formatTimeLeft } from '@/app/utils/licensing';
import UnlockModal from '@/app/components/UnlockModal';

// The one persistent place the key lives: a button at the top of the page.
// Click it to enter a key once, or to see how long the pass has left.
export default function PassBadge() {
  const { theme } = useTheme();
  const themeClasses = getThemeClasses(theme);
  const pass = usePass();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    refreshPass().catch(() => {});
  }, []);

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        title={pass.active ? 'Your pass is active' : 'Enter a pass key to unlock everything'}
        className={`w-full px-3 py-2 rounded-lg text-sm font-medium border transition ${themeClasses.border} ${
          pass.active ? 'text-emerald-600 dark:text-emerald-400' : themeClasses.hover
        }`}
      >
        {pass.active ? `🔑 Pass · ${formatTimeLeft(pass.expiresAt)}` : '🔑 Get a pass'}
      </button>
      {open && <UnlockModal onClose={() => setOpen(false)} onUnlocked={() => setOpen(false)} />}
    </>
  );
}
