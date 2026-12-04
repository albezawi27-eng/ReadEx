'use client';

import { PDFDocument } from 'pdf-lib';
import type { MindmapBook, MindNode, MindUnit } from '@/app/utils/mindmap';

export interface MindImage {
  title: string;
  blob: Blob;
  width: number; // CSS px (image is width*scale)
  height: number;
  scale: number;
}

const PALETTE = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#a855f7', '#14b8a6', '#ec4899'];
const GAP_X = 70;
const GAP_Y = 14;
const MARGIN = 40;
const HEADING_H = 64;
const MAX_CANVAS_PX = 16000;
const OVERVIEW_UNITS_PER_IMAGE = 10;

interface Laid {
  node: MindNode;
  depth: number;
  color: string;
  lines: string[];
  w: number;
  h: number;
  x: number;
  y: number;
  subtreeH: number;
  kids: Laid[];
}

function fontFor(depth: number): string {
  if (depth === 0) return 'bold 22px system-ui, sans-serif';
  if (depth === 1) return 'bold 17px system-ui, sans-serif';
  return '15px system-ui, sans-serif';
}
const maxWidthFor = (depth: number) => (depth === 0 ? 300 : depth === 1 ? 260 : 240);
const lineHFor = (depth: number) => (depth === 0 ? 28 : depth === 1 ? 23 : 20);

function wrap(ctx: CanvasRenderingContext2D, text: string, maxW: number): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let cur = '';
  for (const word of words) {
    const test = cur ? `${cur} ${word}` : word;
    if (ctx.measureText(test).width > maxW && cur) {
      lines.push(cur);
      cur = word;
    } else {
      cur = test;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

function layout(ctx: CanvasRenderingContext2D, node: MindNode, depth: number, color: string, branchIdx: number): Laid {
  ctx.font = fontFor(depth);
  const label = (node.fromNotes ? '✎ ' : '') + node.title;
  const lines = wrap(ctx, label, maxWidthFor(depth) - 24);
  const w = Math.min(maxWidthFor(depth), Math.max(...lines.map((l) => ctx.measureText(l).width)) + 24);
  const h = lines.length * lineHFor(depth) + 16;
  const kids = node.children.map((c, i) => {
    const idx = depth === 0 ? i : branchIdx;
    return layout(ctx, c, depth + 1, depth === 0 ? PALETTE[i % PALETTE.length] : color, idx);
  });
  const kidsH = kids.reduce((s, k) => s + k.subtreeH, 0) + Math.max(0, kids.length - 1) * GAP_Y;
  return { node, depth, color, lines, w, h, x: 0, y: 0, subtreeH: Math.max(h, kidsH), kids };
}

function place(l: Laid, x: number, top: number, colW: number[]): void {
  l.x = x;
  const kidsH = l.kids.reduce((s, k) => s + k.subtreeH, 0) + Math.max(0, l.kids.length - 1) * GAP_Y;
  if (l.kids.length === 0) {
    l.y = top + (l.subtreeH - l.h) / 2;
  } else {
    let cy = top + (l.subtreeH - kidsH) / 2;
    for (const k of l.kids) {
      place(k, x + colW[l.depth] + GAP_X, cy, colW);
      cy += k.subtreeH + GAP_Y;
    }
    const first = l.kids[0];
    const last = l.kids[l.kids.length - 1];
    l.y = (first.y + first.h / 2 + last.y + last.h / 2) / 2 - l.h / 2;
  }
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawTree(ctx: CanvasRenderingContext2D, l: Laid, colW: number[]): void {
  for (const k of l.kids) {
    const x1 = l.x + l.w;
    const y1 = l.y + l.h / 2;
    const x2 = k.x;
    const y2 = k.y + k.h / 2;
    ctx.strokeStyle = k.color;
    ctx.lineWidth = 2.5;
    ctx.globalAlpha = 0.7;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.bezierCurveTo(x1 + GAP_X / 2, y1, x2 - GAP_X / 2, y2, x2, y2);
    ctx.stroke();
    ctx.globalAlpha = 1;
    drawTree(ctx, k, colW);
  }
  roundRect(ctx, l.x, l.y, l.w, l.h, 10);
  if (l.depth === 0) {
    ctx.fillStyle = '#1f2937';
  } else if (l.depth === 1) {
    ctx.fillStyle = l.color;
  } else {
    ctx.fillStyle = '#ffffff';
  }
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = l.depth === 0 ? '#1f2937' : l.color;
  ctx.setLineDash(l.node.fromNotes ? [6, 4] : []);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = l.depth <= 1 ? '#ffffff' : '#111827';
  ctx.font = fontFor(l.depth);
  ctx.textBaseline = 'middle';
  const lh = lineHFor(l.depth);
  l.lines.forEach((line, i) => {
    ctx.fillText(line, l.x + 12, l.y + 8 + lh / 2 + i * lh);
  });
}

function toBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not create the image.'))), 'image/png');
  });
}

