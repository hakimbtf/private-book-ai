import "./upload.css";
import { getDocument, GlobalWorkerOptions } from "pdfjs-dist/legacy/build/pdf.mjs";
import pdfWorkerUrl from "pdfjs-dist/legacy/build/pdf.worker.mjs?url";
import {
  decryptJson,
  decryptRawBytes,
  derivePdfKey,
  encryptJson,
  encryptRawBytes,
  fromBase64,
  isEncryptedPayload,
  randomBytes,
  toBase64,
} from "./lib/pdf-crypto";

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface ChatSummary {
  id: string;
  title: string;
  page_count: number;
  created_at: string;
  updated_at: string;
  encryption_version: number;
}

interface Source {
  chunkId: string;
  page: number;
  text: string;
  score: number;
}

interface StoredMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  citations: Source[];
  timestamp: string;
}

const app = document.getElementById("app") as HTMLElement;
const uploadWorkerUrl =
  new URLSearchParams(window.location.search).get("worker") ||
  (import.meta.env.VITE_EDGE_AUTH_URL as string | undefined) ||
  "https://private-book-edge-auth.hakimbtf.workers.dev";

let accountToken = localStorage.getItem("private-pdf-account-token") || "";
let accountUsername = localStorage.getItem("private-pdf-account-name") || "";
let accountPassword = "";
let chatId = "";
let pdfUrl = "";
let fileName = "";
const pdfUrlCache = new Map<string, string>();
let currentPdfDocument: any = null;
let pdfPageNumber = 1;
let currentChunks: Array<{ id: string; page: number; text: string }> = [];
let currentMessages: StoredMessage[] = [];
const encryptionKeys = new Map<string, CryptoKey>();

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function getAccountPassword(): Promise<string> {
  if (accountPassword) return accountPassword;
  const entered = window.prompt("Enter your account password to unlock this chat on this device.");
  if (!entered) throw new Error("Your account password is needed to unlock this chat.");
  accountPassword = entered;
  return accountPassword;
}

async function getLegacyPassphrase(): Promise<string> {
  const entered = window.prompt("This chat still uses its old separate passphrase. Enter it once to move the chat to your account password.");
  if (!entered) throw new Error("The old PDF passphrase is needed to migrate this chat.");
  return entered;
}

function makeRelevantExcerpts(query: string, chunks: Array<{ id: string; page: number; text: string }>): Source[] {
  const terms = Array.from(new Set(query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) || []));
  const scored = chunks.map((chunk) => {
    const text = chunk.text.toLowerCase();
    const score = terms.reduce((sum, term) => sum + (text.includes(term) ? 1 : 0), 0);
    return { chunkId: chunk.id, page: chunk.page, text: chunk.text, score };
  }).filter((chunk) => chunk.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
  return scored.length ? scored : chunks.slice(0, 5).map((chunk) => ({
    chunkId: chunk.id,
    page: chunk.page,
    text: chunk.text,
    score: 0,
  }));
}

