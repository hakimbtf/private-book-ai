# Private Book AI — Free Hosted (GitHub Pages + Cloudflare Workers AI)

Integrate private, book-grounded GenAI into any website **for \$0/month**, **without running anything on your PC**, and **without sending your book to OpenAI, Google, or Anthropic APIs**.

> See [OPTIONS.md](./OPTIONS.md) for a full comparison of architectures and security guarantees.

---

## Architecture: GitHub Pages + Cloudflare Workers AI (0% PC Load)

1. **AES-256-GCM Encrypted Vault on GitHub Pages:** `npm run encrypt-book` chunks your `.md`, `.txt`, or `.json` book and encrypts it with **PBKDF2-SHA256 (600,000 iterations) + AES-256-GCM**. Only ciphertext (`public/vault/book.enc.json`) is committed to GitHub and served by GitHub Pages.
2. **Cloudflare Workers AI (`edge-auth/`):** Free tier (**100,000 worker req/day + 10,000 AI Neurons/day**). Validates per-reader access tokens and runs open-weights **Llama 3.2 3B** on **Cloudflare's edge GPUs**—so **0% of the AI runs on your PC or your visitors' devices**.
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

Visitors click **Ask the Book**, enter one of your `READER_TOKENS`, and chat using Cloudflare's remote Llama 3.2 GPU with zero load on your PC.

---

## Local Testing & Verification

```bash
npm test
npm run build
npm run dev
```

## Private Server: Upload Any PDF

This repository also includes a self-hosted upload page at `/upload.html`. It runs the
PDF parser and an Ollama open-weight model in Docker containers on your server. PDF
bytes and extracted text are not sent to OpenAI, Google, Anthropic, or another hosted
inference API. Uploads are held in memory, expire after 30 minutes, and are not written
to disk.

1. Copy `.env.example` to `.env` and set a strong `UPLOAD_APP_TOKEN`.
2. Set `APP_DOMAIN` to the public hostname, or use `localhost` for local testing.
3. Start the stack:
   ```bash
   docker compose up --build -d
   ```
4. Open `https://<domain>/upload.html` and enter the access token.

The page is exposed only through Caddy over HTTPS and the API requires the bearer
token. For a completely internal deployment, set `APP_DOMAIN=localhost` and keep the
published ports behind your private network or VPN.

Demo passphrase for the included sample vault (without `VITE_EDGE_AUTH_URL`): `vespera-demo-2026`.
