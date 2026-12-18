/**
 * Free-Tier Cloudflare Worker: Reader Auth Gate + Remote Workers AI (10k Neurons/day free).
 *
 * Runs open-weights Llama models on Cloudflare's edge GPUs so 0% of the AI
 * computation runs on your PC or your visitors' devices, while keeping your
 * book encrypted at rest and gated behind revocable per-reader tokens.
 *
 * Required Cloudflare Secrets (`npx wrangler secret put ...`):
 *   - READER_TOKENS: Comma-separated valid reader tokens (e.g. "reader-alice,reader-bob")
 *   - BOOK_PASSPHRASE: The AES-256-GCM passphrase used when encrypting the book
 */
export default {
  async fetch(request, env) {
    const allowedOrigin = env.ALLOWED_ORIGIN || "*";
    const corsHeaders = {
      "Access-Control-Allow-Origin": allowedOrigin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);
    const model = env.AI_MODEL || "@cf/meta/llama-3.2-3b-instruct";

    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse(
        {
          ok: true,
          aiAvailable: Boolean(env.AI),
          model,
        },
        200,
        corsHeaders
      );
    }

    if (request.method !== "POST") {
      return jsonResponse({ error: "Not found" }, 404, corsHeaders);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400, corsHeaders);
    }

    if (url.pathname === "/upload-session") {
      if (!env.UPLOAD_SESSIONS) {
        return jsonResponse({ error: "UPLOAD_SESSIONS KV binding is not configured." }, 500, corsHeaders);
      }

      const title = String(body?.title || "Uploaded PDF").slice(0, 200);
      const pageCount = Math.max(1, Math.min(2000, Number(body?.pageCount) || 1));
      const chunks = Array.isArray(body?.chunks)
        ? body.chunks
            .slice(0, 2500)
            .map((chunk, index) => ({
              id: String(chunk?.id || `u-${index + 1}`).slice(0, 80),
              page: Math.max(1, Math.min(pageCount, Number(chunk?.page) || 1)),
              text: String(chunk?.text || "").replace(/\0/g, "").slice(0, 4000),
            }))
            .filter((chunk) => chunk.text.trim())
        : [];

      if (!chunks.length) {
        return jsonResponse({ error: "No readable PDF passages were found." }, 400, corsHeaders);
      }

      const sessionId = crypto.randomUUID();
      await env.UPLOAD_SESSIONS.put(
        `pdf:${sessionId}`,
        JSON.stringify({ title, pageCount, chunks }),
        { expirationTtl: 30 * 60 }
      );

      return jsonResponse({ sessionId, title, pageCount, chunkCount: chunks.length }, 200, {
        ...corsHeaders,
        "Cache-Control": "no-store",
      });
    }

    if (url.pathname === "/upload-chat") {
      if (!env.AI) {
        return jsonResponse({ error: "Workers AI binding [ai] is not enabled." }, 500, corsHeaders);
      }
      if (!env.UPLOAD_SESSIONS) {
        return jsonResponse({ error: "UPLOAD_SESSIONS KV binding is not configured." }, 500, corsHeaders);
      }

      const sessionId = String(body?.sessionId || "").trim();
      if (!sessionId) {
        return jsonResponse({ error: "PDF session is required." }, 400, corsHeaders);
      }
      const rawSession = await env.UPLOAD_SESSIONS.get(`pdf:${sessionId}`);
      if (!rawSession) {
        return jsonResponse({ error: "PDF session expired or not found." }, 404, corsHeaders);
      }

      const session = JSON.parse(rawSession);
      const question = String(body?.question || "").trim().slice(0, 1000);
      if (!question) {
        return jsonResponse({ error: "Question is required." }, 400, corsHeaders);
      }

      const hits = searchUploadedChunks(question, session.chunks, 5);
      const contextBlocks = hits
        .map((hit, index) =>
          `[Source ${index + 1} | Page ${hit.page}]\n${String(hit.text).slice(0, 2000)}`
        )
        .join("\n\n---\n\n");

      const systemPrompt = [
        `You are a private reading assistant for the uploaded PDF "${session.title}".`,
        `Strict rules:`,
        `1. Answer ONLY using the provided PDF excerpts below.`,
        `2. Cite supporting sources inline like [Source 1] or [Source 2].`,
        `3. If the excerpts do not contain enough information, say: "The retrieved passages do not mention that."`,
        ``,
        `PDF EXCERPTS:`,
        contextBlocks || "(No matching passages found.)",
      ].join("\n");

      const aiResult = await env.AI.run(model, {
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: question },
        ],
        temperature: 0.2,
        max_tokens: 512,
      });

      const answer =
        typeof aiResult === "string"
          ? aiResult
          : String(aiResult?.response || aiResult?.result?.response || "").trim();

      return jsonResponse(
        {
          answer: answer || "The model returned an empty response.",
          sources: hits,
          model,
        },
        200,
        { ...corsHeaders, "Cache-Control": "no-store" }
      );
    }

    if (url.pathname === "/upload-end") {
      if (env.UPLOAD_SESSIONS) {
        const sessionId = String(body?.sessionId || "").trim();
        if (sessionId) await env.UPLOAD_SESSIONS.delete(`pdf:${sessionId}`);
      }
      return jsonResponse({ ok: true }, 200, { ...corsHeaders, "Cache-Control": "no-store" });
    }

    const submittedToken = String(body?.token || "").trim();
    const validTokens = String(env.READER_TOKENS || "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);

    if (!submittedToken || !constantTimeIncludes(validTokens, submittedToken)) {
      return jsonResponse(
        { error: "Invalid or revoked reader access token." },
        403,
        corsHeaders
      );
    }

    if (url.pathname === "/unlock") {
      if (!env.VAULT_ORIGIN_URL) {
        return jsonResponse(
          { error: "VAULT_ORIGIN_URL is not configured on the Worker." },
          500,
          corsHeaders
        );
      }

      const vaultRes = await fetch(env.VAULT_ORIGIN_URL);
      if (!vaultRes.ok) {
        return jsonResponse(
          { error: `Unable to fetch encrypted vault (${vaultRes.status}).` },
          502,
          corsHeaders
        );
      }

      const vault = await vaultRes.json();
      return jsonResponse(
        {
          vault,
          decryptionKey: env.BOOK_PASSPHRASE,
          aiAvailable: Boolean(env.AI),
          model,
        },
        200,
        { ...corsHeaders, "Cache-Control": "no-store" }
      );
    }

    if (url.pathname === "/chat") {
      if (!env.AI) {
        return jsonResponse(
          { error: "Workers AI binding [ai] is not enabled on this Worker." },
          500,
          corsHeaders
        );
      }

      const ALLOWED_MODELS = new Set([
        "@cf/meta/llama-3.2-1b-instruct",
        "@cf/meta/llama-3.2-3b-instruct",
        "@cf/meta/llama-3.1-8b-instruct-fast",
      ]);
      const requestedModel = String(body?.model || "").trim();
      const activeModel = ALLOWED_MODELS.has(requestedModel) ? requestedModel : model;

      const question = String(body?.question || "").trim().slice(0, 1000);
      const bookTitle = String(body?.bookTitle || "Book").slice(0, 200);
      const bookAuthor = String(body?.bookAuthor || "Author").slice(0, 200);
      const excerpts = Array.isArray(body?.excerpts) ? body.excerpts.slice(0, 5) : [];
      const history = Array.isArray(body?.history) ? body.history.slice(-4) : [];

      if (!question) {
        return jsonResponse({ error: "Question is required." }, 400, corsHeaders);
      }

      const contextBlocks = excerpts
        .map((ex, i) => {
          const loc = String(ex?.location || `Passage ${i + 1}`).slice(0, 160);
          const text = String(ex?.text || "").slice(0, 2000);
          return `[Source ${i + 1} | ${loc}]\n${text}`;
        })
        .join("\n\n---\n\n");

      const systemPrompt = [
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

      const messages = [
        { role: "system", content: systemPrompt },
        ...history
          .filter(
            (m) =>
              (m?.role === "user" || m?.role === "assistant") &&
              typeof m?.content === "string"
          )
          .map((m) => ({
            role: m.role,
            content: m.content.slice(0, 1500),
          })),
        { role: "user", content: question },
      ];

      const aiResult = await env.AI.run(activeModel, {
        messages,
        temperature: 0.2,
        max_tokens: 512,
      });

      const answer =
        typeof aiResult === "string"
          ? aiResult
          : String(aiResult?.response || aiResult?.result?.response || "").trim();

      return jsonResponse(
        {
          answer:
            answer ||
            "The model returned an empty response. Please try rephrasing your question.",
          model: activeModel,
        },
        200,
        { ...corsHeaders, "Cache-Control": "no-store" }
      );
    }

    return jsonResponse({ error: "Not found" }, 404, corsHeaders);
  },
};

