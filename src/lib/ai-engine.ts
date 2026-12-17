import type { WebWorkerMLCEngine } from "@mlc-ai/web-llm";
import type { ChatMessage, SearchHit } from "../types.ts";

export interface LocalModelPreset {
  id: string;
  label: string;
  backend: "wasm" | "webgpu";
  approxSize: string;
  note: string;
  requiresShaderF16?: boolean;
  dtype?: "q4" | "q8";
  recommended?: boolean;
}

/**
 * Safe CPU/WASM models run via @huggingface/transformers in a background Web Worker
 * (zero WebGPU shader compilation, zero Windows GPU driver freezes).
 * WebGPU models run via @mlc-ai/web-llm in a dedicated WebWorkerMLCEngine.
 */
export const LOCAL_MODEL_PRESETS: LocalModelPreset[] = [
  {
    id: "HuggingFaceTB/SmolLM2-135M-Instruct",
    label: "SmolLM2 135M (Safe CPU • ~105 MB)",
    backend: "wasm",
    dtype: "q4",
    approxSize: "~105 MB",
    note: "Recommended: runs on CPU in background worker — won't freeze your PC",
    recommended: true,
  },
  {
    id: "HuggingFaceTB/SmolLM2-360M-Instruct",
    label: "SmolLM2 360M (Safe CPU • ~260 MB)",
    backend: "wasm",
    dtype: "q4",
    approxSize: "~260 MB",
    note: "Better quality on CPU worker without GPU shader compilation",
  },
  {
    id: "SmolLM2-360M-Instruct-q4f32_1-MLC",
    label: "SmolLM2 360M (WebGPU Safe f32 • ~580 MB)",
    backend: "webgpu",
    approxSize: "~580 MB",
    note: "Background WebGPU worker (no f16 required)",
  },
  {
    id: "Llama-3.2-1B-Instruct-q4f32_1-MLC",
    label: "Llama 3.2 1B (WebGPU • ~1.1 GB)",
    backend: "webgpu",
    approxSize: "~1.1 GB",
    note: "Stronger Q&A • requires dedicated GPU or 4+ GB VRAM",
  },
  {
    id: "gemma3-1b-it-q4f16_1-MLC",
    label: "Gemma 3 1B (WebGPU f16 • ~710 MB)",
    backend: "webgpu",
    requiresShaderF16: true,
    approxSize: "~710 MB",
    note: "Fast GPU inference • requires shader-f16 support",
  },
  {
    id: "Llama-3.2-3B-Instruct-q4f16_1-MLC",
    label: "Llama 3.2 3B (WebGPU Heavy • ~2.3 GB)",
    backend: "webgpu",
    requiresShaderF16: true,
    approxSize: "~2.3 GB",
    note: "Desktop GPU with 4+ GB VRAM recommended",
  },
];

export interface WebGpuSupportInfo {
  supported: boolean;
  hasShaderF16: boolean;
  reason?: string;
}

export async function checkWebGpuSupport(): Promise<WebGpuSupportInfo> {
  if (typeof navigator === "undefined" || !("gpu" in navigator)) {
    return {
      supported: false,
      hasShaderF16: false,
      reason: "WebGPU is unavailable. Safe CPU/WASM AI and Instant Search still work.",
    };
  }
  try {
    const gpu = (
      navigator as Navigator & {
        gpu: { requestAdapter(): Promise<{ features?: Set<string> } | null> };
      }
    ).gpu;
    const adapter = await gpu.requestAdapter();
    if (!adapter) {
      return {
        supported: false,
        hasShaderF16: false,
        reason: "No WebGPU adapter detected. Safe CPU/WASM AI and Instant Search still work.",
      };
    }
    const hasShaderF16 = Boolean(adapter.features?.has("shader-f16"));
    return { supported: true, hasShaderF16 };
  } catch (err) {
    return {
      supported: false,
      hasShaderF16: false,
      reason: err instanceof Error ? err.message : "WebGPU initialization failed.",
    };
  }
}

