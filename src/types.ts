export interface BookChunk {
  id: string;
  chapterIndex: number;
  chapterTitle: string;
  sectionTitle?: string;
  chunkIndex: number;
  wordCount: number;
  text: string;
  pageNumber?: number;
}

export interface BookPayload {
  version: 1;
  title: string;
  author: string;
  description?: string;
  createdAt: string;
  chunks: BookChunk[];
  pdfBase64?: string;
}

export interface EncryptedVaultFile {
  version: 1;
  kdf: "PBKDF2-SHA256";
  iterations: number;
  cipher: "AES-256-GCM";
  salt: string; // base64
  iv: string; // base64
  ciphertext: string; // base64 (includes GCM auth tag)
}

export interface VaultManifest {
  title: string;
  author: string;
  description?: string;
  chunkCount: number;
  chapterCount: number;
  createdAt: string;
  /** Optional hint shown on lock screen (never the passphrase itself) */
  passphraseHint?: string;
}

export interface SearchHit {
  chunk: BookChunk;
  score: number;
  lexicalScore: number;
  semanticScore: number;
  matchedTerms: string[];
}

export interface ChatCitation {
  chunkId: string;
  chapterTitle: string;
  sectionTitle?: string;
  pageNumber?: number;
  excerpt: string;
  score: number;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  citations?: ChatCitation[];
  engineUsed?: "edge-ai" | "webgpu" | "wasm" | "extractive";
  timestamp: number;
}