async function renderTree(root: MindNode, heading: string, watermark: boolean): Promise<MindImage> {
  const probe = document.createElement('canvas').getContext('2d');
  if (!probe) throw new Error('Canvas is not available in this browser.');
  const laid = layout(probe, root, 0, '#1f2937', 0);

  const colW: number[] = [];
  const collect = (l: Laid) => {
    colW[l.depth] = Math.max(colW[l.depth] ?? 0, l.w);
    l.kids.forEach(collect);
  };
  collect(laid);
  place(laid, MARGIN, MARGIN + HEADING_H, colW);

  const width = Math.ceil(MARGIN * 2 + colW.reduce((s, w) => s + w, 0) + GAP_X * (colW.length - 1));
  const height = Math.ceil(MARGIN * 2 + HEADING_H + laid.subtreeH + 30);
  const scale = Math.min(2, MAX_CANVAS_PX / Math.max(width, height));

  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(width * scale);
  canvas.height = Math.floor(height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas is not available in this browser.');
  ctx.scale(scale, scale);
  ctx.fillStyle = '#f9fafb';
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = '#111827';
  ctx.font = 'bold 26px system-ui, sans-serif';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(heading.slice(0, 90), MARGIN, MARGIN + 28);

  drawTree(ctx, laid, colW);

  ctx.fillStyle = '#6b7280';
  ctx.font = '13px system-ui, sans-serif';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText('✎ dashed outline = from your notes or AI chat', MARGIN, height - 16);

  if (watermark) {
    ctx.save();
    ctx.globalAlpha = 0.13;
    ctx.fillStyle = '#111827';
    ctx.font = 'bold 54px system-ui, sans-serif';
    ctx.textBaseline = 'alphabetic';
    ctx.rotate(-Math.PI / 6);
    for (let y = -width; y < height + width; y += 220) {
      for (let x = -width; x < width * 2; x += 560) {
        ctx.fillText('READEX PREVIEW', x, y);
      }
    }
    ctx.restore();
  }

  return { title: heading, blob: await toBlob(canvas), width, height, scale };
}

// All images for a mindmap book: overview page(s), then one map per unit.
export function unitRangeLabel(unit: MindUnit): string {
  return unit.startPage === unit.endPage ? `p. ${unit.startPage}` : `pp. ${unit.startPage}-${unit.endPage}`;
}

// Renders one unit on its own, so the view can show each map the moment it
// is ready instead of waiting for the whole book.
export async function renderOneMindmap(unit: MindUnit, tree: MindNode, watermark: boolean): Promise<MindImage> {
  return renderTree(tree, `${unit.title}  (${unitRangeLabel(unit)})`, watermark);
}

export async function renderMindmapImages(book: MindmapBook, watermark: boolean): Promise<MindImage[]> {
  const images: MindImage[] = [];
  const groups: MindmapBook['units'][] = [];
  for (let i = 0; i < book.units.length; i += OVERVIEW_UNITS_PER_IMAGE) {
    groups.push(book.units.slice(i, i + OVERVIEW_UNITS_PER_IMAGE));
  }
  if (book.units.length > 1) {
    for (let g = 0; g < groups.length; g++) {
      const root: MindNode = {
        title: book.bookTitle.replace(/\.pdf$/i, ''),
        children: groups[g].map(({ unit, tree }) => ({
          title: unit.title,
          children: tree.children.map((c) => ({ title: c.title, fromNotes: c.fromNotes, children: [] })),
        })),
      };
      const label = groups.length > 1 ? `Overview ${g + 1} of ${groups.length}` : 'Overview';
      images.push(await renderTree(root, label, watermark));
    }
  }
  for (const { unit, tree } of book.units) {
    images.push(await renderOneMindmap(unit, tree, watermark));
  }
  return images;
}

export async function buildMindmapPdf(images: MindImage[]): Promise<Blob> {
  const pdf = await PDFDocument.create();
  for (const img of images) {
    const bytes = new Uint8Array(await img.blob.arrayBuffer());
    const embedded = await pdf.embedPng(bytes);
    const page = pdf.addPage([img.width, img.height]);
    page.drawImage(embedded, { x: 0, y: 0, width: img.width, height: img.height });
  }
  const out = await pdf.save();
  return new Blob([new Uint8Array(out)], { type: 'application/pdf' });
}