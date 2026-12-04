'use client';
import SoundEffects from '@/app/components/SoundEffects';
import { playPageTurn } from '@/app/utils/sounds';
import { generateTopicsWithAI } from '@/app/utils/aiTopics';
import { useEffect, useRef, useState } from 'react';
import { ThemeProvider, useTheme, getThemeClasses } from '@/app/context/ThemeContext';
import { useLayoutMode } from '@/app/hooks/useLayoutMode';
import Sidebar from '@/app/components/Sidebar';
import ContentPanel from '@/app/components/ContentPanel';
import Library from '@/app/components/Library';
import MindmapView, { MindmapScope } from '@/app/components/MindmapView';
import { extractPDFText, loadTopicsForBook, PDFSection, PageCrop, Topic } from '@/app/utils/pdfParser';
import {
  generateBookId,
  saveBook,
  saveProgress,
  getProgress,
  saveNote,
  getNotesForBook,
  getBook,
  deleteBook,
  makeSectionKey,
  StoredProgress,
  StoredNote,
  getSetting,
} from '@/app/utils/db';

interface AppSection {
  id: string;
  title: string;
  content: string;
  crops?: PageCrop[];
}

function HomeContent() {
  const { theme } = useTheme();
  const themeClasses = getThemeClasses(theme);
  const { compact } = useLayoutMode();
  const [view, setView] = useState<'library' | 'reader'>('library');
  const [isProcessing, setIsProcessing] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);

  const [activeBookId, setActiveBookId] = useState<string | null>(null);
  const [allSections, setAllSections] = useState<AppSection[]>([]);
  const [activeSectionId, setActiveSectionId] = useState<string | null>(null);
  const [progress, setProgress] = useState<Set<string>>(new Set());
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [highlightedLines, setHighlightedLines] = useState<Set<number>>(new Set());
  const [pdfFile, setPdfFile] = useState<File | null>(null);
  const [mobileShowSidebar, setMobileShowSidebar] = useState(true);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [topicsStatus, setTopicsStatus] = useState<'loading' | 'ready' | 'none'>('none');
  const [mindmapScope, setMindmapScope] = useState<MindmapScope | null>(null);

  // Topics load in the background so opening a book is never slowed down.
  useEffect(() => {
    if (!activeBookId || !pdfFile) {
      setTopics([]);
      setTopicsStatus('none');
      return;
    }

    let cancelled = false;
    setTopics([]);
    setTopicsStatus('loading');

    loadTopicsForBook(activeBookId, pdfFile)
      .then((result) => {
        if (cancelled) return;
        setTopics(result);
        setTopicsStatus(result.length >= 2 ? 'ready' : 'none');
      })
      .catch(() => {
        if (cancelled) return;
        setTopics([]);
        setTopicsStatus('none');
      });

    return () => {
      cancelled = true;
    };
  }, [activeBookId, pdfFile]);

  const noteSaveTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  useEffect(() => {
    if (navigator.storage?.persist) {
      navigator.storage.persist();
    }
  }, []);

  const currentSection = allSections.find((s) => s.id === activeSectionId) || null;
  const activeIndex = allSections.findIndex((s) => s.id === activeSectionId);
  const prevSection = activeIndex > 0 ? allSections[activeIndex - 1] : null;
  const nextSection =
    activeIndex >= 0 && activeIndex < allSections.length - 1 ? allSections[activeIndex + 1] : null;

  const activateBook = (
    sections: PDFSection[],
    file: File,
    bookId: string,
    storedProgress: StoredProgress | undefined,
    storedNotes: StoredNote[]
  ) => {
    const mapped: AppSection[] = sections.map((pdf, index) => ({
      id: makeSectionKey(bookId, index, pdf.title),
      title: pdf.title,
      content: pdf.content,
      crops: pdf.crops,
    }));

    const notesMap: Record<string, string> = {};
    for (const note of storedNotes) {
      notesMap[note.sectionKey] = note.text;
    }

    const resumeAt =
      (storedProgress?.lastReadSectionKey &&
        mapped.some((s) => s.id === storedProgress.lastReadSectionKey) &&
        storedProgress.lastReadSectionKey) ||
      mapped[0]?.id ||
      null;

    setAllSections(mapped);
    setActiveBookId(bookId);
    setActiveSectionId(resumeAt);
    setProgress(new Set(storedProgress?.completedSectionKeys ?? []));
    setNotes(notesMap);
    setHighlightedLines(new Set());
    setPdfFile(file);
    setMindmapScope(null);
    setMobileShowSidebar(true);
  };

  const registerNewBook = async (sections: PDFSection[], file: File) => {
    const bookId = generateBookId();
    await saveBook({ id: bookId, title: file.name, fileBlob: file, uploadedAt: Date.now() });
    const initialProgress: StoredProgress = {
      bookId,
      completedSectionKeys: [],
      totalSections: sections.length,
    };
    await saveProgress(initialProgress);
    activateBook(sections, file, bookId, initialProgress, []);
    setView('reader');
    setRefreshKey((k) => k + 1);
  };

  const handlePDFExtracted = async (pdfSections: PDFSection[], file?: File) => {
    if (!file) return;
    setIsProcessing(true);
    try {
      await registerNewBook(pdfSections, file);
    } finally {
      setIsProcessing(false);
    }
  };

  const handleLibraryUpload = async (file: File) => {
    setIsProcessing(true);
    try {
      const sections = await extractPDFText(file);
      await registerNewBook(sections, file);
    } catch (err) {
      console.error('Failed to process uploaded PDF:', err);
    } finally {
      setIsProcessing(false);
    }
  };

  const handleOpenSavedBook = async (bookId: string) => {
    setIsProcessing(true);
    try {
      const stored = await getBook(bookId);
      if (!stored) return;
      const file = new File([stored.fileBlob], stored.title, { type: 'application/pdf' });
      const [sections, storedProgress, storedNotes] = await Promise.all([
        extractPDFText(file),
        getProgress(bookId),
        getNotesForBook(bookId),
      ]);
      activateBook(sections, file, bookId, storedProgress, storedNotes);
      setView('reader');
    } catch (err) {
      console.error('Failed to open saved book:', err);
    } finally {
      setIsProcessing(false);
    }
  };

  const handleDeleteBook = async (bookId: string) => {
    try {
      await deleteBook(bookId);
      if (activeBookId === bookId) {
        setActiveBookId(null);
        setAllSections([]);
        setActiveSectionId(null);
        setPdfFile(null);
        setView('library');
      }
      setRefreshKey((k) => k + 1);
    } catch (err) {
      console.error('Failed to delete book:', err);
    }
  };

  const handleBackToLibrary = () => {
    setView('library');
    setActiveBookId(null);
    setPdfFile(null);
    setRefreshKey((k) => k + 1);
  };

  const handleSectionSelect = (id: string) => {
      playPageTurn();
    setActiveSectionId(id);
    setHighlightedLines(new Set());
    setMobileShowSidebar(false);
    if (activeBookId) {
      saveProgress({
        bookId: activeBookId,
        completedSectionKeys: Array.from(progress),
        totalSections: allSections.length,
        lastReadSectionKey: id,
      });
    }
  };

  const handleNavigateSection = (direction: 'prev' | 'next') => {
    const target = direction === 'prev' ? prevSection : nextSection;
    if (target) {
      handleSectionSelect(target.id);
    }
  };

  const handleShowSidebarMobile = () => {
    setMobileShowSidebar(true);
  };

  const handleProgressToggle = (sectionId: string) => {
    setProgress((prev) => {
      const next = new Set(prev);
      if (next.has(sectionId)) {
        next.delete(sectionId);
      } else {
        next.add(sectionId);
      }
      if (activeBookId) {
        saveProgress({
          bookId: activeBookId,
          completedSectionKeys: Array.from(next),
          totalSections: allSections.length,
          lastReadSectionKey: activeSectionId ?? undefined,
        });
      }
      return next;
    });
  };
  // Marks or unmarks many pages at once (used by the Topics view).
  const handleProgressSet = (sectionIds: string[], done: boolean) => {
    setProgress((prev) => {
      const next = new Set(prev);
      for (const id of sectionIds) {
        if (done) next.add(id);
        else next.delete(id);
      }
      if (activeBookId) {
        saveProgress({
          bookId: activeBookId,
          completedSectionKeys: Array.from(next),
          totalSections: allSections.length,
          lastReadSectionKey: activeSectionId ?? undefined,
        });
      }
      return next;
    });
  };
    // Optional: rebuilds this book's topics with Gemini, using the saved API key.
  // Returns an error message to show, or null on success.
  // Optional: rebuilds this book's topics with Gemini, using the saved API key.
  // Returns an error message to show, or null on success.
  const handleImproveTopics = async (onProgress: (stage: string) => void): Promise<string | null> => {
    if (!activeBookId || !pdfFile) return 'Open a book first.';
    const apiKey = await getSetting('geminiApiKey');
    if (!apiKey) return 'Add your Gemini API key first — open 💬 Ask AI and paste it there.';
    try {
      const result = await generateTopicsWithAI(activeBookId, pdfFile, apiKey, onProgress);
      setTopics(result);
      setTopicsStatus('ready');
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : 'AI topic detection failed.';
    }
  };
  const handleLineClick = (lineIndex: number) => {
    const newHighlighted = new Set(highlightedLines);
    if (newHighlighted.has(lineIndex)) {
      newHighlighted.delete(lineIndex);
    } else {
      newHighlighted.add(lineIndex);
    }
    setHighlightedLines(newHighlighted);
  };

  const handleNoteChange = (sectionId: string, text: string) => {
    setNotes((prev) => ({ ...prev, [sectionId]: text }));
    if (!activeBookId) return;

    const existingTimer = noteSaveTimers.current[sectionId];
    if (existingTimer) clearTimeout(existingTimer);

    noteSaveTimers.current[sectionId] = setTimeout(() => {
      saveNote({ sectionKey: sectionId, bookId: activeBookId, text, updatedAt: Date.now() });
    }, 500);
  };

  return (
    <main className={`w-full h-dvh ${themeClasses.bg}`}>
      {view === 'library' ? (
        <Library
          onOpenBook={handleOpenSavedBook}
          onUploadNewBook={handleLibraryUpload}
          onDeleteBook={handleDeleteBook}
          isProcessing={isProcessing}
          refreshKey={refreshKey}
        />
      ) : (
        <div className={`flex ${compact ? 'flex-col' : 'flex-row'} w-full h-dvh`}>
           <Sidebar
            key={activeBookId ?? 'none'}
            sections={allSections}
            activeSection={activeSectionId}
            onSectionSelect={handleSectionSelect}
            progress={progress}
            onProgressToggle={handleProgressToggle}
            onProgressSet={handleProgressSet}
            topics={topics}
            topicsStatus={topicsStatus}
            onPDFExtracted={handlePDFExtracted}
            onBackToLibrary={handleBackToLibrary}
            showOnMobile={mobileShowSidebar}
            onImproveTopics={handleImproveTopics}
            onMindmap={(scope) => {
              setMindmapScope(scope);
              setMobileShowSidebar(false);
            }}
          />
          {mindmapScope && pdfFile && activeBookId ? (
            <MindmapView
              key={`${activeBookId}:${mindmapScope.kind === 'topic' ? mindmapScope.topic.startPage + '-' + mindmapScope.topic.endPage : 'book'}`}
              scope={mindmapScope}
              bookId={activeBookId}
              pdfFile={pdfFile}
              sections={allSections}
              notes={notes}
              topics={topics}
              onClose={() => {
                setMindmapScope(null);
                setMobileShowSidebar(true);
              }}
            />
          ) : (
          <ContentPanel
            activeSection={currentSection}
            highlightedLines={highlightedLines}
            onLineClick={handleLineClick}
            pdfFile={pdfFile}
            activeBookId={activeBookId}
            noteValue={activeSectionId ? notes[activeSectionId] ?? '' : ''}
            onNoteChange={(text) => activeSectionId && handleNoteChange(activeSectionId, text)}
            showOnMobile={!mobileShowSidebar}
            onShowSidebar={handleShowSidebarMobile}
            onNavigateSection={handleNavigateSection}
            prevSectionTitle={prevSection?.title ?? null}
            nextSectionTitle={nextSection?.title ?? null}
          />
          )}
        </div>
      )}
    </main>
  );
}

export default function Home() {
  return (
    <ThemeProvider>
      <SoundEffects />
      <HomeContent />
    </ThemeProvider>
  );
}