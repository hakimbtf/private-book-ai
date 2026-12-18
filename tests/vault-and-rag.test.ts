import { webcrypto } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { buildGroundedPrompt, askRemoteEdgeAi } from "../src/lib/ai-engine.ts";
import { chunkBookMarkdown } from "../src/lib/chunker.ts";
import { decryptBookVault, encryptBookPayload } from "../src/lib/crypto.ts";
import {
  buildExtractiveAnswer,
  hitsToCitations,
  LocalBookIndex,
} from "../src/lib/rag.ts";
import type { BookPayload, EncryptedVaultFile } from "../src/types.ts";

beforeAll(() => {
  if (!globalThis.crypto?.subtle) {
    Object.defineProperty(globalThis, "crypto", {
      value: webcrypto,
      configurable: true,
    });
  }
});

describe("chunkBookMarkdown", () => {
  it("parses chapters, sections, and overlapping chunks", () => {
    const sample = [
      "# Chapter 1: Beginnings",
      "## The Gate",
      Array.from({ length: 140 }, (_, i) => `alpha${i}`).join(" "),
      "",
      Array.from({ length: 140 }, (_, i) => `beta${i}`).join(" "),
      "# Chapter 2: Revelations",
      "Short closing note about the brass key.",
    ].join("\n\n");

    const chunks = chunkBookMarkdown(sample, {
      targetWords: 160,
      overlapWords: 20,
    });

    expect(chunks.length).toBe(3);
    expect(chunks[0].chapterTitle).toBe("Chapter 1: Beginnings");
    expect(chunks[0].sectionTitle).toBe("The Gate");
    expect(chunks[2].chapterIndex).toBe(2);
    expect(chunks[2].chapterTitle).toBe("Chapter 2: Revelations");
  });
});

describe("AES-256-GCM book vault crypto", () => {
  const payload: BookPayload = {
    version: 1,
    title: "Secret Manuscript",
    author: "Test Author",
    createdAt: "2026-12-16T00:00:00.000Z",
    chunks: [
      {
        id: "c1-1",
        chapterIndex: 1,
        chapterTitle: "Chapter 1",
        chunkIndex: 1,
        wordCount: 6,
        text: "The copper seal protects every folio.",
      },
    ],
  };

  it("encrypts and decrypts cleanly with matching passphrase", async () => {
    // Use faster iterations in unit test while still testing full PBKDF2+AES-GCM flow
    const vault = await encryptBookPayload(payload, "correct-horse-battery", 10_000);
    expect(vault.ciphertext).not.toContain("copper seal");

    const decrypted = await decryptBookVault(vault, "correct-horse-battery");
    expect(decrypted.title).toBe("Secret Manuscript");
    expect(decrypted.chunks[0].text).toBe("The copper seal protects every folio.");
  });

  it("rejects wrong passphrase and tampered ciphertext", async () => {
    const vault = await encryptBookPayload(payload, "my-secret-pass", 10_000);

    await expect(decryptBookVault(vault, "wrong-pass")).rejects.toThrow(
      /Invalid access code/i
    );

    const tampered: EncryptedVaultFile = {
      ...vault,
      ciphertext: vault.ciphertext.slice(0, -4) + "AAAA",
    };
    await expect(decryptBookVault(tampered, "my-secret-pass")).rejects.toThrow();
  });

  it.skipIf(!existsSync(path.resolve(process.cwd(), ".vault-passphrase")))("decrypts the generated public/vault/book.enc.json CLI output", async () => {
    const vaultPath = path.resolve(process.cwd(), "public/vault/book.enc.json");
    const raw = await readFile(vaultPath, "utf8");
    const vault = JSON.parse(raw) as EncryptedVaultFile;
    const passphrase = (
      await readFile(path.resolve(process.cwd(), ".vault-passphrase"), "utf8")
    ).trim();

    const decrypted = await decryptBookVault(vault, passphrase);
    expect(decrypted.title.length).toBeGreaterThan(0);
    expect(decrypted.chunks.length).toBeGreaterThanOrEqual(4);
  });
});

describe("LocalBookIndex & grounded RAG", () => {
  it("retrieves relevant chunks and generates cited extractive answers", async () => {
    const md = await readFile(
      path.resolve(process.cwd(), "sample-book/the-clockwork-library.md"),
      "utf8"
    );
    const chunks = chunkBookMarkdown(md);
    const index = new LocalBookIndex(chunks);

    const hits = await index.search("Lighthouse of Saren Gale 1894", 3);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].chunk.text).toContain("Lighthouse of Saren");

    const citations = hitsToCitations(hits);
    expect(citations[0].chapterTitle).toContain("Chapter 2");

    const extractive = buildExtractiveAnswer("Lighthouse of Saren", hits);
    expect(extractive).toContain("[Source 1:");

    const prompt = buildGroundedPrompt("The Clockwork Library", "Mira Thorne", hits);
    expect(prompt).toContain("Answer ONLY using the provided book excerpts");
    expect(prompt).toContain("Lighthouse of Saren");
  });

  it("sends grounded excerpts to remote Cloudflare Workers AI endpoint", async () => {
    const md = await readFile(
      path.resolve(process.cwd(), "sample-book/the-clockwork-library.md"),
      "utf8"
    );
    const chunks = chunkBookMarkdown(md);
    const index = new LocalBookIndex(chunks);
    const hits = await index.search("Copper Seal", 2);

    const originalFetch = globalThis.fetch;
    let capturedBody = "";
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          answer: "The Copper Seal divides each book into numbered leaves [Source 1].",
          model: "@cf/meta/llama-3.2-3b-instruct",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    try {
      const res = await askRemoteEdgeAi({
        edgeUrl: "https://example.workers.dev/",
        token: "reader-alice",
        bookTitle: "The Clockwork Library",
        bookAuthor: "Mira Thorne",
        question: "What is the Copper Seal?",
        hits,
        history: [],
      });

      expect(res.answer).toContain("Copper Seal");
      expect(res.model).toBe("@cf/meta/llama-3.2-3b-instruct");
      const parsed = JSON.parse(capturedBody);
      expect(parsed.token).toBe("reader-alice");
      expect(parsed.excerpts.length).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