async function post(path: string, body: object): Promise<{ ok: boolean; data: any }> {
  const response = await fetch(`${uploadWorkerUrl.replace(/\/$/, "")}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, data };
}

function renderAuth(mode: "login" | "register" = "login", status = "") {
  app.innerHTML = `
    <main class="shell auth-shell">
      <section class="auth-card">
        <div class="brand auth-brand">
          <span class="pill">Cloudflare</span>
          <strong>Private PDF Chat</strong>
        </div>
        <div class="auth-tabs">
          <button class="auth-tab ${mode === "login" ? "active" : ""}" data-mode="login">Log in</button>
          <button class="auth-tab ${mode === "register" ? "active" : ""}" data-mode="register">Create account</button>
        </div>
        <form id="auth-form" class="auth-form">
          <label for="username">Username</label>
          <input id="username" autocomplete="username" minlength="3" maxlength="32" required />
          <label for="password">Password</label>
          <input id="password" type="password" autocomplete="${mode === "login" ? "current-password" : "new-password"}" minlength="8" maxlength="128" required />
          <button class="btn btn-primary" type="submit">${mode === "login" ? "Log in" : "Create account"}</button>
        </form>
        <div id="auth-status" class="status ${status.startsWith("Error") ? "error" : ""}">${escapeHtml(status)}</div>
      </section>
    </main>
  `;

  document.querySelectorAll<HTMLButtonElement>("[data-mode]").forEach((button) => {
    button.addEventListener("click", () => {
      renderAuth(button.dataset.mode as "login" | "register");
    });
  });
  document.getElementById("auth-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitAuth(mode);
  });
}

async function submitAuth(mode: "login" | "register") {
  const username = (document.getElementById("username") as HTMLInputElement).value.trim();
  const password = (document.getElementById("password") as HTMLInputElement).value;
  accountPassword = password;
  const status = document.getElementById("auth-status") as HTMLElement;
  status.textContent = mode === "login" ? "Logging in..." : "Creating account...";
  status.className = "status";
  const result = await post(`/account/${mode}`, { username, password });
  if (!result.ok) {
    status.textContent = `Error: ${result.data.error || "Account request failed."}`;
    status.className = "status error";
    return;
  }
  accountToken = result.data.token;
  accountUsername = result.data.username;
  localStorage.setItem("private-pdf-account-token", accountToken);
  localStorage.setItem("private-pdf-account-name", accountUsername);
  await renderHome();
}

async function renderHome(status = "") {
  app.innerHTML = `
    <main class="shell">
      <header class="topbar">
        <div class="brand">
          <span class="pill">Cloudflare</span>
          <strong>Private PDF Chat</strong>
          <span class="username">${escapeHtml(accountUsername)}</span>
        </div>
        <div class="controls">
          <button id="logout-btn" class="btn" type="button">Log out</button>
        </div>
      </header>
      <div class="home-grid">
        <section class="upload-card home-upload">
          <h1>Upload a PDF</h1>
          <p>PDFs and saved chats are encrypted in this browser before storage. Your account password unlocks them on other devices. Cloudflare receives the password during login and can derive this storage key. Older chats are upgraded when opened; Cloudflare may retain prior unencrypted D1 history for up to 7 days on Free or 30 days on Paid.</p>
          <p class="hint">When you ask Llama a question, Cloudflare receives the question and relevant PDF excerpts to generate an answer.</p>
          <input id="pdf-input" class="file-input" type="file" accept="application/pdf" />
          <button id="upload-btn" class="btn btn-primary" type="button">Upload &amp; Chat</button>
          <div id="upload-status" class="status ${status.startsWith("Error") ? "error" : ""}">${escapeHtml(status)}</div>
        </section>
        <aside class="chat-list-pane">
          <div class="chat-list-header">
            <h2>Saved chats</h2>
          </div>
          <div id="chat-list" class="chat-list">
            <div class="status">Loading...</div>
          </div>
        </aside>
      </div>
    </main>
  `;
  document.getElementById("logout-btn")?.addEventListener("click", logout);
  document.getElementById("upload-btn")?.addEventListener("click", uploadPdf);
  await loadChatList();
}

async function loadChatList() {
  const list = document.getElementById("chat-list") as HTMLElement;
  const result = await post("/account/chats", { token: accountToken });
  if (!result.ok) {
    if (result.data.error) {
      await logout();
    }
    return;
  }
  const chats = (result.data.chats || []) as ChatSummary[];
  if (!chats.length) {
    list.innerHTML = `<div class="status">No saved chats yet.</div>`;
    return;
  }
  list.innerHTML = chats.map((chat) => `
    <article class="chat-list-item" data-chat-id="${escapeHtml(chat.id)}">
      <button class="chat-open" type="button" data-open-chat="${escapeHtml(chat.id)}">
        <strong>${escapeHtml(chat.title)}</strong>
        <span>${chat.page_count} pages • ${escapeHtml(chat.updated_at.slice(0, 10))} • ${Number(chat.encryption_version) >= 1 ? "Encrypted" : "Needs encryption"}</span>
      </button>
      <button class="chat-delete" type="button" data-delete-chat="${escapeHtml(chat.id)}" title="Delete chat">×</button>
    </article>
  `).join("");
  document.querySelectorAll<HTMLButtonElement>("[data-open-chat]").forEach((button) => {
    button.addEventListener("click", () => void openChat(button.dataset.openChat || ""));
  });
  document.querySelectorAll<HTMLButtonElement>("[data-delete-chat]").forEach((button) => {
    button.addEventListener("click", () => void deleteChat(button.dataset.deleteChat || ""));
  });
}

async function logout() {
  if (accountToken) await post("/account/logout", { token: accountToken });
  accountToken = "";
  accountUsername = "";
  chatId = "";
  if (pdfUrl) URL.revokeObjectURL(pdfUrl);
  for (const cachedUrl of pdfUrlCache.values()) URL.revokeObjectURL(cachedUrl);
  pdfUrlCache.clear();
  encryptionKeys.clear();
  accountPassword = "";
  currentChunks = [];
  currentMessages = [];
  pdfUrl = "";
  localStorage.removeItem("private-pdf-account-token");
  localStorage.removeItem("private-pdf-account-name");
  renderAuth("login");
}

async function uploadPdf() {
  const fileInput = document.getElementById("pdf-input") as HTMLInputElement;
  const status = document.getElementById("upload-status") as HTMLElement;
  const file = fileInput.files?.[0];
  if (!file) {
    status.textContent = "Please choose a PDF.";
    status.className = "status error";
    return;
  }
  if (!file.name.toLowerCase().endsWith(".pdf")) {
    status.textContent = "Only PDF files are supported.";
    status.className = "status error";
    return;
  }

  status.textContent = "Reading PDF locally...";
  status.className = "status";
  if (pdfUrl) URL.revokeObjectURL(pdfUrl);
  pdfUrl = URL.createObjectURL(file);
  fileName = file.name;

  try {
    const passphrase = `${await getAccountPassword()}::private-pdf-storage-v2`;
    const encryptionSalt = randomBytes(16);
    const saltText = toBase64(encryptionSalt);
    const encryptionKey = await derivePdfKey(passphrase, encryptionSalt);
    const pdfBytes = new Uint8Array(await file.arrayBuffer());
    const document = await getDocument({ data: pdfBytes, useSystemFonts: true }).promise;
    const pageCount = document.numPages;
    const chunks: Array<{ id: string; page: number; text: string }> = [];
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      const text = content.items
        .map((item) => ("str" in item ? item.str : ""))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      const words = text.split(/\s+/);
      for (let offset = 0; offset < words.length; offset += 220) {
        const passage = words.slice(offset, offset + 220).join(" ").trim();
        if (passage) chunks.push({ id: `p${pageNumber}-c${chunks.length + 1}`, page: pageNumber, text: passage });
      }
    }
    await document.destroy();
    if (!chunks.length) throw new Error("No selectable text was found in this PDF.");

    const encryptedPdf = await encryptRawBytes(encryptionKey, pdfBytes);
    const encryptedChunks = await encryptJson(encryptionKey, chunks);
    const encryptedMessages = await encryptJson(encryptionKey, []);

    status.textContent = "Encrypting and saving private chat...";
    const result = await post("/account/chat-create", {
      token: accountToken,
      title: file.name,
      pageCount,
      encryptionVersion: 2,
      encryptionSalt: saltText,
      chunks: encryptedChunks,
      encryptedMessages,
    });
    if (!result.ok) throw new Error(result.data.error || "Could not create chat.");
    chatId = result.data.chatId;
    const pdfUpload = await fetch(
      `${uploadWorkerUrl.replace(/\/$/, "")}/account/chat-pdf-upload?chatId=${encodeURIComponent(chatId)}&iv=${encodeURIComponent(encryptedPdf.iv)}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accountToken}`,
          "Content-Type": "application/octet-stream",
        },
        body: encryptedPdf.data.buffer,
      }
    );
    if (!pdfUpload.ok) {
      const errorBody = await pdfUpload.json().catch(() => ({}));
      throw new Error(errorBody.error || "Could not store the PDF.");
    }
    encryptionKeys.set(chatId, encryptionKey);
    currentChunks = chunks;
    currentMessages = [];
    renderWorkspace(result.data.title, []);
  } catch (error) {
    status.textContent = `Error: ${error instanceof Error ? error.message : "Upload failed."}`;
    status.className = "status error";
  }
}

async function openChat(id: string) {
  const result = await post("/account/chat-load", { token: accountToken, chatId: id });
  if (!result.ok) {
    await renderHome(`Error: ${result.data.error || "Could not open chat."}`);
    return;
  }
  try {
    const chat = result.data.chat;
    const version = Number(chat.encryptionVersion) || 0;
    const password = await getAccountPassword();
    const passphrase = version === 1 ? await getLegacyPassphrase() : `${password}::private-pdf-storage-v2`;
    let key: CryptoKey;
    let chunks: Array<{ id: string; page: number; text: string }>;
    let messages: StoredMessage[];
    let pdfBytes: Uint8Array | null = null;

    if (version === 1 || version === 2) {
      if (!isEncryptedPayload(chat.chunks) || !chat.encryptionSalt || !isEncryptedPayload(chat.encryptedMessages)) {
        throw new Error("This encrypted chat is incomplete. Its content cannot be opened safely.");
      }
      key = encryptionKeys.get(id) || await derivePdfKey(passphrase, fromBase64(chat.encryptionSalt));
      chunks = await decryptJson(key, chat.chunks);
      messages = await decryptJson(key, chat.encryptedMessages);
      if (chat.hasPdf) {
        if (!chat.pdfEncryptionIv) throw new Error("This saved PDF is missing its encryption metadata.");
        const pdfResult = await fetch(`${uploadWorkerUrl.replace(/\/$/, "")}/account/chat-pdf`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: accountToken, chatId: id }),
        });
        if (!pdfResult.ok) throw new Error("Could not load the encrypted PDF.");
        const encryptedBytes = new Uint8Array(await pdfResult.arrayBuffer());
        pdfBytes = await decryptRawBytes(key, chat.pdfEncryptionIv, encryptedBytes);
      }
      if (version === 1) {
        const salt = randomBytes(16);
        const upgradedKey = await derivePdfKey(`${password}::private-pdf-storage-v2`, salt);
        const encryptedChunks = await encryptJson(upgradedKey, chunks);
        const encryptedMessages = await encryptJson(upgradedKey, messages);
        const encryptedPdf = pdfBytes ? await encryptRawBytes(upgradedKey, pdfBytes) : null;
        if (encryptedPdf) {
          const upload = await fetch(`${uploadWorkerUrl.replace(/\/$/, "")}/account/chat-pdf-upload?chatId=${encodeURIComponent(id)}&iv=${encodeURIComponent(encryptedPdf.iv)}`, {
            method: "POST",
            headers: { Authorization: `Bearer ${accountToken}`, "Content-Type": "application/octet-stream" },
            body: encryptedPdf.data.buffer,
          });
          if (!upload.ok) throw new Error("Could not upgrade the stored PDF encryption.");
        }
        const migrated = await post("/account/chat-encrypt", {
          token: accountToken, chatId: id, encryptionVersion: 2, encryptionSalt: toBase64(salt),
          chunks: encryptedChunks, encryptedMessages, pdfEncryptionIv: encryptedPdf?.iv || null,
        });
        if (!migrated.ok) {
          if (pdfBytes) {
            const restore = await encryptRawBytes(key, pdfBytes);
            await fetch(`${uploadWorkerUrl.replace(/\/$/, "")}/account/chat-pdf-upload?chatId=${encodeURIComponent(id)}&iv=${encodeURIComponent(restore.iv)}`, {
              method: "POST",
              headers: { Authorization: `Bearer ${accountToken}`, "Content-Type": "application/octet-stream" },
              body: restore.data.buffer,
            }).catch(() => undefined);
          }
          throw new Error(migrated.data.error || "Could not upgrade this chat encryption.");
        }
        key = upgradedKey;
        chat.encryptionVersion = 2;
        chat.encryptionSalt = toBase64(salt);
        chat.pdfEncryptionIv = encryptedPdf?.iv || null;
      }
    } else {
      chunks = chat.chunks as Array<{ id: string; page: number; text: string }>;
      messages = result.data.messages as StoredMessage[];
      const salt = randomBytes(16);
      key = await derivePdfKey(passphrase, salt);
      if (chat.hasPdf) {
        const pdfResult = await fetch(`${uploadWorkerUrl.replace(/\/$/, "")}/account/chat-pdf`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: accountToken, chatId: id }),
        });
        if (!pdfResult.ok) throw new Error("Could not load the existing PDF to encrypt it.");
        pdfBytes = new Uint8Array(await pdfResult.arrayBuffer());
      }

      const encryptedChunks = await encryptJson(key, chunks);
      const encryptedMessages = await encryptJson(key, messages);
      let encryptedPdf: { iv: string; data: Uint8Array<ArrayBuffer> } | null = null;
      if (pdfBytes) encryptedPdf = await encryptRawBytes(key, pdfBytes);
      if (encryptedPdf) {
        const upload = await fetch(
          `${uploadWorkerUrl.replace(/\/$/, "")}/account/chat-pdf-upload?chatId=${encodeURIComponent(id)}&iv=${encodeURIComponent(encryptedPdf.iv)}`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${accountToken}`,
              "Content-Type": "application/octet-stream",
            },
            body: encryptedPdf.data.buffer,
          }
        );
        if (!upload.ok) throw new Error("Could not replace the stored PDF with its encrypted copy.");
      }
      const migrated = await post("/account/chat-encrypt", {
        token: accountToken,
        chatId: id,
        encryptionVersion: 2,
        encryptionSalt: toBase64(salt),
        chunks: encryptedChunks,
        encryptedMessages,
        pdfEncryptionIv: encryptedPdf?.iv || null,
      });
      if (!migrated.ok) {
        if (pdfBytes && encryptedPdf) {
          await fetch(`${uploadWorkerUrl.replace(/\/$/, "")}/account/chat-pdf-upload?chatId=${encodeURIComponent(id)}`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${accountToken}`,
              "Content-Type": "application/pdf",
            },
            body: pdfBytes.buffer as ArrayBuffer,
          }).catch(() => undefined);
        }
        throw new Error(migrated.data.error || "Could not encrypt this older chat.");
      }
      chat.encryptionVersion = 2;
      chat.encryptionSalt = toBase64(salt);
      chat.pdfEncryptionIv = encryptedPdf?.iv || null;
    }

    chatId = id;
    fileName = chat.title;
    currentChunks = chunks;
    currentMessages = messages;
    encryptionKeys.set(id, key);
    if (pdfUrl) URL.revokeObjectURL(pdfUrl);
    pdfUrl = pdfBytes ? URL.createObjectURL(new Blob([pdfBytes.buffer as ArrayBuffer], { type: "application/pdf" })) : "";
    if (pdfUrl) pdfUrlCache.set(id, pdfUrl);
    renderWorkspace(chat.title, messages);
  } catch (error) {
    await renderHome(`Error: ${error instanceof Error ? error.message : "Could not open encrypted chat."}`);
  }
}

async function deleteChat(id: string) {
  await post("/account/chat-delete", { token: accountToken, chatId: id });
  const cachedUrl = pdfUrlCache.get(id);
  if (cachedUrl) {
    URL.revokeObjectURL(cachedUrl);
    pdfUrlCache.delete(id);
  }
  await loadChatList();
}

function renderWorkspace(title: string, messages: StoredMessage[], loadingPdf = false) {
  app.innerHTML = `
    <main class="shell">
      <header class="topbar">
        <div class="brand">
          <span class="pill">Cloudflare</span>
          <strong>${escapeHtml(title)}</strong>
          <span class="username">${escapeHtml(accountUsername)}</span>
        </div>
        <div class="controls">
          <button id="home-btn" class="btn" type="button">Saved chats</button>
        </div>
      </header>
      <nav class="mobile-tabs" role="tablist" aria-label="Chat and PDF">
        <button class="mobile-tab active" type="button" role="tab" aria-selected="true" data-mobile-tab="chat">Chat</button>
        <button class="mobile-tab" type="button" role="tab" aria-selected="false" data-mobile-tab="pdf">PDF</button>
      </nav>
      <div class="main-grid" data-mobile-view="chat">
        <section class="chat-pane" aria-label="PDF chat">
          <div id="messages" class="messages">
            ${messages.map(renderStoredMessage).join("")}
            ${messages.length ? "" : `
              <div class="message">
                <div class="message-meta">Private PDF</div>
                <div>Ask a question about ${escapeHtml(fileName)}. Answers and citations are saved to this chat.</div>
              </div>
            `}
          </div>
          <form id="chat-form" class="composer">
            <input id="question" type="text" placeholder="Ask a grounded question..." required />
            <button id="ask-btn" class="btn btn-primary" type="submit">Ask</button>
          </form>
        </section>
        <aside class="pdf-pane" aria-label="Original PDF">
          ${loadingPdf
            ? `<div class="reopen-pdf" role="status" aria-live="polite">Loading the original PDF from Cloudflare...</div>`
            : pdfUrl
            ? pdfViewerMarkup()
            : `<div class="reopen-pdf">The original PDF was not stored. Upload it again to view it while chatting.</div>`}
        </aside>
      </div>
    </main>
  `;
  document.getElementById("home-btn")?.addEventListener("click", () => void renderHome());
  document.querySelectorAll<HTMLButtonElement>("[data-mobile-tab]").forEach((button) => {
    button.addEventListener("click", () => setMobileView(button.dataset.mobileTab as "chat" | "pdf"));
  });
  document.getElementById("chat-form")?.addEventListener("submit", askQuestion);
  document.querySelector(".pdf-pane")?.addEventListener("contextmenu", (event) => {
    event.preventDefault();
  });
  document.querySelectorAll<HTMLButtonElement>("[data-page]").forEach((button) => {
    button.addEventListener("click", () => openCitationPage(button.dataset.page || "1"));
  });
  if (pdfUrl) void attachPdfToWorkspace();
}

function attachPdfToWorkspace(success = true) {
  const pane = document.querySelector(".pdf-pane") as HTMLElement | null;
  if (!pane) return;
  pane.addEventListener("contextmenu", (event) => event.preventDefault());
  if (success && pdfUrl) {
    pane.innerHTML = pdfViewerMarkup();
    void loadPdfDocument(pdfUrl);
  } else {
    pane.innerHTML =
      `<div class="reopen-pdf">The original PDF could not be loaded. Try reopening this chat.</div>`;
  }
}

function pdfViewerMarkup(): string {
  return `
    <div class="pdf-viewer">
      <div class="pdf-viewer-toolbar">
        <button id="pdf-prev-btn" class="btn btn-secondary btn-sm" type="button" disabled>Previous</button>
        <span id="pdf-page-status" aria-live="polite">Loading PDF...</span>
        <button id="pdf-next-btn" class="btn btn-secondary btn-sm" type="button" disabled>Next</button>
      </div>
      <div class="pdf-canvas-scroll">
        <canvas id="pdf-canvas" class="pdf-canvas"></canvas>
      </div>
    </div>
  `;
}

async function loadPdfDocument(url: string) {
  try {
    if (currentPdfDocument) {
      await currentPdfDocument.destroy();
      currentPdfDocument = null;
    }
    const blob = await fetch(url).then((response) => {
      if (!response.ok) throw new Error(`PDF load failed (${response.status}).`);
      return response.blob();
    });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    currentPdfDocument = await getDocument({
      data: bytes,
      useSystemFonts: true,
    }).promise;
    pdfPageNumber = 1;
    bindPdfViewerControls();
    await renderPdfPage(pdfPageNumber);
  } catch (error) {
    const status = document.getElementById("pdf-page-status");
    if (status) {
      status.textContent = error instanceof Error ? error.message : "Could not load PDF.";
    }
  }
}

function bindPdfViewerControls() {
  document.getElementById("pdf-prev-btn")?.addEventListener("click", () => {
    void showPdfPage(pdfPageNumber - 1);
  });
  document.getElementById("pdf-next-btn")?.addEventListener("click", () => {
    void showPdfPage(pdfPageNumber + 1);
  });
}

async function showPdfPage(pageNumber: number) {
  if (!currentPdfDocument) {
    if (pdfUrl) await loadPdfDocument(pdfUrl);
  }
  if (!currentPdfDocument) return;
  const boundedPage = Math.max(
    1,
    Math.min(pageNumber, currentPdfDocument.numPages)
  );
  await renderPdfPage(boundedPage);
}

async function renderPdfPage(pageNumber: number) {
  if (!currentPdfDocument) return;
  const canvas = document.getElementById("pdf-canvas") as HTMLCanvasElement | null;
  const status = document.getElementById("pdf-page-status");
  if (!canvas) return;

  pdfPageNumber = pageNumber;
  const page = await currentPdfDocument.getPage(pageNumber);
  const viewport = page.getViewport({ scale: 1.25 });
  const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.floor(viewport.width * pixelRatio);
  canvas.height = Math.floor(viewport.height * pixelRatio);
  canvas.style.width = `${viewport.width}px`;
  canvas.style.height = `${viewport.height}px`;

  const context = canvas.getContext("2d");
  if (!context) return;
  context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  await page.render({ canvasContext: context, viewport }).promise;

  if (status) {
    status.textContent = `Page ${pageNumber} of ${currentPdfDocument.numPages}`;
  }
  const prevButton = document.getElementById("pdf-prev-btn") as HTMLButtonElement | null;
  const nextButton = document.getElementById("pdf-next-btn") as HTMLButtonElement | null;
  if (prevButton) prevButton.disabled = pageNumber <= 1;
  if (nextButton) nextButton.disabled = pageNumber >= currentPdfDocument.numPages;
}

function renderStoredMessage(message: StoredMessage): string {
  return `
    <article class="message ${message.role === "user" ? "user" : ""}">
      <div class="message-meta">${message.role === "user" ? "You" : "Cloudflare model"}</div>
      <div>${escapeHtml(message.content)}</div>
      ${message.role === "assistant" && message.citations?.length ? `
        <div class="citations">
          ${message.citations.map((source, index) => `
            <button class="citation" type="button" data-page="${source.page}">
              Source ${index + 1} • Page ${source.page}
            </button>
          `).join("")}
        </div>
      ` : ""}
    </article>
  `;
}

async function askQuestion(event: SubmitEvent) {
  event.preventDefault();
  const input = document.getElementById("question") as HTMLInputElement;
  const askButton = document.getElementById("ask-btn") as HTMLButtonElement;
  const question = input.value.trim();
  if (!question) return;
  input.value = "";
  askButton.disabled = true;
  const messages = document.getElementById("messages") as HTMLElement;
  const userMessage: StoredMessage = {
    id: "",
    role: "user",
    content: question,
    citations: [],
    timestamp: new Date().toISOString(),
  };
  currentMessages.push(userMessage);
  messages.insertAdjacentHTML("beforeend", renderStoredMessage(userMessage));
  const assistant = document.createElement("article");
  assistant.className = "message";
  assistant.innerHTML = `<div class="message-meta">Cloudflare model</div><div>Thinking...</div>`;
  messages.appendChild(assistant);
  messages.scrollTop = messages.scrollHeight;
  const excerpts = makeRelevantExcerpts(question, currentChunks);
  const result = await post("/account/chat-send", {
    token: accountToken,
    chatId,
    question,
    excerpts,
  });
  askButton.disabled = false;
  if (!result.ok) {
    currentMessages.pop();
    assistant.innerHTML = `<div class="message-meta">Error</div><div class="error">${escapeHtml(result.data.error || "Chat failed.")}</div>`;
    return;
  }
  const answerMessage: StoredMessage = {
    id: crypto.randomUUID(),
    role: "assistant",
    content: result.data.answer,
    citations: result.data.sources || [],
    timestamp: new Date().toISOString(),
  };
  currentMessages.push(answerMessage);
  const key = encryptionKeys.get(chatId);
  if (!key) {
    assistant.innerHTML = `<div class="message-meta">Error</div><div class="error">Encryption key was lost. Return to saved chats and unlock this PDF again.</div>`;
    return;
  }
  const saved = await post("/account/chat-content-save", {
    token: accountToken,
    chatId,
    encryptedMessages: await encryptJson(key, currentMessages),
  });
  if (!saved.ok) {
    currentMessages.pop();
    currentMessages.pop();
    assistant.innerHTML = `<div class="message-meta">Error</div><div class="error">${escapeHtml(saved.data.error || "Could not save this encrypted chat.")}</div>`;
    return;
  }
  assistant.innerHTML = `
    <div class="message-meta">Cloudflare model — ${escapeHtml(result.data.model)}</div>
    <div>${escapeHtml(result.data.answer)}</div>
    ${result.data.sources?.length ? `
      <div class="citations">
        ${result.data.sources.map((source: Source, index: number) => `
          <button class="citation" type="button" data-page="${source.page}">
            Source ${index + 1} • Page ${source.page}
          </button>
        `).join("")}
      </div>
    ` : ""}
  `;
  assistant.querySelectorAll<HTMLButtonElement>("[data-page]").forEach((button) => {
    button.addEventListener("click", () => openCitationPage(button.dataset.page || "1"));
  });
  messages.scrollTop = messages.scrollHeight;
}

function openCitationPage(page: string) {
  if (!pdfUrl) return;
  setMobileView("pdf");
  void showPdfPage(Number(page));
}

function setMobileView(view: "chat" | "pdf") {
  const grid = document.querySelector(".main-grid");
  grid?.setAttribute("data-mobile-view", view);
  document.querySelectorAll<HTMLButtonElement>("[data-mobile-tab]").forEach((button) => {
    const active = button.dataset.mobileTab === view;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
}

async function start() {
  if (!accountToken) {
    renderAuth("login");
    return;
  }
  const result = await post("/account/chats", { token: accountToken });
  if (!result.ok) {
    accountToken = "";
    localStorage.removeItem("private-pdf-account-token");
    localStorage.removeItem("private-pdf-account-name");
    renderAuth("login");
    return;
  }
  await renderHome();
}

window.addEventListener("beforeunload", () => {
  if (pdfUrl) URL.revokeObjectURL(pdfUrl);
});

void start();
