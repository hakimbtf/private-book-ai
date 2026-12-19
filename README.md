# Private Book AI — Free Hosted (GitHub Pages + Cloudflare Workers AI)

Integrate private, book-grounded GenAI into any website **for \$0/month**, **without running anything on your PC**, and **without sending your book to OpenAI, Google, or Anthropic APIs**.

> See [OPTIONS.md](./OPTIONS.md) for a full comparison of architectures and security guarantees.

---

## Architecture: GitHub Pages + Cloudflare Workers AI (0% PC Load)

1. **AES-256-GCM Encrypted Vault on GitHub Pages:** `npm run encrypt-book` chunks your `.md`, `.txt`, or `.json` book and encrypts it with **PBKDF2-SHA256 (600,000 iterations) + AES-256-GCM**. Only ciphertext (`public/vault/book.enc.json`) is committed to GitHub and served by GitHub Pages.
2. **Cloudflare Workers AI (`edge-auth/`):** Free tier (**100,000 worker req/day + 10,000 AI Neurons/day**). Validates per-reader access tokens and runs open-weights **Qwen 3.8 27B** on **Cloudflare's edge GPUs**—so **0% of the AI runs on your PC or your visitors' devices**.
3. **Fallback Modes:** Also supports **Instant Local Book Search** (0 MB download) and optional browser Web Workers (`SmolLM2 135M` CPU/WASM or WebGPU).
4. **Anti-AI-Crawler Hardening:** `robots.txt` blocks `GPTBot`, `CCBot`, `Google-Extended`, `ClaudeBot`, etc., and `index.html` sets `noai, noimageai, noindex, noarchive`.
5. **1-Line Website Embed:** Drop `embed.js` onto WordPress, Webflow, Ghost, Hugo, or plain HTML to add a floating **"Ask the Book"** drawer.

---

## Step 1: Encrypt Your Own Book or PDF

Replace the sample vault (`The Clockwork Library`) with your `.md`, `.txt`, or `.json` book:

```bash
npm run encrypt-book -- \
  --input path/to/your-book.md \
  --passphrase "your-secret-encryption-passphrase" \
  --title "Your Book Title" \
  --author "Your Name" \
  --description "Short non-sensitive teaser shown on the lock screen."
```

PDF files are supported too:

```bash
npm run encrypt-book -- \
  --input "path/to/your-book.pdf" \
  --passphrase "your-secret-encryption-passphrase" \
  --title "Your Book Title" \
  --author "Your Name"
```

> **Important:** Keep your raw unencrypted book file out of your public GitHub repo (commit only `public/vault/book.enc.json` and `public/vault/manifest.json`).

---

## Step 2: Deploy Free Cloudflare Workers AI Backend (0% PC Load)

1. Sign up for a free [Cloudflare](https://dash.cloudflare.com) account (no credit card required for Workers + Workers AI free tier).
2. Edit [edge-auth/wrangler.toml](./edge-auth/wrangler.toml):
   - Set `ALLOWED_ORIGIN = "https://<your-github-username>.github.io"`
   - Set `VAULT_ORIGIN_URL = "https://<your-github-username>.github.io/<your-repo>/vault/book.enc.json"`
3. Deploy from `edge-auth/`:
   ```bash
   cd edge-auth
   npx wrangler login
   npx wrangler secret put READER_TOKENS
   # Enter comma-separated reader tokens, e.g.: reader-alice-2026,reader-bob-2026
   npx wrangler secret put BOOK_PASSPHRASE
   # Enter the exact passphrase you used in Step 1
   npx wrangler deploy
   ```
4. Copy the deployed Worker URL printed at the end (e.g. `https://private-book-edge-auth.<subdomain>.workers.dev`).

---

## Step 3: Deploy Frontend for Free on GitHub Pages

1. Create a new GitHub repository and push this folder:
   ```bash
   git init
   git add .
   git commit -m "Initial private book AI"
   git branch -M main
   git remote add origin https://github.com/<your-username>/<your-repo>.git
   git push -u origin main
   ```
2. In your GitHub repo, go to **Settings -> Secrets and variables -> Actions -> Variables -> New repository variable**:
   - **Name:** `VITE_EDGE_AUTH_URL`
   - **Value:** `https://private-book-edge-auth.<subdomain>.workers.dev` *(from Step 2)*
3. Go to **Settings -> Pages** and set **Source** to **GitHub Actions**.
4. Re-run or push to `main` — [deploy-pages.yml](./.github/workflows/deploy-pages.yml) runs tests, builds `dist/`, and publishes to `https://<your-username>.github.io/<your-repo>/`.

---

## Step 4: Embed Into Your Existing Website

Add this single `<script>` tag before `</body>` on your existing website:

```html
<script
  src="https://<your-username>.github.io/<your-repo>/embed.js"
  data-src="https://<your-username>.github.io/<your-repo>/?embed=1"
  data-label="Ask the Book"
  data-accent="#9a4d12"
></script>
```

Visitors click **Ask the Book**, enter one of your `READER_TOKENS`, and chat using Cloudflare's remote Workers AI with zero load on your PC.

---

## Local Testing & Verification

```bash
npm test
npm run build
npm run dev
```


## Encrypted PDF Chats

Open `/upload.html` on the GitHub Pages app. The browser extracts PDF text and encrypts
the PDF, passages, and saved chat with a key derived from your account password before
storing them in Cloudflare R2 and D1. This lets you open chats on another device with the
same account. The Worker receives your password during login and can derive the storage
key. Keep your account password safe: encrypted content cannot be recovered without it.
Filenames and account metadata remain visible to the Worker. Older chats encrypted with
the previous separate passphrase are upgraded when opened; those require the old phrase
once.

When you ask a question, the browser decrypts the passages locally, selects relevant
excerpts, and sends those excerpts and your question to Cloudflare Workers AI. Cloudflare
processes them to generate the answer. The answer and conversation are encrypted in the
browser before being saved. This protects stored PDF content, but it does not hide prompts
or responses from Cloudflare while they are being processed. Workers AI states that it
does not train on customer content and does not retain standard inference inputs after
processing; see [Cloudflare's data-use policy](https://developers.cloudflare.com/workers-ai/platform/data-usage/).

Older chats created before client-side encryption are encrypted when opened for the first
time in the updated app. Until each old chat is opened and migrated, its existing copy
remains unencrypted in Cloudflare storage. The retired temporary upload endpoints no
longer accept PDF passages. Cloudflare D1 Time Travel can retain prior database states
for 7 days on the Free plan or 30 days on the Paid plan, so a migrated chat's older
plaintext database version may remain recoverable by the account during that window
([Cloudflare D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)).

## Use It as a VS Code Agent

The Cloudflare Worker exposes an OpenAI-compatible chat endpoint:

- Models: `GET https://private-book-edge-auth.hakimbtf.workers.dev/v1/models`
- Chat: `POST https://private-book-edge-auth.hakimbtf.workers.dev/v1/chat/completions`
- Authorization: `Bearer <READER_TOKENS value>`

The included `.continue/config.yaml` uses this endpoint and selects Cloudflare's
Qwen 3.8 27B model, which supports function calling. The Worker forwards Continue's
tool definitions and tool-call history. Configure Continue's
`CLOUDFLARE_READER_TOKEN` secret with a token listed in the Worker `READER_TOKENS`
secret. The model runs on Cloudflare Workers AI; VS Code sends no code or prompts
to a local LLM process.

Demo passphrase for the included sample vault (without `VITE_EDGE_AUTH_URL`): `vespera-demo-2026`.
