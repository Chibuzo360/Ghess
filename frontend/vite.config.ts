import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  base: "./",
  // the relayer SDK loads its own wasm files, so it must not be pre-bundled
  optimizeDeps: { exclude: ["@zama-fhe/relayer-sdk"] },
  build: { target: "es2022", chunkSizeWarningLimit: 6000 },
  worker: { format: "es" },
});
