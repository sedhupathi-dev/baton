import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In development the UI runs on Vite and the API on `baton serve` (BATON_DEV_API, default 127.0.0.1:4700).
const api = process.env.BATON_DEV_API ?? "http://127.0.0.1:4700";

export default defineConfig(({ command }) => {
  // A build is always the one people get. Vitest sets NODE_ENV to "test", which would bundle React's development version.
  if (command === "build") process.env.NODE_ENV = "production";
  return {
    plugins: [react()],
    build: { outDir: "dist", emptyOutDir: true },
    server: { proxy: { "/api": { target: api, ws: true, changeOrigin: false } } },
  };
});
