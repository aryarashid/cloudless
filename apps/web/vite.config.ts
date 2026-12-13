/// <reference types="vitest/config" />
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const SERVER_URL = "http://127.0.0.1:4317";

// Resolved without node:path so the config typechecks with the DOM lib alone.
const srcDir = decodeURIComponent(new URL("./src", import.meta.url).pathname).replace(
  /^\/([A-Za-z]:\/)/,
  "$1",
);

export default defineConfig({
  // Relative asset URLs, so the built page also loads from a file or custom protocol in Electron.
  base: "./",
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { "~": srcDir },
  },
  server: {
    port: 5173,
    strictPort: false,
    proxy: {
      "/api": { target: SERVER_URL, changeOrigin: true },
      "/v1": { target: SERVER_URL, changeOrigin: true },
      "/visual-frame": { target: SERVER_URL, changeOrigin: true },
    },
  },
  // Vitest blanks stylesheets by default. The colour-token checks read index.css as text.
  test: {
    css: { include: [/index\.css/] },
    exclude: ["**/node_modules/**", "**/.git/**", "**/dist/**"],
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return;
          if (/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(?:react|react-dom|scheduler)\//.test(id)) {
            return "vendor-react";
          }
          if (/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(?:react-markdown|remark-|rehype-|micromark|mdast-|hast-|unist-|unified|vfile|property-information|zwitch|decode-named-character-reference|character-entities|comma-separated-tokens|space-separated-tokens|html-url-attributes|ccount|escape-string-regexp|markdown-table|longest-streak|devlop|trim-lines)/.test(id)) {
            return "vendor-markdown";
          }
          if (/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(?:@base-ui\/|@floating-ui\/|tabbable|tailwind-merge)/.test(id)) {
            return "vendor-ui";
          }
        },
        // Tesseract appends the language code and extension to a directory URL.
        assetFileNames: (asset) => asset.names.includes("eng.traineddata.gz")
          ? "assets/ocr-eng-1.0.0/eng.traineddata.gz" : "assets/[name]-[hash][extname]",
      },
    },
    chunkSizeWarningLimit: 600,
  },
});
