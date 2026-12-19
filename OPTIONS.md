# Architecture & Hosting Options Analysis

Your requirements:
1. Integrate GenAI with an existing website for a book.
2. Securely accessible to authorized readers, protected against scrapers/chatbots.
3. **No API from established LLMs** (book content must never be sent to OpenAI, Anthropic, Google Gemini, etc.).
4. **No dedicated server & free hosted (\$0/month)**.

Here is an honest comparison of the four realistic architectures that exist today:

---

## Option 1: Zero-Server In-Browser WebGPU AI + AES-256-GCM Encrypted Vault *(Built & Default)*

- **How it works:**
  - At build time, `npm run encrypt-book` splits your book into chapters/chunks and encrypts the entire payload using **AES-256-GCM** (key derived via **PBKDF2-SHA256**, 600,000 iterations).
  - You deploy the static `dist/` folder for free to **Cloudflare Pages**, **GitHub Pages**, **Netlify**, or **Vercel**.
  - Unauthenticated visitors and AI crawlers see only ciphertext (`book.enc.json`) plus `robots.txt` and `X-Robots-Tag: noai, noimageai, noindex` headers.
  - Authorized readers enter an access code (or use an `#access=...` URL fragment, which browsers never transmit in HTTP requests/server logs).
  - Decryption, BM25/neural search (`@huggingface/transformers`), and GenAI answer generation (`@mlc-ai/web-llm` via **WebGPU**) run **100% inside the visitor's browser**.
  - Devices without WebGPU automatically get **Instant Extractive Book Search** (zero downloads, still 100% local).
- **Pros:** \$0/month forever; zero servers; zero external LLM APIs; zero book bytes ever sent to any AI provider; works on any static host; embeds into your existing site via one `<script>` tag (`embed.js`).
- **Caveats:**
  - First-time WebGPU users download an open-weights model (~380 MB–2.3 GB once, cached in browser IndexedDB/Cache API).
  - Because all readers with the shared access code decrypt in their browser, revoking access for *one* person requires rotating the passphrase—unless paired with **Option 2**.

---

## Option 2: Free Edge Auth Gate + In-Browser WebGPU AI *(Built in `edge-auth/`)*

- **How it works:**
  - Same client-side WebGPU AI + encrypted vault, but you deploy the tiny `edge-auth/worker.js` to **Cloudflare Workers** (Free tier: 100,000 requests/day).
  - Each reader receives a unique token. The Worker validates the token and only then returns the vault/decryption key.
- **Pros:** Still \$0/month, still no VPS/server to manage, still **zero external LLM APIs**, plus you can revoke individual reader tokens anytime and add rate limiting.
- **Caveats:** Requires setting `VITE_EDGE_AUTH_URL` during build and deploying the Worker via `wrangler`.

---

## Option 3: Cloudflare Workers AI + R2/KV *(Not chosen as default)*

- **How it works:** Book chunks sit in Cloudflare R2/KV behind a Worker; the Worker retrieves matching chunks and calls Cloudflare Workers AI (hosted Llama/Mistral).
- **Pros:** Book never reaches the client device at all; works instantly on low-end phones without downloading WebGPU weights.
- **Cons:** Uses Cloudflare's hosted inference API (free tier capped at 10,000 Neurons/day). Even though Cloudflare's terms state Workers AI does not train on prompts, it still sends book excerpts to a third-party hosted API.

The `/upload.html` PDF chat uses a different path: it encrypts PDF contents, saved passages, and saved chat in the browser before storage. Questions and selected excerpts are sent to Cloudflare Workers AI for inference, so Cloudflare can process those inputs and generated responses.

---

## Option 4: Hugging Face Spaces (Free CPU Tier, Private Space) *(Not chosen as default)*

- **How it works:** Python FastAPI + `llama.cpp` + FAISS running on a free 16 GB RAM / 2 vCPU Space.
- **Pros:** Server-side open-source inference with zero external APIs.
- **Cons:** CPU inference is slow (~2–5 tokens/sec), Spaces sleep after 48 hours of inactivity (long cold starts), and embedding a private Space cleanly inside your own website requires extra auth proxying.

---

## Honest Security Reality (Client-Side vs. Server-Side)

- **Against AI crawlers & bots (`GPTBot`, `CCBot`, `Google-Extended`, `ClaudeBot`, scrapers):** Strong protection. Plaintext book content does not exist in HTML, JS bundles, or public JSON.
- **Against third-party LLM training:** Complete protection. No external LLM API is ever called; inference executes locally on the reader's GPU/CPU.
- **Against an authorized human copying text after unlocking:** Once a legitimate reader unlocks the book in their browser, their browser memory holds the decrypted passages. If you need strict server-side chunk isolation + per-user revocation, combine with `edge-auth/` or a server-side retrieval API.
