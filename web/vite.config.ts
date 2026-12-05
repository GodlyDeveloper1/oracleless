import { defineConfig } from "vite";
import { resolve } from "path";
export default defineConfig({
  define: { "process.env": {}, global: "globalThis" },
  build: { target: "es2022", rollupOptions: { input: { main: resolve(__dirname, "index.html"), deploy: resolve(__dirname, "deploy.html") } } },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
});
