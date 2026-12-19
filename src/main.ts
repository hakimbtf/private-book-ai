import {
  askRemoteEdgeAi,
  checkWebGpuSupport,
  LOCAL_MODEL_PRESETS,
  LocalAiEngine,
  REMOTE_EDGE_MODELS,
  type LocalModelPreset,
} from "./lib/ai-engine.ts";
import { base64ToBytes, decryptBookVault } from "./lib/crypto.ts";
import {
  getDocument,
  GlobalWorkerOptions,
  type PDFDocumentProxy,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import pdfWorkerUrl from "pdfjs-dist/legacy/build/pdf.worker.mjs?url";

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
import {
  buildExtractiveAnswer,
  hitsToCitations,
  LocalBookIndex,
} from "./lib/rag.ts";
import type {
  BookChunk,
  BookPayload,
  ChatMessage,
  EncryptedVaultFile,
  VaultManifest,
} from "./types.ts";

interface AppState {
  isEmbed: boolean;
  manifest: VaultManifest | null;
  vaultError: string | null;
  unlocking: boolean;
  book: BookPayload | null;
  index: LocalBookIndex | null;
  webGpuSupported: boolean;
  hasShaderF16: boolean;
  webGpuReason?: string;
  selectedModelId: string;
  modelProgressText: string | null;
  modelProgressPct: number | null;
  semanticStatusText: string | null;
  messages: ChatMessage[];
  generating: boolean;
  activeChunkIds: string[];
  focusedChapterFilter: number | "all";
  showSourcesMobile: boolean;
  edgeAuthUrl: string | null;
  readerToken: string | null;
  edgeAiAvailable: boolean;
  edgeAiModel: string | null;
  showLocalModels: boolean;
  pdfUrl: string | null;
  showPdfViewer: boolean;
  pdfPageNumber: number;
  pdfDocument: PDFDocumentProxy | null;
  pdfPageCount: number;
}

const aiEngine = new LocalAiEngine();

const queryParams = new URLSearchParams(window.location.search);

const state: AppState = {
  isEmbed: queryParams.get("embed") === "1",
  manifest: null,
  vaultError: null,
  unlocking: false,
  book: null,
  index: null,
  webGpuSupported: false,
  hasShaderF16: false,
  selectedModelId: LOCAL_MODEL_PRESETS[0].id,
  modelProgressText: null,
  modelProgressPct: null,
  semanticStatusText: null,
  messages: [],
  generating: false,
  activeChunkIds: [],
  focusedChapterFilter: "all",
  showSourcesMobile: false,
  edgeAuthUrl:
    queryParams.get("worker") ||
    (import.meta.env.VITE_EDGE_AUTH_URL as string | undefined) ||
    null,
  readerToken: null,
  edgeAiAvailable: false,
  edgeAiModel: null,
  showLocalModels: false,
  pdfUrl: null,
  showPdfViewer: false,
  pdfPageNumber: 1,
  pdfDocument: null,
  pdfPageCount: 0,
};

function getAvailablePresets(): LocalModelPreset[] {
  return LOCAL_MODEL_PRESETS.filter((preset) => {
    if (preset.backend === "wasm") return true;
    if (!state.webGpuSupported) return false;
    if (preset.requiresShaderF16 && !state.hasShaderF16) return false;
    return true;
  });
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getFragmentAccessKey(): string | null {
  const hash = window.location.hash.replace(/^#/, "");
  if (!hash) return null;
  const params = new URLSearchParams(hash);
  return params.get("access") || params.get("key");
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    throw new Error(`Request failed (${res.status}) for ${url}`);
  }
  return (await res.json()) as T;
}

async function unlockWithPassphrase(passphrase: string): Promise<void> {
  if (!passphrase.trim()) {
    state.vaultError = "Please enter your access code.";
    render();
    return;
  }

  state.unlocking = true;
  state.vaultError = null;
  render();

  try {
    let encryptedVault: EncryptedVaultFile;
    let decryptionPassphrase = passphrase.trim();

    if (state.edgeAuthUrl) {
      // Cloudflare Worker gate: verifies per-user token & returns vault + key + AI availability
      const authRes = await fetchJson<{
        vault: EncryptedVaultFile;
        decryptionKey?: string;
        aiAvailable?: boolean;
        model?: string;
      }>(`${state.edgeAuthUrl.replace(/\/$/, "")}/unlock`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: decryptionPassphrase }),
      });
      encryptedVault = authRes.vault;
      state.readerToken = decryptionPassphrase;
      state.edgeAiAvailable = Boolean(authRes.aiAvailable);
      state.edgeAiModel = authRes.model ?? null;
      if (authRes.decryptionKey) {
        decryptionPassphrase = authRes.decryptionKey;
      }
    } else {
      encryptedVault = await fetchJson<EncryptedVaultFile>("./vault/book.enc.json");
      state.readerToken = null;
      state.edgeAiAvailable = false;
      state.edgeAiModel = null;
    }

    const payload = await decryptBookVault(encryptedVault, decryptionPassphrase);
    state.book = payload;
    state.index = new LocalBookIndex(payload.chunks);
    if (payload.pdfBase64) {
      if (state.pdfUrl) URL.revokeObjectURL(state.pdfUrl);
      const pdfBytes = base64ToBytes(payload.pdfBase64);
      const pdfCopy = new Uint8Array(pdfBytes.byteLength);
      pdfCopy.set(pdfBytes);
      const pdfBlob = new Blob([pdfCopy], { type: "application/pdf" });
      state.pdfUrl = URL.createObjectURL(pdfBlob);
      try {
        state.pdfDocument = await getDocument({
          data: pdfCopy,
          useSystemFonts: true,
        }).promise;
        state.pdfPageCount = state.pdfDocument.numPages;
      } catch {
        state.pdfDocument = null;
        state.pdfPageCount = 0;
      }
    }
    state.messages = [];
    state.activeChunkIds = [];
    state.focusedChapterFilter = "all";
    state.showPdfViewer = Boolean(state.pdfUrl);
    state.pdfPageNumber = 1;

    // Scrub #access=... from URL bar after unlocking so it isn't left in browser history
    if (window.location.hash.includes("access=") || window.location.hash.includes("key=")) {
      history.replaceState(null, "", window.location.pathname + window.location.search);
    }
  } catch (err) {
    state.vaultError =
      err instanceof Error ? err.message : "Could not unlock encrypted book vault.";
  } finally {
    state.unlocking = false;
    render();
  }
}

