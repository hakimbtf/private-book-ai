#!/usr/bin/env node
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { chunkBookMarkdown, encryptPayloadNode } from "./lib/vault-builder.mjs";

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

function printHelp() {
  console.log(`
Encrypt a book into a zero-server AES-256-GCM static vault.

Usage:
  npm run encrypt-book -- --input <file.md|txt|json|pdf> --passphrase <secret> [options]

Options:
  --input <path>         Path to book (.md, .txt, .json, or .pdf) [required]
  --passphrase <secret>  Reader access code (or set BOOK_PASSPHRASE env var)
  --title <string>       Book title (default: filename or JSON title)
  --author <string>      Author name (default: "Author")
  --description <string> Short non-sensitive teaser shown on the lock screen
  --hint <string>        Optional passphrase hint shown on the lock screen
  --out-dir <path>       Output directory (default: public/vault)
  --chunk-words <num>    Target words per chunk (default: 220)
  --overlap-words <num>  Overlapping words between chunks (default: 40)
`);
}

async function extractPdfText(inputPath, pdfBytes) {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const standardFontDir = path.resolve(process.cwd(), "node_modules/pdfjs-dist/standard_fonts");
  const document = await getDocument({
    data: pdfBytes,
    useSystemFonts: true,
    standardFontDataUrl: `${pathToFileURL(standardFontDir).href}/`,
  }).promise;
  const pages = [];

  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
    const page = await document.getPage(pageNumber);
    const content = await page.getTextContent();
    const text = content.items
      .map((item) => (typeof item.str === "string" ? item.str : ""))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (text) {
      pages.push(`## Page ${pageNumber}\n\n${text}`);
    }
  }

  await document.destroy();
  return pages.join("\n\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    process.exit(0);
  }

  const inputPath = args.input;
  const passphrase = args.passphrase || process.env.BOOK_PASSPHRASE;

  if (!inputPath) {
    console.error("Error: --input is required.");
    printHelp();
    process.exit(1);
  }
  if (!passphrase) {
    console.error("Error: --passphrase or BOOK_PASSPHRASE environment variable is required.");
    process.exit(1);
  }

  const resolvedInput = path.resolve(process.cwd(), inputPath);
  const ext = path.extname(resolvedInput).toLowerCase();

  let title = args.title || path.basename(resolvedInput, ext).replace(/[-_]+/g, " ");
  let author = args.author || "Unknown Author";
  let description = args.description || "Encrypted edition — unlock with your reader access code.";
  let chunks = [];
  let pdfBase64;

  if (ext === ".pdf") {
    const pdfBytes = await readFile(resolvedInput);
    pdfBase64 = pdfBytes.toString("base64");
    const pdfText = await extractPdfText(resolvedInput, new Uint8Array(pdfBytes));
    chunks = chunkBookMarkdown(pdfText, {
      targetWords: Number(args["chunk-words"]) || 220,
      overlapWords: Number(args["overlap-words"]) || 40,
    });
  } else {
    const raw = await readFile(resolvedInput, "utf8");
    if (ext === ".json") {
    const parsed = JSON.parse(raw);
    title = args.title || parsed.title || title;
    author = args.author || parsed.author || author;
    description = args.description || parsed.description || description;
    if (Array.isArray(parsed.chunks)) {
      chunks = parsed.chunks;
    } else if (Array.isArray(parsed.chapters)) {
      const combined = parsed.chapters
        .map((ch) => `# ${ch.title || "Chapter"}\n\n${ch.content || ch.text || ""}`)
        .join("\n\n");
      chunks = chunkBookMarkdown(combined, {
        targetWords: Number(args["chunk-words"]) || 220,
        overlapWords: Number(args["overlap-words"]) || 40,
      });
    } else {
      throw new Error("JSON input must contain either `chunks` or `chapters` array.");
    }
    } else {
      chunks = chunkBookMarkdown(raw, {
        targetWords: Number(args["chunk-words"]) || 220,
        overlapWords: Number(args["overlap-words"]) || 40,
      });
    }
  }

  if (chunks.length === 0) {
    throw new Error("No readable text chunks were produced from the input file.");
  }

  const createdAt = new Date().toISOString();
  const payload = {
    version: 1,
    title,
    author,
    description,
    createdAt,
    chunks,
    ...(pdfBase64 ? { pdfBase64 } : {}),
  };

  const encryptedVault = await encryptPayloadNode(payload, passphrase);
  const chapterCount = new Set(chunks.map((c) => c.chapterIndex)).size;

  const manifest = {
    title,
    author,
    description,
    chunkCount: chunks.length,
    chapterCount,
    createdAt,
    ...(args.hint ? { passphraseHint: String(args.hint) } : {}),
  };

  const outDir = path.resolve(process.cwd(), args["out-dir"] || "public/vault");
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, "book.enc.json"), JSON.stringify(encryptedVault, null, 2));
  await writeFile(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));

  console.log(`Encrypted "${title}" by ${author}`);
  console.log(`- Chapters: ${chapterCount}, Chunks: ${chunks.length}`);
  console.log(`- Cipher:   AES-256-GCM (PBKDF2-SHA256, ${encryptedVault.iterations} iterations)`);
  console.log(`- Output:   ${path.join(outDir, "book.enc.json")}`);
  console.log(`- Manifest: ${path.join(outDir, "manifest.json")}`);
}

main().catch((err) => {
  console.error("Failed to encrypt book:", err.message);
  process.exit(1);
});
