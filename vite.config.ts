import { defineConfig, type Plugin } from "vite";

/**
 * @huggingface/transformers configures ONNX Runtime WASM paths to jsDelivr CDN
 * at runtime, but onnxruntime-web still contains a `new URL("ort-wasm-*.wasm", import.meta.url)`
 * reference that causes Vite to emit a ~26.8 MB .wasm file exceeding Cloudflare Pages' 25 MiB limit.
 */
function stripOversizedOrtWasm(): Plugin {
  return {
    name: "strip-oversized-ort-wasm",
    generateBundle(_options, bundle) {
      for (const fileName of Object.keys(bundle)) {
        if (fileName.includes("ort-wasm-") && fileName.endsWith(".wasm")) {
          delete bundle[fileName];
        }
      }
    },
  };
}

export default defineConfig({
  // Relative base allows deploying seamlessly to GitHub Pages subpaths (/repo-name/)
  // as well as root domains (Cloudflare Pages, Netlify, Vercel).
  base: "./",
  plugins: [stripOversizedOrtWasm()],
  worker: {
    format: "es",
  },
  build: {
    target: "es2022",
    outDir: "dist",
    sourcemap: false,
    rollupOptions: {
      input: {
        main: "index.html",
        upload: "upload.html",
        chat: "chat.html",
      },
    },
  },
  optimizeDeps: {
    exclude: ["@huggingface/transformers"],
  },
});