export function buildGroundedPrompt(
  bookTitle: string,
  bookAuthor: string,
  hits: SearchHit[]
): string {
  const contextBlocks = hits
    .map((hit, i) => {
      const location = hit.chunk.sectionTitle
        ? `${hit.chunk.chapterTitle} — ${hit.chunk.sectionTitle}`
        : hit.chunk.chapterTitle;
      return `[Source ${i + 1} | ${location} | Chunk ${hit.chunk.chunkIndex}]\n${hit.chunk.text}`;
    })
    .join("\n\n---\n\n");

  return [
    `You are a private reading assistant for the book "${bookTitle}" by ${bookAuthor}.`,
    `Strict rules:`,
    `1. Answer ONLY using the provided book excerpts below. Do not use outside knowledge or invent facts.`,
    `2. Cite supporting sources inline like [Source 1] or [Source 2].`,
    `3. If the excerpts do not contain enough information to answer, explicitly say: "The retrieved passages from the book do not mention that."`,
    `4. Keep answers clear, concise, and faithful to the text.`,
    ``,
    `BOOK EXCERPTS:`,
    contextBlocks || "(No matching passages found.)",
  ].join("\n");
}

export class LocalAiEngine {
  private webLlmEngine: WebWorkerMLCEngine | null = null;
  private webLlmWorker: Worker | null = null;
  private wasmWorker: Worker | null = null;
  private activePreset: LocalModelPreset | null = null;
  private loading = false;

  get isReady(): boolean {
    return this.activePreset !== null && (this.webLlmEngine !== null || this.wasmWorker !== null);
  }

  get isLoading(): boolean {
    return this.loading;
  }

  get currentModelId(): string | null {
    return this.activePreset?.id ?? null;
  }

  get currentBackend(): "wasm" | "webgpu" | null {
    return this.activePreset?.backend ?? null;
  }

  async loadModel(
    modelId: string,
    onProgress: (text: string, progress?: number) => void
  ): Promise<void> {
    if (this.loading) {
      throw new Error("A model is already loading. Click Cancel to stop it.");
    }

    const preset = LOCAL_MODEL_PRESETS.find((m) => m.id === modelId);
    if (!preset) {
      throw new Error(`Unknown model preset: ${modelId}`);
    }

    if (this.activePreset?.id === preset.id && this.isReady) {
      return;
    }

    this.loading = true;
    try {
      await this.unload();

      if (preset.backend === "wasm") {
        await this.loadWasmWorker(preset, onProgress);
      } else {
        await this.loadWebGpuWorker(preset, onProgress);
      }

      this.activePreset = preset;
    } catch (err) {
      await this.unload();
      throw err;
    } finally {
      this.loading = false;
    }
  }

  private async loadWasmWorker(
    preset: LocalModelPreset,
    onProgress: (text: string, progress?: number) => void
  ): Promise<void> {
    const worker = new Worker(
      new URL("../workers/wasm-llm.worker.ts", import.meta.url),
      { type: "module" }
    );
    this.wasmWorker = worker;

    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        worker.removeEventListener("message", onMsg);
        worker.removeEventListener("error", onErr);
      };

      const onMsg = (ev: MessageEvent) => {
        const msg = ev.data as
          | { type: "progress"; text: string; progress?: number }
          | { type: "loaded" }
          | { type: "error"; error: string };

        if (msg.type === "progress") {
          onProgress(msg.text, msg.progress);
        } else if (msg.type === "loaded") {
          cleanup();
          resolve();
        } else if (msg.type === "error") {
          cleanup();
          reject(new Error(msg.error));
        }
      };

      const onErr = (ev: ErrorEvent) => {
        cleanup();
        reject(new Error(ev.message || "CPU worker crashed while loading model."));
      };

