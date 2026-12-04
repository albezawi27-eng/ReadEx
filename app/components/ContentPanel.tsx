'use client';

import React, { useEffect, useRef, useState } from 'react';
import { TransformWrapper, TransformComponent, ReactZoomPanPinchRef } from 'react-zoom-pan-pinch';
import { useTheme, getThemeClasses } from '@/app/context/ThemeContext';
import { PageCrop } from '@/app/utils/pdfParser';
import { StoredAnnotationItem, getAllAnnotationsForBook } from '@/app/utils/db';
import { useAnnotations } from '@/app/hooks/useAnnotations';
import { useLayoutMode } from '@/app/hooks/useLayoutMode';
import { exportAnnotatedPdf, downloadBlob } from '@/app/utils/pdfExport';
import AnnotationLayer from '@/app/components/AnnotationLayer';
import AskAI from '@/app/components/AskAI';
import UnlockModal from '@/app/components/UnlockModal';
import { refreshPass, GATE_EXISTING_EXPORTS } from '@/app/utils/licensing';

interface Section {
  id: string;
  title: string;
  content: string;
  crops?: PageCrop[];
}

interface ContentPanelProps {
  activeSection: Section | null;
  highlightedLines: Set<number>;
  onLineClick: (lineIndex: number) => void;
  pdfFile?: File | null;
  activeBookId: string | null;
  noteValue: string;
  onNoteChange: (text: string) => void;
  showOnMobile: boolean;
  onShowSidebar: () => void;
  onNavigateSection: (direction: 'prev' | 'next') => void;
  prevSectionTitle: string | null;
  nextSectionTitle: string | null;
}

type ThemeClasses = ReturnType<typeof getThemeClasses>;

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2.5;
const ZOOM_STEP = 0.1;
const PAGE_DISPLAY_SCALE = 1.4;
const FOCUS_MODE_MAX_SCALE = 3;
const DRAW_COLORS = ['#ef4444', '#3b82f6', '#22c55e', '#111827'];
const DRAW_WIDTHS = [2, 4, 7];

// Text layer build strategy, chosen by display scale:
// - At or above this scale (laptops, tablets, phones held sideways), the
//   layer is built directly at the display scale with no transform.
// - Below it (phones held upright), spans would get tiny computed font sizes
//   that mobile browsers silently enlarge, throwing selection off the glyphs.
//   There the layer is built at a larger fixed scale and shrunk with one CSS
//   transform, keeping every span's font size above that minimum.
const TEXT_LAYER_DIRECT_BUILD_MIN_SCALE = 1;
const TEXT_LAYER_SMALL_SCALE_BUILD = 2;
const TEXT_LAYER_REBUILD_DEBOUNCE_MS = 150;

// Matches the max-w-5xl wrapper around the pages below.
const PAGE_AREA_MAX_WIDTH = 1024;

interface PageGeometry {
  width: number;
  height: number;
  offset: number;
}

function ToolButton({
  onClick,
  title,
  active,
  disabled,
  small,
  themeClasses,
  children,
}: {
  onClick: () => void;
  title: string;
  active?: boolean;
  disabled?: boolean;
  small?: boolean;
  themeClasses: ThemeClasses;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`shrink-0 ${
        small ? 'w-8 h-8' : 'w-9 h-9'
      } rounded-lg flex items-center justify-center text-sm font-semibold transition disabled:opacity-40 ${
        active ? themeClasses.active : themeClasses.hover
      }`}
    >
      {children}
    </button>
  );
}

