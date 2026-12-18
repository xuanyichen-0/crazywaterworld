import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Only the migrated pages run React in the browser. The existing server still
// owns the HTML shell, HTTP API, account queues and SSE connection.
export default defineConfig({
  plugins: [react()],
  base: "/ui/",
  build: {
    outDir: "src/ui/dist/client",
    emptyOutDir: true,
    target: "es2022",
    // 产物由 ui-assets.mjs 以预压缩 + ETag + immutable 长缓存提供，
    // 不需要 source map 与构建期体积统计；显式关闭可缩短重建时间、减小产物。
    cssMinify: true,
    sourcemap: false,
    reportCompressedSize: false,
    rolldownOptions: {
      input: fileURLToPath(
        new URL("./src/ui/client/entry.ts", import.meta.url),
      ),
      output: {
        entryFileNames: "console-client.js",
        chunkFileNames: "chunks/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
});