function lockVault(): void {
  if (state.pdfUrl) {
    URL.revokeObjectURL(state.pdfUrl);
  }
  state.book = null;
  state.index = null;
  state.messages = [];
  state.activeChunkIds = [];
  state.vaultError = null;
  state.readerToken = null;
  state.edgeAiAvailable = false;
  state.edgeAiModel = null;
  state.pdfUrl = null;
  state.showPdfViewer = false;
  state.pdfPageNumber = 1;
  state.pdfDocument = null;
  state.pdfPageCount = 0;
  void aiEngine.unload();
  render();
}

async function handleLoadLocalModel(): Promise<void> {
  if (aiEngine.isLoading) return;
  state.modelProgressText = "Starting background AI worker...";
  state.modelProgressPct = 0;
  render();

  try {
    await aiEngine.loadModel(state.selectedModelId, (text, pct) => {
      state.modelProgressText = text;
      state.modelProgressPct = typeof pct === "number" ? Math.round(pct * 100) : null;
      renderProgressOnly();
    });
    state.modelProgressText = null;
    state.modelProgressPct = null;
  } catch (err) {
    state.modelProgressText = `Model load stopped: ${
      err instanceof Error ? err.message : "Unknown error"
    }`;
    state.modelProgressPct = null;
  }
  render();
}

async function handleUnloadAi(): Promise<void> {
  await aiEngine.unload();
  state.modelProgressText = null;
  state.modelProgressPct = null;
  render();
}

async function handleEnableNeuralSearch(): Promise<void> {
  if (!state.index || state.index.hasSemanticIndex) return;
  state.semanticStatusText = "Loading local embedding model...";
  render();
  try {
    await state.index.buildSemanticIndex((status) => {
      state.semanticStatusText = status;
      renderProgressOnly();
    });
    state.semanticStatusText = null;
  } catch (err) {
    state.semanticStatusText = `Neural index error: ${
      err instanceof Error ? err.message : "Failed"
    }`;
  }
  render();
}

