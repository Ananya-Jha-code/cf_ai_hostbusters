import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import agents from "agents/vite";

export default defineConfig({
  plugins: [agents(), react(), cloudflare(), tailwindcss()],
  // Vite's dev server adds CORS headers (it reflects localhost origins and
  // answers preflights) before requests reach the Worker. Production has
  // no CORS: the UI is same-origin. Turn it off so dev matches.
  server: { cors: false }
});
