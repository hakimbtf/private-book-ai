import type { BookChunk, ChatCitation, SearchHit } from "../types.ts";

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "from",
  "had", "has", "have", "he", "her", "his", "how", "i", "in", "is", "it",
  "its", "of", "on", "or", "our", "she", "that", "the", "their", "them",
  "there", "these", "they", "this", "to", "was", "we", "were", "what",
  "when", "where", "which", "who", "why", "will", "with", "you", "your",
]);

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s'-]/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^['-]+|['-]+$/g, ""))
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

function dotProduct(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    sum += a[i] * b[i];
  }
  return sum;
}

export type EmbeddingExtractor = (
  texts: string[]
) => Promise<Float32Array[]>;

/**
 * Local in-memory hybrid search index (BM25 lexical + optional local neural embeddings).
 * Everything runs 100% inside the browser; decrypted chunks never leave memory.
 */
export class LocalBookIndex {
  private readonly chunks: BookChunk[];
  private readonly docTermFreqs: Map<string, number>[] = [];
  private readonly docLengths: number[] = [];
  private readonly idf = new Map<string, number>();
  private readonly avgDocLength: number;
  private embeddings: Float32Array[] | null = null;
  private embedder: EmbeddingExtractor | null = null;

  constructor(chunks: BookChunk[]) {
    this.chunks = chunks;
    const docFreq = new Map<string, number>();
    let totalLen = 0;

    for (const chunk of chunks) {
      // Weight chapter/section headers slightly higher by repeating them once
      const combined = [
        chunk.chapterTitle,
        chunk.sectionTitle ?? "",
        chunk.text,
      ].join(" ");
      const tokens = tokenize(combined);
      const tf = new Map<string, number>();

      for (const tok of tokens) {
        tf.set(tok, (tf.get(tok) ?? 0) + 1);
      }
      for (const uniqueTok of tf.keys()) {
        docFreq.set(uniqueTok, (docFreq.get(uniqueTok) ?? 0) + 1);
      }

      this.docTermFreqs.push(tf);
      this.docLengths.push(tokens.length || 1);
      totalLen += tokens.length || 1;
    }

    this.avgDocLength = chunks.length > 0 ? totalLen / chunks.length : 1;
    const N = chunks.length;

    for (const [term, df] of docFreq.entries()) {
      this.idf.set(term, Math.log(1 + (N - df + 0.5) / (df + 0.5)));
    }
  }

  get hasSemanticIndex(): boolean {
    return this.embeddings !== null && this.embedder !== null;
  }

  /**
   * Computes dense embeddings locally in the browser using @huggingface/transformers.
   */
  async buildSemanticIndex(
    onProgress?: (status: string) => void
  ): Promise<void> {
    if (this.chunks.length === 0) return;

    onProgress?.("Loading local embedding model (all-MiniLM-L6-v2, CPU/WASM)...");
    const { pipeline } = await import("@huggingface/transformers");

    const extractor = await pipeline(
      "feature-extraction",
      "Xenova/all-MiniLM-L6-v2",
      { device: "wasm" }
    );

    this.embedder = async (texts: string[]) => {
      const output = await extractor(texts, {
        pooling: "mean",
        normalize: true,
      });
      const rows = output.tolist() as number[][];
      return rows.map((row) => new Float32Array(row));
    };

    const batchSize = 16;
    const allVectors: Float32Array[] = [];
    for (let i = 0; i < this.chunks.length; i += batchSize) {
      const batch = this.chunks
        .slice(i, i + batchSize)
        .map((c) => `${c.chapterTitle}${c.sectionTitle ? ` - ${c.sectionTitle}` : ""}: ${c.text}`);
      onProgress?.(
        `Indexing passages locally (${Math.min(i + batchSize, this.chunks.length)}/${this.chunks.length})...`
      );
      const vectors = await this.embedder(batch);
      allVectors.push(...vectors);
    }

    this.embeddings = allVectors;
    onProgress?.("Local neural index ready.");
  }

  private scoreBm25(queryTerms: string[], docIndex: number): {
    score: number;
    matchedTerms: string[];
  } {
    const k1 = 1.5;
    const b = 0.75;
    const tfMap = this.docTermFreqs[docIndex];
    const docLen = this.docLengths[docIndex];
    let score = 0;
    const matchedTerms: string[] = [];

    for (const term of queryTerms) {
      const tf = tfMap.get(term) ?? 0;
      if (tf === 0) continue;
      matchedTerms.push(term);
      const idf = this.idf.get(term) ?? 0;
      const denom = tf + k1 * (1 - b + (b * docLen) / this.avgDocLength);
      score += idf * ((tf * (k1 + 1)) / denom);
    }

    return { score, matchedTerms };
  }

