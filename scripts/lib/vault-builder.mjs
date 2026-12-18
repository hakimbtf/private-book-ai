import { webcrypto } from "node:crypto";

export const PBKDF2_ITERATIONS = 600_000;

function countWords(text) {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

function splitParagraphs(text) {
  return text
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/**
 * Splits a Markdown or plain-text book into chapters, sections, and overlapping chunks.
 */
export function chunkBookMarkdown(rawText, options = {}) {
  const targetWords = options.targetWords ?? 220;
  const overlapWords = Math.min(options.overlapWords ?? 40, Math.floor(targetWords / 2));

  const lines = rawText.split(/\r?\n/);
  const blocks = [];

  let currentChapterIndex = 0;
  let currentChapterTitle = "Introduction";
  let currentSectionTitle;
  let buffer = [];

  const flushBlock = () => {
    const body = buffer.join("\n").trim();
    if (body) {
      blocks.push({
        chapterIndex: currentChapterIndex || 1,
        chapterTitle: currentChapterTitle,
        sectionTitle: currentSectionTitle,
        pageNumber: currentSectionTitle?.match(/^Page\s+(\d+)$/i)
          ? Number(currentSectionTitle.match(/^Page\s+(\d+)$/i)[1])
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
      currentChapterTitle = (h1Match ? h1Match[1] : plainChapterMatch[1]).trim();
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

  const chunks = [];
  let globalIndex = 0;

  for (const block of blocks) {
    const paragraphs = splitParagraphs(block.body);
    let currentWords = [];

    const pushChunk = (words) => {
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

/**
 * Encrypts a BookPayload using PBKDF2-SHA256 + AES-256-GCM (Web Crypto compatible).
 */
export async function encryptPayloadNode(payload, passphrase, iterations = PBKDF2_ITERATIONS) {
  if (!passphrase || passphrase.trim().length < 4) {
    throw new Error("Passphrase must be at least 4 characters long.");
  }

  const subtle = webcrypto.subtle;
  const salt = webcrypto.getRandomValues(new Uint8Array(16));
  const iv = webcrypto.getRandomValues(new Uint8Array(12));

  const keyMaterial = await subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"]
  );

  const aesKey = await subtle.deriveKey(
    {
      name: "PBKDF2",
      salt,
      iterations,
      hash: "SHA-256",
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"]
  );

  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const encrypted = await subtle.encrypt({ name: "AES-GCM", iv }, aesKey, plaintext);

  return {
    version: 1,
    kdf: "PBKDF2-SHA256",
    iterations,
    cipher: "AES-256-GCM",
    salt: Buffer.from(salt).toString("base64"),
    iv: Buffer.from(iv).toString("base64"),
    ciphertext: Buffer.from(new Uint8Array(encrypted)).toString("base64"),
  };
}
