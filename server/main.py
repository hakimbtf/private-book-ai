import io
import math
import os
import secrets
import time
from dataclasses import dataclass
from pathlib import Path
from typing import List

import httpx
from fastapi import Depends, FastAPI, File, Header, HTTPException, UploadFile
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pypdf import PdfReader

APP_TOKEN = os.environ.get("UPLOAD_APP_TOKEN", "").strip()
OLLAMA_URL = os.environ.get("OLLAMA_URL", "http://ollama:11434").rstrip("/")
OLLAMA_MODEL = os.environ.get("OLLAMA_MODEL", "llama3.2:3b")
SESSION_TTL_SECONDS = int(os.environ.get("SESSION_TTL_MINUTES", "30")) * 60
MAX_UPLOAD_BYTES = int(os.environ.get("MAX_UPLOAD_MB", "50")) * 1024 * 1024


@dataclass
class Chunk:
    id: str
    page: int
    text: str


@dataclass
class Session:
    title: str
    chunks: List[Chunk]
    expires_at: float


sessions: dict[str, Session] = {}


def require_token(authorization: str = Header(default="")) -> None:
    if not APP_TOKEN:
        raise HTTPException(status_code=500, detail="UPLOAD_APP_TOKEN is not configured.")
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not secrets.compare_digest(token, APP_TOKEN):
        raise HTTPException(status_code=401, detail="Invalid access token.")


def cleanup_sessions() -> None:
    now = time.monotonic()
    expired = [sid for sid, session in sessions.items() if session.expires_at <= now]
    for sid in expired:
        sessions.pop(sid, None)


def tokenize(text: str) -> List[str]:
    return [word for word in text.lower().replace("\n", " ").split() if len(word) > 1]


def bm25_search(query: str, chunks: List[Chunk], top_k: int = 5) -> List[dict]:
    terms = list(dict.fromkeys(tokenize(query)))
    term_doc_freq = {term: sum(term in tokenize(chunk.text) for chunk in chunks) for term in terms}
    doc_lengths = [len(tokenize(chunk.text)) for chunk in chunks]
    avg_length = sum(doc_lengths) / len(doc_lengths) if doc_lengths else 1
    scores = []

    for index, chunk in enumerate(chunks):
        document_terms = tokenize(chunk.text)
        score = 0.0
        for term in terms:
            frequency = document_terms.count(term)
            if not frequency:
                continue
            df = term_doc_freq[term]
            idf = math.log(1 + (len(chunks) - df + 0.5) / (df + 0.5))
            denominator = frequency + 1.5 * (1 - 0.75 + 0.75 * doc_lengths[index] / avg_length)
            score += idf * frequency * 2.5 / denominator
        if score > 0:
            scores.append((score, chunk))

    if not scores:
        for chunk in chunks[:top_k]:
            scores.append((0.0, chunk))

    scores.sort(key=lambda item: item[0], reverse=True)
    return [
        {"chunkId": chunk.id, "page": chunk.page, "text": chunk.text, "score": score}
        for score, chunk in scores[:top_k]
    ]


app = FastAPI(title="Private PDF Chat", docs_url=None, redoc_url=None)


@app.get("/api/health")
async def health(_: None = Depends(require_token)):
    async with httpx.AsyncClient(timeout=5) as client:
        try:
            response = await client.get(f"{OLLAMA_URL}/api/tags")
            response.raise_for_status()
            return {"ok": True, "model": OLLAMA_MODEL}
        except Exception:
            return JSONResponse(status_code=503, content={"ok": False, "model": OLLAMA_MODEL})


@app.post("/api/upload")
async def upload_pdf(
    file: UploadFile = File(...),
    _: None = Depends(require_token),
):
    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Please upload a PDF file.")

    body = await file.read(MAX_UPLOAD_BYTES + 1)
    if len(body) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="PDF exceeds the configured size limit.")

    try:
        reader = PdfReader(io.BytesIO(body))
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Could not read this PDF.") from exc

    chunks: List[Chunk] = []
    for page_number, page in enumerate(reader.pages, start=1):
        text = (page.extract_text() or "").replace("\n", " ").strip()
        words = text.split()
        if not words:
            continue
        for offset in range(0, len(words), 220):
            window = words[offset:offset + 220]
            chunk_text = " ".join(window).strip()
            if chunk_text:
                chunks.append(Chunk(id=f"p{page_number}-c{len(chunks) + 1}", page=page_number, text=chunk_text))

    if not chunks:
        raise HTTPException(status_code=400, detail="No selectable text was found in this PDF.")

    cleanup_sessions()
    session_id = secrets.token_urlsafe(32)
    sessions[session_id] = Session(
        title=Path(file.filename).stem,
        chunks=chunks,
        expires_at=time.monotonic() + SESSION_TTL_SECONDS,
    )
    del body

    return {
        "sessionId": session_id,
        "title": Path(file.filename).stem,
        "pageCount": len(reader.pages),
        "chunkCount": len(chunks),
    }


@app.post("/api/chat")
async def chat(payload: dict, _: None = Depends(require_token)):
    cleanup_sessions()
    session_id = str(payload.get("sessionId", "")).strip()
    question = str(payload.get("question", "")).strip()[:1000]
    session = sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="PDF session expired or not found.")
    if not question:
        raise HTTPException(status_code=400, detail="Question is required.")

    hits = bm25_search(question, session.chunks)
    context = "\n\n---\n\n".join(
        f"[Source {index + 1} | Page {hit['page']}]\n{hit['text']}"
        for index, hit in enumerate(hits)
    )
    system = [
        "Answer only from the PDF excerpts below.",
        "Cite sources inline as [Source 1] or [Source 2].",
        "If the excerpts do not contain the answer, say that the passages do not mention it.",
        f"\nPDF EXCERPTS:\n{context}",
    ]

    try:
        async with httpx.AsyncClient(timeout=180) as client:
            response = await client.post(
                f"{OLLAMA_URL}/api/chat",
                json={
                    "model": OLLAMA_MODEL,
                    "messages": [
                        {"role": "system", "content": "\n".join(system)},
                        {"role": "user", "content": question},
                    ],
                    "stream": False,
                    "options": {"temperature": 0.2, "num_predict": 512},
                },
            )
            response.raise_for_status()
            answer = response.json().get("message", {}).get("content", "").strip()
    except Exception as exc:
        raise HTTPException(status_code=502, detail="Local model inference is unavailable.") from exc

    return {
        "answer": answer or "The local model returned an empty response.",
        "sources": hits,
        "model": OLLAMA_MODEL,
    }


@app.post("/api/session/end")
async def end_session(payload: dict, _: None = Depends(require_token)):
    session_id = str(payload.get("sessionId", "")).strip()
    sessions.pop(session_id, None)
    return {"ok": True}


dist_dir = Path("/app/dist")
if dist_dir.exists():
    app.mount("/", StaticFiles(directory=str(dist_dir), html=True), name="frontend")
