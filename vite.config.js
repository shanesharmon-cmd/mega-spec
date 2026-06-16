import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";

// ─────────────────────────────────────────────────────────────────────────────
// GitHub Pages base path — THE ONE THING TO GET RIGHT.
//
// PROJECT page  https://<user>.github.io/<repo>/  → REPO = "<repo>" (case-sensitive)
// USER page     https://<user>.github.io/         → REPO = ""
// custom domain                                   → REPO = ""
//
// Wrong value = blank screen / 404 assets on the live site. The PWA service
// worker and manifest below inherit this base automatically.
// ─────────────────────────────────────────────────────────────────────────────
const REPO = "mega-spec";

export default defineConfig({
  base: REPO ? `/${REPO}/` : "/",
  plugins: [
    react(),
    VitePWA({
      registerType: "autoUpdate",
      injectRegister: "auto",
      includeAssets: [
        "favicon-32.png",
        "favicon-16.png",
        "apple-touch-icon-180x180.png",
      ],
      manifest: {
        name: "MEGA-SPEC",
        short_name: "MEGA-SPEC",
        description:
          "Extract color palettes from images and match them to fashion/print color systems.",
        theme_color: "#0a0a0a",
        background_color: "#0a0a0a",
        display: "standalone",
        orientation: "any",
        icons: [
          { src: "pwa-192x192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "pwa-512x512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          { src: "maskable-icon-512x512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
        ],
      },
      workbox: {
        // Precache only the app shell (main bundle + datasets-in-JS + icons).
        // The heavy Tier-B decoder chunks (pdf.js, heic2any, UTIF, pdf worker)
        // are loaded on demand and runtime-cached the first time a user opens
        // that format online, then served offline thereafter — so first load
        // stays light instead of pulling ~3 MB up front.
        globPatterns: ["**/*.{js,css,html,ico,svg,png,webmanifest}"],
        globIgnores: ["**/pdf-*.js", "**/heic2any-*.js", "**/UTIF-*.js", "**/workbox-*.js"],
        runtimeCaching: [
          {
            urlPattern: ({ url }) => /\/assets\/.+\.(?:js|mjs|wasm)$/.test(url.pathname),
            handler: "CacheFirst",
            options: {
              cacheName: "megaspec-decoders",
              expiration: { maxEntries: 30, maxAgeSeconds: 60 * 60 * 24 * 90 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
        ],
      },
    }),
  ],
});