async function handleAskQuestion(rawQuestion: string): Promise<void> {
  const question = rawQuestion.trim();
  if (!question || !state.book || !state.index || state.generating) return;

  const userMsg: ChatMessage = {
    id: `u-${Date.now()}`,
    role: "user",
    content: question,
    timestamp: Date.now(),
  };

  const useEdgeAi = Boolean(state.edgeAuthUrl && state.readerToken && state.edgeAiAvailable);
  const assistantId = `a-${Date.now() + 1}`;
  const assistantMsg: ChatMessage = {
    id: assistantId,
    role: "assistant",
    content: aiEngine.isReady
      ? "Searching book & thinking locally..."
      : useEdgeAi
      ? "Searching book & querying your Cloudflare Edge AI..."
      : "Searching book...",
    engineUsed: aiEngine.isReady
      ? (aiEngine.currentBackend ?? "wasm")
      : useEdgeAi
      ? "edge-ai"
      : "extractive",
    timestamp: Date.now(),
  };

  state.messages.push(userMsg, assistantMsg);
  state.generating = true;
  render();
  scrollMessagesToBottom();

  try {
    const hits = await state.index.search(question, 4);
    const citations = hitsToCitations(hits);
    assistantMsg.citations = citations;
    state.activeChunkIds = hits.map((h) => h.chunk.id);

    if (aiEngine.isReady) {
      const answer = await aiEngine.streamAnswer(
        state.book.title,
        state.book.author,
        question,
        hits,
        state.messages.slice(0, -2),
        (partial) => {
          assistantMsg.content = partial;
          updateMessageBodyDom(assistantId, partial);
        }
      );
      assistantMsg.content = answer || buildExtractiveAnswer(question, hits);
    } else if (useEdgeAi && state.edgeAuthUrl && state.readerToken) {
      const res = await askRemoteEdgeAi({
        edgeUrl: state.edgeAuthUrl,
        token: state.readerToken,
        model: state.edgeAiModel ?? undefined,
        bookTitle: state.book.title,
        bookAuthor: state.book.author,
        question,
        hits,
        history: state.messages.slice(0, -2),
      });
      assistantMsg.content = res.answer || buildExtractiveAnswer(question, hits);
    } else {
      assistantMsg.content = buildExtractiveAnswer(question, hits);
    }
  } catch (err) {
    assistantMsg.content = `Inference error: ${
      err instanceof Error ? err.message : "Unexpected error"
    }`;
  } finally {
    state.generating = false;
    render();
    scrollMessagesToBottom();
  }
}

function updateMessageBodyDom(messageId: string, text: string): void {
  const el = document.querySelector(`[data-msg-body="${messageId}"]`);
  if (el) {
    el.textContent = text;
    scrollMessagesToBottom();
  }
}

function renderProgressOnly(): void {
  const strip = document.getElementById("progress-strip-text");
  const fill = document.getElementById("progress-strip-fill");
  if (strip) {
    strip.textContent = state.modelProgressText || state.semanticStatusText || "";
  }
  if (fill && state.modelProgressPct !== null) {
    fill.style.width = `${state.modelProgressPct}%`;
  }
}

function scrollMessagesToBottom(): void {
  const container = document.getElementById("messages-container");
  if (container) {
    container.scrollTop = container.scrollHeight;
  }
}