function PageRenderer({
  pdfFile,
  crop,
  theme,
  focusMode,
  selectMode,
  short,
  horizontalPadding,
  containerWidth,
  containerHeight,
  onGeometryReady,
  children,
}: {
  pdfFile: File;
  crop: PageCrop;
  theme: string;
  focusMode: boolean;
  selectMode: boolean;
  short: boolean;
  horizontalPadding: number;
  containerWidth: number | null;
  containerHeight: number | null;
  onGeometryReady?: (geom: PageGeometry) => void;
  children?: React.ReactNode;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const [isRendering, setIsRendering] = useState(false);
  const rawDimsRef = useRef<{
    viewportWidth: number;
    viewportHeight: number;
    scale: number;
    yTop: number;
    yBottom: number;
  } | null>(null);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pageRef = useRef<any>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const textContentRef = useRef<any>(null);
  const builtScaleRef = useRef<number | null>(null);
  const buildGenerationRef = useRef(0);
  const rebuildTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sizingRef = useRef<{
    effectiveScale: number;
    cssTop: number;
    nativeCssWidth: number;
    nativeFullPageHeight: number;
  } | null>(null);

  const positionTextLayer = () => {
    const el = textLayerRef.current;
    const sizing = sizingRef.current;
    const built = builtScaleRef.current;
    if (!el || !sizing || built === null) return;

    const ratio = sizing.effectiveScale / built;
    el.style.position = 'absolute';
    el.style.left = '0';
    el.style.top = `${-sizing.cssTop}px`;
    el.style.width = `${sizing.nativeCssWidth * built}px`;
    el.style.height = `${sizing.nativeFullPageHeight * built}px`;
    el.style.transformOrigin = 'top left';
    el.style.transform = Math.abs(ratio - 1) < 0.001 ? 'none' : `scale(${ratio})`;
  };

  const buildTextLayer = async (buildScale: number) => {
    const el = textLayerRef.current;
    const page = pageRef.current;
    const textContent = textContentRef.current;
    if (!el || !page || !textContent) return;

    const generation = ++buildGenerationRef.current;

    try {
      const pdfjsLib = await import('pdfjs-dist');
      if (buildGenerationRef.current !== generation || !textLayerRef.current) return;

      textLayerRef.current.innerHTML = '';
      // pdf.js spans size their font via var(--scale-factor); it must match
      // the viewport scale the layer is built with.
      textLayerRef.current.style.setProperty('--scale-factor', String(buildScale));
      textLayerRef.current.style.setProperty('--total-scale-factor', String(buildScale));

      const buildViewport = page.getViewport({ scale: buildScale });
      const textLayerInstance = new pdfjsLib.TextLayer({
        textContentSource: textContent,
        container: textLayerRef.current,
        viewport: buildViewport,
      });
      await textLayerInstance.render();

      if (buildGenerationRef.current !== generation || !textLayerRef.current) return;

      builtScaleRef.current = buildScale;
      positionTextLayer();
    } catch (e) {
      console.error('Text layer build error:', e);
    }
  };

  const applySizing = () => {
    const canvas = canvasRef.current;
    const wrapper = wrapperRef.current;
    const dims = rawDimsRef.current;
    if (!canvas || !wrapper || !dims) return;

    const { viewportWidth, viewportHeight, scale, yTop, yBottom } = dims;
    const nativeCssWidth = viewportWidth / scale;
    const nativeCssCropHeight = (yBottom - yTop) / scale;
    const nativeFullPageHeight = viewportHeight / scale;
    const nativeCropTop = yTop / scale;

    // The page's real parent box is narrower than the whole content area by
    // the side padding, and capped by the max width.
    const availableWidth = containerWidth
      ? focusMode
        ? containerWidth
        : Math.min(containerWidth - horizontalPadding, PAGE_AREA_MAX_WIDTH)
      : nativeCssWidth * PAGE_DISPLAY_SCALE;
    const widthScale = availableWidth / nativeCssWidth;

    // Fullscreen on a roomy screen fits the whole page. On a short screen (a
    // phone held sideways) that would shrink the page to a postage stamp, so
    // it fits the width instead and you scroll down through the page.
    let effectiveScale: number;
    if (focusMode && !short && containerHeight) {
      const heightScale = (containerHeight - 24) / nativeCssCropHeight;
      effectiveScale = Math.min(FOCUS_MODE_MAX_SCALE, widthScale, heightScale);
    } else {
      effectiveScale = Math.min(focusMode ? FOCUS_MODE_MAX_SCALE : PAGE_DISPLAY_SCALE, widthScale);
    }

    const cssTop = nativeCropTop * effectiveScale;
    const cssHeight = nativeCssCropHeight * effectiveScale;
    const cssWidth = nativeCssWidth * effectiveScale;
    const cssFullHeight = nativeFullPageHeight * effectiveScale;

    wrapper.style.height = `${cssHeight}px`;
    wrapper.style.width = `${cssWidth}px`;
    wrapper.style.maxWidth = '100%';
    wrapper.style.overflow = 'hidden';
    wrapper.style.position = 'relative';

    canvas.style.width = `${cssWidth}px`;
    canvas.style.height = `${cssFullHeight}px`;
    canvas.style.position = 'absolute';
    canvas.style.top = `-${cssTop}px`;
    canvas.style.left = '50%';
    canvas.style.transform = 'translateX(-50%)';

    sizingRef.current = { effectiveScale, cssTop, nativeCssWidth, nativeFullPageHeight };
    positionTextLayer();

    if (pageRef.current && textContentRef.current) {
      const buildScale =
        effectiveScale >= TEXT_LAYER_DIRECT_BUILD_MIN_SCALE ? effectiveScale : TEXT_LAYER_SMALL_SCALE_BUILD;
      const built = builtScaleRef.current;

      if (built === null) {
        buildTextLayer(buildScale);
      } else if (Math.abs(built - buildScale) > 0.01) {
        if (rebuildTimerRef.current) clearTimeout(rebuildTimerRef.current);
        rebuildTimerRef.current = setTimeout(() => buildTextLayer(buildScale), TEXT_LAYER_REBUILD_DEBOUNCE_MS);
      }
    }
  };

  useEffect(() => {
    if (rawDimsRef.current) applySizing();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusMode, short, horizontalPadding, containerWidth, containerHeight]);

  useEffect(() => {
    let isCancelled = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let renderTask: any = null;

    const renderPage = async () => {
      if (!pdfFile || !crop || !canvasRef.current || !wrapperRef.current) return;

      try {
        setIsRendering(true);
        const pdfjsModule = await import('pdfjs-dist');
        const pdfjsLib = pdfjsModule;

        if (!pdfjsLib.GlobalWorkerOptions.workerSrc) {
          pdfjsLib.GlobalWorkerOptions.workerSrc = `//unpkg.com/pdfjs-dist@${pdfjsLib.version}/build/pdf.worker.min.mjs`;
        }

        const arrayBuffer = await pdfFile.arrayBuffer();
        const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
        const page = await pdf.getPage(crop.pageNum);

        if (isCancelled) return;

        const canvas = canvasRef.current;
        const context = canvas.getContext('2d');
        if (!context) return;

        // Draw the page with more pixels so it stays sharp when shown large or zoomed.
        const baseViewport = page.getViewport({ scale: 1 });
        const wantedScale = Math.max(3, 2 * (window.devicePixelRatio || 1));
        const MAX_CANVAS_PIXELS = 16000000;
        const maxScale = Math.sqrt(MAX_CANVAS_PIXELS / (baseViewport.width * baseViewport.height));
        const scale = Math.min(wantedScale, maxScale, 4);
        const viewport = page.getViewport({ scale });

        canvas.width = viewport.width;
        canvas.height = viewport.height;

        const [, y1] = viewport.convertToViewportPoint(0, crop.pdfStartY);
        const [, y2] = viewport.convertToViewportPoint(0, crop.pdfEndY);
        const yTop = Math.max(0, y1 - 40);
        const yBottom = Math.min(viewport.height, y2 + 40);

        rawDimsRef.current = {
          viewportWidth: viewport.width,
          viewportHeight: viewport.height,
          scale,
          yTop,
          yBottom,
        };

        onGeometryReady?.({
          width: viewport.width / scale,
          height: (yBottom - yTop) / scale,
          offset: yTop / scale,
        });
        applySizing();

        const renderContext = { canvasContext: context, viewport };

        if (!isCancelled) {
          renderTask = page.render(renderContext);
          await renderTask.promise;
        }

        // Text content is fetched after the canvas is on screen so it never
        // delays the visible page; the layer is built once it arrives.
        if (!isCancelled) {
          pageRef.current = page;
          textContentRef.current = await page.getTextContent();
          if (!isCancelled) {
            builtScaleRef.current = null;
            applySizing();
          }
        }
      } catch (e: any) {
        if (e?.name !== 'RenderingCancelledException') {
          console.error('Page rendering error:', e);
        }
      } finally {
        if (!isCancelled) setIsRendering(false);
      }
    };

    renderPage();

    return () => {
      isCancelled = true;
      if (renderTask) {
        try {
          renderTask.cancel();
        } catch (e) {}
      }
      if (rebuildTimerRef.current) clearTimeout(rebuildTimerRef.current);
      buildGenerationRef.current++;
      pageRef.current = null;
      textContentRef.current = null;
      builtScaleRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdfFile, crop]);

  return (
    <div className={`flex flex-col items-center w-full ${focusMode ? '' : short ? 'mb-2' : 'mb-8'}`}>
      {!focusMode && !short && (
        <div className="text-[11px] opacity-50 mb-2 font-semibold tracking-widest uppercase">
          Page {crop.pageNum}
        </div>
      )}
      <div
        ref={wrapperRef}
        className={`bg-white relative mx-auto transition-opacity duration-300 ${
          focusMode
            ? ''
            : `shadow-xl ring-1 ${theme === 'dark' ? 'ring-white/10' : 'ring-black/5'}`
        }`}
      >
        <canvas
          ref={canvasRef}
          style={{ filter: theme === 'dark' && !focusMode ? 'brightness(0.92)' : 'none' }}
          className={isRendering ? 'opacity-30' : 'opacity-100'}
        />
        {/* Only captures touches/clicks in select mode, so in the default
            mode the page pans freely and nothing here interferes.
            "selectable-text" is the class the pan library's "excluded" list
            matches, so a drag that starts here selects text instead of
            panning. */}
        <div
          ref={textLayerRef}
          className="textLayer selectable-text"
          style={{
            userSelect: 'text',
            WebkitUserSelect: 'text',
            pointerEvents: selectMode ? 'auto' : 'none',
          }}
        />
        {isRendering && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/5">
            <span className="px-3 py-1 bg-white text-slate-700 text-xs font-semibold rounded-full shadow">
              Rendering…
            </span>
          </div>
        )}
        {children}
      </div>
    </div>
  );
}

export default function ContentPanel({
  activeSection,
  highlightedLines,
  onLineClick,
  pdfFile,
  activeBookId,
  noteValue,
  onNoteChange,
  showOnMobile,
  onShowSidebar,
  onNavigateSection,
  prevSectionTitle,
  nextSectionTitle,
}: ContentPanelProps) {
  const { theme } = useTheme();
  const themeClasses = getThemeClasses(theme);
  const { compact, short } = useLayoutMode();
  const [zoomLevel, setZoomLevel] = useState(1);
  const [isFocusMode, setIsFocusMode] = useState(false);
  const [isAskAIOpen, setIsAskAIOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(true);
  const [notesOverlayOpen, setNotesOverlayOpen] = useState(false);
  const [contentWidth, setContentWidth] = useState<number | null>(null);
  const [contentHeight, setContentHeight] = useState<number | null>(null);
  const contentAreaRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const transformRef = useRef<ReactZoomPanPinchRef>(null);

  const [isDrawMode, setIsDrawMode] = useState(false);
  const [isSelectMode, setIsSelectMode] = useState(false);
  const [isCoarsePointer, setIsCoarsePointer] = useState(false);
  const [selectedText, setSelectedText] = useState('');
  const [copied, setCopied] = useState(false);
  const [drawTool, setDrawTool] = useState<'pen' | 'eraser' | 'text'>('pen');
  const [drawColor, setDrawColor] = useState(DRAW_COLORS[0]);
  const [drawWidth, setDrawWidth] = useState(DRAW_WIDTHS[0]);
  const [geometryByPage, setGeometryByPage] = useState<Record<number, PageGeometry>>({});
  const [isExporting, setIsExporting] = useState(false);
  const [unlockHash, setUnlockHash] = useState<string | null>(null);

  const [toolbarPos, setToolbarPos] = useState<{ x: number; y: number } | null>(null);
  const toolbarDragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(
    null
  );
  const toolbarRef = useRef<HTMLDivElement>(null);

  const isCanvasMode = !!(pdfFile && activeSection?.crops && activeSection.crops.length > 0);
  const isCanvasModeRef = useRef(isCanvasMode);
  isCanvasModeRef.current = isCanvasMode;

  const pageNums = activeSection?.crops?.map((c) => c.pageNum) ?? [];
  const {
    itemsByPage,
    addItem: addAnnotationItem,
    removeItem: removeAnnotationItem,
    undo: undoAnnotation,
    redo: redoAnnotation,
    canUndo,
    canRedo,
  } = useAnnotations(activeBookId, pageNums);

  // Notes start collapsed on phones to leave room to read.
  useEffect(() => {
    if (compact) setNotesOpen(false);
  }, [compact]);

  // Rotating the phone changes the available space completely -- start the
  // page fresh rather than keeping a zoom/pan position that no longer fits.
  useEffect(() => {
    transformRef.current?.resetTransform(0);
    setZoomLevel(1);
  }, [short, compact]);

  // Touch devices pause panning while selecting text; mouse devices keep
  // panning on and just skip drags that start on the text layer.
  useEffect(() => {
    const mq = window.matchMedia('(pointer: coarse)');
    setIsCoarsePointer(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setIsCoarsePointer(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // Tracks the live text selection so the Copy pill can show up.
  useEffect(() => {
    if (!isSelectMode) {
      setSelectedText('');
      return;
    }
    const onSelectionChange = () => {
      const sel = window.getSelection();
      const text = sel?.toString() ?? '';
      const anchor = sel?.anchorNode ?? null;
      const anchorEl = anchor && anchor.nodeType === 1 ? anchor : anchor?.parentNode ?? null;
      const inside = !!(anchorEl && contentAreaRef.current?.contains(anchorEl));
      setSelectedText(inside ? text : '');
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, [isSelectMode]);

  const handleCopySelection = async () => {
    if (!selectedText) return;
    try {
      await navigator.clipboard.writeText(selectedText);
    } catch {
      document.execCommand('copy');
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const toggleSelectMode = () => {
    setIsSelectMode((v) => {
      if (v) window.getSelection()?.removeAllRanges();
      return !v;
    });
    setIsDrawMode(false);
  };

  useEffect(() => {
    const handleWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      if (isCanvasModeRef.current) return;
      const insideContent = !!contentAreaRef.current?.contains(e.target as Node);
      e.preventDefault();
      if (!insideContent) return;

      setZoomLevel((prev) => {
        const next = prev - e.deltaY * 0.001;
        return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
      });
    };

    document.addEventListener('wheel', handleWheel, { passive: false });
    return () => document.removeEventListener('wheel', handleWheel);
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTyping =
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLInputElement ||
        target?.isContentEditable;
      if (isTyping) return;

      if (e.key === 'ArrowLeft') {
        onNavigateSection('prev');
      } else if (e.key === 'ArrowRight') {
        onNavigateSection('next');
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onNavigateSection]);

  useEffect(() => {
    const handleFullscreenChange = () => {
      if (!document.fullscreenElement) {
        setIsFocusMode(false);
      }
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', handleFullscreenChange);
  }, []);

  useEffect(() => {
    const el = contentAreaRef.current;
    if (!el) return;

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setContentWidth(entry.contentRect.width);
        setContentHeight(entry.contentRect.height);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [activeSection?.id, isFocusMode]);

  useEffect(() => {
    transformRef.current?.resetTransform(0);
    setZoomLevel(1);
  }, [activeSection?.id]);

  const toggleFocusMode = () => {
    if (isFocusMode) {
      setIsFocusMode(false);
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
    } else {
      setIsFocusMode(true);
      panelRef.current?.requestFullscreen?.().catch(() => {});
    }
  };

  const adjustZoom = (delta: number) => {
    if (isCanvasMode && transformRef.current) {
      if (delta > 0) {
        transformRef.current.zoomIn(delta, 200);
      } else {
        transformRef.current.zoomOut(Math.abs(delta), 200);
      }
    } else {
      setZoomLevel((prev) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, prev + delta)));
    }
  };

  const resetZoom = () => {
    if (isCanvasMode && transformRef.current) {
      transformRef.current.resetTransform();
    } else {
      setZoomLevel(1);
    }
  };

  const handleExport = async () => {
    if (!pdfFile || !activeBookId) return;
    setIsExporting(true);
    try {
      // Off by default: the annotated PDF stays free unless GATE_EXISTING_EXPORTS is true.
      if (GATE_EXISTING_EXPORTS) {
        const pass = await refreshPass({ force: true });
        if (!pass.active) {
          setUnlockHash('pass');
          return;
        }
      }
      const allAnnotations = await getAllAnnotationsForBook(activeBookId);
      const blob = await exportAnnotatedPdf(pdfFile, allAnnotations);
      const baseName = pdfFile.name.replace(/\.pdf$/i, '');
      downloadBlob(blob, `${baseName}-annotated.pdf`);
    } catch (err) {
      console.error('Export failed:', err);
    } finally {
      setIsExporting(false);
    }
  };

  const handleToolbarDragStart = (e: React.PointerEvent) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    const containerRect = contentAreaRef.current?.getBoundingClientRect();
    const barRect = toolbarRef.current?.getBoundingClientRect();
    const origX = toolbarPos?.x ?? (barRect && containerRect ? barRect.left - containerRect.left : 0);
    const origY = toolbarPos?.y ?? (barRect && containerRect ? barRect.top - containerRect.top : 16);
    toolbarDragRef.current = { startX: e.clientX, startY: e.clientY, origX, origY };
  };

  const handleToolbarDragMove = (e: React.PointerEvent) => {
    if (!toolbarDragRef.current || !contentAreaRef.current || !toolbarRef.current) return;
    const dx = e.clientX - toolbarDragRef.current.startX;
    const dy = e.clientY - toolbarDragRef.current.startY;
    const containerRect = contentAreaRef.current.getBoundingClientRect();
    const barRect = toolbarRef.current.getBoundingClientRect();

    const maxX = containerRect.width - barRect.width;
    const maxY = containerRect.height - barRect.height;
    const nextX = Math.min(Math.max(0, toolbarDragRef.current.origX + dx), Math.max(0, maxX));
    const nextY = Math.min(Math.max(0, toolbarDragRef.current.origY + dy), Math.max(0, maxY));

    setToolbarPos({ x: nextX, y: nextY });
  };

  const handleToolbarDragEnd = () => {
    toolbarDragRef.current = null;
  };

  // Phones show one pane at a time; larger screens show both side by side.
  const rootVisibilityClass = compact ? (showOnMobile ? 'flex' : 'hidden') : 'flex';

  if (!activeSection) {
    return (
      <div className={`flex-1 ${themeClasses.bg} ${themeClasses.text} ${rootVisibilityClass} items-center justify-center p-8`}>
        <div className="text-center">
          <div className="text-5xl mb-4">📖</div>
          <h1 className="text-3xl font-extrabold mb-2 bg-gradient-to-r from-indigo-500 to-violet-500 bg-clip-text text-transparent">
            ReadEx
          </h1>
          <p className={themeClasses.muted}>Select a page to start reading</p>
        </div>
      </div>
    );
  }

  const lines = activeSection.content.split('\n').filter((line) => line.trim());
  const hasPrev = !!prevSectionTitle;
  const hasNext = !!nextSectionTitle;

  const navButtonClass = (enabled: boolean) =>
    `flex-1 flex items-center gap-2 px-3 py-2.5 rounded-xl text-sm font-medium transition min-w-0 border ${
      themeClasses.border
    } ${enabled ? `${themeClasses.card} ${themeClasses.hover}` : 'opacity-30 cursor-not-allowed'}`;

  const headerPadding = short ? 'px-2 py-1' : compact ? 'px-3 py-2.5' : 'px-6 py-3.5';
  const sidePadding = compact ? 'px-4' : 'px-6';

  return (
    <div
      ref={panelRef}
      className={`flex-1 min-w-0 ${themeClasses.bg} ${themeClasses.text} ${rootVisibilityClass} flex-col overflow-hidden relative`}
    >
      {unlockHash && pdfFile && (
        <UnlockModal
          onClose={() => setUnlockHash(null)}
          onUnlocked={() => setUnlockHash(null)}
        />
      )}
      {/* Header */}
      <div
        className={`${headerPadding} border-b ${themeClasses.border} ${themeClasses.sidebg} shrink-0 flex items-center gap-2 ${
          short ? '' : 'md:gap-3'
        }`}
      >
        {compact && !isFocusMode && (
          <button
            onClick={onShowSidebar}
            className={`shrink-0 text-sm ${
              short ? 'px-2 py-1' : 'px-3 py-1.5'
            } rounded-lg border ${themeClasses.border} ${themeClasses.hover}`}
          >
            ← Pages
          </button>
        )}
        <h1
          className={`${
            short ? 'text-sm' : compact ? 'text-base' : 'text-xl'
          } font-bold truncate flex-1 min-w-0`}
        >
          {activeSection.title}
        </h1>

        <div className={`flex items-center gap-0.5 p-0.5 rounded-xl border ${themeClasses.border} ${themeClasses.bg}`}>
          {short && (
            <>
              <ToolButton
                small
                themeClasses={themeClasses}
                onClick={() => onNavigateSection('prev')}
                disabled={!hasPrev}
                title={prevSectionTitle ? `Previous: ${prevSectionTitle}` : 'Previous page'}
              >
                ◀
              </ToolButton>
              <ToolButton
                small
                themeClasses={themeClasses}
                onClick={() => onNavigateSection('next')}
                disabled={!hasNext}
                title={nextSectionTitle ? `Next: ${nextSectionTitle}` : 'Next page'}
              >
                ▶
              </ToolButton>
              <div className="w-px h-5 bg-current opacity-20 mx-0.5" />
            </>
          )}
          {isCanvasMode && (
            <ToolButton
              small={short}
              themeClasses={themeClasses}
              onClick={toggleSelectMode}
              active={isSelectMode}
              title={isSelectMode ? 'Text selection on — turn off to move the page' : 'Select & copy text'}
            >
              Aa
            </ToolButton>
          )}
          {isCanvasMode && !isFocusMode && (
            <ToolButton
              small={short}
              themeClasses={themeClasses}
              onClick={() => {
                setIsDrawMode((v) => !v);
                if (isSelectMode) toggleSelectMode();
              }}
              active={isDrawMode}
              title="Draw on page"
            >
              ✏️
            </ToolButton>
          )}
          {isCanvasMode && !isFocusMode && (
            <ToolButton
              small={short}
              themeClasses={themeClasses}
              onClick={handleExport}
              disabled={isExporting}
              title="Export annotated PDF"
            >
              {isExporting ? '…' : '⬇️'}
            </ToolButton>
          )}
          {short && !isFocusMode && (
            <ToolButton
              small
              themeClasses={themeClasses}
              onClick={() => setNotesOverlayOpen((v) => !v)}
              active={notesOverlayOpen}
              title="Notes for this page"
            >
              <span className="relative">
                📝
                {noteValue.trim() && (
                  <span className="absolute -top-1 -right-1 w-1.5 h-1.5 rounded-full bg-indigo-500" />
                )}
              </span>
            </ToolButton>
          )}
          {!isFocusMode && (
            <ToolButton
              small={short}
              themeClasses={themeClasses}
              onClick={() => setIsAskAIOpen((v) => !v)}
              active={isAskAIOpen}
              title="Ask AI about this book"
            >
              💬
            </ToolButton>
          )}
          <ToolButton
            small={short}
            themeClasses={themeClasses}
            onClick={toggleFocusMode}
            title={isFocusMode ? 'Exit fullscreen' : 'Fullscreen reading mode'}
          >
            {isFocusMode ? '✕' : '⛶'}
          </ToolButton>
        </div>
      </div>

      {/* Notes -- collapsible row; on a short screen they are an overlay instead */}
      {!isFocusMode && !short && (
        <div className={`border-b ${themeClasses.border} ${themeClasses.sidebg} shrink-0`}>
          <button
            onClick={() => setNotesOpen((v) => !v)}
            className={`w-full ${sidePadding} py-2 flex items-center justify-between text-xs font-semibold uppercase tracking-wider ${themeClasses.hover}`}
          >
            <span className="flex items-center gap-2">
              📝 Notes
              {!notesOpen && noteValue.trim() && (
                <span className="w-1.5 h-1.5 rounded-full bg-indigo-500" />
              )}
            </span>
            <span className="opacity-50">{notesOpen ? '▾' : '▸'}</span>
          </button>
          {notesOpen && (
            <div className={`${sidePadding} pb-3`}>
              <textarea
                key={activeSection.id}
                value={noteValue}
                onChange={(e) => onNoteChange(e.target.value)}
                placeholder="Jot down thoughts on this page…"
                rows={3}
                className={`w-full px-3 py-2 rounded-xl text-sm resize-y ${themeClasses.bg} border ${themeClasses.border} focus:outline-none focus:ring-2 focus:ring-indigo-500/40`}
              />
            </div>
          )}
        </div>
      )}

      {/* Content Area */}
      <div
        ref={contentAreaRef}
        className={`flex-1 overflow-hidden relative ${
          isCanvasMode ? (isFocusMode ? 'bg-white' : themeClasses.backdrop) : ''
        }`}
      >
        {isCanvasMode ? (
          <TransformWrapper
            ref={transformRef}
            initialScale={1}
            minScale={MIN_ZOOM}
            maxScale={MAX_ZOOM}
            limitToBounds={false}
            centerOnInit={!short}
            doubleClick={{ disabled: true }}
            panning={{
              disabled: isDrawMode || (isSelectMode && isCoarsePointer),
              excluded: ['selectable-text'],
            }}
            pinch={{ disabled: isDrawMode }}
            wheel={{ disabled: isDrawMode }}
            onTransform={(_, state) => setZoomLevel(state.scale)}
          >
            <TransformComponent
              wrapperStyle={{ width: '100%', height: '100%' }}
              contentStyle={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                // On a short screen the page is taller than the view, so it
                // starts at the top rather than being centered.
                justifyContent: short ? 'flex-start' : 'center',
                width: '100%',
                minHeight: '100%',
                padding: isFocusMode ? '0' : short ? '0.5rem' : '1rem',
              }}
            >
              <div className={`w-full ${isFocusMode ? 'flex flex-col items-center' : 'max-w-5xl'}`}>
                {activeSection.crops!.map((crop, index) => (
                  <PageRenderer
                    key={`${activeSection.id}-${crop.pageNum}-${index}`}
                    pdfFile={pdfFile!}
                    crop={crop}
                    theme={theme}
                    focusMode={isFocusMode}
                    selectMode={isSelectMode}
                    short={short}
                    horizontalPadding={isFocusMode ? 0 : short ? 16 : 32}
                    containerWidth={contentWidth}
                    containerHeight={contentHeight}
                    onGeometryReady={(geom) =>
                      setGeometryByPage((prev) => ({ ...prev, [crop.pageNum]: geom }))
                    }
                  >
                    {geometryByPage[crop.pageNum] && (
                      <AnnotationLayer
                        items={itemsByPage[crop.pageNum] ?? []}
                        nativeWidth={geometryByPage[crop.pageNum].width}
                        nativeHeight={geometryByPage[crop.pageNum].height}
                        pageYOffset={geometryByPage[crop.pageNum].offset}
                        tool={drawTool}
                        color={drawColor}
                        strokeWidth={drawWidth}
                        isActive={isDrawMode}
                        onAddItem={(item: StoredAnnotationItem) => addAnnotationItem(crop.pageNum, item)}
                        onRemoveItem={(item: StoredAnnotationItem) => removeAnnotationItem(crop.pageNum, item)}
                      />
                    )}
                  </PageRenderer>
                ))}
              </div>
            </TransformComponent>
          </TransformWrapper>
        ) : (
          <div
            style={{ zoom: zoomLevel }}
            className="w-full h-full overflow-auto px-4 py-4 md:px-8 md:py-8"
          >
            <div className="max-w-3xl">
              {lines.map((line, index) => (
                <div
                  key={index}
                  onClick={() => onLineClick(index)}
                  className={`py-2 px-3 mb-2 rounded-lg cursor-pointer transition duration-200 ${
                    highlightedLines.has(index) ? `${themeClasses.active} font-medium` : themeClasses.line
                  }`}
                >
                  <span className="inline-block mr-3 text-xs opacity-40">{index + 1}</span>
                  {line}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Notes overlay -- short screens only, so it never pushes the page */}
        {short && notesOverlayOpen && !isFocusMode && (
          <div
            className={`absolute top-2 right-2 z-30 w-[min(22rem,75%)] rounded-xl border ${themeClasses.border} ${themeClasses.sidebg} shadow-xl p-2`}
          >
            <div className="flex items-center justify-between mb-1 px-1">
              <span className="text-[11px] font-semibold uppercase tracking-wider opacity-60">📝 Notes</span>
              <button
                onClick={() => setNotesOverlayOpen(false)}
                className={`w-6 h-6 rounded text-xs ${themeClasses.hover}`}
                title="Close notes"
              >
                ✕
              </button>
            </div>
            <textarea
              key={activeSection.id}
              value={noteValue}
              onChange={(e) => onNoteChange(e.target.value)}
              placeholder="Jot down thoughts on this page…"
              rows={4}
              className={`w-full px-3 py-2 rounded-lg text-sm resize-none ${themeClasses.bg} border ${themeClasses.border} focus:outline-none focus:ring-2 focus:ring-indigo-500/40`}
            />
          </div>
        )}

        {/* Copy pill -- appears whenever text is selected in select mode */}
        {isSelectMode && selectedText && (
          <button
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleCopySelection}
            className={`absolute ${
              short ? 'bottom-14' : 'bottom-28'
            } left-1/2 -translate-x-1/2 z-30 px-4 py-2 rounded-full text-sm font-semibold shadow-xl ${themeClasses.button}`}
          >
            {copied ? '✓ Copied' : `Copy ${selectedText.length} characters`}
          </button>
        )}

        {isDrawMode && isCanvasMode && (
          <div
            ref={toolbarRef}
            style={
              toolbarPos
                ? { position: 'absolute', left: toolbarPos.x, top: toolbarPos.y }
                : { position: 'absolute', top: short ? '0.5rem' : '1rem', left: '50%', transform: 'translateX(-50%)' }
            }
            className={`flex items-center gap-1 px-2 py-2 rounded-2xl border ${themeClasses.border} ${themeClasses.sidebg} shadow-xl z-20 flex-wrap justify-center max-w-[95%]`}
          >
            <button
              onPointerDown={handleToolbarDragStart}
              onPointerMove={handleToolbarDragMove}
              onPointerUp={handleToolbarDragEnd}
              onPointerCancel={handleToolbarDragEnd}
              style={{ touchAction: 'none', cursor: 'grab' }}
              className={`w-6 h-8 rounded flex items-center justify-center opacity-50 ${themeClasses.hover}`}
              title="Drag to move"
            >
              ⠿
            </button>
            <div className="w-px h-5 bg-current opacity-20 mx-1" />
            <button
              onClick={() => setDrawTool('pen')}
              className={`w-8 h-8 rounded-lg flex items-center justify-center ${drawTool === 'pen' ? themeClasses.active : themeClasses.hover}`}
              title="Pen"
            >
              ✏️
            </button>
            <button
              onClick={() => setDrawTool('eraser')}
              className={`w-8 h-8 rounded-lg flex items-center justify-center ${drawTool === 'eraser' ? themeClasses.active : themeClasses.hover}`}
              title="Eraser"
            >
              🧽
            </button>
            <button
              onClick={() => setDrawTool('text')}
              className={`w-8 h-8 rounded-lg flex items-center justify-center ${drawTool === 'text' ? themeClasses.active : themeClasses.hover}`}
              title="Text"
            >
              🔤
            </button>
            <div className="w-px h-5 bg-current opacity-20 mx-1" />
            {DRAW_COLORS.map((c) => (
              <button
                key={c}
                onClick={() => setDrawColor(c)}
                className={`w-6 h-6 rounded-full border-2 transition ${
                  drawColor === c ? 'border-current scale-110' : 'border-transparent'
                }`}
                style={{ backgroundColor: c }}
                title="Color"
              />
            ))}
            <div className="w-px h-5 bg-current opacity-20 mx-1" />
            {DRAW_WIDTHS.map((w) => (
              <button
                key={w}
                onClick={() => setDrawWidth(w)}
                className={`w-8 h-8 rounded-lg flex items-center justify-center ${drawWidth === w ? themeClasses.active : themeClasses.hover}`}
                title={`Width ${w}`}
              >
                <span
                  style={{
                    width: w + 2,
                    height: w + 2,
                    borderRadius: '50%',
                    backgroundColor: 'currentColor',
                    display: 'inline-block',
                  }}
                />
              </button>
            ))}
            <div className="w-px h-5 bg-current opacity-20 mx-1" />
            <button
              onClick={undoAnnotation}
              disabled={!canUndo}
              className={`w-8 h-8 rounded-lg flex items-center justify-center ${canUndo ? themeClasses.hover : 'opacity-30 cursor-not-allowed'}`}
              title="Undo"
            >
              ↶
            </button>
            <button
              onClick={redoAnnotation}
              disabled={!canRedo}
              className={`w-8 h-8 rounded-lg flex items-center justify-center ${canRedo ? themeClasses.hover : 'opacity-30 cursor-not-allowed'}`}
              title="Redo"
            >
              ↷
            </button>
          </div>
        )}

        {/* Floating zoom control */}
        <div
          className={`absolute bottom-4 right-4 flex items-center gap-0.5 p-1 rounded-full border ${themeClasses.border} ${themeClasses.sidebg} shadow-lg text-sm z-10`}
        >
          <button
            onClick={() => adjustZoom(-ZOOM_STEP)}
            className={`w-8 h-8 rounded-full flex items-center justify-center ${themeClasses.hover}`}
            title="Zoom out"
          >
            −
          </button>
          <button
            onClick={resetZoom}
            className={`px-2 min-w-[3.2rem] text-center text-xs font-semibold rounded-full ${themeClasses.hover} h-8`}
            title="Reset zoom"
          >
            {Math.round(zoomLevel * 100)}%
          </button>
          <button
            onClick={() => adjustZoom(ZOOM_STEP)}
            className={`w-8 h-8 rounded-full flex items-center justify-center ${themeClasses.hover}`}
            title="Zoom in"
          >
            +
          </button>
        </div>
      </div>

      {/* Page navigation -- on a short screen it lives in the header instead */}
      {!short && (
        <div
          className={`${
            compact ? 'px-3 py-2.5' : 'px-6 py-3'
          } border-t ${themeClasses.border} ${themeClasses.sidebg} shrink-0 flex items-center gap-2`}
        >
          <button
            onClick={() => onNavigateSection('prev')}
            disabled={!hasPrev}
            className={navButtonClass(hasPrev)}
          >
            <span className="shrink-0">←</span>
            <span className="truncate">{prevSectionTitle || 'Previous'}</span>
          </button>
          <button
            onClick={() => onNavigateSection('next')}
            disabled={!hasNext}
            className={`${navButtonClass(hasNext)} justify-end`}
          >
            <span className="truncate">{nextSectionTitle || 'Next'}</span>
            <span className="shrink-0">→</span>
          </button>
        </div>
      )}

      {/* Footer stats -- text mode only */}
      {!isCanvasMode && !isFocusMode && !short && (
        <div className={`${sidePadding} py-2 border-t ${themeClasses.border} text-xs ${themeClasses.muted} shrink-0`}>
          {lines.length} lines · {highlightedLines.size} highlighted
        </div>
      )}

      {isAskAIOpen && (
        <AskAI pdfFile={pdfFile ?? null} bookId={activeBookId} onClose={() => setIsAskAIOpen(false)} />
      )}
    </div>
  );
}