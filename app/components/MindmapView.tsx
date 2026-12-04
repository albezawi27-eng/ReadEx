'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { useTheme, getThemeClasses } from '@/app/context/ThemeContext';
import type { Topic } from '@/app/utils/pdfParser';
import { getSetting, setSetting } from '@/app/utils/db';
import { downloadBlob } from '@/app/utils/pdfExport';
import {
  generateMindmapBook,
  pageNumOf,
  planUnits,
  MindmapBook,
  MindSection,
} from '@/app/utils/mindmap';
import { extractPagesText } from '@/app/utils/pdfParser';
import { buildMindmapPdf, renderMindmapImages, renderOneMindmap } from '@/app/utils/mindmapRender';
import { refreshPass, usePass, FREE_PREVIEW_PAGES } from '@/app/utils/licensing';
import UnlockModal from '@/app/components/UnlockModal';

export type MindmapScope = { kind: 'book' } | { kind: 'topic'; topic: Topic };

interface MindmapViewProps {
  scope: MindmapScope;
  bookId: string;
  pdfFile: File;
  sections: MindSection[];
  notes: Record<string, string>;
  topics: Topic[];
  onClose: () => void;
}

interface Preview {
  i: number; // unit index, keeps maps in reading order as they stream in
  title: string;
  url: string;
}