function renderLockScreen(root: HTMLElement): void {
  const m = state.manifest;
  const title = m?.title ?? "Protected Book Vault";
  const author = m?.author ?? "Private Edition";
  const desc =
    m?.description ??
    "Enter your reader access code to decrypt this book locally in your browser.";

  root.innerHTML = `
    <main class="vault-shell">
      <section class="vault-card" aria-label="Encrypted Book Access">
        <div class="badge-row">
          <span class="pill pill--accent">AES-256-GCM Encrypted</span>
          <span class="pill">Zero Server</span>
          <span class="pill">Authorized Readers Only</span>
        </div>

        <h1 class="book-title">${escapeHtml(title)}</h1>
        <p class="book-author">by ${escapeHtml(author)}${
          m ? ` • ${m.chapterCount} chapters • ${m.chunkCount} passages` : ""
        }</p>
        <p class="book-desc">${escapeHtml(desc)}</p>

        <form id="unlock-form">
          <label class="field-label" for="passphrase-input">
            ${state.edgeAuthUrl ? "Reader Access Token" : "Reader Access Code"}
          </label>
          <input
            id="passphrase-input"
            class="input"
            type="password"
            autocomplete="current-password"
            placeholder="Enter access code..."
            required
          />
          ${
            m?.passphraseHint
              ? `<p class="hint-text">${escapeHtml(m.passphraseHint)}</p>`
              : ""
          }
          <div style="margin-top: 14px; display: flex; gap: 8px;">
            <button class="btn btn-primary" style="flex:1" type="submit" ${
              state.unlocking ? "disabled" : ""
            }>
              ${state.unlocking ? "Decrypting in browser..." : "Unlock & Read"}
            </button>
          </div>
        </form>

        ${
          state.vaultError
            ? `<div class="error-banner" role="alert">${escapeHtml(state.vaultError)}</div>`
            : ""
        }

        <div class="privacy-footnote">
          <strong>How your privacy & copyright are protected:</strong><br />
          The book sits encrypted at rest. Cloudflare Edge AI receives only the authorized reader’s question and a few relevant passages to generate an answer; it is never sent to OpenAI, Google, or Anthropic.
          The passphrase decrypts the book locally in your browser.
        </div>
      </section>
    </main>
  `;

  const form = document.getElementById("unlock-form") as HTMLFormElement | null;
  form?.addEventListener("submit", (e) => {
    e.preventDefault();
    const input = document.getElementById("passphrase-input") as HTMLInputElement | null;
    void unlockWithPassphrase(input?.value ?? "");
  });
}

function getFilteredChunks(book: BookPayload): BookChunk[] {
  if (state.activeChunkIds.length > 0 && state.focusedChapterFilter === "all") {
    const activeSet = new Set(state.activeChunkIds);
    const active = book.chunks.filter((c) => activeSet.has(c.id));
    const rest = book.chunks.filter((c) => !activeSet.has(c.id));
    return [...active, ...rest];
  }
  if (state.focusedChapterFilter !== "all") {
    return book.chunks.filter((c) => c.chapterIndex === state.focusedChapterFilter);
  }
  return book.chunks;
}

