/**
 * Free-Tier Cloudflare Worker: Reader Auth Gate + Remote Workers AI (10k Neurons/day free).
 *
 * Runs open-weights Qwen and Llama models on Cloudflare's edge GPUs so 0% of the AI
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
    const model = env.AI_MODEL || "@cf/qwen/qwen3.8-27b";

    if (url.pathname === "/upload-session" || url.pathname === "/upload-chat") {
      return jsonResponse(
        { error: "This legacy PDF endpoint is retired. Use the encrypted PDF chat page." },
        410,
        corsHeaders
      );
    }

    if (request.method === "POST" && url.pathname === "/account/chat-pdf-upload") {
      if (!env.DB || !env.PDF_STORE) {
        return jsonResponse({ error: "PDF storage is not configured." }, 500, corsHeaders);
      }
      const chatId = url.searchParams.get("chatId") || "";
      const token = bearerToken(request);
      const user = await getAuthUser(env.DB, token);
      if (!user) return jsonResponse({ error: "Please log in again." }, 401, corsHeaders);
      const chat = await env.DB.prepare(
        "SELECT id, encryption_version FROM chats WHERE id = ? AND user_id = ?"
      ).bind(chatId, user.id).first();
      if (!chat) return jsonResponse({ error: "Chat not found." }, 404, corsHeaders);

      const bytes = await request.arrayBuffer();
      if (!bytes.byteLength || bytes.byteLength > 50 * 1024 * 1024 + 16) {
        return jsonResponse({ error: "PDF is missing or exceeds 50 MB." }, 400, corsHeaders);
      }
      const pdfKey = `users/${user.id}/chats/${chatId}/book.pdf`;
      const encryptionIv = url.searchParams.get("iv");
      const encrypted = Boolean(encryptionIv);
      await env.PDF_STORE.put(pdfKey, bytes, {
        httpMetadata: { contentType: encrypted ? "application/octet-stream" : "application/pdf" },
        customMetadata: { chatId, userId: user.id },
      });
      await env.DB.prepare(
        "UPDATE chats SET pdf_key = ?, pdf_encryption_iv = ?, updated_at = ? WHERE id = ?"
      ).bind(pdfKey, encrypted ? encryptionIv : null, new Date().toISOString(), chatId).run();
      return jsonResponse({ ok: true, pdfKey }, 200, { ...corsHeaders, "Cache-Control": "no-store" });
    }

    if (request.method === "POST" && url.pathname === "/account/chat-pdf") {
      if (!env.DB || !env.PDF_STORE) {
        return jsonResponse({ error: "PDF storage is not configured." }, 500, corsHeaders);
      }
      let pdfBody;
      try {
        pdfBody = await request.json();
      } catch {
        return jsonResponse({ error: "Invalid JSON body" }, 400, corsHeaders);
      }
      const token = String(pdfBody?.token || "");
      const user = await getAuthUser(env.DB, token);
      if (!user) return jsonResponse({ error: "Please log in again." }, 401, corsHeaders);
      const chat = await env.DB.prepare(
        "SELECT pdf_key FROM chats WHERE id = ? AND user_id = ?"
      ).bind(String(pdfBody?.chatId || ""), user.id).first();
      if (!chat?.pdf_key) return jsonResponse({ error: "PDF not found." }, 404, corsHeaders);
      const object = await env.PDF_STORE.get(chat.pdf_key);
      if (!object) return jsonResponse({ error: "PDF not found." }, 404, corsHeaders);
      return new Response(object.body, {
        status: 200,
        headers: {
          ...corsHeaders,
          "Content-Type": object.httpMetadata?.contentType || "application/pdf",
          "Cache-Control": "private, no-store",
          "Content-Disposition": "inline",
        },
      });
    }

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

    if (request.method === "GET" && url.pathname === "/v1/models") {
      const authorized = isBearerAuthorized(request, env.READER_TOKENS);
      if (!authorized) {
        return jsonResponse({ error: { message: "Invalid bearer token.", type: "auth_error" } }, 401, corsHeaders);
      }
      const models = [
        "@cf/qwen/qwen3.8-27b",
        "@cf/meta/llama-3.1-8b-instruct-fast",
        "@cf/meta/llama-3.2-3b-instruct",
      ];
      return jsonResponse(
        {
          object: "list",
          data: models.map((id) => ({
            id,
            object: "model",
            owned_by: "cloudflare",
            type: "chat",
          })),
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

    if (url.pathname === "/v1/chat/completions") {
      const authorized = isBearerAuthorized(request, env.READER_TOKENS);
      if (!authorized) {
        return jsonResponse({ error: { message: "Invalid bearer token.", type: "auth_error" } }, 401, corsHeaders);
      }
      if (!env.AI) {
        return jsonResponse({ error: { message: "Workers AI is not configured.", type: "server_error" } }, 500, corsHeaders);
      }

      const allowedModels = new Set([
        "@cf/qwen/qwen3.8-27b",
        "@cf/meta/llama-3.1-8b-instruct-fast",
        "@cf/meta/llama-3.2-3b-instruct",
      ]);
      const requestedModel = String(body?.model || model).trim();
      const activeModel = allowedModels.has(requestedModel) ? requestedModel : model;
      const messages = normalizeAgentMessages(body?.messages);

      if (!messages.length) {
        return jsonResponse({ error: { message: "Messages are required.", type: "invalid_request_error" } }, 400, corsHeaders);
      }

      const aiOptions = {
        messages,
        temperature: typeof body?.temperature === "number"
          ? Math.max(0, Math.min(2, body.temperature))
          : 0.2,
        max_tokens: typeof body?.max_tokens === "number"
          ? Math.max(1, Math.min(4096, Math.floor(body.max_tokens)))
          : 512,
      };

      if (activeModel === "@cf/qwen/qwen3.8-27b") {
        aiOptions.reasoning_effort = ["low", "medium", "xhigh"].includes(body?.reasoning_effort)
          ? body.reasoning_effort
          : "medium";
      }

      const tools = normalizeAgentTools(body?.tools);
      if (tools.length) aiOptions.tools = tools;
      if (isValidToolChoice(body?.tool_choice)) aiOptions.tool_choice = body.tool_choice;

      // Workers AI's binding returns structured tool_calls for non-streaming
      // requests. Buffer tool-enabled turns, then encode a standard OpenAI SSE
      // response so Continue can execute each call and send its result back.
      if (body?.stream === true && !tools.length) {
        const aiStream = await env.AI.run(activeModel, {
          ...aiOptions,
          stream: true,
        });
        return openAIStreamingResponse(aiStream, activeModel, corsHeaders);
      }

      const aiResult = await env.AI.run(activeModel, aiOptions);
      const aiChoice = aiResult?.choices?.[0] || aiResult?.result?.choices?.[0];
      const aiMessage = aiChoice?.message;
      const rawAnswer = typeof aiMessage?.content === "string"
        ? aiMessage.content
        : typeof aiResult === "string"
          ? aiResult
          : aiResult?.response || aiResult?.result?.response || "";
      const answer = String(rawAnswer || "").trim();
      const rawToolCalls = aiMessage?.tool_calls || aiResult?.tool_calls || aiResult?.result?.tool_calls || [];
      const toolCalls = normalizeReturnedToolCalls(rawToolCalls);
      const now = Math.floor(Date.now() / 1000);
      const responseBody = {
        id: `chatcmpl-${crypto.randomUUID()}`,
        object: "chat.completion",
        created: now,
        model: activeModel,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: answer || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
            finish_reason: toolCalls.length
              ? "tool_calls"
              : ["stop", "length", "content_filter"].includes(aiChoice?.finish_reason)
                ? aiChoice.finish_reason
                : "stop",
          },
        ],
        usage: {
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
        },
      };
      if (body?.stream === true) {
        return openAICompletionStream(responseBody, corsHeaders);
      }
      return jsonResponse(responseBody, 200, { ...corsHeaders, "Cache-Control": "no-store" });
    }

    if (url.pathname === "/account/register") {
      if (!env.DB) return jsonResponse({ error: "Account database is not configured." }, 500, corsHeaders);
      const username = normalizeUsername(body?.username);
      const password = String(body?.password || "");
      if (username.length < 3 || username.length > 32) {
        return jsonResponse({ error: "Username must be 3 to 32 characters." }, 400, corsHeaders);
      }
      if (password.length < 8 || password.length > 128) {
        return jsonResponse({ error: "Password must be 8 to 128 characters." }, 400, corsHeaders);
      }
      const existing = await env.DB.prepare(
        "SELECT id FROM users WHERE username = ?"
      ).bind(username).first();
      if (existing) {
        return jsonResponse({ error: "That username is already registered." }, 409, corsHeaders);
      }

      const salt = randomHex(16);
      const passwordHash = await hashPassword(password, salt);
      const userId = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      await env.DB.prepare(
        "INSERT INTO users (id, username, password_salt, password_hash, created_at) VALUES (?, ?, ?, ?, ?)"
      ).bind(userId, username, salt, passwordHash, createdAt).run();
      const token = await createAuthSession(env.DB, userId);
      return jsonResponse({ token, username }, 200, { ...corsHeaders, "Cache-Control": "no-store" });
    }

    if (url.pathname === "/account/login") {
      if (!env.DB) return jsonResponse({ error: "Account database is not configured." }, 500, corsHeaders);
      const username = normalizeUsername(body?.username);
      const password = String(body?.password || "");
      const user = await env.DB.prepare(
        "SELECT id, username, password_salt, password_hash FROM users WHERE username = ?"
      ).bind(username).first();
      if (!user) {
        return jsonResponse({ error: "Invalid username or password." }, 401, corsHeaders);
      }
      const passwordHash = await hashPassword(password, user.password_salt);
      if (!constantTimeHexEqual(passwordHash, user.password_hash)) {
        return jsonResponse({ error: "Invalid username or password." }, 401, corsHeaders);
      }
      const token = await createAuthSession(env.DB, user.id);
      return jsonResponse({ token, username: user.username }, 200, { ...corsHeaders, "Cache-Control": "no-store" });
    }

    if (url.pathname === "/account/logout") {
      if (env.DB) await revokeAuthSession(env.DB, String(body?.token || ""));
      return jsonResponse({ ok: true }, 200, { ...corsHeaders, "Cache-Control": "no-store" });
    }

    if (url.pathname.startsWith("/account/")) {
      if (!env.DB) return jsonResponse({ error: "Account database is not configured." }, 500, corsHeaders);
      const user = await getAuthUser(env.DB, String(body?.token || ""));
      if (!user) return jsonResponse({ error: "Please log in again." }, 401, corsHeaders);

      if (url.pathname === "/account/general-chats") {
        const result = await env.DB.prepare(
          "SELECT id, title, created_at, updated_at FROM general_chats WHERE user_id = ? ORDER BY updated_at DESC"
        ).bind(user.id).all();
        return jsonResponse({ chats: result.results || [] }, 200, { ...corsHeaders, "Cache-Control": "no-store" });
      }

      if (url.pathname === "/account/general-chat-create") {
        const chatId = crypto.randomUUID();
        const now = new Date().toISOString();
        const title = String(body?.title || "New chat").slice(0, 120);
        await env.DB.prepare(
          "INSERT INTO general_chats (id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
        ).bind(chatId, user.id, title, now, now).run();
        return jsonResponse({ chatId, title }, 200, { ...corsHeaders, "Cache-Control": "no-store" });
      }

      if (url.pathname === "/account/general-chat-load") {
        const chatId = String(body?.chatId || "").trim();
        const chat = await env.DB.prepare(
          "SELECT id, title, created_at, updated_at FROM general_chats WHERE id = ? AND user_id = ?"
        ).bind(chatId, user.id).first();
        if (!chat) return jsonResponse({ error: "Chat not found." }, 404, corsHeaders);
        const messagesResult = await env.DB.prepare(
          "SELECT id, role, content, created_at FROM general_messages WHERE chat_id = ? ORDER BY created_at ASC"
        ).bind(chatId).all();
        return jsonResponse({
          chat,
          messages: (messagesResult.results || []).map((message) => ({
            id: message.id,
            role: message.role,
            content: message.content,
            timestamp: message.created_at,
          })),
        }, 200, { ...corsHeaders, "Cache-Control": "no-store" });
      }

      if (url.pathname === "/account/general-chat-send") {
        if (!env.AI) return jsonResponse({ error: "Workers AI is not configured." }, 500, corsHeaders);
        const chatId = String(body?.chatId || "").trim();
        const question = String(body?.question || "").trim().slice(0, 8000);
        if (!question) return jsonResponse({ error: "Question is required." }, 400, corsHeaders);
        const chat = await env.DB.prepare(
          "SELECT id, title FROM general_chats WHERE id = ? AND user_id = ?"
        ).bind(chatId, user.id).first();
        if (!chat) return jsonResponse({ error: "Chat not found." }, 404, corsHeaders);

        const historyResult = await env.DB.prepare(
          "SELECT role, content FROM general_messages WHERE chat_id = ? ORDER BY created_at DESC LIMIT 20"
        ).bind(chatId).all();
        const history = (historyResult.results || []).reverse();
        const messages = [
          { role: "system", content: "You are a capable private coding and research assistant. Be accurate, concise, and helpful." },
          ...history.map((message) => ({
            role: message.role,
            content: String(message.content).slice(0, 8000),
          })),
          { role: "user", content: question },
        ];
        const aiResult = await env.AI.run(model, {
          messages,
          temperature: 0.2,
          max_tokens: 2048,
        });
        const answer =
          typeof aiResult === "string"
            ? aiResult
            : String(aiResult?.response || aiResult?.result?.response || "").trim();
        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare(
            "INSERT INTO general_messages (id, chat_id, role, content, created_at) VALUES (?, ?, 'user', ?, ?)"
          ).bind(crypto.randomUUID(), chatId, question, now),
          env.DB.prepare(
            "INSERT INTO general_messages (id, chat_id, role, content, created_at) VALUES (?, ?, 'assistant', ?, ?)"
          ).bind(crypto.randomUUID(), chatId, answer || "The model returned an empty response.", now),
          env.DB.prepare(
            "UPDATE general_chats SET title = ?, updated_at = ? WHERE id = ?"
          ).bind(history.length === 0 ? question.slice(0, 60) : chat.title, now, chatId),
        ]);
        return jsonResponse({
          answer: answer || "The model returned an empty response.",
          model,
        }, 200, { ...corsHeaders, "Cache-Control": "no-store" });
      }

      if (url.pathname === "/account/general-chat-delete") {
        const chatId = String(body?.chatId || "").trim();
        await env.DB.prepare(
          "DELETE FROM general_chats WHERE id = ? AND user_id = ?"
        ).bind(chatId, user.id).run();
        return jsonResponse({ ok: true }, 200, { ...corsHeaders, "Cache-Control": "no-store" });
      }

      if (url.pathname === "/account/chats") {
        const result = await env.DB.prepare(
          "SELECT id, title, page_count, created_at, updated_at, encryption_version FROM chats WHERE user_id = ? ORDER BY updated_at DESC"
        ).bind(user.id).all();
        return jsonResponse({ chats: result.results || [] }, 200, { ...corsHeaders, "Cache-Control": "no-store" });
      }

      if (url.pathname === "/account/chat-create") {
        const title = String(body?.title || "Uploaded PDF").slice(0, 200);
        const pageCount = Math.max(1, Math.min(2000, Number(body?.pageCount) || 1));
        const encryptionVersion = Number(body?.encryptionVersion) === 2 ? 2 : Number(body?.encryptionVersion) === 1 ? 1 : 0;
        const encryptionSalt = encryptionVersion > 0 ? String(body?.encryptionSalt || "") : null;
        const chunks = encryptionVersion > 0
          ? body?.chunks
          : sanitizeChunks(body?.chunks, pageCount);
        const encryptedMessages = encryptionVersion > 0 ? body?.encryptedMessages : null;
        if (encryptionVersion > 0 &&
          (!isValidEncryptedPayload(chunks) ||
            !isValidEncryptedPayload(encryptedMessages) ||
            !/^[A-Za-z0-9+/=_-]{16,128}$/.test(encryptionSalt))) {
          return jsonResponse({ error: "Encrypted PDF payload is invalid." }, 400, corsHeaders);
        }
        if (encryptionVersion === 0 && !chunks.length) {
          return jsonResponse({ error: "No readable PDF passages were found." }, 400, corsHeaders);
        }
        const chatId = crypto.randomUUID();
        const now = new Date().toISOString();
        await env.DB.prepare(
          "INSERT INTO chats (id, user_id, title, page_count, chunks_json, created_at, updated_at, encryption_version, encryption_salt, encrypted_messages_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        ).bind(
          chatId,
          user.id,
          title,
          pageCount,
          JSON.stringify(chunks),
          now,
          now,
          encryptionVersion,
          encryptionSalt,
          encryptedMessages ? JSON.stringify(encryptedMessages) : null
        ).run();
        return jsonResponse({ chatId, title, pageCount, chunkCount: chunks.length }, 200, { ...corsHeaders, "Cache-Control": "no-store" });
      }

      if (url.pathname === "/account/chat-encrypt") {
        const chatId = String(body?.chatId || "").trim();
        const encryptionSalt = String(body?.encryptionSalt || "");
        if (!isValidEncryptedPayload(body?.chunks) ||
          !isValidEncryptedPayload(body?.encryptedMessages) ||
          !/^[A-Za-z0-9+/=_-]{16,128}$/.test(encryptionSalt)) {
          return jsonResponse({ error: "Encrypted PDF payload is invalid." }, 400, corsHeaders);
        }
        const chat = await env.DB.prepare(
          "SELECT id FROM chats WHERE id = ? AND user_id = ?"
        ).bind(chatId, user.id).first();
        if (!chat) return jsonResponse({ error: "Chat not found." }, 404, corsHeaders);
        const encryptionVersion = Number(body?.encryptionVersion) === 2 ? 2 : 1;
        const pdfEncryptionIv = body?.pdfEncryptionIv ? String(body.pdfEncryptionIv) : null;
        await env.DB.batch([
          env.DB.prepare(
            "UPDATE chats SET chunks_json = ?, encryption_version = ?, encryption_salt = ?, encrypted_messages_json = ?, pdf_encryption_iv = COALESCE(?, pdf_encryption_iv), updated_at = ? WHERE id = ? AND user_id = ?"
          ).bind(JSON.stringify(body.chunks), encryptionVersion, encryptionSalt, JSON.stringify(body.encryptedMessages), pdfEncryptionIv, new Date().toISOString(), chatId, user.id),
          env.DB.prepare("DELETE FROM messages WHERE chat_id = ?").bind(chatId),
        ]);
        return jsonResponse({ ok: true }, 200, { ...corsHeaders, "Cache-Control": "no-store" });
      }

      if (url.pathname === "/account/chat-content-save") {
        const chatId = String(body?.chatId || "").trim();
        if (!isValidEncryptedPayload(body?.encryptedMessages)) {
          return jsonResponse({ error: "Encrypted chat content is invalid." }, 400, corsHeaders);
        }
        const result = await env.DB.prepare(
          "UPDATE chats SET encrypted_messages_json = ?, updated_at = ? WHERE id = ? AND user_id = ? AND encryption_version >= 1"
        ).bind(JSON.stringify(body.encryptedMessages), new Date().toISOString(), chatId, user.id).run();
        if (!result.meta?.changes) return jsonResponse({ error: "Encrypted chat not found." }, 404, corsHeaders);
        return jsonResponse({ ok: true }, 200, { ...corsHeaders, "Cache-Control": "no-store" });
      }

      if (url.pathname === "/account/chat-load") {
        const chatId = String(body?.chatId || "").trim();
        const chat = await env.DB.prepare(
          "SELECT id, title, page_count, chunks_json, pdf_key, created_at, updated_at, encryption_version, encryption_salt, pdf_encryption_iv, encrypted_messages_json FROM chats WHERE id = ? AND user_id = ?"
        ).bind(chatId, user.id).first();
        if (!chat) return jsonResponse({ error: "Chat not found." }, 404, corsHeaders);
        const encrypted = Number(chat.encryption_version) >= 1;
        const messageResult = encrypted
          ? { results: [] }
          : await env.DB.prepare(
              "SELECT id, role, content, citations_json, created_at FROM messages WHERE chat_id = ? ORDER BY created_at ASC"
            ).bind(chatId).all();
        const messages = (messageResult.results || []).map((message) => ({
          id: message.id,
          role: message.role,
          content: message.content,
          citations: JSON.parse(message.citations_json || "[]"),
          timestamp: message.created_at,
        }));
        return jsonResponse({
          chat: {
            id: chat.id,
            title: chat.title,
            pageCount: chat.page_count,
            chunks: JSON.parse(chat.chunks_json),
            hasPdf: Boolean(chat.pdf_key),
            encryptionVersion: Number(chat.encryption_version) || 0,
            encryptionSalt: chat.encryption_salt,
            pdfEncryptionIv: chat.pdf_encryption_iv,
            encryptedMessages: chat.encrypted_messages_json
              ? JSON.parse(chat.encrypted_messages_json)
              : null,
          },
          messages,
        }, 200, { ...corsHeaders, "Cache-Control": "no-store" });
      }

      if (url.pathname === "/account/chat-send") {
        if (!env.AI) return jsonResponse({ error: "Workers AI binding [ai] is not enabled." }, 500, corsHeaders);
        const chatId = String(body?.chatId || "").trim();
        const question = String(body?.question || "").trim().slice(0, 1000);
        if (!question) return jsonResponse({ error: "Question is required." }, 400, corsHeaders);
        const chat = await env.DB.prepare(
          "SELECT id, title, chunks_json, encryption_version FROM chats WHERE id = ? AND user_id = ?"
        ).bind(chatId, user.id).first();
        if (!chat) return jsonResponse({ error: "Chat not found." }, 404, corsHeaders);

        const hits = Number(chat.encryption_version) >= 1
          ? sanitizeExcerpts(body?.excerpts)
          : searchUploadedChunks(question, JSON.parse(chat.chunks_json), 5);
        if (!hits.length) return jsonResponse({ error: "No relevant PDF passages were provided." }, 400, corsHeaders);
        const contextBlocks = hits
          .map((hit, index) => `[Source ${index + 1} | Page ${hit.page}]\n${String(hit.text).slice(0, 2000)}`)
          .join("\n\n---\n\n");
        const aiResult = await env.AI.run(model, {
          messages: [
            {
              role: "system",
              content: `Answer only from the PDF excerpts. Give one direct answer in 1-3 short paragraphs, maximum 180 words. Do not repeat a sentence or restate the same point. Cite supporting details as [Source 1] or [Source 2]. If a passage is irrelevant, ignore it. If the excerpts do not answer the question, say exactly: "The retrieved passages do not mention that."\n\nPDF EXCERPTS:\n${contextBlocks || "(No matching passages found.)"}`,
            },
            { role: "user", content: question },
          ],
          temperature: 0.2,
          max_tokens: 256,
        });
        const answer = typeof aiResult === "string"
          ? aiResult
          : String(aiResult?.response || aiResult?.result?.response || "").trim();
        const cleanedAnswer = cleanAnswer(answer);
        if (Number(chat.encryption_version) < 1) {
          const now = new Date().toISOString();
          const userMessageId = crypto.randomUUID();
          const assistantMessageId = crypto.randomUUID();
          await env.DB.batch([
            env.DB.prepare(
              "INSERT INTO messages (id, chat_id, role, content, citations_json, created_at) VALUES (?, ?, 'user', ?, '[]', ?)"
            ).bind(userMessageId, chatId, question, now),
            env.DB.prepare(
              "INSERT INTO messages (id, chat_id, role, content, citations_json, created_at) VALUES (?, ?, 'assistant', ?, ?, ?)"
            ).bind(assistantMessageId, chatId, cleanedAnswer || "The model returned an empty response.", JSON.stringify(hits), now),
            env.DB.prepare("UPDATE chats SET updated_at = ? WHERE id = ?").bind(now, chatId),
          ]);
        }
        return jsonResponse({
          answer: cleanedAnswer || "The model returned an empty response.",
          sources: hits,
          model,
        }, 200, { ...corsHeaders, "Cache-Control": "no-store" });
      }

      if (url.pathname === "/account/chat-delete") {
        const chatId = String(body?.chatId || "").trim();
        const chat = await env.DB.prepare(
          "SELECT pdf_key FROM chats WHERE id = ? AND user_id = ?"
        ).bind(chatId, user.id).first();
        if (chat?.pdf_key && env.PDF_STORE) {
          await env.PDF_STORE.delete(chat.pdf_key);
        }
        await env.DB.prepare(
          "DELETE FROM chats WHERE id = ? AND user_id = ?"
        ).bind(chatId, user.id).run();
        return jsonResponse({ ok: true }, 200, { ...corsHeaders, "Cache-Control": "no-store" });
      }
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
        `2. Give 1-3 short paragraphs, maximum 180 words. Never repeat a sentence or restate the same point.`,
        `3. Cite supporting sources inline like [Source 1] or [Source 2].`,
        `4. If the excerpts do not contain enough information, say exactly: "The retrieved passages do not mention that."`,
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
        max_tokens: 256,
      });

      const answer =
        typeof aiResult === "string"
          ? aiResult
          : String(aiResult?.response || aiResult?.result?.response || "").trim();
      const cleanedAnswer = cleanAnswer(answer);

      return jsonResponse(
        {
          answer: cleanedAnswer || "The model returned an empty response.",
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
        `2. Give 1-3 short paragraphs, maximum 180 words. Never repeat a sentence or restate the same point.`,
        `3. Cite supporting sources inline like [Source 1] or [Source 2].`,
        `4. If the excerpts do not contain enough information to answer, say exactly: "The retrieved passages from the book do not mention that."`,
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
        max_tokens: 256,
      });

      const answer =
        typeof aiResult === "string"
          ? aiResult
          : String(aiResult?.response || aiResult?.result?.response || "").trim();
      const cleanedAnswer = cleanAnswer(answer);

      return jsonResponse(
        {
          answer:
            cleanedAnswer ||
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

function normalizeAgentMessages(input) {
  if (!Array.isArray(input)) return [];
  return input
    .filter((message) => ["system", "developer", "user", "assistant", "tool"].includes(message?.role))
    .slice(-100)
    .map((message) => {
      const role = message.role === "developer" ? "system" : message.role;
      const content = typeof message.content === "string"
        ? message.content.slice(0, 8000)
        : message.content == null ? "" : JSON.stringify(message.content).slice(0, 8000);
      const normalized = { role, content };
      if (role === "assistant" && Array.isArray(message.tool_calls)) {
        normalized.tool_calls = normalizeReturnedToolCalls(message.tool_calls);
      }
      if (role === "tool") {
        if (typeof message.tool_call_id === "string") normalized.tool_call_id = message.tool_call_id.slice(0, 200);
        if (typeof message.name === "string") normalized.name = message.name.slice(0, 128);
      }
      return normalized;
    });
}

function normalizeAgentTools(input) {
  if (!Array.isArray(input)) return [];
  return input.slice(0, 128).flatMap((tool) => {
    const fn = tool?.type === "function" ? tool.function : null;
    if (!fn || typeof fn.name !== "string" || !fn.name.trim()) return [];
    const parameters = fn.parameters && typeof fn.parameters === "object" && !Array.isArray(fn.parameters)
      ? fn.parameters
      : { type: "object", properties: {} };
    return [{
      name: fn.name.trim().slice(0, 128),
      description: typeof fn.description === "string" ? fn.description.slice(0, 2000) : "",
      parameters,
    }];
  });
}

function isValidToolChoice(value) {
  if (["auto", "none", "required"].includes(value)) return true;
  return Boolean(value && typeof value === "object" && value.type === "function" &&
    typeof value.function?.name === "string");
}

function normalizeReturnedToolCalls(input) {
  if (!Array.isArray(input)) return [];
  return input.slice(0, 32).flatMap((call, index) => {
    const fn = call?.function || call;
    if (typeof fn?.name !== "string" || !fn.name.trim()) return [];
    const rawArguments = fn.arguments ?? call.arguments ?? {};
    let args;
    try {
      args = typeof rawArguments === "string" ? rawArguments : JSON.stringify(rawArguments);
    } catch {
      args = "{}";
    }
    return [{
      id: typeof call.id === "string" ? call.id : `call_${index}_${crypto.randomUUID()}`,
      type: "function",
      function: { name: fn.name.trim(), arguments: args || "{}" },
    }];
  });
}

function openAICompletionStream(completion, corsHeaders) {
  const encoder = new TextEncoder();
  const choice = completion.choices[0];
  const frames = [];
  const chunk = (delta, finishReason = null) => `data: ${JSON.stringify({
    id: completion.id,
    object: "chat.completion.chunk",
    created: completion.created,
    model: completion.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
  frames.push(chunk({ role: "assistant" }));
  if (typeof choice.message.content === "string" && choice.message.content) {
    frames.push(chunk({ content: choice.message.content }));
  }
  for (const [index, call] of (choice.message.tool_calls || []).entries()) {
    frames.push(chunk({ tool_calls: [{
      index,
      id: call.id,
      type: "function",
      function: { name: call.function.name, arguments: call.function.arguments },
    }] }));
  }
  frames.push(chunk({}, choice.finish_reason));
  frames.push("data: [DONE]\n\n");
  return new Response(frames.join(""), {
    status: 200,
    headers: {
      ...corsHeaders,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}

function openAIStreamingResponse(aiStream, model, corsHeaders) {
  const reader = aiStream.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const id = `chatcmpl-${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  let buffer = "";
  let finished = false;

  const chunk = (delta, finishReason = null) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`;

  const output = new ReadableStream({
    async start(controller) {
      const emitFrame = (frame) => {
        const data = frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (!data) return;
        if (data === "[DONE]") {
          if (!finished) {
            controller.enqueue(encoder.encode(chunk({}, "stop")));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            finished = true;
          }
          return;
        }

        let payload;
        try {
          payload = JSON.parse(data);
        } catch {
          return;
        }
        const text = typeof payload?.response === "string"
          ? payload.response
          : typeof payload?.choices?.[0]?.delta?.content === "string"
            ? payload.choices[0].delta.content
            : typeof payload?.choices?.[0]?.message?.content === "string"
              ? payload.choices[0].message.content
              : "";
        if (text) controller.enqueue(encoder.encode(chunk({ content: text })));
      };

      try {
        while (true) {
          const { value, done } = await reader.read();
          buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop() || "";
          for (const frame of frames) emitFrame(frame);
          if (done) break;
        }
        if (buffer.trim()) emitFrame(buffer);
        if (!finished) {
          controller.enqueue(encoder.encode(chunk({}, "stop")));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      } finally {
        reader.releaseLock();
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });

  return new Response(output, {
    status: 200,
    headers: {
      ...corsHeaders,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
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

function cleanAnswer(rawAnswer) {
  let text = String(rawAnswer || "").replace(/\r/g, "").trim();
  if (!text) return "";

  text = text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();

  const seen = new Set();
  const kept = [];
  const sentences = text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);

  for (const sentence of sentences) {
    const normalized = sentence.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    kept.push(sentence);
    if (kept.length >= 8) break;
  }

  text = kept.join(" ");
  if (!text) return "";
  if (text.length > 900) text = `${text.slice(0, 897).trimEnd()}...`;
  return text;
}

function isBearerAuthorized(request, readerTokens) {
  const authorization = request.headers.get("Authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const submittedToken = match[1].trim();
  const validTokens = String(readerTokens || "")
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean);
  return validTokens.length > 0 && constantTimeIncludes(validTokens, submittedToken);
}

function bearerToken(request) {
  const authorization = request.headers.get("Authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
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

function normalizeUsername(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 32);
}

function sanitizeChunks(chunks, pageCount) {
  return Array.isArray(chunks)
    ? chunks
        .slice(0, 2500)
        .map((chunk, index) => ({
          id: String(chunk?.id || `u-${index + 1}`).slice(0, 80),
          page: Math.max(1, Math.min(pageCount, Number(chunk?.page) || 1)),
          text: String(chunk?.text || "").replace(/\0/g, "").slice(0, 4000),
        }))
        .filter((chunk) => chunk.text.trim())
    : [];
}

function isValidEncryptedPayload(payload) {
  return Boolean(
    payload &&
    payload.version === 1 &&
    typeof payload.iv === "string" &&
    /^[A-Za-z0-9+/=_-]{16,64}$/.test(payload.iv) &&
    typeof payload.data === "string" &&
    payload.data.length > 0 &&
    payload.data.length <= 20_000_000
  );
}

function sanitizeExcerpts(excerpts) {
  return Array.isArray(excerpts)
    ? excerpts.slice(0, 5).map((excerpt, index) => ({
        chunkId: String(excerpt?.chunkId || `p${index + 1}`).slice(0, 80),
        page: Math.max(1, Math.min(2000, Number(excerpt?.page) || 1)),
        text: String(excerpt?.text || "").replace(/\0/g, "").slice(0, 2000),
        score: Number(excerpt?.score) || 0,
      })).filter((excerpt) => excerpt.text.trim())
    : [];
}

function randomHex(byteLength) {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function bytesToHex(bytes) {
  return Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

async function hashPassword(password, saltHex) {
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: hexToBytes(saltHex),
      iterations: 100000,
      hash: "SHA-256",
    },
    keyMaterial,
    256
  );
  return bytesToHex(bits);
}

function constantTimeHexEqual(a, b) {
  const left = String(a || "");
  const right = String(b || "");
  const maxLength = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;
  for (let index = 0; index < maxLength; index += 1) {
    difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return difference === 0;
}

async function createAuthSession(db, userId) {
  const tokenBytes = crypto.getRandomValues(new Uint8Array(32));
  const token = btoa(String.fromCharCode(...tokenBytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const tokenHash = bytesToHex(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))
  );
  const now = Date.now();
  await db.prepare(
    "INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)"
  ).bind(tokenHash, userId, new Date(now).toISOString(), Math.floor(now / 1000) + 30 * 24 * 60 * 60).run();
  return token;
}

async function getAuthUser(db, token) {
  if (!token) return null;
  const tokenHash = bytesToHex(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))
  );
  const now = Math.floor(Date.now() / 1000);
  return await db.prepare(
    `SELECT u.id, u.username
     FROM auth_sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`
  ).bind(tokenHash, now).first();
}

async function revokeAuthSession(db, token) {
  if (!token) return;
  const tokenHash = bytesToHex(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))
  );
  await db.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").bind(tokenHash).run();
}
