# Deploying MEGA-SPEC to GitHub Pages

MEGA-SPEC is a static site, so GitHub Pages hosts it free over HTTPS. This guide uses
**GitHub Actions** (no branch juggling). It's a one-time setup; afterward every push to
`main` rebuilds and redeploys automatically, and the installed app auto-updates.

---

## 0. First, the base path — the one thing that breaks PWAs

Open `vite.config.js` and check the `REPO` constant:

- Repo named **`mega-spec`** → leave `REPO = "mega-spec"`.
  URL becomes `https://<you>.github.io/mega-spec/`.
- **Different repo name** → set `REPO = "<that-exact-name>"` (case-sensitive).
- **User page** (`<you>.github.io`) or a **custom domain** → set `REPO = ""`.

Wrong value = blank screen / 404 on `/assets/…` on the live site. The manifest, service
worker, and icons all inherit this automatically, so this is the only host-specific knob.

> Sanity-check locally first: `npm install && npm run build && npm run preview`, then open
> the printed URL (it includes the base path). If it works there, it'll work on Pages.

---

## 1. Create the repo and push

Create a new **empty** repo on github.com (no README/.gitignore — the project has them),
then from the project folder:

```bash
git init
git add .
git commit -m "MEGA-SPEC"
git branch -M main
git remote add origin https://github.com/<you>/mega-spec.git
git push -u origin main
```

## 2. The deploy workflow is already included

It lives at `.github/workflows/deploy.yml` (runs `npm ci` → `npm run build` → publishes
`dist/`). Nothing to do unless you want to change it.

## 3. Turn on Pages

Repo → **Settings → Pages → Build and deployment → Source: GitHub Actions**.

## 4. Watch it deploy

**Actions** tab → the "Deploy to GitHub Pages" run. Green check = live. The URL is shown
in the deploy step (and under Settings → Pages).

## 5. Open it

- **MacBook:** any browser → `https://<you>.github.io/mega-spec/`.
- **iPhone:** open that URL in **Safari**.

## 6. Install on your iPhone

Safari → **Share → Add to Home Screen**. It launches full-screen with the fan-deck icon
and runs offline.

---

## First-run notes

- **Camera** — the first "Use camera" tap triggers iOS's "MEGA-SPEC would like to access
  the Camera" prompt. Tap **Allow**. Rear camera is used by default. (Camera only appears
  on the phone; the MacBook is upload-only by design.)
- **Downloads** — CSV/PNG save to Files / Downloads automatically (the in-app "preview/copy"
  fallback only appears inside the Claude chat sandbox, never on the deployed site).
- **Tier-B formats** (HEIC / PDF / TIFF / SVG) — the first time you open each format, its
  decoder downloads once (while online), then is cached. HEIC matters most: iPhone photos
  are HEIC by default.
- **Offline** — works after the first load. Tier-B formats work offline only **after** the
  first online use of that format (that's what caches the decoder).

## Updating later

Push to `main` → the Action rebuilds and redeploys → the service worker picks up the new
version on next launch (set to auto-update).

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Blank page, 404s on `/assets/…` | `REPO` in `vite.config.js` doesn't match the actual repo name. |
| Camera never prompts | Must be opened from the `https://` URL (not a local file); then tap Allow. |
| HEIC/PDF fails while offline | Open one of that format **once while online** to cache its decoder. |
| Action fails on `npm ci` | Commit `package-lock.json` (it's included) so versions resolve exactly. |

## Manual alternative (no Actions)

```bash
npm install
npm run build
npx gh-pages -d dist        # or commit dist/ to a gh-pages branch yourself
```
Then set Settings → Pages → Source to the `gh-pages` branch. The Actions method above is
preferred.