function renderWorkspace(root: HTMLElement): void {
  const book = state.book!;
  const chapters = Array.from(
    new Map(book.chunks.map((c) => [c.chapterIndex, c.chapterTitle])).entries()
  );
  const visibleChunks = getFilteredChunks(book);
  const activeSet = new Set(state.activeChunkIds);
  const statusBanner = state.modelProgressText || state.semanticStatusText;

  const starterQuestions = [
    `What is "${book.title}" about?`,
    chapters[0] ? `Summarize ${chapters[0][1]}` : "Summarize the opening chapter",
    "What key rules, concepts, or themes are described?",
  ];

  const availablePresets = getAvailablePresets();
  const useEdgeAi = Boolean(state.edgeAuthUrl && state.readerToken && state.edgeAiAvailable);
  const activeBackendLabel =
    aiEngine.currentBackend === "webgpu"
      ? "WebGPU AI Active"
      : aiEngine.currentBackend === "wasm"
      ? "CPU AI Active"
      : useEdgeAi
      ? "Cloudflare Edge AI (0% PC Load)"
      : "Local Instant Search";

  root.innerHTML = `
    <div class="workspace ${state.isEmbed ? "workspace--embed" : ""} ${state.showPdfViewer ? "show-pdf" : ""} ${
    state.showSourcesMobile ? "show-sources" : ""
  }">
      <header class="topbar">
        <div class="topbar-brand">
          <span class="pill ${aiEngine.isReady || useEdgeAi ? "pill--ok" : "pill--accent"}">
            ${activeBackendLabel}
          </span>
          <span class="topbar-title">${escapeHtml(book.title)}</span>
        </div>

        <div class="topbar-controls">
          ${
            useEdgeAi && !state.showLocalModels
              ? `
            <select id="remote-model-select" class="select" aria-label="Choose remote Cloudflare AI model">
              ${REMOTE_EDGE_MODELS.map(
                (m) => `
                <option value="${escapeHtml(m.id)}" ${
                  m.id === (state.edgeAiModel || REMOTE_EDGE_MODELS[0].id) ? "selected" : ""
                }>
                  ${escapeHtml(m.label)}
                </option>`
              ).join("")}
            </select>
            <button id="toggle-local-ai-btn" class="btn btn-secondary btn-sm" title="Switch to optional in-browser models">
              Offline Models
            </button>
          `
              : `
            <select id="model-select" class="select" aria-label="Choose local AI model">
              ${availablePresets
                .map(
                  (m) => `
                <option value="${escapeHtml(m.id)}" ${
                    m.id === state.selectedModelId ? "selected" : ""
                  }>
                  ${escapeHtml(m.label)}
                </option>`
                )
                .join("")}
            </select>
            <button id="load-model-btn" class="btn btn-primary btn-sm" ${
              aiEngine.isLoading ? "disabled" : ""
            }>
              ${
                aiEngine.isLoading
                  ? "Loading..."
                  : aiEngine.currentModelId === state.selectedModelId
                  ? "Model Ready"
                  : "Load Local AI"
              }
            </button>
            ${
              aiEngine.isLoading || aiEngine.isReady
                ? `<button id="unload-model-btn" class="btn btn-secondary btn-sm">${
                    aiEngine.isLoading ? "Cancel" : "Unload AI"
                  }</button>`
                : ""
            }
            ${
              useEdgeAi
                ? `<button id="toggle-local-ai-btn" class="btn btn-secondary btn-sm">Back to Remote AI</button>`
                : ""
            }
          `
          }

          <button id="neural-search-btn" class="btn btn-secondary btn-sm" ${
            state.index?.hasSemanticIndex ? "disabled" : ""
          }>
            ${state.index?.hasSemanticIndex ? "Neural Search Ready" : "+ Neural Search"}
          </button>

          <button id="lock-btn" class="btn btn-secondary btn-sm" title="Wipe book from memory">
            Lock
          </button>
        </div>
      </header>

      ${
        statusBanner
          ? `
        <div class="progress-strip">
          <span id="progress-strip-text">${escapeHtml(statusBanner)}</span>
          ${
            state.modelProgressPct !== null
              ? `<div class="progress-bar-track"><div id="progress-strip-fill" class="progress-bar-fill" style="width:${state.modelProgressPct}%"></div></div>`
              : ""
          }
        </div>
      `
          : ""
      }

      <div class="main-grid">
        <section class="chat-pane" aria-label="Private Book Q&A">
          <div id="messages-container" class="messages">
            ${
              state.messages.length === 0
                ? `
              <div class="empty-state">
                <h2>Ask anything about <em>${escapeHtml(book.title)}</em></h2>
                <p>
                  Answers are grounded in the decrypted book. The matching passages and your question are sent only to the configured Cloudflare Edge AI; they are not sent to OpenAI, Google, or Anthropic.
                </p>
                <div class="starter-grid">
                  ${starterQuestions
                    .map(
                      (q) =>
                        `<button class="starter-chip" data-starter="${escapeHtml(q)}">${escapeHtml(
                          q
                        )}</button>`
                    )
                    .join("")}
                </div>
              </div>
            `
                : state.messages
                    .map(
                      (msg) => `
                <article class="msg msg--${msg.role}">
                  <div class="msg-meta">
                    <span>${msg.role === "user" ? "You" : "Book AI"}</span>
                    ${
                      msg.engineUsed
                        ? `<span>${
                          msg.engineUsed === "edge-ai"
                            ? "Cloudflare Edge AI"
                            : msg.engineUsed === "webgpu"
                            ? "WebGPU Local LLM"
                            : msg.engineUsed === "wasm"
                            ? "CPU Local LLM"
                            : "Instant Extractive"
                          }</span>`
                        : ""
                    }
                  </div>
                  <div data-msg-body="${escapeHtml(msg.id)}">${escapeHtml(msg.content)}</div>
                  ${
                    msg.citations && msg.citations.length > 0
                      ? `
                    <div class="citations-row">
                      ${msg.citations
                        .map(
                          (cit, idx) => `
                        <button class="citation-btn" data-cite-id="${escapeHtml(cit.chunkId)}" data-page="${cit.pageNumber ?? 1}">
                          [Source ${idx + 1}: ${escapeHtml(cit.chapterTitle)}${cit.pageNumber ? ` • Page ${cit.pageNumber}` : ""}]
                        </button>`
                        )
                        .join("")}
                    </div>
                  `
                      : ""
                  }
                </article>
              `
                    )
                    .join("")
            }
          </div>

          <form id="chat-form" class="composer">
            <label class="sr-only" for="question-input">Ask a question about the book</label>
            <input
              id="question-input"
              class="input"
              type="text"
              placeholder="Ask a question grounded in the book..."
              ${state.generating ? "disabled" : ""}
              required
            />
            <button class="btn btn-primary" type="submit" ${state.generating ? "disabled" : ""}>
              ${state.generating ? "Thinking..." : "Ask"}
            </button>
          </form>
        </section>

        <aside class="source-pane" aria-label="Book Passages & Citations">
          ${
            state.showPdfViewer && state.pdfUrl
              ? `
          <div class="source-header">
            <h3>Original PDF</h3>
            <div class="pdf-page-controls">
              <button id="pdf-prev-btn" class="btn btn-secondary btn-sm" type="button">Previous</button>
              <span id="pdf-page-label">Page ${state.pdfPageNumber}${state.pdfPageCount ? ` / ${state.pdfPageCount}` : ""}</span>
              <button id="pdf-next-btn" class="btn btn-secondary btn-sm" type="button">Next</button>
            </div>
          </div>
          <div class="pdf-canvas-wrap">
            <canvas id="pdf-canvas" class="pdf-canvas" aria-label="Original PDF page ${state.pdfPageNumber}"></canvas>
          </div>
          `
              : `
          <div class="source-header">
            <h3>Book Passages</h3>
            <select id="chapter-filter" class="select" style="width:auto; max-width:210px; padding:4px 8px; font-size:12px;">
              <option value="all" ${
                state.focusedChapterFilter === "all" ? "selected" : ""
              }>All Chapters (${book.chunks.length})</option>
              ${chapters
                .map(
                  ([idx, title]) => `
                <option value="${idx}" ${
                    state.focusedChapterFilter === idx ? "selected" : ""
                  }>${escapeHtml(title)}</option>`
                )
                .join("")}
            </select>
          </div>
          <div class="source-list">
            ${visibleChunks
              .map(
                (chunk) => `
              <article id="chunk-${escapeHtml(chunk.id)}" class="passage-card ${
                  activeSet.has(chunk.id) ? "passage-card--active" : ""
                }">
                <div class="passage-head">
                  <span>${escapeHtml(chunk.chapterTitle)}${
                  chunk.sectionTitle ? ` • ${escapeHtml(chunk.sectionTitle)}` : ""
                }</span>
                  <span>#${chunk.chunkIndex}</span>
                </div>
                <p class="passage-body">${escapeHtml(chunk.text)}</p>
              </article>
            `
              )
              .join("")}
          </div>
          `
          }
        </aside>
      </div>
    </div>
  `;

  document.getElementById("lock-btn")?.addEventListener("click", lockVault);
  document.getElementById("pdf-prev-btn")?.addEventListener("click", () => {
    void renderPdfPage(state.pdfPageNumber - 1);
  });
  document.getElementById("pdf-next-btn")?.addEventListener("click", () => {
    void renderPdfPage(state.pdfPageNumber + 1);
  });
  document.querySelector(".source-pane")?.addEventListener("contextmenu", (event) => {
    event.preventDefault();
  });
  document.getElementById("load-model-btn")?.addEventListener("click", () => {
    void handleLoadLocalModel();
  });
  document.getElementById("unload-model-btn")?.addEventListener("click", () => {
    void handleUnloadAi();
  });
  document.getElementById("neural-search-btn")?.addEventListener("click", () => {
    void handleEnableNeuralSearch();
  });

  const remoteModelSelect = document.getElementById("remote-model-select") as HTMLSelectElement | null;
  remoteModelSelect?.addEventListener("change", () => {
    state.edgeAiModel = remoteModelSelect.value;
    render();
  });

  document.getElementById("toggle-local-ai-btn")?.addEventListener("click", () => {
    state.showLocalModels = !state.showLocalModels;
    render();
  });

  const modelSelect = document.getElementById("model-select") as HTMLSelectElement | null;
  modelSelect?.addEventListener("change", () => {
    state.selectedModelId = modelSelect.value;
    render();
  });

  const chapterFilter = document.getElementById("chapter-filter") as HTMLSelectElement | null;
  chapterFilter?.addEventListener("change", () => {
    state.focusedChapterFilter =
      chapterFilter.value === "all" ? "all" : Number(chapterFilter.value);
    render();
  });

  document.querySelectorAll<HTMLButtonElement>("[data-starter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const q = btn.dataset.starter;
      if (q) void handleAskQuestion(q);
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-cite-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const chunkId = btn.dataset.citeId;
      if (!chunkId) return;
      state.activeChunkIds = [chunkId];
      state.focusedChapterFilter = "all";
      state.showPdfViewer = Boolean(state.pdfUrl);
      state.pdfPageNumber = Number(btn.dataset.page || "1");
      render();
    });
  });

  const chatForm = document.getElementById("chat-form") as HTMLFormElement | null;
  chatForm?.addEventListener("submit", (e) => {
    e.preventDefault();
    const input = document.getElementById("question-input") as HTMLInputElement | null;
    if (!input) return;
    const q = input.value;
    input.value = "";
    void handleAskQuestion(q);
  });
}