export default function MindmapView({ scope, bookId, pdfFile, sections, notes, topics, onClose }: MindmapViewProps) {
  const { theme } = useTheme();
  const themeClasses = getThemeClasses(theme);
  const pass = usePass();
  const [apiKey, setApiKey] = useState<string | null>(null);
  const [keyDraft, setKeyDraft] = useState('');
  const [showUnlock, setShowUnlock] = useState(false);
  const [book, setBook] = useState<MindmapBook | null>(null);
  const [previews, setPreviews] = useState<Preview[]>([]);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const pageNums = useMemo(() => {
    const all = sections.map((s, i) => pageNumOf(s, i));
    // A topic-scope map covers only that topic's pages, not the whole book.
    if (scope.kind === 'topic') {
      return all.filter((p) => p >= scope.topic.startPage && p <= scope.topic.endPage);
    }
    return all;
  }, [sections, scope]);
  const units = useMemo(
    () => planUnits(scope.kind === 'topic' ? [scope.topic] : topics, pageNums),
    [scope, topics, pageNums]
  );
  const scopeTitle = scope.kind === 'topic' ? scope.topic.title : 'Whole book';

  // Without a pass the preview is limited to one page of the first unit.
  const gatedUnits = useMemo(() => {
    if (pass.active) return units;
    const first = units[0];
    if (!first) return units;
    return [
      {
        ...first,
        key: `${first.key}-preview`,
        endPage: Math.min(first.endPage, first.startPage + FREE_PREVIEW_PAGES - 1),
      },
    ];
  }, [units, pass.active]);

  useEffect(() => {
    getSetting('geminiApiKey').then(setApiKey).catch(() => {});
    refreshPass().catch(() => {});
  }, []);

  useEffect(() => {
    return () => previews.forEach((p) => URL.revokeObjectURL(p.url));
  }, [previews]);

  const saveKey = async () => {
    const trimmed = keyDraft.trim();
    if (!trimmed) return;
    await setSetting('geminiApiKey', trimmed);
    setApiKey(trimmed);
  };

  const handleGenerate = async () => {
    if (!apiKey) return;
    setBusy(true);
    setError('');
    setPreviews([]);
    try {
      // The reader renders pages as images, so section.content is empty.
      // Pull the real page text out of the PDF first.
      setStatus('Reading page text\u2026');
      // Only the pages the maps actually cover get read from the PDF.
      const wanted = new Set<number>();
      for (const u of gatedUnits) for (let p = u.startPage; p <= u.endPage; p++) wanted.add(p);
      const pageTexts = await extractPagesText(pdfFile, wanted);
      const enriched: MindSection[] = sections.map((s, i) => {
        const pageNum = pageNumOf(s, i);
        const text = pageTexts[pageNum - 1] ?? '';
        return { ...s, content: text || s.content };
      });
      const result = await generateMindmapBook({
        apiKey,
        bookId,
        bookTitle: pdfFile.name,
        units: gatedUnits,
        sections: enriched,
        notes,
        onProgress: (done, total, title) => setStatus(`Mindmap ${Math.min(done + 1, total)} of ${total}: ${title}`),
        // Show each map the moment it is drawn instead of waiting for all of them.
        onUnitDone: (unit, tree, index) => {
          renderOneMindmap(unit, tree, true)
            .then((img) =>
              setPreviews((prev) => [...prev, { i: index, title: img.title, url: URL.createObjectURL(img.blob) }])
            )
            .catch(() => {});
        },
      });
      if (result.units.length === 0) throw new Error('There is no readable text in this selection.');
      setBook(result);
      setStatus('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Mindmap generation failed.');
      setStatus('');
    } finally {
      setBusy(false);
    }
  };

  // The paid step. The clean PDF is only saved while a pass is active.
  const handleDownload = async () => {
    if (!book) return;
    setBusy(true);
    setError('');
    try {
      const state = await refreshPass({ force: true });
      if (!state.active) {
        setShowUnlock(true);
        return;
      }
      setStatus('Building PDF…');
      const images = await renderMindmapImages(book, false);
      const blob = await buildMindmapPdf(images);
      const base = pdfFile.name.replace(/\.pdf$/i, '');
      downloadBlob(blob, `${base}-mindmap${scope.kind === 'topic' ? '-topic' : '-book'}.pdf`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Download failed.');
    } finally {
      setStatus('');
      setBusy(false);
    }
  };

  const btn = `px-3 py-2 rounded-lg text-sm font-medium border ${themeClasses.border} ${themeClasses.hover} transition disabled:opacity-50`;

  return (
    <div className={`flex-1 h-dvh overflow-y-auto ${themeClasses.text}`}>
      <div className={`sticky top-0 z-10 flex flex-wrap items-center gap-2 p-3 border-b ${themeClasses.border} ${themeClasses.card}`}>
        <button onClick={onClose} className={btn}>
          ← Back to reading
        </button>
        <div className="font-semibold text-sm mr-auto">
          🧠 Mindmap · {scopeTitle} · {gatedUnits.length} map{gatedUnits.length === 1 ? '' : 's'}
        </div>
        {previews.length === 0 ? (
          <button onClick={handleGenerate} disabled={busy || !apiKey || gatedUnits.length === 0} className={`${btn} ${themeClasses.button}`}>
            {busy ? 'Working…' : 'Turn to mindmap'}
          </button>
        ) : (
          <>
            <button onClick={handleGenerate} disabled={busy} className={btn}>
              Regenerate
            </button>
            <button onClick={handleDownload} disabled={busy} className={`${btn} ${themeClasses.button}`}>
              {pass.active ? '⬇️ Download PDF' : '⬇️ Download PDF (needs a pass)'}
            </button>
          </>
        )}
      </div>

      <div className="p-4 max-w-5xl mx-auto">
        {!apiKey && (
          <div className="mb-4 p-3 rounded-lg border text-sm">
            <p className="mb-2">Mindmaps are built with Gemini. Paste your Gemini API key (it stays in this browser).</p>
            <div className="flex gap-2">
              <input
                value={keyDraft}
                onChange={(e) => setKeyDraft(e.target.value)}
                placeholder="AIza..."
                className={`flex-1 px-3 py-2 rounded-lg border bg-transparent text-sm ${themeClasses.border}`}
              />
              <button onClick={saveKey} className={btn}>
                Save
              </button>
            </div>
          </div>
        )}
        <p className="text-xs opacity-70 mb-3">
          Built from the page text, your notes and text marks, and your AI chat for this book.
          {pass.active
            ? ' Your pass is active: full mindmaps and clean downloads.'
            : ` Free preview: ${FREE_PREVIEW_PAGES} page, watermarked. A pass unlocks full books, downloads and big uploads.`}
        </p>
        {status && <p className="text-sm mb-3">⏳ {status}</p>}
        {error && <p className="text-sm text-red-600 mb-3">⚠️ {error}</p>}
        {previews.length === 0 && !busy && !error && (
          <p className="text-sm opacity-70">Click “Turn to mindmap” to generate {gatedUnits.length} map(s) for: {scopeTitle}.</p>
        )}
        <div className="space-y-6">
          {[...previews].sort((a, b) => a.i - b.i).map((p) => (
            // eslint-disable-next-line @next/next/no-img-element
            <div key={p.url}>
              <div className="text-xs font-semibold opacity-70 mb-1">{p.title}</div>
              <div className={`overflow-auto rounded-xl border ${themeClasses.border}`}>
                <img src={p.url} alt={p.title} className="max-w-none" style={{ maxHeight: '80vh' }} />
              </div>
            </div>
          ))}
        </div>
      </div>

      {showUnlock && (
        <UnlockModal onClose={() => setShowUnlock(false)} onUnlocked={() => setShowUnlock(false)} />
      )}
    </div>
  );
}
