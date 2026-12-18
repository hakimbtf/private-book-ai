import "./upload.css";

interface UploadResult {
  sessionId: string;
  title: string;
  pageCount: number;
  chunkCount: number;
}

interface Source {
  chunkId: string;
  page: number;
  text: string;
  score: number;
}

interface ChatResult {
  answer: string;
  sources: Source[];
  model: string;
}

const app = document.getElementById("app") as HTMLElement;
let token = sessionStorage.getItem("private-pdf-token") || "";
let sessionId = "";
let pdfUrl = "";
let fileName = "";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderUpload(status = "") {
  app.innerHTML = `
    <main class="shell">
      <header class="topbar">
        <div class="brand">
          <span class="pill">Private Server</span>
          <strong>Private PDF Chat</strong>
        </div>
        <div class="controls">
          <input id="token-input" class="token" type="password" autocomplete="off"
            placeholder="Access token" value="${escapeHtml(token)}" />
        </div>
      </header>
      <section class="upload-card">
        <h1>Upload a PDF</h1>
        <p>The PDF is processed by this server and held only in memory for 30 minutes.</p>
        <input id="pdf-input" class="file-input" type="file" accept="application/pdf" />
        <button id="upload-btn" class="btn btn-primary" type="button">Upload &amp; Chat</button>
        <div id="upload-status" class="status ${status.startsWith("Error") ? "error" : ""}">
          ${escapeHtml(status)}
        </div>
      </section>
    </main>
  `;

  document.getElementById("upload-btn")?.addEventListener("click", uploadPdf);
}

async function uploadPdf() {
  const tokenInput = document.getElementById("token-input") as HTMLInputElement;
  const fileInput = document.getElementById("pdf-input") as HTMLInputElement;
  const status = document.getElementById("upload-status") as HTMLElement;
  token = tokenInput.value.trim();
  sessionStorage.setItem("private-pdf-token", token);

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

  status.textContent = "Encrypting transport and uploading...";
  status.className = "status";

  if (pdfUrl) URL.revokeObjectURL(pdfUrl);
  pdfUrl = URL.createObjectURL(file);
  fileName = file.name;

  const form = new FormData();
  form.append("file", file);
  try {
    const response = await fetch("./api/upload", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.detail || `Upload failed (${response.status}).`);
    }
    const result = await response.json() as UploadResult;
    sessionId = result.sessionId;
    renderWorkspace(result);
  } catch (error) {
    status.textContent = `Error: ${error instanceof Error ? error.message : "Upload failed."}`;
    status.className = "status error";
  }
}

function renderWorkspace(result: UploadResult) {
  app.innerHTML = `
    <main class="shell">
      <header class="topbar">
        <div class="brand">
          <span class="pill">Private Server</span>
          <strong>${escapeHtml(result.title)}</strong>
        </div>
        <div class="controls">
          <button id="end-btn" class="btn" type="button">End Session</button>
        </div>
      </header>
      <div class="main-grid">
        <section class="chat-pane" aria-label="PDF chat">
          <div id="messages" class="messages">
            <div class="message">
              <div class="message-meta">Private PDF</div>
              <div>Ask a question about ${escapeHtml(fileName)}. Retrieved passages are cited with page numbers.</div>
            </div>
          </div>
          <form id="chat-form" class="composer">
            <input id="question" type="text" placeholder="Ask a grounded question..." required />
            <button id="ask-btn" class="btn btn-primary" type="submit">Ask</button>
          </form>
        </section>
        <aside class="pdf-pane" aria-label="Original PDF">
          <iframe id="pdf-frame" class="pdf-frame" src="${pdfUrl}#page=1&view=FitH" title="Original PDF"></iframe>
        </aside>
      </div>
    </main>
  `;

  document.getElementById("chat-form")?.addEventListener("submit", askQuestion);
  document.getElementById("end-btn")?.addEventListener("click", endSession);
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
  messages.insertAdjacentHTML("beforeend", `
    <article class="message user">
      <div class="message-meta">You</div>
      <div>${escapeHtml(question)}</div>
    </article>
  `);

  const assistant = document.createElement("article");
  assistant.className = "message";
  assistant.innerHTML = `<div class="message-meta">Private model</div><div>Thinking on this server...</div>`;
  messages.appendChild(assistant);
  messages.scrollTop = messages.scrollHeight;

  try {
    const response = await fetch("./api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ sessionId, question }),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.detail || `Chat failed (${response.status}).`);
    }
    const result = await response.json() as ChatResult;
    assistant.innerHTML = `
      <div class="message-meta">Private model — ${escapeHtml(result.model)}</div>
      <div>${escapeHtml(result.answer)}</div>
      ${result.sources.length ? `
        <div class="citations">
          ${result.sources.map((source, index) => `
            <button class="citation" type="button" data-page="${source.page}">
              Source ${index + 1} • Page ${source.page}
            </button>
          `).join("")}
        </div>
      ` : ""}
    `;
    assistant.querySelectorAll<HTMLButtonElement>("[data-page]").forEach((button) => {
      button.addEventListener("click", () => {
        const page = button.dataset.page || "1";
        const frame = document.getElementById("pdf-frame") as HTMLIFrameElement;
        frame.src = `${pdfUrl}#page=${page}&view=FitH`;
      });
    });
  } catch (error) {
    assistant.innerHTML = `<div class="message-meta">Error</div><div class="error">${escapeHtml(error instanceof Error ? error.message : "Chat failed.")}</div>`;
  } finally {
    askButton.disabled = false;
    messages.scrollTop = messages.scrollHeight;
  }
}

async function endSession() {
  if (sessionId) {
    await fetch("./api/session/end", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ sessionId }),
    }).catch(() => undefined);
  }
  sessionId = "";
  if (pdfUrl) URL.revokeObjectURL(pdfUrl);
  pdfUrl = "";
  renderUpload("Session ended.");
}

window.addEventListener("beforeunload", () => {
  if (pdfUrl) URL.revokeObjectURL(pdfUrl);
});

renderUpload();
