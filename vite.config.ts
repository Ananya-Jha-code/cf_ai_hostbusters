import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import agents from "agents/vite";

// The e2e server (playwright.config.ts) keeps its local state apart from
// `npm run dev`'s, so test visitors do not pile up in the dev data.
const persistPath = process.env.HB_PERSIST_DIR;

export default defineConfig({
  plugins: [
    agents(),
    react(),
    cloudflare(
      persistPath ? { persistState: { path: persistPath } } : undefined
    ),
    tailwindcss()
  ],
  // Vite's dev server adds CORS headers (it reflects localhost origins and
  // answers preflights) before requests reach the Worker. Production has
  // no CORS: the UI is same-origin. Turn it off so dev matches.
  server: { cors: false }
});
