'use client';

import { GEMINI_FAST_MODEL } from '@/app/utils/geminiClient';
import { getAllAnnotationsForBook, getChat, getSetting, setSetting } from '@/app/utils/db';
import type { Topic } from '@/app/utils/pdfParser';

export interface MindNode {
  title: string;
  fromNotes?: boolean; // came from the reader's notes or AI chat
  children: MindNode[];
}

// A unit is one mindmap: a topic, or a chunk of a long topic / untitled stretch.
export interface MindUnit {
  key: string;
  title: string;
  startPage: number;
  endPage: number;
}

export interface MindmapBook {
  bookTitle: string;
  units: { unit: MindUnit; tree: MindNode }[];
}

export interface MindSection {
  id: string;
  title: string;
  content: string;
  crops?: { pageNum: number }[];
}

const CHUNK_PAGES = 30;
const MAX_UNIT_PAGES = 60;
const MAX_PAGE_CHARS = 3000;
const MAX_INPUT_CHARS = 150_000;
const MAX_CHAT_CHARS = 12_000;
const GENERATE_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_FAST_MODEL}:generateContent`;
const CONCURRENCY = 3; // units generated at once; higher risks Gemini rate limits

export function pageNumOf(section: MindSection, index: number): number {
  return section.crops?.[0]?.pageNum ?? index + 1;
}

function chunkPages(title: string, pages: number[]): MindUnit[] {
  if (pages.length === 0) return [];
  if (pages.length <= MAX_UNIT_PAGES) {
    return [{ key: `${pages[0]}-${pages[pages.length - 1]}`, title, startPage: pages[0], endPage: pages[pages.length - 1] }];
  }
  const out: MindUnit[] = [];
  for (let i = 0; i < pages.length; i += CHUNK_PAGES) {
    const part = pages.slice(i, i + CHUNK_PAGES);
    const a = part[0];
    const b = part[part.length - 1];
    out.push({ key: `${a}-${b}`, title: `${title} (pp. ${a}-${b})`, startPage: a, endPage: b });
  }
  return out;
}

// Splits the book (or one topic) into the mindmaps to generate.
export function planUnits(topics: Topic[], pageNums: number[]): MindUnit[] {
  const sorted = [...pageNums].sort((a, b) => a - b);
  if (topics.length === 0) return chunkPages('Pages', sorted);
  const units: MindUnit[] = [];
  const covered = new Set<number>();
  for (const topic of topics) {
    const inTopic = sorted.filter((p) => p >= topic.startPage && p <= topic.endPage);
    inTopic.forEach((p) => covered.add(p));
    units.push(...chunkPages(topic.title, inTopic));
  }
  const rest = sorted.filter((p) => !covered.has(p));
  const restUnits = chunkPages('Other pages', rest);
  // Keep reading order.
  return [...units, ...restUnits].sort((a, b) => a.startPage - b.startPage);
}

function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

async function buildChatDigest(bookId: string): Promise<string> {
  const chat = await getChat(bookId);
  if (!chat || chat.messages.length === 0) return '';
  const text = chat.messages.map((m) => `${m.role === 'user' ? 'Reader' : 'AI'}: ${m.text}`).join('\n');
  return text.length > MAX_CHAT_CHARS ? text.slice(text.length - MAX_CHAT_CHARS) : text;
}

function buildUnitInput(
  unit: MindUnit,
  sections: MindSection[],
  notes: Record<string, string>,
  annotations: Awaited<ReturnType<typeof getAllAnnotationsForBook>>
): string {
  const parts: string[] = [];
  let total = 0;
  sections.forEach((section, index) => {
    const pageNum = pageNumOf(section, index);
    if (pageNum < unit.startPage || pageNum > unit.endPage) return;
    const body = section.content.slice(0, MAX_PAGE_CHARS);
    const note = notes[section.id]?.trim();
    const marks = (annotations[pageNum] ?? [])
      .filter((a) => a.type === 'text' && a.text.trim())
      .map((a) => (a.type === 'text' ? a.text.trim() : ''));
    // Skip pages with nothing at all (a scanned page with no note or mark),
    // so the model never gets a headers-only prompt it would hallucinate from.
    if (!body.trim() && !note && marks.length === 0) return;
    let block = `--- Page ${pageNum} ---\n${body}`;
    if (note) block += `\n[READER NOTE on page ${pageNum}]: ${note}`;
    if (marks.length) block += `\n[READER TEXT MARKS on page ${pageNum}]: ${marks.join(' | ')}`;
    if (total + block.length > MAX_INPUT_CHARS) return;
    total += block.length;
    parts.push(block);
  });
  return parts.join('\n\n');
}

function clean(node: unknown, depth: number): MindNode | null {
  if (!node || typeof node !== 'object') return null;
  const n = node as { title?: unknown; fromNotes?: unknown; children?: unknown };
  const title = String(n.title ?? '').trim().slice(0, 80);
  if (!title) return null;
  const kids = Array.isArray(n.children) && depth < 3 ? n.children : [];
  return {
    title,
    fromNotes: n.fromNotes === true,
    children: kids
      .slice(0, 8)
      .map((k) => clean(k, depth + 1))
      .filter((k): k is MindNode => k !== null),
  };
}

async function askGemini(apiKey: string, prompt: string): Promise<MindNode> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 180_000);
  try {
    const res = await fetch(GENERATE_URL, {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.2 },
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gemini request failed (${res.status}): ${errText.slice(0, 200)}`);
    }
    const data = await res.json();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const raw: string = (data?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p?.text ?? '').join('');
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
    const tree = clean(JSON.parse(cleaned), 0);
    if (!tree || tree.children.length === 0) throw new Error('Gemini returned an empty mindmap.');
    return tree;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw new Error('Gemini took too long. Try again.');
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

