import type { BookChunk } from "../types.ts";

export interface ChunkOptions {
  /** Target words per chunk (default: 220) */
  targetWords?: number;
  /** Overlapping words carried from the end of the previous chunk (default: 40) */
  overlapWords?: number;
}

interface SectionBlock {
  chapterIndex: number;
  chapterTitle: string;
  sectionTitle?: string;
  pageNumber?: number;
  body: string;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function splitParagraphs(text: string): string[] {
  return text
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/**
 * Splits a Markdown or plain-text book into chapters/sections and overlapping word-bounded chunks.
 * Supports `# Chapter` and `## Section` headings, as well as `Chapter N` plain-text headings.
 */
export function chunkBookMarkdown(rawText: string, options: ChunkOptions = {}): BookChunk[] {
  const targetWords = options.targetWords ?? 220;
  const overlapWords = Math.min(options.overlapWords ?? 40, Math.floor(targetWords / 2));

  const lines = rawText.split(/\r?\n/);
  const blocks: SectionBlock[] = [];

  let currentChapterIndex = 0;
  let currentChapterTitle = "Introduction";
  let currentSectionTitle: string | undefined;
  let buffer: string[] = [];

  const flushBlock = () => {
    const body = buffer.join("\n").trim();
    if (body) {
      blocks.push({
        chapterIndex: currentChapterIndex || 1,
        chapterTitle: currentChapterTitle,
        sectionTitle: currentSectionTitle,
        pageNumber: currentSectionTitle?.match(/^Page\s+(\d+)$/i)
          ? Number(currentSectionTitle.match(/^Page\s+(\d+)$/i)![1])
          : undefined,
        body,
      });
    }
    buffer = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const h1Match = trimmed.match(/^#\s+(.+)$/);
    const h2Match = trimmed.match(/^##\s+(.+)$/);
    const plainChapterMatch =
      !h1Match && !h2Match ? trimmed.match(/^(Chapter\s+\d+[:.\-\s]*.*)$/i) : null;

    if (h1Match || plainChapterMatch) {
      flushBlock();
      currentChapterIndex += 1;
      currentChapterTitle = (h1Match ? h1Match[1] : plainChapterMatch![1]).trim();
      currentSectionTitle = undefined;
      continue;
    }

    if (h2Match) {
      flushBlock();
      if (currentChapterIndex === 0) {
        currentChapterIndex = 1;
      }
      currentSectionTitle = h2Match[1].trim();
      continue;
    }

    buffer.push(line);
  }
  flushBlock();

  const chunks: BookChunk[] = [];
  let globalIndex = 0;

  for (const block of blocks) {
    const paragraphs = splitParagraphs(block.body);
    let currentWords: string[] = [];

    const pushChunk = (words: string[]) => {
      const text = words.join(" ").trim();
      if (!text) return;
      globalIndex += 1;
      chunks.push({
        id: `c${block.chapterIndex}-${globalIndex}`,
        chapterIndex: block.chapterIndex,
        chapterTitle: block.chapterTitle,
        sectionTitle: block.sectionTitle,
        pageNumber: block.pageNumber,
        chunkIndex: globalIndex,
        wordCount: countWords(text),
        text,
      });
    };

    for (const para of paragraphs) {
      const paraWords = para.split(/\s+/);

      if (currentWords.length > 0 && currentWords.length + paraWords.length > targetWords) {
        pushChunk(currentWords);
        const tail = overlapWords > 0 ? currentWords.slice(-overlapWords) : [];
        currentWords = [...tail];
      }

      // If a single paragraph is larger than targetWords, slice it cleanly.
      if (paraWords.length > targetWords) {
        let cursor = 0;
        while (cursor < paraWords.length) {
          const spaceLeft = Math.max(40, targetWords - currentWords.length);
          const slice = paraWords.slice(cursor, cursor + spaceLeft);
          currentWords.push(...slice);
          cursor += slice.length;
          if (currentWords.length >= targetWords) {
            pushChunk(currentWords);
            const tail = overlapWords > 0 ? currentWords.slice(-overlapWords) : [];
            currentWords = [...tail];
          }
        }
      } else {
        currentWords.push(...paraWords);
      }
    }

    if (currentWords.length > 0) {
      pushChunk(currentWords);
    }
  }

  return chunks;
}