  async search(query: string, topK = 5): Promise<SearchHit[]> {
    if (this.chunks.length === 0) return [];

    const queryTerms = Array.from(new Set(tokenize(query)));
    const bm25Results = this.chunks.map((chunk, index) => {
      const { score, matchedTerms } = this.scoreBm25(queryTerms, index);
      return { index, chunk, lexicalScore: score, matchedTerms };
    });

    // Fallback: if query has only stopwords or no lexical match, check substring match
    const maxBm25 = Math.max(...bm25Results.map((r) => r.lexicalScore), 0);
    if (maxBm25 === 0 && query.trim().length > 0) {
      const lowerQuery = query.trim().toLowerCase();
      for (const r of bm25Results) {
        if (r.chunk.text.toLowerCase().includes(lowerQuery)) {
          r.lexicalScore = 1;
        }
      }
    }

    let semanticScores: number[] = new Array(this.chunks.length).fill(0);
    if (this.embeddings && this.embedder) {
      const [queryVec] = await this.embedder([query]);
      semanticScores = this.embeddings.map((vec) => dotProduct(queryVec, vec));
    }

    // Reciprocal Rank Fusion (RRF) when semantic embeddings are active; pure BM25 otherwise.
    if (this.embeddings && this.embedder) {
      const lexRanked = [...bm25Results]
        .sort((a, b) => b.lexicalScore - a.lexicalScore)
        .map((r, rank) => ({ index: r.index, rank }));
      const semRanked = semanticScores
        .map((s, index) => ({ index, s }))
        .sort((a, b) => b.s - a.s)
        .map((r, rank) => ({ index: r.index, rank }));

      const lexRankMap = new Map(lexRanked.map((x) => [x.index, x.rank]));
      const semRankMap = new Map(semRanked.map((x) => [x.index, x.rank]));
      const k = 40;

      const combined: SearchHit[] = bm25Results.map((r) => {
        const rrf =
          1 / (k + (lexRankMap.get(r.index) ?? 999)) +
          1 / (k + (semRankMap.get(r.index) ?? 999));
        return {
          chunk: r.chunk,
          score: rrf,
          lexicalScore: r.lexicalScore,
          semanticScore: semanticScores[r.index],
          matchedTerms: r.matchedTerms,
        };
      });

      return combined.sort((a, b) => b.score - a.score).slice(0, topK);
    }

    return bm25Results
      .filter((r) => r.lexicalScore > 0)
      .sort((a, b) => b.lexicalScore - a.lexicalScore)
      .slice(0, topK)
      .map((r) => ({
        chunk: r.chunk,
        score: r.lexicalScore,
        lexicalScore: r.lexicalScore,
        semanticScore: 0,
        matchedTerms: r.matchedTerms,
      }));
  }
}

export function hitsToCitations(hits: SearchHit[]): ChatCitation[] {
  return hits.map((hit) => ({
    chunkId: hit.chunk.id,
    chapterTitle: hit.chunk.chapterTitle,
    sectionTitle: hit.chunk.sectionTitle,
    pageNumber: hit.chunk.pageNumber,
    excerpt:
      hit.chunk.text.length > 240
        ? `${hit.chunk.text.slice(0, 237).trimEnd()}...`
        : hit.chunk.text,
    score: hit.score,
  }));
}

/**
 * Instant zero-download fallback response built directly from retrieved passages
 * when WebGPU is unavailable or before the local LLM weights are loaded.
 */
export function buildExtractiveAnswer(query: string, hits: SearchHit[]): string {
  if (hits.length === 0) {
    return `I could not find any passage in the unlocked book matching "${query}". Try using specific names, chapter topics, or keywords from the book.`;
  }

  const queryTerms = new Set(tokenize(query));
  const lines: string[] = [
    "**Instant Book Search (Zero-Download Local Mode)**",
    "Here are the most relevant passages directly from the book:",
    "",
  ];

  hits.slice(0, 3).forEach((hit, idx) => {
    const sentences = hit.chunk.text.split(/(?<=[.!?])\s+/);
    const rankedSentences = sentences
      .map((s) => {
        const words = tokenize(s);
        const overlap = words.filter((w) => queryTerms.has(w)).length;
        return { s, overlap };
      })
      .sort((a, b) => b.overlap - a.overlap);

    const bestSnippet = rankedSentences
      .slice(0, 2)
      .map((x) => x.s)
      .join(" ");

    const loc = hit.chunk.sectionTitle
      ? `${hit.chunk.chapterTitle} — ${hit.chunk.sectionTitle}`
      : hit.chunk.chapterTitle;

    lines.push(`${idx + 1}. **[Source ${idx + 1}: ${loc}]** ${bestSnippet}`);
  });

  lines.push(
    "",
    "_Load a local model in the top bar for private browser-only conversational synthesis; the default Cloudflare mode sends matching passages to your configured Worker._"
  );

  return lines.join("\n");
}
