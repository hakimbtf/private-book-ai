import "./upload.css";
import { getDocument, GlobalWorkerOptions } from "pdfjs-dist/legacy/build/pdf.mjs";
import pdfWorkerUrl from "pdfjs-dist/legacy/build/pdf.worker.mjs?url";

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface ChatSummary {
  id: string;
  title: string;
  page_count: number;
  created_at: string;
  updated_at: string;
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
let chatId = "";
let pdfUrl = "";
let fileName = "";
const pdfUrlCache = new Map<string, string>();
let currentPdfDocument: any = null;
let pdfPageNumber = 1;

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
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
          <p>The PDF stays local. Extracted passages and chat history are saved to your Cloudflare account.</p>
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
        <span>${chat.page_count} pages • ${escapeHtml(chat.updated_at.slice(0, 10))}</span>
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

    status.textContent = "Saving private chat...";
    const result = await post("/account/chat-create", {
      token: accountToken,
      title: file.name,
      pageCount,
      chunks,
    });
    if (!result.ok) throw new Error(result.data.error || "Could not create chat.");
    chatId = result.data.chatId;
    const pdfUpload = await fetch(
      `${uploadWorkerUrl.replace(/\/$/, "")}/account/chat-pdf-upload?chatId=${encodeURIComponent(chatId)}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accountToken}`,
          "Content-Type": "application/pdf",
        },
        body: file,
      }
    );
    if (!pdfUpload.ok) {
      const errorBody = await pdfUpload.json().catch(() => ({}));
      throw new Error(errorBody.error || "Could not store the PDF.");
    }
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
  chatId = id;
  fileName = result.data.chat.title;
  const cachedPdfUrl = pdfUrlCache.get(id);
  if (cachedPdfUrl) {
    if (pdfUrl) URL.revokeObjectURL(pdfUrl);
    pdfUrl = cachedPdfUrl;
  } else if (result.data.chat.hasPdf) {
    pdfUrl = "";
    renderWorkspace(result.data.chat.title, result.data.messages as StoredMessage[], true);
    const pdfResult = await fetch(`${uploadWorkerUrl.replace(/\/$/, "")}/account/chat-pdf`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: accountToken, chatId: id }),
    });
    if (pdfResult.ok) {
      if (pdfUrl) URL.revokeObjectURL(pdfUrl);
      pdfUrl = URL.createObjectURL(await pdfResult.blob());
      pdfUrlCache.set(id, pdfUrl);
      attachPdfToWorkspace();
    } else {
      pdfUrl = "";
      attachPdfToWorkspace(false);
    }
  } else {
    pdfUrl = "";
  }
  if (!result.data.chat.hasPdf || cachedPdfUrl) {
    renderWorkspace(result.data.chat.title, result.data.messages as StoredMessage[]);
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
      <div class="main-grid">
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
  messages.insertAdjacentHTML("beforeend", renderStoredMessage({
    id: "",
    role: "user",
    content: question,
    citations: [],
    timestamp: "",
  }));
  const assistant = document.createElement("article");
  assistant.className = "message";
  assistant.innerHTML = `<div class="message-meta">Cloudflare model</div><div>Thinking...</div>`;
  messages.appendChild(assistant);
  messages.scrollTop = messages.scrollHeight;
  const result = await post("/account/chat-send", { token: accountToken, chatId, question });
  askButton.disabled = false;
  if (!result.ok) {
    assistant.innerHTML = `<div class="message-meta">Error</div><div class="error">${escapeHtml(result.data.error || "Chat failed.")}</div>`;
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
  void showPdfPage(Number(page));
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