      worker.addEventListener("message", onMsg);
      worker.addEventListener("error", onErr);
      worker.postMessage({
        type: "load",
        modelId: preset.id,
        dtype: preset.dtype ?? "q4",
      });
    });
  }

  private async loadWebGpuWorker(
    preset: LocalModelPreset,
    onProgress: (text: string, progress?: number) => void
  ): Promise<void> {
    const worker = new Worker(
      new URL("../workers/webllm.worker.ts", import.meta.url),
      { type: "module" }
    );
    this.webLlmWorker = worker;

    const { CreateWebWorkerMLCEngine } = await import("@mlc-ai/web-llm");
    this.webLlmEngine = await CreateWebWorkerMLCEngine(
      worker,
      preset.id,
      {
        initProgressCallback: (report) => {
          onProgress(report.text, report.progress);
        },
      },
      // Halve KV-cache memory pressure vs 4096 default to reduce GPU memory spikes
      { context_window_size: 2048 }
    );
  }

  async streamAnswer(
    bookTitle: string,
    bookAuthor: string,
    question: string,
    hits: SearchHit[],
    history: ChatMessage[],
    onToken: (partialText: string) => void
  ): Promise<string> {
    if (!this.isReady || !this.activePreset) {
      throw new Error("Local AI model is not loaded yet.");
    }

    const systemPrompt = buildGroundedPrompt(bookTitle, bookAuthor, hits);
    const recentHistory = history.slice(-4).map((m) => ({
      role: m.role,
      content: m.content,
    }));
    const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
      { role: "system", content: systemPrompt },
      ...recentHistory,
      { role: "user", content: question },
    ];

    if (this.activePreset.backend === "wasm" && this.wasmWorker) {
      const worker = this.wasmWorker;
      const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      return new Promise<string>((resolve, reject) => {
        const cleanup = () => {
          worker.removeEventListener("message", onMsg);
          worker.removeEventListener("error", onErr);
        };

        const onMsg = (ev: MessageEvent) => {
          const msg = ev.data as
            | { type: "token"; requestId: string; text: string }
            | { type: "done"; requestId: string; text: string }
            | { type: "gen-error"; requestId: string; error: string };

          if (msg.requestId !== requestId) return;

          if (msg.type === "token") {
            onToken(msg.text);
          } else if (msg.type === "done") {
            cleanup();
            resolve(msg.text);
          } else if (msg.type === "gen-error") {
            cleanup();
            reject(new Error(msg.error));
          }
        };

        const onErr = (ev: ErrorEvent) => {
          cleanup();
          reject(new Error(ev.message || "CPU generation worker failed."));
        };

        worker.addEventListener("message", onMsg);
        worker.addEventListener("error", onErr);
        worker.postMessage({
          type: "generate",
          requestId,
          messages,
          maxNewTokens: 280,
        });
      });
    }

    if (this.webLlmEngine) {
      const chunks = await this.webLlmEngine.chat.completions.create({
        messages,
        temperature: 0.2,
        max_tokens: 450,
        stream: true,
      });

      let fullText = "";
      for await (const chunk of chunks) {
        const delta = chunk.choices[0]?.delta?.content ?? "";
        if (delta) {
          fullText += delta;
          onToken(fullText);
        }
      }
      return fullText.trim();
    }

    throw new Error("No active AI worker available.");
  }

  /**
   * Immediately terminates any running/loading AI worker to free RAM/VRAM.
   */
  async unload(): Promise<void> {
    this.loading = false;
    this.activePreset = null;

    if (this.webLlmEngine) {
      try {
        await this.webLlmEngine.unload();
      } catch {
        // Ignore errors when forcefully tearing down worker
      }
      this.webLlmEngine = null;
    }

    if (this.webLlmWorker) {
      this.webLlmWorker.terminate();
      this.webLlmWorker = null;
    }

    if (this.wasmWorker) {
      this.wasmWorker.terminate();
      this.wasmWorker = null;
    }
  }
}

export interface RemoteModelPreset {
  id: string;
  label: string;
}

export const REMOTE_EDGE_MODELS: RemoteModelPreset[] = [
  {
    id: "@cf/meta/llama-3.2-3b-instruct",
    label: "Llama 3.2 3B (Remote • 0% PC Load)",
  },
  {
    id: "@cf/meta/llama-3.1-8b-instruct-fast",
    label: "Llama 3.1 8B Fast (Remote • 0% PC Load)",
  },
  {
    id: "@cf/meta/llama-3.2-1b-instruct",
    label: "Llama 3.2 1B (Remote • 0% PC Load)",
  },
];

/**
 * Calls the user's private Cloudflare Workers AI endpoint (`POST /chat`)
 * so 0% of the LLM computation runs on the visitor's PC.
 */
export async function askRemoteEdgeAi(params: {
  edgeUrl: string;
  token: string;
  model?: string;
  bookTitle: string;
  bookAuthor: string;
  question: string;
  hits: SearchHit[];
  history: ChatMessage[];
}): Promise<{ answer: string; model: string }> {
  const endpoint = `${params.edgeUrl.replace(/\/$/, "")}/chat`;
  const excerpts = params.hits.map((hit) => ({
    location: hit.chunk.sectionTitle
      ? `${hit.chunk.chapterTitle} — ${hit.chunk.sectionTitle} (Chunk ${hit.chunk.chunkIndex})`
      : `${hit.chunk.chapterTitle} (Chunk ${hit.chunk.chunkIndex})`,
    text: hit.chunk.text,
  }));

  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      token: params.token,
      model: params.model,
      bookTitle: params.bookTitle,
      bookAuthor: params.bookAuthor,
      question: params.question,
      excerpts,
      history: params.history.slice(-4).map((m) => ({
        role: m.role,
        content: m.content,
      })),
    }),
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(
      (errBody as { error?: string }).error ||
        `Cloudflare Worker request failed (${res.status}).`
    );
  }

  return (await res.json()) as { answer: string; model: string };
}
