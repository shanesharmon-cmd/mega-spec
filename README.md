# MEGA-SPEC

A client-side color extractor and fashion/print color-system matcher. Pull a palette from
an image (upload or — on phones — the camera), get exact conversions (HEX, RGB, sRGB, CMYK,
Lab, Adobe RGB), and approximate nearest matches in Pantone PMS, Pantone TCX, HKS, and
Trumatch. Runs fully in the browser — no backend, no tracking, no network after load.

Built as a React + Vite + Tailwind PWA: installable, offline-capable, and free to host on
GitHub Pages. Same codebase serves iPhone and MacBook (camera is phone-only by design).

## Run locally
```bash
npm install
npm run dev        # http://localhost:5173/mega-spec/
```

## Build
```bash
npm run build      # static site → dist/
npm run preview    # serve the production build locally (at the base path)
```

## Deploy
See **[DEPLOY.md](./DEPLOY.md)** for step-by-step GitHub Pages instructions.

⚠️ Before deploying, set the base path: open `vite.config.js` and set `REPO` to your repo
name (or `""` for a user page / custom domain). This is the only host-specific setting.

## What's included
- Image upload + (phone) camera capture, rear camera by default
- Tier-A decode (JPG/PNG/GIF/WebP/BMP/AVIF) + lazy-loaded Tier-B (HEIC/PDF/TIFF/SVG)
- Palette extraction (1–12 colors), six color conversions, CIEDE2000 nearest matching
- Per-color / per-system match selection, CSV + PNG export
- PWA: manifest, icons, service worker (offline app shell; decoders cached on first use)

## Notes
- No persistence — every session is fresh.
- Match percentages are approximate and unofficial (a Delta E guide, not Pantone data).
- Backlog: region crop, Pantone FHI/DIC/Toyo, PSD/DOCX/PPTX, RAW/EPS/AI (see BACKLOG.md).