function render(): void {
  const root = document.getElementById("app");
  if (!root) return;
  if (!state.book) {
    renderLockScreen(root);
  } else {
    renderWorkspace(root);
    if (state.pdfDocument && state.showPdfViewer) {
      void renderPdfPage(state.pdfPageNumber);
    }
  }
}

async function renderPdfPage(pageNumber: number): Promise<void> {
  if (!state.pdfDocument) return;
  const canvas = document.getElementById("pdf-canvas") as HTMLCanvasElement | null;
  if (!canvas) return;
  const safePage = Math.max(1, Math.min(state.pdfPageCount, pageNumber));
  state.pdfPageNumber = safePage;
  try {
    const page = await state.pdfDocument.getPage(safePage);
    const wrap = canvas.parentElement;
    const availableWidth = wrap?.clientWidth ?? 600;
    const availableHeight = wrap?.clientHeight ?? 700;
    const natural = page.getViewport({ scale: 1 });
    const scale = Math.min(
      1.5,
      (availableWidth - 24) / natural.width,
      (availableHeight - 24) / natural.height
    );
    const viewport = page.getViewport({ scale: Math.max(0.25, scale) });
    const context = canvas.getContext("2d");
    if (!context) return;
    const outputScale = Math.max(1.5, Math.min(3, window.devicePixelRatio || 1));
    canvas.width = Math.floor(viewport.width * outputScale);
    canvas.height = Math.floor(viewport.height * outputScale);
    canvas.style.width = `${Math.floor(viewport.width)}px`;
    canvas.style.height = `${Math.floor(viewport.height)}px`;
    context.setTransform(outputScale, 0, 0, outputScale, 0, 0);
    await page.render({ canvasContext: context, viewport }).promise;
    const label = document.getElementById("pdf-page-label");
    if (label) label.textContent = `Page ${safePage} / ${state.pdfPageCount}`;
  } catch {
    return;
  }
}

async function bootstrap(): Promise<void> {
  const [gpuInfo, manifest] = await Promise.all([
    checkWebGpuSupport(),
    fetchJson<VaultManifest>("./vault/manifest.json").catch(() => null),
  ]);

  state.webGpuSupported = gpuInfo.supported;
  state.hasShaderF16 = gpuInfo.hasShaderF16;
  state.webGpuReason = gpuInfo.reason;
  state.manifest = manifest;

  const fragmentKey = getFragmentAccessKey();
  if (fragmentKey) {
    await unlockWithPassphrase(fragmentKey);
    return;
  }

  render();
}

void bootstrap();