function jsonResponse(payload, status, headers) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...headers,
      "Content-Type": "application/json",
    },
  });
}

function constantTimeEqual(a, b) {
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i += 1) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

function constantTimeIncludes(list, target) {
  let matched = false;
  for (const item of list) {
    if (constantTimeEqual(item, target)) {
      matched = true;
    }
  }
  return matched;
}

function tokenize(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s'-]/g, " ")
    .split(/\s+/)
    .filter((term) => term.length > 1);
}

function searchUploadedChunks(query, chunks, topK) {
  const terms = Array.from(new Set(tokenize(query)));
  const documentTerms = chunks.map((chunk) => tokenize(chunk.text));
  const avgLength =
    documentTerms.reduce((sum, termsInDoc) => sum + termsInDoc.length, 0) /
      Math.max(documentTerms.length, 1) || 1;
  const documentFrequency = new Map();

  for (const termsInDoc of documentTerms) {
    for (const term of new Set(termsInDoc)) {
      documentFrequency.set(term, (documentFrequency.get(term) || 0) + 1);
    }
  }

  const ranked = chunks.map((chunk, index) => {
    const termsInDoc = documentTerms[index];
    let score = 0;
    for (const term of terms) {
      const frequency = termsInDoc.filter((item) => item === term).length;
      if (!frequency) continue;
      const df = documentFrequency.get(term) || 0;
      const idf = Math.log(1 + (chunks.length - df + 0.5) / (df + 0.5));
      const denominator =
        frequency + 1.5 * (1 - 0.75 + (0.75 * termsInDoc.length) / avgLength);
      score += idf * ((frequency * 2.5) / denominator);
    }
    return { ...chunk, score };
  });

  return ranked
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map(({ id, page, text, score }) => ({ chunkId: id, page, text, score }));
}