function buildPrompt(unit: MindUnit, input: string, chat: string): string {
  return [
    `You are building a clear study mindmap for the part of a book called "${unit.title}" (pages ${unit.startPage}-${unit.endPage}).`,
    'Use ONLY the material below. Pages are plain text. Lines marked READER NOTE or READER TEXT MARKS are the reader\'s own notes: they show what the reader cares about, so give them their own branches or fold them into the right branch.',
    chat
      ? 'The CHAT section is the reader\'s past conversation with an AI about this book. Use it only where it is about these pages (for example questions the reader struggled with).'
      : '',
    'Rules:',
    '- Root title: the topic name (max 6 words).',
    '- 3 to 7 main branches, each with up to 6 sub-points, at most 3 levels below the root.',
    '- Titles are short phrases (max 10 words). No full sentences, no page numbers.',
    '- Set "fromNotes": true on any node whose content comes mainly from the reader notes, text marks or the chat.',
    'Return ONLY JSON: {"title": string, "fromNotes": boolean, "children": [same shape, recursively]}.',
    '',
    '=== PAGES ===',
    input,
    chat ? '\n=== CHAT ===\n' + chat : '',
  ].join('\n');
}

// Builds (or loads from cache) the mindmap for every unit.
export async function generateMindmapBook(params: {
  apiKey: string;
  bookId: string;
  bookTitle: string;
  units: MindUnit[];
  sections: MindSection[];
  notes: Record<string, string>;
  onProgress?: (done: number, total: number, title: string) => void;
  onUnitDone?: (unit: MindUnit, tree: MindNode, index: number) => void;
}): Promise<MindmapBook> {
  const { apiKey, bookId, bookTitle, units, sections, notes, onProgress, onUnitDone } = params;
  const [annotations, chat] = await Promise.all([getAllAnnotationsForBook(bookId), buildChatDigest(bookId)]);
  const results: ({ unit: MindUnit; tree: MindNode } | null)[] = units.map(() => null);
  let done = 0;
  let next = 0;

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const runOne = async (i: number) => {
    const unit = units[i];
    onProgress?.(done, units.length, unit.title);
    const input = buildUnitInput(unit, sections, notes, annotations);
    if (!input.trim()) {
      done++;
      return;
    }
    const sig = fnv1a(input + '\u0000' + chat);
    const cacheKey = `mindmap:${bookId}:${unit.key}`;
    let tree: MindNode | null = null;
    const cached = await getSetting(cacheKey);
    if (cached) {
      try {
        const parsed = JSON.parse(cached) as { sig: string; tree: MindNode };
        if (parsed.sig === sig) tree = parsed.tree;
      } catch {
        /* regenerate */
      }
    }
    if (!tree) {
      const prompt = buildPrompt(unit, input, chat);
      // Up to 3 tries. A 429 (rate limit) waits longer; other 4xx (bad key
      // and friends) fail immediately. Everything else retries after a pause.
      for (let attempt = 1; ; attempt++) {
        try {
          tree = await askGemini(apiKey, prompt);
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : '';
          if (msg.startsWith('Gemini request failed (4') && !msg.startsWith('Gemini request failed (429')) throw err;
          if (attempt >= 3) throw err;
          await sleep(msg.startsWith('Gemini request failed (429') ? 20_000 : 4_000);
        }
      }
      await setSetting(cacheKey, JSON.stringify({ sig, tree }));
    }
    results[i] = { unit, tree };
    done++;
    onProgress?.(done, units.length, unit.title);
    onUnitDone?.(unit, tree, i);
  };

  // A small pool: several units generate at the same time instead of one long
  // queue, so a whole book takes roughly (units / CONCURRENCY) x one call.
  const lanes = Array.from({ length: Math.min(CONCURRENCY, units.length) }, async () => {
    while (next < units.length) {
      const i = next++;
      await runOne(i);
    }
  });
  await Promise.all(lanes);
  return { bookTitle, units: results.filter((r): r is { unit: MindUnit; tree: MindNode } => r !== null) };
}
