import React, { useRef, useState, useEffect, useMemo, createContext, useContext } from "react";
import { Upload, Camera, Download, Lock, AlertTriangle, X, Check, ChevronDown, Copy } from "lucide-react";

/* ─ clipboard (F6): async API, with execCommand + iOS fallback for sandboxed/older contexts ─ */
const CopyCtx = createContext(() => {});

function legacyCopy(text) {
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "0";
    ta.style.left = "0";
    ta.style.opacity = "0";
    ta.style.fontSize = "16px";
    document.body.appendChild(ta);
    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent || "");
    if (isIOS) {
      ta.contentEditable = "true";
      ta.readOnly = false;
      const range = document.createRange();
      range.selectNodeContents(ta);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      ta.setSelectionRange(0, text.length);
    } else {
      ta.select();
    }
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch (e) {
    return false;
  }
}

async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) {}
  return legacyCopy(text);
}

/**
 * MEGA-SPEC — Phase 3
 *  ✅ Shell · ✅ F1 Upload (Tier A) · ✅ F3 Palette extraction (median-cut + merge + diverse pick)
 *  ⏳ F2 Camera · F4 Conversions · F5 Match · F6 Copy · F7 Export · (Crop: backlog)
 *
 * DEVIATION (flagged): extraction runs on the main thread for now; moves into a
 * Web Worker at F5 where the Delta E loop needs it. Fast here on the 512px copy.
 */

/* ───────────────────────── imageDecoder (F1) ───────────────────────── */

const WORK_MAX_EDGE = 512;
const PREVIEW_MAX_EDGE = 1024;

const ERRORS = {
  unsupported: { text: "Can't read that format. Supported: JPG, PNG, GIF, WebP, BMP, AVIF, SVG, PDF, TIFF, HEIC." },
  blank: { text: "No colors found in this image." },
  decodeFail: { text: "Couldn't open this file — it may be corrupt or too large." },
  cameraDenied: { text: "Camera access is off. Allow it in your browser settings, or upload a file instead." },
  cameraUnavailable: { text: "No camera available here — try uploading a file." },
};

const HAS_CAMERA = (() => {
  try {
    const md = navigator.mediaDevices;
    if (!md || !md.getUserMedia) return false;
    const coarse = !!(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
    const uaMobile = /iPhone|iPod|Android/i.test(navigator.userAgent || "");
    return coarse || uaMobile;
  } catch (e) { return false; }
})();

function classify(file) {
  const t = (file.type || "").toLowerCase();
  const ext = (file.name.split(".").pop() || "").toLowerCase();
  const aMime = ["image/jpeg", "image/jpg", "image/png", "image/gif", "image/webp", "image/bmp", "image/avif"];
  const aExt = ["jpg", "jpeg", "png", "gif", "webp", "bmp", "avif"];
  const bMime = ["image/svg+xml", "application/pdf", "image/tiff", "image/heic", "image/heif"];
  const bExt = ["svg", "pdf", "tif", "tiff", "heic", "heif"];
  if (aMime.includes(t) || aExt.includes(ext)) return "A";
  if (bMime.includes(t) || bExt.includes(ext)) return "B";
  return "unsupported";
}

function fit(w, h, max) {
  const s = Math.min(1, max / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)) };
}

function drawTo(bitmap, max) {
  const { w, h } = fit(bitmap.width, bitmap.height, max);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0, w, h);
  return { canvas, ctx, w, h };
}

function bKind(file) {
  const t = (file.type || "").toLowerCase();
  const ext = (file.name.split(".").pop() || "").toLowerCase();
  if (t === "image/heic" || t === "image/heif" || ext === "heic" || ext === "heif") return "heic";
  if (t === "application/pdf" || ext === "pdf") return "pdf";
  if (t === "image/tiff" || ext === "tif" || ext === "tiff") return "tiff";
  if (t === "image/svg+xml" || ext === "svg") return "svg";
  return null;
}

async function loadHeic(file) {
  const mod = await import("heic2any");
  const heic2any = mod.default || mod;
  const out = await heic2any({ blob: file, toType: "image/jpeg", quality: 0.92 });
  const blob = Array.isArray(out) ? out[0] : out;
  return await createImageBitmap(blob);
}

async function loadPdf(file) {
  const pdfjs = await import("pdfjs-dist");
  const workerUrl = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  const buf = await file.arrayBuffer();
  const pdf = await pdfjs.getDocument({ data: buf }).promise;
  const page = await pdf.getPage(1);
  const base = page.getViewport({ scale: 1 });
  const scale = Math.max(0.5, Math.min(2, 1600 / Math.max(base.width, base.height)));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  return canvas;
}

async function loadTiff(file) {
  const mod = await import("utif");
  const UTIF = mod.default || mod;
  const buf = await file.arrayBuffer();
  const ifds = UTIF.decode(buf);
  UTIF.decodeImage(buf, ifds[0]);
  const rgba = UTIF.toRGBA8(ifds[0]);
  const imageData = new ImageData(new Uint8ClampedArray(rgba), ifds[0].width, ifds[0].height);
  return await createImageBitmap(imageData);
}

async function loadSvg(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = "async";
    await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error("svg")); img.src = url; });
    const w = img.naturalWidth || img.width || 1024;
    const h = img.naturalHeight || img.height || 1024;
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    canvas.getContext("2d", { willReadFrequently: true }).drawImage(img, 0, 0, w, h);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function decodeTierB(file) {
  const kind = bKind(file);
  try {
    if (kind === "heic") return await loadHeic(file);
    if (kind === "pdf") return await loadPdf(file);
    if (kind === "tiff") return await loadTiff(file);
    if (kind === "svg") return await loadSvg(file);
  } catch (e) { /* fall through to decodeFail */ }
  const err = new Error("tierb");
  err.code = "decodeFail";
  throw err;
}

async function decodeToWorking(file) {
  let bitmap;
  if (classify(file) === "B") {
    bitmap = await decodeTierB(file);
  } else {
    try {
      bitmap = await createImageBitmap(file);
    } catch {
      const e = new Error("decode");
      e.code = "decodeFail";
      throw e;
    }
  }
  const ow = bitmap.width, oh = bitmap.height;
  const preview = drawTo(bitmap, PREVIEW_MAX_EDGE);
  const previewUrl = preview.canvas.toDataURL("image/png");
  const work = drawTo(bitmap, WORK_MAX_EDGE);
  bitmap.close && bitmap.close();
  const imageData = work.ctx.getImageData(0, 0, work.w, work.h);

  let opaque = false;
  const d = imageData.data;
  for (let i = 3; i < d.length; i += 4) { if (d[i] !== 0) { opaque = true; break; } }
  if (!opaque) { const e = new Error("blank"); e.code = "blank"; throw e; }

  return { imageData, previewUrl, width: ow, height: oh };
}

/* ───────────────────────── colorExtractor (F3) ─────────────────────────
 * Pipeline: median-cut into many fine bins → drop white/black (optional) →
 * merge near-duplicates → score by population × chroma boost → pick `count`
 * distinct colors (suppress near-duplicates, fill if short). This surfaces
 * small saturated accents instead of stacking near-identical neutrals.
 */

const MAX_SAMPLES = 16000;
const FINE_BINS = (n) => Math.max(n * 5, 64); // enough bins that small accents get their own candidate
const MERGE_DIST = 46;     // near-duplicate threshold (redmean)
const FAMILY_DIST = 22;    // "new color family" threshold (lightness-weighted Lab)
const CHROMA_BOOST = 1.0;  // how hard saturated colors are favored as family reps
const L_WEIGHT = 0.35;     // down-weight lightness so dark brown + light tan = one family

function samplePixels(imageData) {
  const { data, width, height } = imageData;
  const total = width * height;
  const stride = Math.max(1, Math.floor(total / MAX_SAMPLES));
  const px = [];
  for (let i = 0; i < total; i += stride) {
    const o = i * 4;
    if (data[o + 3] < 125) continue;
    px.push([data[o], data[o + 1], data[o + 2]]);
  }
  return px;
}

function channelRanges(box) {
  let rmin = 255, rmax = 0, gmin = 255, gmax = 0, bmin = 255, bmax = 0;
  for (const p of box) {
    if (p[0] < rmin) rmin = p[0]; if (p[0] > rmax) rmax = p[0];
    if (p[1] < gmin) gmin = p[1]; if (p[1] > gmax) gmax = p[1];
    if (p[2] < bmin) bmin = p[2]; if (p[2] > bmax) bmax = p[2];
  }
  return [rmax - rmin, gmax - gmin, bmax - bmin];
}

function medianCut(pixels, target) {
  let boxes = [pixels];
  while (boxes.length < target) {
    let idx = -1, best = -1;
    for (let i = 0; i < boxes.length; i++) {
      if (boxes[i].length < 2) continue;
      const r = channelRanges(boxes[i]);
      const m = Math.max(r[0], r[1], r[2]);
      if (m > best) { best = m; idx = i; }
    }
    if (idx === -1) break;
    const box = boxes[idx];
    const r = channelRanges(box);
    const ch = r[0] >= r[1] && r[0] >= r[2] ? 0 : r[1] >= r[2] ? 1 : 2;
    box.sort((a, b) => a[ch] - b[ch]);
    const mid = box.length >> 1;
    boxes.splice(idx, 1, box.slice(0, mid), box.slice(mid));
  }
  return boxes;
}

function avg(box) {
  let r = 0, g = 0, b = 0;
  for (const p of box) { r += p[0]; g += p[1]; b += p[2]; }
  const n = box.length || 1;
  return [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
}

const toHex = (r, g, b) =>
  "#" + [r, g, b].map((x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();

// redmean distance — cheap, used only for merging near-identical bins.
function rmDist(a, b) {
  const rm = (a[0] + b[0]) / 2;
  const dr = a[0] - b[0], dg = a[1] - b[1], db = a[2] - b[2];
  return Math.sqrt((2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db);
}
const chroma = (c) => (Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2])) / 255;
const isNearWhite = (c) => Math.min(c[0], c[1], c[2]) >= 235;
const isNearBlack = (c) => Math.max(c[0], c[1], c[2]) <= 22;

/* colorMath (F4) — sRGB is the working space.
 * HEX/RGB/sRGB exact; Lab + Adobe RGB use standard colorimetric transforms;
 * CMYK is a naive device approximation (no ICC profile). */
function srgbLin(v) { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }

function srgbToXyz([R, G, B]) {
  const r = srgbLin(R), g = srgbLin(G), b = srgbLin(B);
  return [
    r * 0.4124564 + g * 0.3575761 + b * 0.1804375,
    r * 0.2126729 + g * 0.7151522 + b * 0.0721750,
    r * 0.0193339 + g * 0.1191920 + b * 0.9503041,
  ];
}

const D65 = [0.95047, 1.0, 1.08883];

function xyzToLab([X, Y, Z]) {
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(X / D65[0]), fy = f(Y / D65[1]), fz = f(Z / D65[2]);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
function srgbToLab(rgb) { return xyzToLab(srgbToXyz(rgb)); }

// XYZ(D65) -> Adobe RGB (1998), gamma 2.19921875, returned 8-bit.
function srgbToAdobe(rgb) {
  const [X, Y, Z] = srgbToXyz(rgb);
  const r = X * 2.0413690 + Y * -0.5649464 + Z * -0.3446944;
  const g = X * -0.9692660 + Y * 1.8760108 + Z * 0.0415560;
  const b = X * 0.0134474 + Y * -0.1183897 + Z * 1.0154096;
  const enc = (v) => Math.round(Math.pow(Math.min(1, Math.max(0, v)), 1 / 2.19921875) * 255);
  return [enc(r), enc(g), enc(b)];
}

function rgbToCmyk([r, g, b]) {
  const R = r / 255, G = g / 255, B = b / 255;
  const k = 1 - Math.max(R, G, B);
  if (k >= 1 - 1e-9) return [0, 0, 0, 100];
  return [
    Math.round(((1 - R - k) / (1 - k)) * 100),
    Math.round(((1 - G - k) / (1 - k)) * 100),
    Math.round(((1 - B - k) / (1 - k)) * 100),
    Math.round(k * 100),
  ];
}

function conversionsFor(rgb) {
  return {
    hex: toHex(rgb[0], rgb[1], rgb[2]),
    rgb,
    srgb: rgb.map((v) => v / 255),
    cmyk: rgbToCmyk(rgb),
    lab: srgbToLab(rgb),
    adobe: srgbToAdobe(rgb),
  };
}

// Lightness-weighted Lab distance: family separation by hue/chroma, not brightness.
function labDist(a, b) {
  const dL = (a[0] - b[0]) * L_WEIGHT, da = a[1] - b[1], db = a[2] - b[2];
  return Math.sqrt(dL * dL + da * da + db * db);
}
function minLabDist(c, chosen) {
  let m = Infinity;
  for (const o of chosen) { const d = labDist(c.lab, o.lab); if (d < m) m = d; }
  return m;
}

function mergeClose(cands, thr) {
  const items = cands.map((c) => ({ rgb: c.rgb.slice(), pop: c.pop }));
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < items.length && !merged; i++) {
      for (let j = i + 1; j < items.length; j++) {
        if (rmDist(items[i].rgb, items[j].rgb) < thr) {
          const a = items[i], b = items[j], tp = a.pop + b.pop;
          a.rgb = [
            Math.round((a.rgb[0] * a.pop + b.rgb[0] * b.pop) / tp),
            Math.round((a.rgb[1] * a.pop + b.rgb[1] * b.pop) / tp),
            Math.round((a.rgb[2] * a.pop + b.rgb[2] * b.pop) / tp),
          ];
          a.pop = tp;
          items.splice(j, 1);
          merged = true;
          break;
        }
      }
    }
  }
  return items;
}

// Coverage first, then fill. Every distinct family gets a slot before any
// second variation of an already-covered color.
function selectByCoverage(cands, count) {
  if (!cands.length) return [];
  const remaining = [...cands].sort((a, b) => b.score - a.score);
  const chosen = [remaining.shift()]; // seed = most dominant

  // Coverage: most dominant candidate that opens a NEW family.
  while (chosen.length < count && remaining.length) {
    let pick = null, pickScore = -1;
    for (const c of remaining) {
      if (minLabDist(c, chosen) >= FAMILY_DIST && c.score > pickScore) { pickScore = c.score; pick = c; }
    }
    if (!pick) break; // all distinct families covered
    chosen.push(pick);
    remaining.splice(remaining.indexOf(pick), 1);
  }

  // Fill: remaining slots by dominance (merge already removed true duplicates).
  for (const c of remaining) {
    if (chosen.length >= count) break;
    chosen.push(c);
  }
  return chosen;
}

function extractPalette(imageData, count, opts) {
  const ignoreWhite = !!(opts && opts.ignoreWhite);
  const ignoreBlack = !!(opts && opts.ignoreBlack);
  const px = samplePixels(imageData);
  if (!px.length) return [];

  const fine = medianCut(px, FINE_BINS(count)).filter((b) => b.length).map((b) => ({ rgb: avg(b), pop: b.length }));

  let cands = fine.filter((c) => {
    if (ignoreWhite && isNearWhite(c.rgb)) return false;
    if (ignoreBlack && isNearBlack(c.rgb)) return false;
    return true;
  });
  if (!cands.length) cands = fine;

  cands = mergeClose(cands, MERGE_DIST);
  cands.forEach((c) => { c.lab = srgbToLab(c.rgb); c.score = c.pop * (1 + CHROMA_BOOST * chroma(c.rgb)); });

  // Display in selection order: distinct families first, variations after.
  return selectByCoverage(cands, count).map((c) => ({ rgb: c.rgb, hex: toHex(c.rgb[0], c.rgb[1], c.rgb[2]) }));
}

/* matchEngine + bundled libraries (F5) — datasets from public repos.
 * PMS Coated, TCX (with numeric codes + names), Trumatch, HKS.
 * Approximate / unofficial, personal use. Matching: CIEDE2000 on Lab. */
const SYSTEM_META = {
  pms: { label: "Pantone PMS (Coated)", prefix: "PANTONE ", sel: "Pantone PMS", n: 5 },
  tcx: { label: "Pantone TCX (Textile)", prefix: "", sel: "Pantone TCX", n: 5 },
  hks: { label: "HKS", prefix: "HKS ", sel: "HKS", n: 3 },
  trumatch: { label: "Trumatch", prefix: "TRUMATCH ", sel: "Trumatch", n: 3 },
};
const SYSTEM_ORDER = ["pms", "tcx", "hks", "trumatch"];

const PACKED = {"pms": "100 C||FFE966;101 C||FFEA4F;10101 C||D4D4D4;10102 C||C2C8C6;10103 C||B9BCBB;10104 C||ADB1B4;10105 C||ABAEB0;10106 C||B0AA77;10107 C||B1AB64;10108 C||B5AB53;10109 C||B7AA41;10110 C||BDA92A;10111 C||C8B112;10112 C||ACAA8A;10113 C||AEA76F;10114 C||B1A85E;10115 C||B7A64E;10116 C||BCA53A;10117 C||C1A425;10118 C||B0A36F;10119 C||B8A25E;10120 C||BB9D4C;10121 C||BD9938;10122 C||C69626;10123 C||CD930B;10124 C||B0A378;10125 C||AE9D64;10126 C||AE9652;10127 C||B29246;10128 C||B88C35;10129 C||BF852A;10130 C||B28F71;10131 C||B3855D;10132 C||B47D4E;10133 C||AE713B;10134 C||AD6931;10135 C||A96021;10136 C||AE9B89;10137 C||B18F75;10138 C||AF8260;10139 C||AC794E;10140 C||AD7143;10141 C||A56534;10142 C||B88D6C;10143 C||BD845B;10144 C||C27B49;10145 C||C7743A;10146 C||C96A29;10147 C||CD6318;10148 C||BA877B;10149 C||BD7B6B;10150 C||C06D58;10151 C||C26448;10152 C||C85B39;10153 C||CC532C;10154 C||AE9691;10155 C||B2877C;10156 C||B3776D;10157 C||B0695B;10158 C||B15C4E;10159 C||B45143;10160 C||B87E8F;10161 C||BC7082;10162 C||BE6276;10163 C||BF5565;10164 C||C34D59;10165 C||C94249;10166 C||B27C95;10167 C||B26C8B;10168 C||B55E7C;10169 C||B34D71;10170 C||B54164;10171 C||B93156;10172 C||A37D9C;10173 C||A26E95;10174 C||A4628C;10175 C||A15284;10176 C||A7457A;10177 C||AC3670;10178 C||AE8CA4;10179 C||AD7D9D;10180 C||AC7197;10181 C||AD6590;10182 C||AF5688;10183 C||B54880;10184 C||AA91AA;10185 C||AA85A8;10186 C||A976A1;10187 C||AA699C;10188 C||AF5D99;10189 C||AE5093;10190 C||9D96A0;10191 C||948894;10192 C||8C7987;10193 C||836B7B;10194 C||755C6F;10195 C||6D4E5F;10196 C||A091A8;10197 C||9F7F9E;10198 C||9B6D96;10199 C||945D8B;102 C||FFE119;10200 C||964F85;10201 C||914179;10202 C||9A80A1;10203 C||926D95;10204 C||8C618C;10205 C||835283;10206 C||81477D;10207 C||793772;10208 C||9F8DA8;10209 C||9A7CA4;10210 C||936F9E;10211 C||8F619B;10212 C||8C5796;10213 C||834690;10214 C||8C7DA5;10215 C||7F6EA3;10216 C||72619E;10217 C||664F97;10218 C||5A4192;10219 C||4C3088;10220 C||9693AB;10221 C||8F87A6;10222 C||847CA2;10223 C||7B70A1;10224 C||73649E;10225 C||6A599A;10226 C||9394AD;10227 C||8889A7;10228 C||8280A6;10229 C||7373A1;10230 C||68689D;10231 C||585B9A;10232 C||7E82A3;10233 C||6E759C;10234 C||616495;10235 C||53578E;10236 C||494A88;10237 C||4B4F8B;10238 C||838AA9;10239 C||757FAC;10240 C||6070A4;10241 C||52639F;10242 C||41559E;10243 C||304897;10244 C||6587A9;10245 C||507AA8;10246 C||346BA4;10247 C||1B5E9D;10248 C||005199;10249 C||004494;10250 C||8D9DAE;10251 C||7C93AC;10252 C||6886AB;10253 C||5A7BA9;10254 C||436FA6;10255 C||2D62A2;10256 C||7594AC;10257 C||658AAC;10258 C||4F80AC;10259 C||3977A8;10260 C||1D6CA9;10261 C||0060A5;10262 C||889CA5;10263 C||738D9A;10264 C||5C7E91;10265 C||4C7286;10266 C||3A667E;10267 C||255B71;10268 C||6D9AAD;10269 C||5291AD;10270 C||3D89AD;10271 C||0980A9;10272 C||0079AB;10273 C||006EA9;10274 C||6EA0AF;10275 C||549AB0;10276 C||3494AE;10277 C||008EAD;10278 C||0089AF;10279 C||0085B3;10280 C||779FA6;10281 C||6196A1;10282 C||49909C;10283 C||2F8A98;10284 C||00818F;10285 C||00798A;10286 C||74A3A7;10287 C||61A0A5;10288 C||409EA5;10289 C||149AA1;10290 C||00969D;10291 C||009197;10292 C||7BA9A5;10293 C||67A6A0;10294 C||52A39A;10295 C||32A193;10296 C||00A08F;10297 C||009E88;10298 C||86A289;10299 C||769C7C;103 C||CBA80F;10300 C||689971;10301 C||599665;10302 C||469058;10303 C||2B8A4D;10304 C||8EA484;10305 C||83A174;10306 C||769E68;10307 C||68975B;10308 C||5A9450;10309 C||499141;10310 C||96A195;10311 C||869582;10312 C||7A8E77;10313 C||6D8267;10314 C||61785A;10315 C||556F50;10316 C||99A980;10317 C||92A86F;10318 C||85A560;10319 C||7EA452;10320 C||75A646;10321 C||67A335;10322 C||A8AC79;10323 C||A2A863;10324 C||A2A955;10325 C||9CA744;10326 C||96A633;10327 C||94AA21;10328 C||999E7D;10329 C||8E986C;10330 C||848E5B;10331 C||7C8650;10332 C||727F43;10333 C||677636;10334 C||9D9985;10335 C||969176;10336 C||8F8665;10337 C||867C58;10338 C||7E754C;10339 C||756B3D;10340 C||A1947F;10341 C||9E8F71;10342 C||96845E;10343 C||8E7A51;10344 C||887243;10345 C||7E6836;10346 C||A8967E;10347 C||A28A6B;10348 C||9E815F;10349 C||987A4F;10350 C||927144;10351 C||8B6A37;10352 C||AB9F90;10353 C||A89278;10354 C||A68966;10355 C||A38058;10356 C||9C7849;10357 C||946D3C;10358 C||A68F7B;10359 C||A0876B;10360 C||9B7B5C;10361 C||92714D;10362 C||86643E;10363 C||7E5A31;10364 C||AA9888;10365 C||A7886F;10366 C||A37C5C;10367 C||9C704E;10368 C||96643F;10369 C||8E5933;10370 C||A39A92;10371 C||98897A;10372 C||927D6D;10373 C||866D5B;10374 C||7B604F;10375 C||715742;10376 C||948983;10377 C||8A7C74;10378 C||826E63;10379 C||796459;10380 C||6F5A4D;10381 C||614C3F;10382 C||938F92;10383 C||837D80;10384 C||766D71;10385 C||675F62;10386 C||575152;10387 C||4B4244;10388 C||8A9296;10389 C||778085;10390 C||687176;10391 C||5A6267;10392 C||4C5459;10393 C||40484D;10394 C||7D7C7A;10395 C||6E6D6A;10396 C||5F5B59;10397 C||514D4A;10398 C||433F3D;10399 C||353533;104 C||B5960E;10401 C||D08A25;10402 C||C48E4F;10403 C||AD8856;10404 C||AF916C;10405 C||B09774;10406 C||B69C7D;10407 C||B5A083;10408 C||B49279;10409 C||A67661;10410 C||A06C68;10411 C||B78480;10413 C||C64B4D;10414 C||BD295B;10415 C||B34244;10416 C||AC2A2E;10417 C||B23034;10418 C||8D3634;10419 C||BD8185;10420 C||AE7B8A;10421 C||9F4872;10422 C||853566;10423 C||8B4E83;10424 C||6D2969;10425 C||255292;10426 C||274777;10427 C||003F7F;10428 C||3A3C86;10429 C||3A2F70;10430 C||383061;10431 C||7FA1AB;10432 C||587C8B;10433 C||007599;10434 C||006084;10435 C||6F7883;10436 C||666E73;10437 C||4D735E;10438 C||53976A;10439 C||42947D;10440 C||008890;10441 C||006773;10442 C||375D62;10443 C||B7887D;10444 C||997A77;10445 C||997D7A;10446 C||9C8A87;10447 C||8B7E7E;10448 C||948F91;10449 C||B4BAB5;10450 C||ACAEAE;10451 C||737573;10452 C||636667;10453 C||535B5E;10454 C||4B4B4B;105 C||907B2B;106 C||FFE54D;107 C||FFE12D;108 C||FFDC1C;109 C||FFD013;110 C||E1AB11;111 C||AF890C;112 C||A28319;113 C||FFDE54;114 C||FFDD45;115 C||FFD92B;116 C||FFCC15;117 C||D0960A;118 C||B28408;119 C||8D7426;120 C||FFDC68;1205 C||FEE090;121 C||FFD85C;1215 C||FFD776;122 C||FFD045;1225 C||FFC748;123 C||FFC431;1235 C||FFB824;124 C||F0A80D;1245 C||CB901A;125 C||BA8409;1255 C||B28423;126 C||9F7517;1265 C||8B6A28;127 C||FCDE70;128 C||FBD451;129 C||F9CD42;130 C||F8A90E;131 C||D1890A;132 C||A57208;133 C||6E561C;134 C||FFD374;1345 C||FFCF88;135 C||FFC75B;1355 C||FFC671;136 C||FFBF43;1365 C||FFB34C;137 C||FFA30B;1375 C||FF9D22;138 C||E27B06;1385 C||D97806;139 C||B26C07;1395 C||9B5F19;140 C||76531F;1405 C||714E20;141 C||F8C861;142 C||F7BD4C;143 C||F8B53A;144 C||F38C0D;145 C||D47F08;146 C||AC6E16;147 C||765D2D;148 C||FFCA8B;1485 C||FFAD64;149 C||FFC17E;1495 C||FF9020;150 C||FFB25C;1505 C||FF6800;151 C||FF8107;152 C||EA7105;1525 C||BB4802;153 C||C36A19;1535 C||95450D;154 C||9D5A1C;1545 C||663919;155 C||F2CFA0;1555 C||FFB992;156 C||F1BD7E;1565 C||FFA06B;157 C||F0A257;1575 C||FF8033;158 C||EE7724;1585 C||FF6B15;159 C||D06118;1595 C||DC6119;160 C||A3561D;1605 C||AA5624;161 C||633E22;1615 C||8F4823;162 C||FFBFA3;1625 C||FFA38B;163 C||FF9D6E;1635 C||FF8E6F;164 C||FF8043;1645 C||FF6B3E;165 C||FF6A22;1655 C||FF4E00;166 C||E65206;1665 C||E04505;167 C||C2521E;1675 C||AD441E;168 C||773B1E;1685 C||843A1E;169 C||FFB3AA;170 C||FF8775;171 C||FF5E3A;172 C||FF4817;173 C||D24720;174 C||983822;175 C||6C342A;176 C||FFB1BC;1765 C||FFA5B4;1767 C||FBAFBF;177 C||FF828C;1775 C||FF8EA2;1777 C||FD647D;178 C||FF5B5E;1785 C||FB485F;1787 C||F6384C;1788 C||EF2837;179 C||E43D32;1795 C||D62830;1797 C||CE363C;180 C||BF3C35;1805 C||B22A2F;1807 C||A7373B;181 C||81312E;1815 C||7D2529;1817 C||663337;182 C||FABBCD;183 C||FE9DB3;184 C||F65374;185 C||E80E2B;186 C||CD182F;187 C||A91D2F;188 C||782430;189 C||F7A4BB;1895 C||F6B8D0;190 C||F7779A;1905 C||F59CBB;191 C||F1436E;1915 C||F15080;192 C||E51147;1925 C||E10A4D;193 C||C2173E;1935 C||C6073D;194 C||9C2842;1945 C||A7113D;195 C||7A3041;1955 C||8D183A;196 C||EEC8CE;197 C||E69CAE;198 C||E24A62;199 C||D90A32;200 C||BC0F2E;2001 C||FCE49A;2002 C||FEE17D;2003 C||FFE16A;2004 C||FFDC7D;2005 C||FFD783;2006 C||F0BC52;2007 C||E5A52B;2008 C||F4C171;2009 C||F4B563;201 C||9F2636;2010 C||FFAF14;2011 C||F29A35;2012 C||F49509;2013 C||FF9909;2014 C||BB6F01;2015 C||FCCFAA;2016 C||FFB575;2017 C||FCAC6F;2018 C||FF7705;2019 C||DC6C06;202 C||882934;2020 C||C05402;2021 C||A14A18;2022 C||FCAA8E;2023 C||FF9471;2024 C||FD7F58;2025 C||FF8A3E;2026 C||F8633D;2027 C||EF533F;2028 C||EE3800;2029 C||F38280;203 C||EBB5CC;2030 C||DD7974;2031 C||D96A66;2032 C||D35B57;2033 C||C94845;2034 C||E83F3C;2035 C||DA0F1A;2036 C||F8BFD7;2037 C||F198C8;2038 C||ED61A1;2039 C||E63D87;204 C||E681A7;2040 C||DD195B;2041 C||A22550;2042 C||702A3F;2043 C||E9C5D3;2044 C||E493B5;2045 C||DC75A0;2046 C||CD598A;2047 C||A74770;2048 C||963C64;2049 C||852E4D;205 C||E0497B;2050 C||ECD7E6;2051 C||DBC3D1;2052 C||C5A1B6;2053 C||B0809D;2054 C||9D728B;2055 C||8F5E79;2056 C||7D4965;2057 C||CE95B8;2058 C||B787AD;2059 C||B67CA2;206 C||D00838;2060 C||C76DA8;2061 C||AB5489;2062 C||B2488D;2063 C||A4347C;2064 C||DDA4D6;2065 C||D9A9DC;2066 C||CE91D3;2067 C||B96CC1;2068 C||AB54B7;2069 C||9E40AA;207 C||A70433;2070 C||882195;2071 C||C3B5DE;2072 C||B198D4;2073 C||A997D4;2074 C||8C6CBF;2075 C||8069BD;2076 C||7B5CB5;2077 C||5F43A3;2078 C||B29FBB;2079 C||967DA4;208 C||872141;2080 C||9375AB;2081 C||80609A;2082 C||724F91;2083 C||8A63C8;2084 C||743BB2;2085 C||D9CDE6;2086 C||998ECD;2087 C||917FD5;2088 C||745FC6;2089 C||604CBB;209 C||71293F;2090 C||533DB4;2091 C||341CA0;2092 C||B0ACD7;2093 C||A39BC4;2094 C||8781AE;2095 C||6D66B1;2096 C||5851A4;2097 C||5049BC;2098 C||2B2BA9;2099 C||ADA3C9;210 C||F7A2C9;2100 C||9A92CA;2101 C||7D77CF;2102 C||565BAF;2103 C||474DA8;2104 C||363B9B;2105 C||27257E;2106 C||ABB6CE;2107 C||8999BA;2108 C||7181A8;2109 C||5E6F99;211 C||F380B6;2110 C||53628E;2111 C||394F7E;2112 C||272167;2113 C||9CB0E3;2114 C||758DC6;2115 C||617ABB;2116 C||4E6BB2;2117 C||2D4B9B;2118 C||233778;2119 C||1E2F63;212 C||F05399;2120 C||B8CAE9;2121 C||82ACD9;2122 C||92AFE4;2123 C||6794DB;2124 C||5B7ED4;2125 C||2F64C8;2126 C||003EB2;2127 C||B4C9E0;2128 C||8EB7E6;2129 C||418FDC;213 C||E52479;2130 C||357AD3;2131 C||005DBE;2132 C||005AC1;2133 C||005AA7;2134 C||89A5CE;2135 C||698DBF;2136 C||7B95B8;2137 C||6281A9;2138 C||5D7793;2139 C||3D6895;214 C||CF1D6B;2140 C||265582;2141 C||7FBDE7;2142 C||71AEE4;2143 C||0688CB;2144 C||0069B8;2145 C||0052A8;2146 C||003A90;2147 C||002978;2148 C||5493B3;2149 C||3C83AA;215 C||AB1A58;2150 C||19759D;2151 C||006CA2;2152 C||006690;2153 C||00587E;2154 C||004982;2155 C||98B8CC;2156 C||83A8C3;2157 C||6D95B3;2158 C||5181A5;2159 C||41779C;216 C||7B2346;2160 C||316B92;2161 C||0B5A81;2162 C||9CA7B4;2163 C||819CAF;2164 C||7894A9;2165 C||628398;2166 C||4F748D;2167 C||4A6F88;2168 C||164A5D;2169 C||76B0D1;217 C||E6BDD9;2170 C||4F9BC6;2171 C||1AA2E1;2172 C||007ED1;2173 C||0085D3;2174 C||0078CD;2175 C||006DC6;2176 C||A1B7C1;2177 C||7BA1AE;2178 C||658F9D;2179 C||4A7B8C;218 C||E471B3;2180 C||356D7E;2181 C||205C6B;2182 C||024B5D;2183 C||0093BD;2184 C||0085D3;2185 C||0077A5;2186 C||004A87;2187 C||004776;2188 C||004369;2189 C||003349;219 C||D92483;2190 C||39B8E6;2191 C||00A4E1;2192 C||0091D9;2193 C||0091D9;2194 C||0088D6;2195 C||0079CD;2196 C||006AAF;2197 C||63D3E8;2198 C||24CAE4;2199 C||00BADC;220 C||A70B51;2200 C||00A9C6;2201 C||00AED6;2202 C||00A6DF;2203 C||0088AF;2204 C||A8CDD7;2205 C||81B3C4;2206 C||709FB3;2207 C||5D9CB2;2208 C||4989A3;2209 C||3F87A0;221 C||910A46;2210 C||005073;2211 C||699BA6;2212 C||488592;2213 C||29727B;2214 C||226F7A;2215 C||255664;2216 C||284E5A;2217 C||003C42;2218 C||6BB0BE;2219 C||4FA4B4;222 C||6A1E44;2220 C||3997A8;2221 C||068B9E;2222 C||008398;2223 C||00768D;2224 C||006C82;2225 C||6CD6E3;2226 C||1DCBDA;2227 C||4BBDCA;2228 C||00A6BF;2229 C||009EB7;223 C||EC99D0;2230 C||008DA2;2231 C||007C92;2232 C||6BB1B5;2233 C||50A8B0;2234 C||43A0A8;2235 C||08959E;2236 C||0A919E;2237 C||00858E;2238 C||006976;2239 C||00D0B7;224 C||E971BC;2240 C||00C1A2;2241 C||57A395;2242 C||01A578;2243 C||00957C;2244 C||12806F;2245 C||0D8556;2246 C||A8D6BE;2247 C||77BF9A;2248 C||73B790;2249 C||5DAA83;225 C||DF2695;2250 C||0BB176;2251 C||10AB6F;2252 C||1FA64D;2253 C||BFEACA;2254 C||ADDDB3;2255 C||8AD197;2256 C||5CC273;2257 C||22AC52;2258 C||1B8425;2259 C||147026;226 C||CE0F6D;2260 C||B5CDAE;2261 C||9CB993;2262 C||8DAB89;2263 C||769770;2264 C||6E9662;2265 C||5D7D52;2266 C||375628;2267 C||9EDF99;2268 C||7ED87E;2269 C||85CA6E;227 C||A90B60;2270 C||3FC650;2271 C||2DB937;2272 C||24981D;2273 C||297129;2274 C||D0DCB3;2275 C||C9DC97;2276 C||8FA750;2277 C||5F9522;2278 C||588025;2279 C||627D2C;228 C||8A1558;2280 C||506921;2281 C||DFE99F;2282 C||CCE797;2283 C||B0E164;2284 C||BBD681;2285 C||9DD84E;2286 C||85C915;2287 C||6AC315;2288 C||D1E37C;2289 C||CDD97D;229 C||662345;2290 C||B5DA28;2291 C||B1D41B;2292 C||9DC71D;2293 C||95C212;2294 C||80A90D;2295 C||E7EB8B;2296 C||DFE868;2297 C||C9DD20;2298 C||BDDB59;2299 C||ADD139;230 C||F3A7D7;2300 C||B0C244;2301 C||99AD21;2302 C||B5B866;2303 C||A5B258;2304 C||A6AB4F;2305 C||A5A611;2306 C||868C27;2307 C||6E6E17;2308 C||61541F;2309 C||E9CDB4;231 C||EF7BC8;2310 C||DABFA8;2311 C||CEA686;2312 C||B89B82;2313 C||C69369;2314 C||AD7545;2315 C||954A12;2316 C||BD9A7B;2317 C||B8865E;2318 C||A6744A;2319 C||8F5D31;232 C||E743AB;2320 C||744826;2321 C||705039;2322 C||4F3625;2323 C||B7B199;2324 C||B6A386;2325 C||A29175;2326 C||8D7C60;2327 C||847959;2328 C||7B684B;2329 C||69573B;233 C||C5147E;2330 C||CECCC8;2331 C||ADA7A7;2332 C||8A8985;2333 C||736F6C;2334 C||6A6462;2335 C||5F4F47;2336 C||4E4B48;2337 C||FAC1B9;2338 C||E0A59E;2339 C||F09592;234 C||A20D68;2340 C||CE6F76;2341 C||B56D6F;2342 C||B55C64;2343 C||A85767;2344 C||F37F6F;2345 C||FF6F6A;2346 C||FF5B6A;2347 C||E50900;2348 C||E7554D;2349 C||CE3803;235 C||831055;2350 C||B12319;2351 C||B97DB3;2352 C||B267A6;2353 C||BB51A5;2354 C||90528D;2355 C||83107A;2356 C||6E0A62;2357 C||611644;2358 C||A9A4AF;2359 C||7C7486;236 C||EFA8DC;2360 C||777B90;2361 C||6A718D;2362 C||686C84;2363 C||5E5F76;2364 C||635B6D;2365 C||E9BBE2;2366 C||546FCD;2367 C||364FB1;2368 C||2B4DBE;2369 C||0044B7;237 C||E888CF;2370 C||002E94;2371 C||0C148E;2372 C||022278;2373 C||6A84A0;2374 C||456080;2375 C||DF7ACD;2376 C||495B71;2377 C||22556F;2378 C||304B68;2379 C||364658;238 C||DF61C0;2380 C||21344A;2381 C||4296DE;2382 C||008BD7;2383 C||0077B1;2384 C||0063A0;2385 C||D03FB2;2386 C||006BC4;2387 C||0066C9;2388 C||0053B4;2389 C||37A1C8;239 C||D844B1;2390 C||007CAB;2391 C||0080A7;2392 C||006885;2393 C||0092CB;2394 C||008CCD;2395 C||C215A0;2396 C||009AB4;2397 C||00B6BF;2398 C||00BAB6;2399 C||00ACA0;240 C||C2319B;2400 C||00AF96;2401 C||2AA79A;2402 C||009E87;2403 C||00897C;2404 C||A5B99D;2405 C||AD128D;2406 C||819D87;2407 C||6C8E76;2408 C||497A55;2409 C||4E644A;241 C||AB1E83;2410 C||455A3F;2411 C||1F4324;2412 C||4CD599;2413 C||34B792;2414 C||17BD82;2415 C||9D0F7E;2416 C||13B177;2417 C||289B6B;2418 C||148640;2419 C||017C5B;242 C||7E2660;2420 C||28C462;2421 C||42B511;2422 C||25A731;2423 C||27AA1F;2424 C||399D0C;2425 C||800D66;2426 C||208C1B;2427 C||125F20;2428 C||E2882F;2429 C||C65E1D;243 C||E5B9E3;2430 C||DAA27A;2431 C||E49357;2432 C||E18B5A;2433 C||DF7B50;2434 C||E77960;2435 C||C3705B;2436 C||B8543E;2437 C||F8C0A2;2438 C||E5A184;2439 C||C68674;244 C||E29CDC;2440 C||B6938C;2441 C||A76E5E;2442 C||A16157;2443 C||903A21;2444 C||DFA59C;2445 C||DE898E;2446 C||D0878E;2447 C||B06F78;2448 C||DD6354;2449 C||472428;245 C||D882D3;2450 C||D84987;2451 C||B64470;2452 C||C43B70;2453 C||B699C5;2454 C||007FA3;2455 C||92BFB5;2456 C||259C8A;2457 C||8BAA9A;2458 C||689883;2459 C||54AD94;246 C||C32FB2;2460 C||66B0AB;2461 C||149593;2462 C||588D85;2463 C||597571;2464 C||7EBD72;2465 C||276E32;2466 C||24504D;2467 C||B9916D;2468 C||9A694D;2469 C||91573C;247 C||B624A3;2470 C||9C7E61;2471 C||A68878;2472 C||62422C;2473 C||C2B9BD;2474 C||AFA098;2475 C||A38882;2476 C||826D6B;2477 C||715857;2478 C||4A363C;2479 C||403530;248 C||A02291;249 C||802C6E;250 C||E6BCE6;251 C||D79CDF;252 C||C467CF;253 C||A627AB;254 C||922495;255 C||6E276C;256 C||D2C0DF;2562 C||D0ABE5;2563 C||C5A5D7;2567 C||BDA3DB;257 C||C2A3D1;2572 C||C08DDA;2573 C||B487CE;2577 C||A27ECC;258 C||874B9A;2582 C||A355C8;2583 C||9960B3;2587 C||774AAF;259 C||672377;2592 C||902EB5;2593 C||7E379C;2597 C||51148B;260 C||612967;2602 C||7D229E;2603 C||6A2883;2607 C||441078;261 C||5A2B5F;2612 C||702982;2613 C||612476;2617 C||3C1066;262 C||4D2A4F;2622 C||613365;2623 C||5A2468;2627 C||361454;263 C||D2C7E8;2635 C||BFB6E2;264 C||B9A8E2;2645 C||A298DC;265 C||8468CE;2655 C||8A79D3;266 C||6341BC;2665 C||6E59C6;267 C||502B9D;268 C||4D3185;2685 C||1E0B72;269 C||4A306F;2695 C||271C48;270 C||ACB4DE;2705 C||9EA8E3;2706 C||C8D5EB;2707 C||BDD8EE;2708 C||B0CCEA;271 C||8C98D4;2715 C||7B85D7;2716 C||96AEE2;2717 C||9FC8F0;2718 C||3B89DA;272 C||6575C1;2725 C||505EC6;2726 C||0E60C7;2727 C||0083E3;2728 C||004BBA;273 C||12175F;2735 C||000E8A;2736 C||002CAD;2738 C||00128D;274 C||131852;2745 C||060970;2746 C||00238F;2747 C||001E72;2748 C||001E73;275 C||171A49;2755 C||0D1262;2756 C||00236E;2757 C||002263;2758 C||002263;276 C||1E1D36;2765 C||151847;2766 C||001D4E;2767 C||00294B;2768 C||001F4B;277 C||A2CCE9;278 C||7CBAE9;279 C||0093DF;280 C||002368;281 C||00235D;282 C||001F43;283 C||87C2EB;284 C||58AEE4;285 C||0076CE;286 C||0036A0;287 C||003387;288 C||003073;289 C||002340;290 C||B2DBEE;2905 C||80C8E8;291 C||92CBEA;2915 C||4AB6E6;292 C||52B5EA;2925 C||009DDE;293 C||0042A6;2935 C||0059B6;294 C||00326D;2945 C||004E96;295 C||002A56;2955 C||003864;296 C||001C2D;2965 C||00253D;297 C||5FC5E8;2975 C||90D7EB;298 C||00B7E7;2985 C||41C5E8;299 C||00A3E0;2995 C||00AAE0;300 C||0060B6;3005 C||0079C8;301 C||004E88;3015 C||00639B;302 C||003C5C;3025 C||005073;303 C||002A39;3035 C||004054;304 C||92DAE8;305 C||3FCBEA;306 C||00B6E2;307 C||006DA8;308 C||00587C;309 C||003B49;310 C||55D1E3;3105 C||56D2DF;311 C||00C4DF;3115 C||00C1D5;312 C||00A8CD;3125 C||00ACC7;313 C||0093BD;3135 C||008FAA;314 C||0080A5;3145 C||00798C;315 C||006980;3155 C||006473;316 C||004852;3165 C||005059;317 C||AEE4E5;318 C||7FDBE0;319 C||00CDD5;320 C||009CA8;321 C||008E97;322 C||007579;323 C||005F62;324 C||97DBD7;3242 C||66DBD7;3245 C||76E1D3;3248 C||69CCB8;325 C||5CCCCB;3252 C||00D1CB;3255 C||07D5C6;3258 C||41C4B3;326 C||00B1AB;3262 C||00C0B5;3265 C||00C7B3;3268 C||00A98F;327 C||008778;3272 C||00A39A;3275 C||00B29B;3278 C||009C78;328 C||007368;3282 C||008679;3285 C||009581;3288 C||008265;329 C||006860;3292 C||005B52;3295 C||007664;3298 C||006C54;330 C||00534B;3302 C||004B46;3305 C||004E42;3308 C||00473A;331 C||A2E7DB;332 C||88E2D0;333 C||31DAC2;334 C||009977;335 C||00795F;336 C||006650;337 C||8CD5BC;3375 C||7AE2C0;338 C||6BCDB3;3385 C||46D7AF;339 C||00B38A;3395 C||12C389;340 C||119661;3405 C||18AE68;341 C||007A55;3415 C||0E774A;342 C||006748;3425 C||026142;343 C||135842;3435 C||124634;344 C||A3DCB5;345 C||93D5AD;346 C||73CA9A;347 C||1D9A48;348 C||17833E;349 C||106A3A;350 C||2E5335;3500 C||136D33;3501 C||57AC14;3506 C||0063AD;3507 C||BACF18;3508 C||617732;351 C||A4E6BC;3514 C||FEB70F;3515 C||580D7C;3516 C||DF3610;3517 C||C30816;3519 C||E2A7AE;352 C||92E3B2;3520 C||AB7CC3;3522 C||1B8935;3523 C||732E33;3524 C||292A53;3526 C||79959E;3527 C||D1459C;3529 C||33A629;353 C||82DFA7;3533 C||62DAC7;3534 C||00B2A2;3535 C||2B0F84;3536 C||137534;3537 C||05481F;3538 C||0098D6;3539 C||489B31;354 C||28B247;3541 C||00939E;3542 C||18187B;3543 C||9B90D1;3544 C||E2B8A9;3545 C||00BDE2;3546 C||D10C1B;3547 C||CB901A;355 C||21973D;3551 C||00A6C6;3553 C||006FB4;3555 C||48257B;3556 C||F03C32;3557 C||007D81;3558 C||869DD3;3559 C||8855A9;356 C||177B37;3560 C||00A398;3561 C||83C217;3564 C||F36A03;3566 C||3D2D73;3568 C||F0CADC;357 C||245835;3570 C||BCD516;3572 C||FF9EA2;3574 C||544880;3575 C||8B74C3;3577 C||82BADE;358 C||B2DB93;3581 C||00336E;3582 C||D176A8;3583 C||442483;3584 C||134180;3588 C||FF942A;359 C||A7D786;3590 C||1F59A1;3591 C||00287C;3593 C||936FB6;3595 C||EFBFD6;3596 C||E1BA8D;3597 C||003976;3599 C||DDC086;360 C||77C04D;361 C||50B02F;362 C||5C9E34;363 C||538D2E;364 C||4F752A;365 C||C8E18C;366 C||BDDD7C;367 C||ACD461;368 C||82BC28;369 C||6FA517;370 C||6A8C20;371 C||566123;372 C||D9EB90;373 C||D5E984;374 C||CDE56F;375 C||A0D513;376 C||8FBD14;377 C||80980D;378 C||5D6220;379 C||E9E56B;380 C||E5E348;381 C||D8DC1C;382 C||CCD518;383 C||ADAB11;384 C||99910C;385 C||7C7024;386 C||F1EA6E;387 C||EDE83C;388 C||E9E62E;389 C||DBDF1C;390 C||BEBC13;391 C||A29511;392 C||887A0C;393 C||F8EB77;3935 C||FCEB63;394 C||F7E940;3945 C||FBE417;395 C||F4E726;3955 C||F8DE19;396 C||E9DF17;3965 C||F6DA1A;397 C||C8B815;3975 C||C0A40F;398 C||B4A10F;3985 C||A0870B;399 C||A6900E;3995 C||6A5B22;400 C||C5C0B8;4001 C||EFDCA0;4002 C||E3C684;4003 C||D7C99A;4004 C||CEB77A;4005 C||C5AE7D;4006 C||BDA272;4007 C||B0955F;4008 C||FBB028;4009 C||F49C4A;401 C||AFABA2;4010 C||EB6A12;4011 C||E4774F;4012 C||ED723E;4013 C||CF6B29;4014 C||BB6949;4015 C||D9C767;4016 C||DDBF40;4017 C||E6B843;4018 C||D7B24B;4019 C||C7A850;402 C||9E9890;4020 C||C59F12;4021 C||B49237;4022 C||D4B480;4023 C||D8B46B;4024 C||D7AD68;4025 C||DBA04A;4026 C||C28B3F;4027 C||936322;4028 C||835F2A;4029 C||ECCDA5;403 C||8C857C;4030 C||F3C9AE;4031 C||EBCBBB;4032 C||F7CBC0;4033 C||F8BBAA;4034 C||CC9474;4035 C||C99674;4036 C||C19A97;4037 C||B57D77;4038 C||B37369;4039 C||AF6960;404 C||786E64;4040 C||986C67;4041 C||805D57;4042 C||795D53;4043 C||E1C4AE;4044 C||C5A18A;4045 C||BB9684;4046 C||B29681;4047 C||AE8D76;4048 C||A5826A;4049 C||988370;405 C||696259;4050 C||DBAC96;4051 C||E18979;4052 C||DB8878;4053 C||D17D6B;4054 C||AB543E;4055 C||A85547;4056 C||875047;4057 C||E4675C;4058 C||E74D55;4059 C||C53241;406 C||C4BDB9;4060 C||C03942;4061 C||BF6460;4062 C||A94545;4063 C||9D4234;4064 C||EAB3BA;4065 C||E4AEB1;4066 C||EBA09B;4067 C||EAA09F;4068 C||E79194;4069 C||C95161;407 C||B1A6A1;4070 C||B63D50;4071 C||CF8A9F;4072 C||E07C9B;4073 C||C94972;4074 C||7D1E4A;4075 C||813751;4076 C||81445A;4077 C||834856;4078 C||E4C3D6;4079 C||CBA9C4;408 C||968C87;4080 C||CCB0CB;4081 C||AC90A9;4082 C||A4668F;4083 C||825C93;4084 C||6D3E61;4085 C||C8B8AF;4086 C||BBA6A8;4087 C||B79E97;4088 C||A88A81;4089 C||A28C88;409 C||867975;4090 C||917369;4091 C||7B5F5E;4092 C||C9A8B5;4093 C||AF9195;4094 C||916A77;4095 C||895B6A;4096 C||784B4E;4097 C||734D51;4098 C||66463E;4099 C||AC8484;410 C||766764;4100 C||7E4F50;4101 C||632428;4102 C||561D24;4103 C||51252F;4104 C||543C3E;4105 C||673F34;4106 C||C4AAB3;4107 C||A992A3;4108 C||A38697;4109 C||9E7A8B;411 C||5E524D;4110 C||8A6F81;4111 C||7D596C;4112 C||8B6D73;4113 C||A28E92;4114 C||9B8D92;4115 C||927F82;4116 C||998484;4117 C||6F6475;4118 C||423A4E;4119 C||3D3A44;412 C||383130;4120 C||B3ACD1;4121 C||958EB6;4122 C||6E6EB1;4123 C||A2A8BC;4124 C||8B92B1;4125 C||5A5D77;4126 C||4C4164;4127 C||7A8196;4128 C||6A7284;4129 C||647180;413 C||B9BDB4;4130 C||4E5A6D;4131 C||434C5C;4132 C||383B4A;4133 C||383B47;4134 C||9FA3B0;4135 C||74859C;4136 C||5E6F81;4137 C||415F77;4138 C||476273;4139 C||4A5B6D;414 C||A7AA9F;4140 C||353C47;4141 C||3364A2;4142 C||2F5181;4143 C||3B556F;4144 C||343C5C;4145 C||2A344F;4146 C||151F37;4147 C||212342;4148 C||5796B0;4149 C||83ABC6;415 C||929489;4150 C||3B7EB8;4151 C||006AAF;4152 C||005494;4153 C||004F89;4154 C||004375;4155 C||B8CACE;4156 C||93C0CC;4157 C||5AAFC3;4158 C||247E96;4159 C||005782;416 C||7E8074;4160 C||004960;4161 C||294B59;4162 C||A7D2C5;4163 C||8DCABA;4164 C||0A8074;4165 C||166A61;4166 C||3C7673;4167 C||2D655F;4168 C||1E4646;4169 C||B4C8C1;417 C||64675D;4170 C||A2BEBC;4171 C||99B9B8;4172 C||80B2AB;4173 C||7EC5C1;4174 C||7EC1C2;4175 C||8EBBC3;4176 C||C6CEC2;4177 C||B9BDAE;4178 C||A8AE99;4179 C||98A582;418 C||52534A;4180 C||909980;4181 C||748671;4182 C||6A7867;4183 C||B8C1B7;4184 C||99AA9E;4185 C||86A49C;4186 C||658E89;4187 C||647C7A;4188 C||3F5C5C;4189 C||124B53;419 C||1F2221;4190 C||A8B4A5;4191 C||92A59D;4192 C||839588;4193 C||61685C;4194 C||556462;4195 C||636667;4196 C||43555A;4197 C||8A9D91;4198 C||6A7E72;4199 C||586A5F;420 C||C6CAC7;4200 C||5A6C63;4201 C||4F695E;4202 C||384D47;4203 C||2A4840;4204 C||C3D2AA;4205 C||ABC088;4206 C||91AE83;4207 C||7FA27A;4208 C||3D7054;4209 C||38594D;421 C||B0B4B1;4210 C||2F4F44;4211 C||D4D997;4212 C||8EAB43;4213 C||6F8E36;4214 C||5E7956;4215 C||557041;4216 C||405725;4217 C||4D5D24;4218 C||B0B69F;4219 C||A6AB98;422 C||9BA2A4;4220 C||888A79;4221 C||7E7E62;4222 C||757663;4223 C||636853;4224 C||3F4A38;4225 C||8D8271;4226 C||868267;4227 C||6C6952;4228 C||5A553E;4229 C||5E5D4C;423 C||868D8F;4230 C||5A544D;4231 C||645E50;4232 C||DBCD16;4233 C||C7BC13;4234 C||C1C05E;4235 C||B3B07E;4236 C||C7BE6E;4237 C||B0A463;4238 C||918A54;4239 C||C9C4B3;424 C||707272;4240 C||CBBDA4;4241 C||BEAC8A;4242 C||8B7751;4243 C||866A50;4244 C||7F6951;4245 C||5C5141;4246 C||CCC3AA;4247 C||D4C1AA;4248 C||D8C3A9;4249 C||C5AD8C;425 C||515959;4250 C||BEA889;4251 C||BBA27B;4252 C||B9A286;4253 C||BCA48E;4254 C||C19972;4255 C||AF9878;4256 C||AD9173;4257 C||947C6F;4258 C||6E5D59;4259 C||302923;426 C||25282B;4260 C||D0A992;4261 C||A26E47;4262 C||AB714F;4263 C||B06F4C;4264 C||B07255;4265 C||9D644A;4266 C||9F603C;4267 C||C1B0A3;4268 C||B59F8E;4269 C||AC9178;427 C||CED2D5;4270 C||978671;4271 C||907A6C;4272 C||816B61;4273 C||4F4746;4274 C||AFB7BB;4275 C||ABAFAC;4276 C||9C9EA1;4277 C||8D8A91;4278 C||7E7E84;4279 C||5A5358;428 C||C0C8CC;4280 C||222A37;4281 C||B0B0B0;4282 C||ADAAAB;4283 C||A7A2A3;4284 C||706B75;4285 C||67616A;4286 C||5C555E;4287 C||454142;4288 C||B6BDB6;4289 C||989898;429 C||A0AAAE;4290 C||8F8A8B;4291 C||746E6E;4292 C||726E71;4293 C||625C65;4294 C||545155;430 C||7B8890;431 C||586871;432 C||2F4049;433 C||19252F;434 C||CEC4C6;435 C||BFB3B6;436 C||AB9A9E;437 C||7B656B;438 C||584446;439 C||453536;440 C||392E2E;441 C||BCC6C3;442 C||A2ADAD;443 C||929D9E;444 C||6D7C7E;445 C||4D5659;446 C||3D4342;447 C||373A38;448 C||4C412B;4485 C||624D26;449 C||534529;4495 C||8F7733;450 C||5D4B26;4505 C||9C8445;451 C||9F9361;4515 C||B8A46C;452 C||B3A97F;4525 C||CBB785;453 C||BFBA98;4535 C||D2C395;454 C||CCC7AA;4545 C||D9CCA1;455 C||6B5A26;456 C||A58C2C;457 C||BF9D22;458 C||E0C55A;459 C||E4CB66;460 C||EAD781;461 C||ECDD98;462 C||60462E;4625 C||512B1C;463 C||754F28;4635 C||986038;464 C||8E5A2B;4645 C||AE7B5C;465 C||BE985D;4655 C||C19477;466 C||C9A977;4665 C||CFA688;467 C||D6BB8C;4675 C||DDBEA8;468 C||DECAA3;4685 C||E3C7AE;469 C||6A3E22;4695 C||5B3329;470 C||A85B2C;4705 C||7F4D3C;471 C||B96228;4715 C||986A57;472 C||E89D6D;4725 C||B18B79;473 C||F3BF9B;4735 C||C1A293;474 C||F3C6A8;4745 C||CBB4A7;475 C||F6D0B4;4755 C||D7C3B6;476 C||4F352A;477 C||613B2B;478 C||72412A;479 C||AC7F65;480 C||C5A993;481 C||D5BCAB;482 C||DEC8B8;483 C||663025;484 C||9C3324;485 C||DC2819;486 C||EA927B;487 C||EEA897;488 C||EEBBAB;489 C||ECC3B2;490 C||5C2A2B;491 C||803235;492 C||903236;493 C||DF879B;494 C||E9A3B1;495 C||F2BFCB;496 C||F1C7CE;497 C||52302E;4975 C||402123;498 C||6A3935;4985 C||894D52;499 C||7B3E39;4995 C||9B626A;500 C||C78792;5005 C||B07E83;501 C||DBA5AE;5015 C||CDA4A9;502 C||E7BBC3;5025 C||DDB8BC;503 C||EAC6C8;5035 C||DEC3C4;504 C||592B34;505 C||702F41;506 C||833650;507 C||D493AC;508 C||E3A9BB;509 C||E6B3C3;510 C||EABECC;511 C||612E51;5115 C||4E2C45;512 C||803579;5125 C||663E5E;513 C||90378F;5135 C||7B5573;514 C||D18DC8;5145 C||987793;515 C||E1AFD8;5155 C||BCA4B6;516 C||E4BEDE;5165 C||D2C2D0;517 C||E9C8E1;5175 C||D7C8D2;518 C||49314A;5185 C||483242;519 C||55335F;5195 C||64445B;520 C||5F326D;5205 C||83637B;521 C||A07FB2;5215 C||AA95A6;522 C||B69DC6;5225 C||C4B1BD;523 C||C4B2D1;5235 C||CFBFC7;524 C||D5C4DA;5245 C||D9CBD3;525 C||532F61;5255 C||191B35;526 C||683289;5265 C||3A3A5F;527 C||7837A7;5275 C||525477;528 C||AD81D1;5285 C||8989A5;529 C||C3A5DE;5295 C||B0B2C5;530 C||D2BBE5;5305 C||C4C6D3;531 C||DDC7E5;5315 C||D5D7DF;532 C||19202A;533 C||1A2A44;534 C||02375D;535 C||88A0BC;536 C||9EB3CA;537 C||B7C9D7;538 C||C2D1DC;539 C||00283D;5395 C||021E2B;540 C||003257;5405 C||48758C;541 C||003D6F;5415 C||537F96;542 C||6FB0D5;5425 C||7498AB;543 C||9CCAE4;5435 C||A4BCCB;544 C||B8D6E8;5445 C||B2CAD5;545 C||C1DBE8;5455 C||BDCFD9;546 C||002A32;5463 C||02282D;5467 C||16332F;547 C||00323D;5473 C||005F66;5477 C||3D5D58;548 C||003E4E;5483 C||45858E;5487 C||5D7A77;549 C||61A5B9;5493 C||7BA8AC;5497 C||7F9896;550 C||87B8C9;5503 C||92B7BD;5507 C||9AB0AD;551 C||9FC8D3;5513 C||A7C7CA;5517 C||B2C1BE;552 C||B6D4DD;5523 C||B6D1D1;5527 C||BACAC6;553 C||294633;5535 C||183129;554 C||1E5D43;5545 C||40685D;555 C||287252;5555 C||5C7E71;556 C||6DA187;5565 C||7B9D92;557 C||85AF9C;5575 C||91ACA2;558 C||99BEAC;5585 C||A7BEB3;559 C||ABC8B7;5595 C||BFCDC1;560 C||1D3D35;5605 C||22372C;561 C||00594E;5615 C||5F7563;562 C||007064;5625 C||6F8472;563 C||6ABCB1;5635 C||93A597;564 C||81C9BC;5645 C||A2B2A4;565 C||9FD4CA;5655 C||B2BFB2;566 C||B6DCD4;5665 C||B9C4B7;567 C||154036;568 C||006B5D;569 C||00816F;570 C||66C9B9;571 C||97DCD0;572 C||A2E0D5;573 C||B3E4D9;574 C||515C31;5743 C||404828;5747 C||41451F;575 C||6B813B;5753 C||5F673B;5757 C||747230;576 C||7F9D4D;5763 C||777A4E;5767 C||8F8F4D;577 C||ACC483;5773 C||8A8F66;5777 C||A4A46A;578 C||BBCD99;5783 C||A4A985;5787 C||BBBC8C;579 C||BFD09E;5793 C||B6B997;5797 C||C9C99F;5803 C||C4C6A8;5807 C||D1D1AD;581 C||665C22;5815 C||575124;582 C||948B1A;5825 C||8A7F3D;583 C||C0BE1D;5835 C||A69959;584 C||DBD65B;5845 C||B3A970;585 C||E4DE75;5855 C||C2BA87;586 C||E6E17B;5865 C||CFC898;587 C||E9E38E;5875 C||D4CD9F;600 C||F5EA9F;6001 C||ECD388;6002 C||F0CA77;6003 C||E6B851;6004 C||E5AD39;6005 C||E3A624;6006 C||D49821;6007 C||BE7A2C;6008 C||BF9D7C;6009 C||B28C66;601 C||F3E792;6010 C||A67F56;6011 C||A07649;6012 C||895F33;6013 C||7B5029;6014 C||69502E;6015 C||F3B38A;6016 C||FB9C64;6017 C||FF914B;6018 C||FA8234;6019 C||F16B0E;602 C||F6E87D;6020 C||E65904;6021 C||DD5B1A;6022 C||F4C0B6;6023 C||EEB3A2;6024 C||E79785;6025 C||DE836D;6026 C||D8755C;6027 C||C6623F;6028 C||BA5B3F;6029 C||D2B1B2;603 C||F4DE51;6030 C||C79F9B;6031 C||B98F87;6032 C||B2837A;6033 C||AA786B;6034 C||A36C5C;6035 C||975F4E;6036 C||BD8F9A;6037 C||AD7880;6038 C||A2676F;6039 C||95565E;604 C||F2D82D;6040 C||884649;6041 C||7D3D3E;6042 C||622E2F;6043 C||F491A1;6044 C||F18692;6045 C||ED7B87;6046 C||E86D72;6047 C||D44F48;6048 C||D34F4F;6049 C||C14632;605 C||EBCB12;6050 C||F9A9D1;6051 C||FC86AF;6052 C||E97297;6053 C||F8618A;6054 C||DD5782;6055 C||D44568;6056 C||CC3C5A;6057 C||D261A4;6058 C||C85094;6059 C||C24689;606 C||D5B412;6060 C||BD4080;6061 C||B53777;6062 C||B33370;6063 C||A32F5F;6064 C||CDB0C9;6065 C||C89CB4;6066 C||C090A9;6067 C||B3829D;6068 C||AA7791;6069 C||9A657E;607 C||F0E49D;6070 C||9A657E;6071 C||91799B;6072 C||725477;6073 C||634668;6074 C||5F4160;6075 C||553855;6076 C||472C44;6077 C||392936;6078 C||B996D0;6079 C||AE7FC2;608 C||EEDE88;6080 C||9C6CB2;6081 C||9762AE;6082 C||8A529C;6083 C||7C428E;6084 C||703A80;6085 C||C3CFEC;6086 C||A5B6DA;6087 C||98A8D0;6088 C||8498C6;6089 C||708BC3;609 C||EFDE7C;6090 C||6076AD;6091 C||45629D;6092 C||8391C8;6093 C||788AC3;6094 C||6C7CB9;6095 C||6174B6;6096 C||5062A6;6097 C||3B539B;6098 C||2F478E;6099 C||81A8DF;610 C||ECD55A;6100 C||6C92CA;6101 C||5582C4;6102 C||4B78B7;6103 C||255497;6104 C||003E8A;6105 C||003B83;6106 C||AFC0D6;6107 C||A1B5D0;6108 C||87A3C0;6109 C||6E8FB0;611 C||DEC72E;6110 C||6989AA;6111 C||587A9C;6112 C||2E5E80;6113 C||65899A;6114 C||608192;6115 C||537483;6116 C||456878;6117 C||3F616F;6118 C||2E464D;6119 C||2B3E44;612 C||CBB012;6120 C||00A5D6;6121 C||009ED1;6122 C||008CC6;6123 C||0087C2;6124 C||007EBA;6125 C||0076AC;6126 C||00609D;6127 C||4FB2CD;6128 C||0AA4BE;6129 C||0095B1;613 C||BA9B12;6130 C||0087A0;6131 C||00738C;6132 C||007B9A;6133 C||006682;6134 C||77CBD5;6135 C||6BBAC3;6136 C||3CA7AD;6137 C||259DA0;6138 C||009195;6139 C||008689;614 C||E0D59B;6140 C||007D7F;6141 C||80CFC7;6142 C||5FC1AF;6143 C||13AF94;6144 C||00A483;6145 C||009671;6146 C||048B62;6147 C||0D7F55;6148 C||CFE2EE;6149 C||BAD7DE;615 C||DCD090;6150 C||9EC9CA;6151 C||7AB9B8;6152 C||5DA295;6153 C||448B79;6154 C||24785C;6155 C||6DA697;6156 C||5A9782;6157 C||478B72;6158 C||337F62;6159 C||107157;616 C||D4C787;6160 C||115E41;6161 C||144B38;6162 C||3FAB7C;6163 C||0FA26D;6164 C||0E9F68;6165 C||129457;6166 C||168B4B;6167 C||10753C;6168 C||137743;6169 C||76BB80;617 C||C7B664;6170 C||6BB076;6171 C||5FA564;6172 C||55945B;6173 C||358743;6174 C||317E40;6175 C||377240;6176 C||9BC2A8;6177 C||86AF91;6178 C||72A47D;6179 C||5D956A;618 C||B19E40;6180 C||4C895C;6181 C||448151;6182 C||387444;6183 C||7A8874;6184 C||6F816B;6185 C||64745B;6186 C||56654D;6187 C||505E46;6188 C||45523A;6189 C||2D3D31;619 C||A5902F;6190 C||E8ECBE;6191 C||E9E9A9;6192 C||D9E17C;6193 C||CFD746;6194 C||BECA1A;6195 C||A0B213;6196 C||9DAF13;6197 C||D8DBD6;6198 C||C7CBC2;6199 C||BABDAD;620 C||907B1E;6200 C||B6B7A4;6201 C||A1A289;6202 C||96987B;6203 C||919070;6204 C||A8A393;6205 C||98907A;6206 C||918871;6207 C||898169;6208 C||7A6F55;6209 C||6B6349;621 C||CEE1D9;6210 C||605A3E;6211 C||89959C;6212 C||79868C;6213 C||70787E;6214 C||697174;6215 C||5E676A;6216 C||505354;6217 C||464A47;6218 C||919FAE;6219 C||7E919D;622 C||B5CBC4;6220 C||74838F;6221 C||687A84;6222 C||5E707A;6223 C||4C5E6A;6224 C||42555F;623 C||9ABAAF;624 C||769E90;625 C||4F8073;626 C||255C4D;627 C||11312D;628 C||B5DEE6;629 C||95D3DF;630 C||6FC5D5;631 C||21B3CA;632 C||0094B2;633 C||007597;634 C||006084;635 C||9EDBE9;636 C||81D6E8;637 C||2FC3E0;638 C||00B1D9;639 C||0096C7;640 C||0084BC;641 C||0068A0;642 C||CDDCE7;643 C||C3D7E5;644 C||96B7D2;645 C||73A3C6;646 C||4E8AB4;647 C||006293;648 C||003060;649 C||D7E1E9;650 C||C9D9E6;651 C||A2BCD6;652 C||759DBF;653 C||116396;654 C||003C6F;655 C||002755;656 C||DDE7ED;657 C||C2D7EB;658 C||ABCAE7;659 C||6CA5DB;660 C||0082CB;661 C||003995;662 C||001E70;663 C||E4E1E8;664 C||DFDBE4;665 C||C5BED2;666 C||9E94B3;667 C||756A91;668 C||5B4D7A;669 C||382B56;670 C||E8D5E2;671 C||E6BDD9;672 C||DEA1CA;673 C||D688B9;674 C||C35999;675 C||AD2A74;676 C||940850;677 C||E3CFDA;678 C||E2C8D8;679 C||DCBED2;680 C||C898B6;681 C||AC6D95;682 C||964976;683 C||7C2A56;684 C||E3C7D5;685 C||DDB6CB;686 C||CDA1B9;687 C||BB86A5;688 C||A6658B;689 C||873D68;690 C||612243;691 C||E7CED1;692 C||E2BDC3;693 C||D6A3AC;694 C||C48590;695 C||B56C7B;696 C||9A4A59;697 C||893C46;698 C||F4D6D9;699 C||F3C2CD;700 C||F1ACB8;701 C||E7879A;702 C||D25E75;703 C||B83B4B;704 C||A02D30;705 C||F5DDE1;706 C||F4CDD6;707 C||F6B5C5;708 C||F992A7;709 C||F2637C;710 C||E44254;711 C||CE2E2F;712 C||FFC99E;713 C||FFBD89;714 C||FFAB64;715 C||FB8C31;716 C||EF7709;717 C||DA5E06;718 C||C14E00;719 C||F1C7A4;720 C||EAB78C;721 C||E2A46F;722 C||CB8343;723 C||B66927;724 C||964D12;725 C||81411A;726 C||E3C0A2;727 C||DBB490;728 C||D1A279;729 C||B78050;730 C||A0642D;731 C||7A4113;732 C||623411;7401 C||FAE4A8;7402 C||F0D89B;7403 C||F4D487;7404 C||FEDB44;7405 C||FBCD19;7406 C||F8C210;7407 C||CEA154;7408 C||FCBC0C;7409 C||F6B228;7410 C||FFAE78;7411 C||EDA85F;7412 C||D78135;7413 C||E08534;7414 C||C66D1C;7415 C||E7BAAA;7416 C||E86A54;7417 C||E24F38;7418 C||CD555B;7419 C||B24B5B;7420 C||9E2442;7421 C||671F33;7422 C||F5CDD4;7423 C||E16487;7424 C||E34986;7425 C||B52755;7426 C||A5183E;7427 C||9A1F2F;7428 C||6C2D40;7429 C||E2BCCC;7430 C||DBA8BE;7431 C||C881A0;7432 C||B55E7E;7433 C||A73D65;7434 C||9A3558;7435 C||892A54;7436 C||EBDBE9;7437 C||CAB0D1;7438 C||D0A0D7;7439 C||AD89B8;7440 C||9F79A7;7441 C||955FBF;7442 C||8B43BD;7443 C||DADCEA;7444 C||B3BADE;7445 C||A3A3C4;7446 C||7F87C9;7447 C||564878;7448 C||48384B;7449 C||41293C;7450 C||B8C4DA;7451 C||7AACE4;7452 C||6F96DC;7453 C||6CA8E0;7454 C||5090B4;7455 C||005FAF;7456 C||5071B4;7457 C||B6DEE8;7458 C||68B3CA;7459 C||2897B3;7460 C||0087BE;7461 C||007EBA;7462 C||00568C;7463 C||002B4A;7464 C||9DD0C9;7465 C||3BC1AE;7466 C||00B0B9;7467 C||00A4AE;7468 C||00759A;7469 C||005F85;7470 C||005C72;7471 C||76DDD4;7472 C||56B8B2;7473 C||16998B;7474 C||007781;7475 C||427B7D;7476 C||005258;7477 C||1A4D5A;7478 C||9DE3C0;7479 C||31CF7E;7480 C||20BD71;7481 C||21B554;7482 C||1A9D50;7483 C||295C39;7484 C||00573E;7485 C||D2DFBD;7486 C||C0E297;7487 C||97DB69;7488 C||85D551;7489 C||7AA851;7490 C||75994C;7491 C||808641;7492 C||C5CC82;7493 C||BEC694;7494 C||9EAE89;7495 C||949840;7496 C||7E8722;7497 C||7A7259;7498 C||5D6238;7499 C||F3E5B2;7500 C||E2D0A8;7501 C||DBC79E;7502 C||D2B88C;7503 C||AB9A69;7504 C||96795E;7505 C||856042;7506 C||F1DAB3;7507 C||FFD19C;7508 C||E6B982;7509 C||DAA363;7510 C||C9883F;7511 C||BB772A;7512 C||A9641D;7513 C||E4B7A9;7514 C||D7A287;7515 C||C78B69;7516 C||9C552C;7517 C||894420;7518 C||6F5048;7519 C||604C3F;7520 C||ECBFB2;7521 C||C29B83;7522 C||B66A55;7523 C||AE5E59;7524 C||A8554A;7525 C||9B694E;7526 C||8C381B;7527 C||D5D2C4;7528 C||C5BAAF;7529 C||B5A99D;7530 C||A39383;7531 C||796855;7532 C||645140;7533 C||493829;7534 C||D0CCBF;7535 C||B7B09D;7536 C||A7A08B;7537 C||A9ACA4;7538 C||939B8F;7539 C||8F918B;7540 C||494E54;7541 C||D7E1E3;7542 C||A2BEC3;7543 C||97A5AF;7544 C||728695;7545 C||3D5665;7546 C||1E3846;7547 C||0E1F2B;7548 C||FFC511;7549 C||FFB409;7550 C||D68F07;7551 C||B87D06;7552 C||76531F;7553 C||5B4523;7554 C||4D3D2B;7555 C||D89F1D;7556 C||BD8B24;7557 C||A27B25;7558 C||997027;7559 C||936A2C;7560 C||806430;7561 C||705F37;7562 C||C09A62;7563 C||DB9931;7564 C||E1890C;7565 C||D17827;7566 C||B06335;7567 C||8A5430;7568 C||795035;7569 C||DD872A;7570 C||D9842F;7571 C||CC7E34;7572 C||BA7335;7573 C||AB662D;7574 C||A06837;7575 C||865D32;7576 C||E08852;7577 C||E47D3D;7578 C||E16C32;7579 C||DF5929;7580 C||C25230;7581 C||894B34;7582 C||684939;7583 C||C7622D;7584 C||BE5A28;7585 C||B25D37;7586 C||A05330;7587 C||954C2F;7588 C||7D4E35;7589 C||5C4739;7590 C||D5B59E;7591 C||C37D59;7592 C||B55633;7593 C||9E412C;7594 C||803C2E;7595 C||6B3D2F;7596 C||5D3C31;7597 C||D64325;7598 C||C0482A;7599 C||B43D25;7600 C||8F3E2C;7601 C||85422C;7602 C||7D4A33;7603 C||694231;7604 C||E5D7D6;7605 C||E2BBB3;7606 C||D8958C;7607 C||C56E62;7608 C||A5493D;7609 C||843D34;7610 C||6A3533;7611 C||DFBCB2;7612 C||CC9A8F;7613 C||BD8A7E;7614 C||A78076;7615 C||886864;7616 C||6A4E4D;7617 C||583D3F;7618 C||C86E4F;7619 C||C04D36;7620 C||BA342D;7621 C||AF262A;7622 C||94282D;7623 C||8C2B2C;7624 C||82302E;7625 C||E3533E;7626 C||CA3626;7627 C||AA2E2B;7628 C||A02D2B;7629 C||703535;7630 C||633130;7631 C||582C2E;7632 C||D6C9CC;7633 C||C2A4A8;7634 C||C06983;7635 C||C73A63;7636 C||BD224B;7637 C||943248;7638 C||7D2E40;7639 C||936D74;7640 C||944155;7641 C||8D2D48;7642 C||732F4B;7643 C||673046;7644 C||582E42;7645 C||502C3A;7646 C||A37088;7647 C||A83F71;7648 C||992466;7649 C||891E61;7650 C||712358;7651 C||672C5B;7652 C||5B2951;7653 C||938896;7654 C||9D789C;7655 C||9D5C93;7656 C||8A3C7E;7657 C||6B2D61;7658 C||693764;7659 C||5D3854;7660 C||9794A6;7661 C||8B7097;7662 C||754481;7663 C||66347A;7664 C||60377A;7665 C||5C386F;7666 C||594E62;7667 C||647EA1;7668 C||5D71A3;7669 C||58629C;7670 C||4A5594;7671 C||454A8B;7672 C||424283;7673 C||485586;7674 C||7F8DB4;7675 C||7782AD;7676 C||6C669F;7677 C||685393;7678 C||5E498D;7679 C||4C3F82;7680 C||493377;7681 C||88A9CB;7682 C||5987B7;7683 C||276EAA;7684 C||125F9B;7685 C||005798;7686 C||005190;7687 C||00458E;7688 C||1B98C9;7689 C||0092C2;7690 C||0077A9;7691 C||006398;7692 C||005787;7693 C||004A77;7694 C||004369;7695 C||74A8BC;7696 C||5C99AE;7697 C||4387A0;7698 C||36748E;7699 C||236883;7700 C||005C7C;7701 C||005877;7702 C||30A8C5;7703 C||009DBC;7704 C||0086AC;7705 C||007095;7706 C||006A90;7707 C||00637E;7708 C||00566E;7709 C||5AB3BC;7710 C||00A7B6;7711 C||0098A9;7712 C||00849C;7713 C||007F8C;7714 C||007781;7715 C||00646C;7716 C||009790;7717 C||00867E;7718 C||007875;7719 C||006D6A;7720 C||00635B;7721 C||005D5E;7722 C||005352;7723 C||51A587;7724 C||00966E;7725 C||068554;7726 C||0A7A4D;7727 C||086F47;7728 C||006745;7729 C||005945;7730 C||4E9562;7731 C||2C874A;7732 C||0E7B42;7733 C||0B6F42;7734 C||286243;7735 C||38573C;7736 C||375442;7737 C||72A43D;7738 C||53A244;7739 C||3C9B46;7740 C||428F41;7741 C||488842;7742 C||4E7740;7743 C||48693F;7744 C||C0BB1E;7745 C||B3AC29;7746 C||9E9933;7747 C||8D8D34;7748 C||807F36;7749 C||757138;7750 C||666538;7751 C||D0B44D;7752 C||D5B029;7753 C||C59E22;7754 C||A4852C;7755 C||8B7530;7756 C||736535;7757 C||6A5E35;7758 C||DBC114;7759 C||CBB00B;7760 C||96832D;7761 C||78713A;7762 C||5F643A;7763 C||5B5B3C;7764 C||555435;7765 C||C3B22A;7766 C||BCA924;7767 C||B09B2F;7768 C||937D36;7769 C||736136;7770 C||655839;7771 C||4F4935;8001 C||8B8B8B;8002 C||8B827B;8003 C||8B7F75;8004 C||897A68;8005 C||89735E;8006 C||897056;801 C||009CCC;802 C||58D535;8020 C||9B887A;8021 C||A28273;8022 C||AB7559;8023 C||AD6443;8024 C||AF5B2F;8025 C||A95124;803 C||FFE817;804 C||FFAA51;8040 C||94908D;8041 C||9C847D;8042 C||9F7C71;8043 C||A56F62;8044 C||A75F49;8045 C||A3593F;805 C||FF7477;806 C||FC44B4;8060 C||978791;8061 C||9C7B84;8062 C||9F6F7B;8063 C||A5616D;8064 C||A05C63;8065 C||9E5656;807 C||E631C0;808 C||00B698;8080 C||938896;8081 C||997390;8082 C||9A6389;8083 C||9D5084;8084 C||A43D75;8085 C||A23064;809 C||ECE532;810 C||FFD43A;8100 C||907D97;8101 C||906E93;8102 C||906292;8103 C||8D4F8E;8104 C||923A7C;8105 C||8F306B;811 C||FF8F6D;812 C||FF63A3;8120 C||8E8999;8121 C||8C7F98;8122 C||866E94;8123 C||845B93;8124 C||894F85;8125 C||844776;813 C||F84DC3;814 C||7C6DD6;8140 C||847D97;8141 C||7B7295;8142 C||746199;8143 C||6B5196;8144 C||6F5081;8145 C||6B4877;8160 C||888B99;8161 C||7A8099;8162 C||5F649A;8163 C||53589D;8164 C||4F4D92;8165 C||4B4588;8180 C||82909A;8181 C||61829F;8182 C||44739E;8183 C||1D64A1;8184 C||005B94;8185 C||004E82;8200 C||73909C;8201 C||62899B;8202 C||48839F;8203 C||027BA2;8204 C||2C758C;8205 C||296E81;8220 C||6E8E9A;8221 C||5B8A9D;8222 C||3B88A0;8223 C||0082A1;8224 C||00768E;8225 C||006C7D;8240 C||839497;8241 C||608E97;8242 C||488D9B;8243 C||0E889C;8244 C||317F85;8245 C||2E7A7A;8260 C||779094;8261 C||648D92;8262 C||4A888C;8263 C||238385;8264 C||1F7976;8265 C||0B6D63;8280 C||7C9696;8281 C||6E9593;8282 C||589692;8283 C||38978D;8284 C||528F7E;8285 C||4A8B72;8300 C||82988E;8301 C||749585;8302 C||67957D;8303 C||569671;8304 C||628E69;8305 C||5B835A;8320 C||8B9690;8321 C||839678;8322 C||7D996D;8323 C||71995D;8324 C||7A9457;8325 C||768B4B;8340 C||91967E;8341 C||8E9771;8342 C||919B62;8343 C||8B9A50;8344 C||8B9439;8345 C||8B8E28;8360 C||96987B;8361 C||9A9869;8362 C||A19A59;8363 C||AA9C44;8364 C||A69343;8365 C||A48C36;8380 C||959487;8381 C||979178;8382 C||9F8F6A;8383 C||A78D5E;8384 C||AA8240;8385 C||A87C35;8400 C||868686;8401 C||7D7F7D;8402 C||6F6F6F;8403 C||5F5E5D;8404 C||544F4B;8405 C||4C4541;8420 C||8F8D90;8421 C||828183;8422 C||747170;8423 C||65605F;8424 C||635451;8425 C||5D4C47;8440 C||988486;8441 C||9F7B7A;8442 C||A46E6F;8443 C||AB6361;8444 C||AF544B;8445 C||AE4C41;8460 C||8D8A91;8461 C||847C85;8462 C||80737E;8463 C||786573;8464 C||714D5C;8465 C||704A55;8480 C||3B6677;8481 C||496176;8482 C||22556F;8483 C||004569;8484 C||00537D;8485 C||005F8D;8500 C||728280;8501 C||58796B;8502 C||406168;8503 C||283C43;8504 C||274E5D;8505 C||305865;8520 C||79755B;8521 C||505444;8522 C||3E4A40;8523 C||2D3C36;8524 C||2F4949;8525 C||355053;8540 C||854B52;8541 C||6E4146;8542 C||643038;8543 C||5B3043;8544 C||613B53;8545 C||603E57;8560 C||7A4B3B;8561 C||774443;8562 C||723B43;8563 C||73433E;8564 C||774C49;8565 C||764F52;8580 C||986B3E;8581 C||865932;8582 C||7E522B;8583 C||6F441E;8584 C||6E4729;8585 C||714D32;8600 C||5A5654;8601 C||4C4542;8602 C||3B3B3E;8603 C||2B303C;8604 C||2F3A49;8605 C||334454;8620 C||765C40;8621 C||634B39;8622 C||514232;8623 C||423A32;8624 C||423D36;8625 C||46413C;8640 C||A17B30;8641 C||AD8525;8642 C||B08811;8643 C||B28806;8644 C||B0901C;8645 C||AA922D;8660 C||937933;8661 C||8C7C21;8662 C||8B801D;8663 C||858616;8664 C||8B8E28;8665 C||8A913A;8680 C||7C723D;8681 C||7C7A34;8682 C||71802F;8683 C||678628;8684 C||648635;8685 C||658C42;8700 C||73744E;8701 C||697841;8702 C||5D7E42;8703 C||477F3F;8704 C||4A874F;8705 C||4E8C5B;871 C||867550;872 C||87724E;8720 C||4E6D56;8721 C||557557;8722 C||3B7355;8723 C||1E8160;8724 C||29886E;8725 C||2D8D78;873 C||896D4B;874 C||8D6F4E;8740 C||42685F;8741 C||2B6955;8742 C||2C6B60;8743 C||006B69;8744 C||007277;8745 C||007781;875 C||89664F;876 C||8D644E;8760 C||196362;8761 C||005F69;8762 C||1D5D67;8763 C||00546C;8764 C||00607D;8765 C||006787;877 C||8A8F91;8780 C||363B5F;8781 C||31435E;8782 C||213872;8783 C||00376D;8784 C||07467C;8785 C||0F4F88;8800 C||563759;8801 C||4E3961;8802 C||3E2D64;8803 C||492C62;8804 C||4D376F;8805 C||4F3F7A;8820 C||873F5D;8821 C||81305D;8822 C||693766;8823 C||5D2864;8824 C||623777;8825 C||603A80;8840 C||903E56;8841 C||8E3055;8842 C||8D225A;8843 C||7F1E5F;8844 C||802C6E;8845 C||7B3A76;8860 C||974541;8861 C||933E48;8862 C||962F48;8863 C||97203F;8864 C||922B51;8865 C||8F385F;8880 C||954F4E;8881 C||9C4454;8882 C||A8375E;8883 C||AC3741;8884 C||A43E4C;8885 C||A14556;8900 C||A6533A;8901 C||BA513E;8902 C||B8524F;8903 C||BE474A;8904 C||BC4E58;8905 C||B6535C;8920 C||A35D42;8921 C||B45329;8922 C||B94F0F;8923 C||BC4C22;8924 C||B8502D;8925 C||B15438;8940 C||A8642E;8941 C||AC5E1D;8942 C||B3590C;8943 C||BF5A05;8944 C||BA5E16;8945 C||B3612D;8960 C||A17030;8961 C||AA671F;8962 C||B16C06;8963 C||B86305;8964 C||B26720;8965 C||AD6D31;901 C||00AAD9;902 C||98E975;9020 C||EFEDC8;9021 C||F1E9E7;9022 C||EDE6EA;9023 C||E9E4EB;903 C||FFF270;904 C||FFCD8C;9040 C||DAEBEF;9041 C||DFEBE6;9042 C||E3EAE6;9043 C||E6E6DF;9044 C||C5E3E2;9045 C||C7DFDD;905 C||FE9EA8;906 C||FC7FD6;9060 C||F1EFD9;9061 C||F1E9EB;9062 C||E3EDEB;9063 C||E7F0EA;9064 C||F1F2E1;907 C||EE6DDA;908 C||00B0DC;9080 C||E3E3DD;9081 C||E0DCD5;9082 C||D0CCC3;9083 C||CBC9C0;9084 C||ACA89F;909 C||B0ED8E;910 C||FFF28E;9100 C||E7E9E2;9101 C||E1E3DD;9102 C||D8DBD6;9103 C||D5D8D3;911 C||FFD9A5;912 C||FFADB8;9120 C||F6F0BA;9121 C||F7F0B2;9122 C||E9E4BA;9123 C||DED8B9;913 C||FA94DC;914 C||F184E1;9140 C||F5EECD;9141 C||F6EFC5;9142 C||E8E3C6;9143 C||E7E0C5;915 C||00BDE4;916 C||BEEDA5;9160 C||F5E4BF;9161 C||EBDBBB;9162 C||E4D9C3;9163 C||D8CEB8;917 C||FDF3A5;918 C||FFE0B6;9180 C||F6E6CF;9181 C||F5E3C9;9182 C||ECDECB;9183 C||E6D8C7;9184 C||EEE4D0;9185 C||EDE1CF;9186 C||DFD2C3;919 C||FFC1C9;920 C||FCAEE3;9200 C||F7E2CF;9201 C||F5E2CD;9202 C||EDDDCD;9203 C||E5D5C4;921 C||F3A4E6;922 C||00C1A6;9220 C||F3DFCE;9221 C||ECD6C5;9222 C||E7D3C8;9223 C||E0D2C7;9224 C||F3EADE;9225 C||F1E7D9;9226 C||ECE4DA;923 C||F5F06C;924 C||FFE676;9240 C||F3E5E1;9241 C||EDDCD8;9242 C||E9D6CF;9243 C||DFCEC8;9244 C||F2E9E3;925 C||FFAC94;926 C||FE87BC;9260 C||F3DEDB;9261 C||EFD7D5;9262 C||E8D6D4;9263 C||E4D0CB;927 C||F97BDA;928 C||8B7CDB;9280 C||F3E1E2;9281 C||F2DEDF;9282 C||EFDBDC;9283 C||E8D9D9;9284 C||F8C8CF;9285 C||EFEAE5;9286 C||F7E0E0;929 C||1FC9B0;930 C||F6F289;9300 C||F4DDE3;9301 C||ECDBE2;9302 C||E8CED5;9303 C||E7D2D7;931 C||FFE987;932 C||FFBBA6;9320 C||F0DEE8;9321 C||E9D4E0;9322 C||E7D1DF;9323 C||E0CCD7;9324 C||EFC9E6;933 C||FF9ECB;934 C||F890E0;9340 C||E5DDE9;9341 C||DED7E5;9342 C||DCD4E2;9343 C||DCD0E2;9344 C||CDB8E6;9345 C||EDEAEB;935 C||A094E0;936 C||69D6C6;9360 C||DAD8EB;9361 C||DBD4E8;9362 C||D9D5E4;9363 C||D0C9DD;937 C||F6F5A8;938 C||FFEDA8;9380 C||DDE3EE;9381 C||CFDBEB;9382 C||C6D2E8;9383 C||CDD5E3;9384 C||D7E1ED;9385 C||CCD5E1;939 C||FFCFBE;940 C||FEB7DE;9400 C||D3E2ED;9401 C||D1E2EF;9402 C||D2E2E9;9403 C||C9D9E6;941 C||F7ABE8;942 C||B9AFE7;9420 C||CFE2EE;9421 C||CBE0EA;9422 C||C7DAE6;9423 C||BCD2DD;9424 C||BFE3E8;9440 C||BBE0EA;9441 C||BAE0EC;9442 C||B8DDE8;9443 C||B6D7E0;9460 C||D2EDF1;9461 C||B9E1E7;9462 C||B3DCE1;9463 C||B9DADF;9464 C||96DDED;9480 C||C4EAEA;9481 C||C3EAEB;9482 C||BFE3E8;9483 C||C2DCDA;9500 C||B9E8E8;9501 C||B6DFDC;9502 C||C8E2E0;9503 C||C8DFDB;9504 C||C2D9D8;9520 C||D7F1E9;9521 C||D2E7E2;9522 C||D5E6E0;9523 C||D4E3DD;9524 C||AEECDF;9525 C||E7F0E6;9540 C||DDEFE5;9541 C||DDEBE4;9542 C||CDDBCD;9543 C||C6D6C8;9544 C||E7F1DC;9560 C||E1EFDD;9561 C||D7E7D3;9562 C||D8E3D0;9563 C||D4DDCC;9580 C||E5EFCE;9581 C||E2E8D0;9582 C||D9DCC9;9583 C||CFD4BD;9584 C||DCE2CC;9585 C||D8DCC7;9600 C||E7EBC9;9601 C||E6E7CC;9602 C||DBDCBF;9603 C||DAD8C2;Black 2 C||322E20;Black 3 C||202821;Black 4 C||32281F;Black 5 C||3E2C2E;Black 6 C||0D191F;Black 7 C||3E3B35;Black C||2D2927;Blue 072 C||00159E;Bright Red C||FB3C22;Cool Gray 1 C||D8DADA;Cool Gray 10 C||5F676A;Cool Gray 11 C||51585C;Cool Gray 2 C||D0D2D0;Cool Gray 3 C||C8CAC7;Cool Gray 4 C||BBBBBB;Cool Gray 5 C||B1B4B3;Cool Gray 6 C||A5A9AC;Cool Gray 7 C||95999C;Cool Gray 8 C||888C8F;Cool Gray 9 C||73787C;Dark Blue C||002A9C;Green C||00AA84;Medium Purple C||3E0E8C;Orange 021 C||FF5302;Pink C||D52E97;Process Blue C||0086C9;Purple C||B331B8;Red 032 C||F33641;Reflex Blue C||001D8A;Rhodamine Red C||DF1598;Rubine Red C||D01058;Violet C||281399;Warm Gray 1 C||DAD3CD;Warm Gray 10 C||786E64;Warm Gray 11 C||6D6158;Warm Gray 2 C||CAC3BA;Warm Gray 3 C||BFB8B0;Warm Gray 4 C||B4ADA5;Warm Gray 5 C||ACA59D;Warm Gray 6 C||A59C95;Warm Gray 7 C||968C84;Warm Gray 8 C||8D8279;Warm Gray 9 C||82786E;Warm Red C||FB4439;Yellow 012 C||FFD510;Yellow C||FFDC15", "tcx": "11-0103|Egret|F3ECE0;11-0602|Snow White|F2F0EB;11-0601|Bright White|F4F5F0;11-4201|Cloud Dancer|F0EEE9;11-0604|Gardenia|F1E8DF;11-4300|Marshmallow|F0EEE4;11-4800|Blanc De Blanc|E7E9E7;11-0606|Pristine|F2E8DA;11-0701|Whisper White|EDE6DB;12-0104|White Asparagus|E1DBC8;13-0905|Birch|DDD5C7;12-5202|Turtledove|DED7C8;12-0105|Bone White|D7D0C0;13-4403|Silver Birch|D2CFC4;11-0104|Vanilla Ice|F0EADA;11-0107|Papyrus|F5EDD6;11-0105|Antique White|EDE3D2;11-0507|Winter White|F5ECD2;12-0804|Cloud Cream|E6DDC5;12-0605|Angora|DFD1BB;12-0703|Seedpearl|E6DAC4;12-0815|Vanilla Custard|F3E0BE;12-0713|Almond Oil|F4EFC1;12-0812|Alabaster Gleam|F0DEBD;12-0712|Vanilla|F4E1C1;12-0806|Rutabaga|ECDDBE;13-0815|Banana Crepe|E7D3AD;13-0917|Italian Straw|E7D1A1;12-0304|Whitecap Gray|E0D5C6;13-0607|Fog|D0C5B1;12-0000|White Swan|E4D7C5;13-0907|Sandshell|D8CCBB;12-1403|Tapioca|DCCDBC;13-1006|Creme Brulee|DBCCB5;13-0908|Parchment|DFD1BE;12-1106|Sheer Pink|F6E5DB;12-1108|Dew|EEDED1;11-1404|Powder Puff|F3E0D6;11-0907|Pearled Ivory|F0DFCC;12-0704|White Smoke|EDDCC9;11-0809|Ecru|F3DFCA;12-0710|Navajo|EFDCC3;12-2103|Almost Mauve|E7DCD9;11-2409|Delicacy|F5E3E2;11-2309|Petal Pink|F2E2E0;11-1005|Bridal Blush|EEE2DD;11-1306|Cream Pink|F6E4D9;11-1305|Angel Wing|F3DFD7;11-0603|Pastel Parchment|E5D9D3;11-4202|Star White|EFEFE8;11-4301|Lily White|E2E2DA;12-4302|Vaporous Gray|DFDDD7;11-4802|Summer Shower|E5EBE3;11-4803|Ice|E0E4D9;12-6207|Frost|DDE2D6;12-5201|Icicle|DADCD0;11-4601|Bit Of Blue|E2EAEB;11-4303|Mystic Blue|E1E3DE;12-4304|Bluewash|E2E6E0;12-4305|Spa Blue|D3DEDF;11-4804|Lightest Sky|E4EADF;11-4805|Hint Of Mint|D8E8E6;12-5203|Murmur|D2D8D2;12-4306|Barely Blue|DDE0DF;12-4705|Blue Blush|D6DBD9;12-5603|Zephyr Blue|D3D9D1;12-5403|Blue Flower|D0D9D4;12-5303|Sprout Green|CBD7D2;11-4604|Billowing Sail|D8E7E7;12-5508|Hushed Green|D8E9E5;12-0910|Lambs Wool|E5D0B1;14-1119|Winter Wheat|DFC09F;13-0814|Summer Melon|EAD3AE;13-0916|Chamomile|E8D0A7;12-0714|Cornhusk|F2D6AE;12-0817|Apricot Gelato|F5D7AF;13-1009|Biscotti|DAC7AB;12-0311|Asparagus Green|D2CDB4;13-1007|Oyster White|D2CAAF;13-0711|Putty|D4CAB0;13-0611|Moth|D2CBAF;14-1108|Wood Ash|D7CAB0;14-1014|Gravel|CBBFA2;15-1216|Pale Khaki|BFAF92;12-0404|Light Gray|DAD8C9;12-6204|Silver Green|D7D7C7;14-6305|Pelican|C1BCAC;14-0105|Overcast|C3BDAB;14-0210|Tidal Foam|BFB9A3;15-6307|Agate Gray|B1B09F;14-6308|Alfalfa|B7B59F;14-0108|Castle Wall|C8C1AB;14-1107|Oyster Gray|CBC1AE;14-0708|Cement|C4B6A6;15-0309|Spray Green|AEA692;15-0513|Eucalyptus|B1A992;16-1108|Twill|A79B82;16-1110|Olive Gray|A6997A;17-1109|Chinchilla|9C8E7B;17-1107|Seneca Rock|9A927F;17-0610|Laurel Oak|918C7E;17-1113|Coriander|938772;17-1009|Dune|998978;17-1118|Lead Gray|8A7963;18-0617|Covert Green|80765F;15-1306|Oxford Tan|B8A99A;16-1105|Plaza Taupe|AEA393;16-1106|Tuffet|A59788;17-1312|Silver Mink|9F8D7C;17-1310|Timber Wolf|8D8070;17-0808|Taupe Gray|8E7C71;17-1410|Pine Bark|827064;14-0002|Pumice Stone|CAC2B9;16-0906|Simply Taupe|AD9F93;16-1107|Aluminum|9F9586;16-1407|Cobblestone|A89A8E;18-1110|Brindle|82776B;18-1112|Walnut|776A5F;18-0513|Bungee Cord|696156;13-0401|Oatmeal|CBC3B4;13-0000|Moonbeam|CDC6BD;13-5304|Rainy Day|CFC8BD;13-0403|Gray Morn|CABEB5;14-1106|Peyote|C5BBAE;15-1305|Feather Gray|B8AD9E;16-0806|Goat|A89A91;13-0002|White Sand|DBD5D1;14-0000|Silver Gray|C1B7B0;15-4503|Chateau Gray|BBB1A8;16-1305|String|AA9F96;16-1406|Atmosphere|A89C94;17-1210|Moon Rock|958B84;17-1212|Fungi|8F8177;14-4501|Silver Lining|BDB6AB;14-4500|Moonstruck|C2BEB6;15-6304|Pussywillow Gray|AEACA1;16-0207|London Fog|A29E92;17-0207|Rock Ridge|918C86;18-4105|Moon Mist|80817D;18-0510|Castor Gray|646762;14-4102|Glacier Gray|C5C6C7;14-4201|Lunar Rock|C5C5C5;13-4303|Dawn Blue|CACCCB;14-4103|Gray Violet|BBBCBC;14-4203|Vapor Blue|BEBDBD;15-4101|High Rise|AEB2B5;16-4702|Limestone|989A98;15-4502|Silver Cloud|BEB7B0;15-0000|Dove|B3ADA7;16-5803|Flint Gray|A09C98;16-4402|Drizzle|A09F9C;17-0205|Elephant Skin|8F8982;17-1506|Cinder|8A7E78;17-1500|Steeple Gray|827E7C;14-4503|Metal|BABFBC;14-4804|Blue Fox|B9BCB6;15-4003|Storm Gray|B5BAB6;15-4704|Pigeon|A9AFAA;15-4703|Mirage Gray|ABAFAE;15-4702|Puritan Gray|A8B0AE;16-5904|Wrought Iron|999E98;16-3801|Opal Gray|A49E9E;17-1501|Wild Dove|8B8C89;17-4402|Neutral Gray|8E918F;18-0503|Gargoyle|686767;18-0000|Smoked Pearl|656466;18-5105|Sedona Sage|686D6C;18-0306|Gunmetal|5C5D5B;14-4002|Wind Chime|CAC5C2;16-0000|Paloma|9F9C99;18-0601|Charcoal Gray|6C6868;18-4005|Steel Gray|726F70;18-5203|Pewter|666564;18-0201|Castlerock|5F5E62;19-3908|Nine Iron|46434A;16-3802|Ash|A09998;17-1502|Cloudburst|837F7F;17-0000|Frost Gray|848283;18-3905|Excalibur|676168;18-0403|Dark Gull Gray|625D5D;19-3905|Rabbit|5F575C;19-3903|Shale|4A3F41;17-0909|Fossil|806F63;19-0810|Major Brown|5B5149;19-0809|Chocolate Chip|685A4E;19-0820|Canteen|5E5347;18-0615|Stone Gray|685E4F;18-0820|Capers|695E4B;19-0618|Beech|5B4F3B;19-0822|Tarmac|5A5348;19-0614|Wren|4A4139;19-0608|Black Olive|48413B;19-0405|Beluga|4A4843;19-0506|Black Ink|44413C;19-0508|Peat|3B3A36;19-5708|Jet Set|262C2A;18-1306|Iron|736460;19-3803|Plum Kitten|625B5C;19-0812|Turkish Coffee|483F39;19-1111|Black Coffee|3B302F;19-1101|After Dark|3C3535;19-1102|Licorice|3A3536;19-0000|Raven|413E3D;19-0303|Jet Black|2D2C2F;19-4205|Phantom|39373B;19-4005|Stretch Limo|2B2C30;19-4203|Moonless Night|2F2D30;19-4006|Caviar|292A2D;19-4305|Pirate Black|363838;19-4007|Anthracite|28282D;12-1009|Vanilla Cream|F4D8C6;12-0811|Dawn|EBD2B7;13-1010|Gray Sand|E5CCAF;12-0813|Autumn Blonde|EED0AE;14-1120|Apricot Illusion|E2C4A6;13-1014|Mellow Buff|D8B998;14-1122|Sheepskin|DAB58F;14-1116|Almond Buff|CCB390;14-1118|Beige|D5BA98;15-1225|Sand|CCA67F;15-1220|Latte|C5A582;16-1334|Tan|B69574;16-1333|Doe|B98E68;17-1328|Indian Tan|AD8567;15-1116|Safari|BAAA91;15-1213|Candied Ginger|BFA387;15-1214|Warm Sand|C5AE91;15-1314|Cuban Sand|C1A68D;16-1320|Nougat|B69885;16-1310|Natural|AA907D;16-1212|Nomad|B49F89;13-0513|Frozen Dew|D8CFB2;13-1008|Bleached Sand|DACCB4;14-1112|Pebble|CAB698;16-0924|Croissant|C4AB86;16-1010|Incense|AF9A7E;16-1315|Cornstalk|A9947A;17-1320|Tannin|A68A6D;14-0615|Green Haze|CAC4A4;15-1217|Mojave Desert|C7B595;15-1119|Taos Taupe|BFA77F;16-1324|Lark|B89B72;17-1022|Kelp|988467;17-1028|Antique Bronze|907954;17-0935|Dull Gold|8A6F48;17-1134|Brown Sugar|A17249;17-1044|Chipmunk|976F4C;17-1327|Tobacco Brown|9A7352;18-1027|Bison|6E4F3A;18-1048|Monks Robe|704822;18-1033|Dachshund|704F37;18-1031|Toffee|755139;18-1130|Aztec|7A5747;18-1222|Cocoa Brown|6C5043;18-1124|Partridge|725440;19-1230|Friar Brown|6E493A;19-1217|Mustang|684B40;19-1121|Pinecone|61473B;19-1218|Potting Soil|54392D;18-1022|Ermine|836B4F;18-1018|Otter|7F674F;18-0920|Kangaroo|725E43;18-0928|Sepia|6B543E;18-0930|Coffee Liqueur|6A513B;19-0815|Desert Palm|5A4632;19-0617|Teak|655341;18-1015|Shitake|736253;18-1016|Cub|6E5C4B;19-1116|Carafe|5D473A;19-1020|Dark Earth|5C4939;19-0814|Slate Black|4B3D33;19-0912|Chocolate Brown|4E403B;19-0712|Demitasse|40342B;18-1312|Deep Taupe|7B6660;19-1213|Shopping Bag|5A4743;19-1118|Chestnut|584039;19-1015|Bracken|4F3F3B;19-1314|Seal Brown|493B39;19-1016|Java|433331;19-0915|Coffee Bean|40312F;12-1006|Mother Of Pearl|E9D4C3;12-1007|Pastel Rose Tan|E9D1BF;12-1005|Novelle Peach|E7CFBD;12-0807|Sun Kiss|EBD1BB;13-1011|Ivory Cream|DAC0A7;14-1210|Shifting Sand|D8C0AD;13-1013|Appleblossom|DDBCA0;12-0601|Eggnog|ECE1D3;13-1108|Cream Tan|E4C7B8;13-1106|Sand Dollar|DECDBE;14-1209|Smoke Gray|CEBAA8;15-1308|Doeskin|BDAB9B;15-1215|Sesame|BAA38B;16-1210|Light Taupe|B19D8D;16-1318|Warm Taupe|AF9483;16-1412|Stucco|A58D7F;16-1415|Almondine|A78C8B;16-1414|Chanterelle|A28776;17-1418|Ginger Snap|977D70;17-1321|Woodsmoke|947764;17-1319|Amphora|9F8672;15-1309|Moonlight|C5B1A0;14-1212|Frappe|D1B7A0;15-1315|Rugby Tan|C2A594;16-1221|Roebuck|B09080;17-1223|Praline|AD8B75;17-1322|Burro|9E7E67;17-1417|Beaver Fur|997867;14-1213|Toasted Almond|D2B49C;17-1225|Tawny Birch|AE856C;16-1323|Macaroon|B38B71;17-1226|Tawny Brown|AB856F;17-1224|Camel|B0846A;16-1331|Toast|CA9978;16-1327|Toasted Nut|C08768;12-0911|Nude|F2D3BC;12-0912|Tender Peach|F8D5B8;12-0913|Alesan|F1CEB3;12-0915|Pale Peach|FED1BD;12-1011|Peach Puree|EFCFBA;13-1114|Bellini|F4C9B1;14-1217|Amberlight|E2BEA2;12-1107|Pink Champagne|F0D8CC;12-1008|Linen|EDD2C0;12-1010|Scallop Shell|FBD8C9;12-1209|Soft Pink|F2D8CD;13-1404|Pale Dogwood|EDCDC2;12-1206|Silver Peony|E7CFC7;14-1307|Rose Dust|CDB2A5;13-1405|Shell|E1CFC6;13-1107|Whisper Pink|DACBBE;12-1404|Pink Tint|DBCBBD;14-1311|Evening Sand|DDB6AB;15-1317|Sirocco|C39D88;16-1317|Brush|B99984;17-1227|Cafe Au Lait|AE8774;14-1310|Cameo Rose|D7B8AB;14-1312|Pale Blush|E4BFB3;14-1313|Rose Cloud|DBB0A2;14-1314|Spanish Villa|DFBAA9;15-1316|Maple Sugar|C9A38D;16-1219|Tuscany|BE9785;16-1422|Cork|BA8671;13-1109|Bisque|EDCAB5;15-1319|Almost Apricot|E5B39B;15-1318|Pink Sand|DFB19B;14-1220|Peach Nougat|E6AF91;15-1327|Peach Bloom|D99B7C;15-1322|Dusty Coral|D29B83;16-1220|Cafe Creme|C79685;16-1235|Sandstorm|BD8B69;16-1341|Butterum|C68F65;16-1336|Biscuit|B4835B;17-1137|Cashew|A47149;16-1432|Almond|A7754D;17-1330|Lion|A0714F;18-1030|Thrush|936B4F;17-1230|Mocha Mousse|A47864;17-1430|Pecan Brown|A36E51;17-1143|Hazel|AE7250;17-1336|Bran|A66E4A;17-1340|Adobe|A3623B;18-1142|Leather Brown|97572B;18-1154|Glazed Ginger|91552B;16-1328|Sandstone|C48A69;16-1439|Caramel|C37C54;17-1147|Amber Brown|A66646;18-1239|Sierra|985C41;18-1244|Ginger Bread|8C4A2F;18-1140|Mocha Bisque|8C543A;19-1241|Tortoise Shell|754734;16-1332|Pheasant|C68463;16-1429|Sunburn|B37256;17-1436|Raw Sienna|B9714F;17-1347|Autumn Leaf|B56A4C;18-1450|Mecca Orange|BD5745;18-1248|Rust|B55A30;18-1250|Bombay Brown|9F5130;13-1012|Frosted Almond|D2C2AC;14-1012|Champagne Beige|B39F8D;15-0927|Pale Gold|BD9865;16-0836|Rich Gold|C8B273;16-1325|Copper|C47E5A;18-1537|Copper Coin|BA6B57;14-5002|Silver|A2A2A1;17-1422|Raw Umber|92705F;18-1321|Brownie|8F7265;18-1314|Acorn|7E5E52;18-1320|Clove|876155;18-1229|Carob Brown|855C4C;18-1235|Russet|8F5F50;18-1137|Rawhide|865E49;18-1433|Chutney|98594B;18-1441|Baked Clay|9C5642;18-1336|Copper Brown|9A6051;18-1242|Brown Patina|834F3D;18-1238|Rustic Brown|855141;18-1230|Coconut Shell|874E3C;19-1333|Sequoia|804839;19-1228|Root Beer|714A41;19-1235|Brunette|664238;19-1320|Sable|6E403C;19-1436|Cinnamon|6B4139;19-1431|Fudgesickle|63403A;19-1430|Mink|734B42;19-1220|Cappuccino|633F33;18-1421|Cognac|8B645A;18-1326|Nutmeg|7E5C54;19-1012|French Roast|58423F;19-1420|Deep Mahogany|553B39;19-1321|Rum Raisin|583432;19-1322|Brown Stone|593C39;19-1317|Bitter Chocolate|503130;18-1425|Mahogany|824D46;19-1334|Henna|7C423C;19-1245|Arabian Spice|884332;19-1325|Hot Chocolate|683B39;19-1338|Russet Brown|743332;19-1331|Madder Brown|6A3331;19-1327|Andorra|603535;11-0510|Afterglow|F3E6C9;11-0617|Transparent Yellow|F4ECC2;12-0715|Double Cream|F3E0AC;13-0822|Sunlight|EDD59E;13-0922|Straw|E0C992;14-0935|Jojoba|DABE81;14-1031|Rattan|D1B272;14-1110|Boulder|D1BE9B;13-0715|Sea Mist|D8C9A3;13-0915|Reed Yellow|DCC99E;13-0613|Chino Green|D9CAA5;14-0925|Parsnip|D6C69A;12-0619|Dusty Yellow|D4CC9A;15-0719|Silver Fern|BBAA7E;12-0626|Lemon Grass|DCD494;13-0725|Raffia|DAC483;13-0624|Golden Mist|D5CD94;14-0826|Pampas|CFBB7B;14-0740|Bamboo|D2B04C;15-0643|Cress Green|BCA949;16-0847|Olive Oil|A98B2D;14-0626|Dried Moss|CCB97E;14-0647|Celery|CEC153;13-0640|Acacia|DACD65;14-0755|Sulphur|DDB614;15-0743|Oil Yellow|C4A647;16-0742|Green Sulphur|AE8E2C;17-0839|Golden Palm|AA8805;14-1025|Cocoon|C9B27C;14-0721|Hemp|C0AD7C;15-0730|Southern Moss|BCA66A;15-0732|Olivenite|C1A65C;15-0636|Golden Green|BDB369;16-0730|Antique Gold|B59E5F;16-0737|Burnished Gold|AA9855;12-0722|French Vanilla|EFE1A7;11-0616|Pastel Yellow|F2E6B1;11-0710|Tender Yellow|EDEDB7;11-0618|Wax Yellow|EDE9AD;12-0721|Lemonade|F0E79D;11-0620|Elfin Yellow|EEEA97;12-0740|Limelight|F0E87D;14-0827|Dusky Citron|E3CC81;14-0636|Muted Lime|D1C87C;13-0632|Endive|D2CC81;13-0720|Custard|E5D68E;12-0633|Canary Yellow|DFD87E;12-0738|Yellow Cream|EFDC75;13-0739|Cream Gold|DEC05F;12-0642|Aurora|EDDD59;13-0648|Green Sheen|D9CE52;13-0746|Maize|EEC843;12-0643|Blazing Yellow|FEE715;12-0752|Buttercup|FAE03C;14-0756|Empire Yellow|F7D000;13-0752|Lemon|F3BF08;14-0848|Mimosa|F0C05A;13-0850|Aspen Gold|FFD662;13-0758|Dandelion|FFD02E;13-0858|Vibrant Yellow|FFDA29;14-0760|Cyber Yellow|FFD400;14-0852|Freesia|F3C12C;13-0859|Lemon Chrome|FFC300;12-0720|Mellow Yellow|F0DD9D;12-0824|Pale Banana|FAE199;12-0825|Popcorn|F8DE8D;12-0727|Sunshine|FADE85;12-0736|Lemon Drop|FDD878;13-0755|Primrose Yellow|F6D155;14-0754|Super Lemon|E4BF45;14-0837|Misted Yellow|DAB965;15-0942|Sauterne|C5A253;16-0946|Honey|BA9238;16-0954|Arrowwood|BC8D1F;16-0953|Tawny Olive|C4962C;15-0850|Ceylon Yellow|D4AE40;15-0751|Lemon Curry|CDA323;15-1132|Fall Leaf|C9A86A;16-1126|Antelope|B19664;16-1133|Mustard Gold|B08E51;16-0948|Harvest Gold|B68A3A;16-0952|Nugget Gold|C89720;15-0948|Chinese Yellow|C6973F;15-0953|Golden Yellow|CB8E16;14-1036|Ochre|D6AF66;16-0945|Tinsel|C3964D;16-0947|Bright Gold|CF9F52;15-1142|Honey Gold|D1A054;16-1139|Amber Gold|C19552;15-1046|Mineral Yellow|D39C43;16-0950|Narcissus|C39449;14-1113|Marzipan|D8C09D;16-0928|Curry|BE9E6F;16-1326|Prairie Sand|B59A6A;17-1047|Honey Mustard|B68F52;17-1129|Wood Thrush|A47D43;18-0940|Golden Brown|91672F;18-0937|Bronze Brown|825E2F;17-1045|Apple Cinnamon|B0885A;17-1128|Bone Brown|9D7446;17-1125|Dijon|97754C;17-1036|Bistre|98754A;17-0942|Medal Bronze|977547;18-0939|Cumin|927240;19-1034|Breen|795D34;13-0840|Snapdragon|FED777;13-0941|Banana Cream|FFCF73;14-0850|Daffodil|FDC04E;14-0846|Yolk Yellow|E2B051;14-0951|Golden Rod|E2A829;15-0955|Old Gold|ECA825;14-0957|Spectra Yellow|F7B718;12-0826|Golden Haze|FBD897;14-0936|Sahara Sun|DFC08A;14-1038|New Wheat|D7B57F;13-0932|Cornsilk|EDC373;14-0847|Buff Yellow|F1BF70;13-0940|Sunset Gold|F7C46C;13-0939|Golden Cream|F7B768;13-1025|Impala|F8CE97;13-0935|Flax|FFC87D;13-0945|Pale Marigold|FFC66E;13-0942|Amber Yellow|FAB75A;14-1045|Amber|EFAD55;14-1041|Golden Apricot|DDA758;14-0941|Beeswax|EBA851;13-0947|Banana|FCB953;14-0955|Citrus|F9AC2F;15-1050|Golden Glow|D99938;15-1049|Artisans Gold|F2AB46;16-1054|Sunflower|D39237;18-0935|Buckthorn Brown|A76F1F;18-0950|Cathay Spice|99642C;16-0940|Taffy|C39B6A;16-1144|Oak Buff|CF9C63;16-1143|Honey Yellow|CA9456;17-1040|Spruce Yellow|BE8A4A;17-1048|Inca Gold|BB7A2C;18-1160|Sudan Brown|AC6B29;18-0933|Rubber|815B37;13-1016|Wheat|DEC5A5;13-1015|Honey Peach|DCBD9E;13-1018|Desert Dust|E3BC8E;12-0921|Golden Straw|E6BD8F;13-1024|Buff|EBC396;14-1127|Desert Mist|E0B589;15-1231|Clay|D2A172;12-0822|Golden Fleece|F2D1A0;13-1031|Apricot Sherbet|FACD9E;13-1030|Sunburst|F6C289;13-1027|Apricot Cream|F1BD89;14-1128|Buff Orange|FFBB7C;15-1145|Chamois|F7B26A;14-1051|Warm Apricot|FFB865;14-1050|Marigold|FADC53;16-1142|Golden Nugget|DB9B59;15-1147|Butterscotch|E19640;16-1148|Nugget|CF8848;16-1342|Buckskin|D18E54;16-1140|Yam|D0893F;17-1046|Golden Oak|BE752D;15-1062|Gold Fusion|FFB000;14-1064|Saffron|FFA500;15-1054|Cadmium Yellow|EE9626;14-1159|Zinnia|FFA010;15-1058|Radiant Yellow|FC9E21;15-1153|Apricot|F19035;15-1150|Dark Cheddar|E08119;13-1020|Apricot Ice|FBBE99;14-1133|Apricot Nectar|ECAA79;15-1234|Gold Earth|DD9C6B;15-1237|Apricot Tan|DD9760;16-1150|Topaz|D08344;16-1346|Golden Ochre|C77943;16-1443|Apricot Buff|CD7E4D;14-1231|Peach Cobbler|FFB181;14-1135|Salmon Buff|FEAA7B;14-1139|Pumpkin|F5A26F;15-1245|Mock Orange|FFA368;15-1242|Muskmelon|EC935E;16-1338|Copper Tan|DE8E65;16-1337|Coral Gold|D27D56;16-1255|Russet Orange|E47127;16-1253|Orange Ochre|DC793A;16-1350|Amberglow|DC793E;16-1454|Jaffa Orange|D86D39;17-1353|Apricot Orange|C86B3C;16-1448|Burnt Orange|C86733;16-1260|Harvest Pumpkin|D56231;15-1160|Blazing Orange|FFA64F;15-1157|Flame Orange|FB8B23;15-1164|Bright Marigold|FF8D00;15-1263|Autumn Glory|FF8812;16-1257|Sun Orange|F48037;16-1356|Persimmon Orange|F47327;17-1350|Orange Popsicle|FF7913;16-1343|Autumn Sunset|F38554;15-1247|Tangerine|F88F58;16-1357|Bird Of Paradise|FF8C55;16-1359|Orange Peel|FA7A35;16-1459|Mandarin Orange|EC6A37;16-1462|Golden Poppy|F56733;16-1364|Vibrant Orange|FF7420;16-1360|Nectarine|FF8656;16-1349|Coral Rose|F3774D;16-1361|Carrot|FD6F3B;16-1452|Firecracker|F36944;17-1464|Red Orange|F05627;16-1362|Vermillion Orange|F9633B;17-1462|Flame|F2552C;13-1026|Creampuff|FFCDA8;12-0917|Bleached Apricot|FCCAAC;13-1017|Almond Cream|F4C29F;14-1225|Beach Sand|FBB995;13-1019|Cream Blush|F8C19A;13-1022|Caramel Cream|F4BA94;13-1023|Peach Fuzz|FFBE98;13-1021|Prairie Sunset|FFBB9E;14-1224|Coral Sands|EDAA86;14-1230|Apricot Wash|FBAC82;15-1333|Canyon Sunset|E1927A;16-1340|Brandied Melon|CE7B5B;16-1435|Carnelian|CE785D;17-1446|Mango|B75E41;14-1227|Peach|F2A987;15-1239|Canteloupe|FFA177;15-1331|Coral Reef|FAA181;15-1334|Shell Coral|EA9575;15-1340|Cadmium Orange|F99471;16-1442|Melon|FE8863;16-1344|Dusty Orange|E27A53;16-1441|Arabesque|D16F52;16-1440|Langoustino|CA6C56;17-1444|Ginger|C96551;16-1450|Flamingo|DF7253;18-1447|Orange Rust|C25A3C;18-1354|Burnt Ochre|BB4F35;18-1448|Chili|BE5141;18-1535|Ginger Spice|B65D48;18-1451|Autumn Glaze|B3573F;18-1343|Auburn|A15843;19-1250|Picante|8D3F2D;18-1444|Tandori Spice|9F4440;18-1540|Cinnabar|9C453B;18-1547|Bossa Nova|973A36;13-1318|Tropical Peach|FFC4B2;14-1219|Peach Parfait|F8BFA8;14-1318|Coral Pink|E8A798;14-1316|Dusty Pink|DEAA9B;16-1330|Muted Clay|D29380;15-1523|Shrimp|E29A86;17-1341|Tawny Orange|D37F6F;16-1329|Coral Haze|E38E84;16-1431|Canyon Clay|CE8477;16-1526|Terra Cotta|D38377;17-1524|Desert Sand|BD7B74;18-1436|Light Mahogany|AD6D68;17-1525|Cedar Wood|A1655B;18-1435|Withered Rose|A26666;16-1522|Rose Dawn|C2877B;17-1514|Ash Rose|B5817D;17-1518|Old Rose|B47B77;17-1424|Brick Dust|B07069;17-1520|Canyon Rose|AF6C67;18-1630|Dusty Cedar|AD5D5D;18-1438|Marsala|964F4C;17-1540|Apricot Brandy|C26A5A;17-1532|Aragon|B06455;18-1536|Hot Sauce|AB4F41;18-1346|Bruschetta|A75949;18-1434|Etruscan Red|A2574B;18-1443|Redwood|A6594C;18-1350|Burnt Brick|A14D3A;18-1629|Faded Rose|BF6464;18-1648|Baked Apple|B34646;18-1658|Pompeian Red|A4292E;18-1449|Ketchup|9A382D;18-1442|Red Ochre|913832;18-1531|Barn Red|8F423B;19-1540|Burnt Henna|7E392F;14-1419|Peach Pearl|FFB2A5;14-1418|Peach Melba|FBBDAF;14-1420|Apricot Blush|FEAEA5;14-1324|Peach Bud|FDB2AB;16-1434|Coral Almond|E29D94;16-1520|Lobster Bisque|DD9289;16-1624|Lantana|DA7E7A;14-1228|Peach Nectar|FFB59B;14-1323|Salmon|FAAA94;15-1423|Peach Amber|FB9F93;15-1435|Desert Flower|FF9687;15-1530|Peach Pink|FA9A85;16-1529|Burnt Coral|E9897E;16-1532|Crabapple|D77E70;15-1433|Papaya Punch|FCA289;16-1543|Fusion Coral|FF8576;16-1542|Fresh Salmon|FF7F6A;16-1544|Persimmon|F67866;16-1539|Coral|ED7464;16-1546|Living Coral|FF6F61;17-1656|Hot Coral|F35B53;16-1632|Shell Pink|F88180;16-1641|Georgia Peach|F97272;16-1640|Sugar Coral|F56C73;17-1647|Dubarry|F25F66;17-1643|Porcelain Rose|EA6B6A;17-1644|Spiced Coral|D75C5D;18-1649|Deep Sea Coral|D9615B;17-1635|Rose Of Sharon|DC5B62;18-1651|Cayenne|E04951;18-1762|Hibiscus|DD3848;17-1654|Poinsettia|CB3441;17-1641|Chrysanthemum|BE454F;17-1545|Cranberry|BB4A4D;18-1643|Cardinal|AD3E48;17-1456|Tigerlily|E2583E;17-1558|Grenadine|DF3F32;17-1562|Mandarin Red|E74A33;17-1564|Fiesta|DD4132;17-1563|Cherry Tomato|EB3C27;18-1561|Orange Com|DA321C;18-1445|Spicy Orange|D73C26;16-1541|Camellia|F6745F;16-1451|Nasturtium|FE6347;17-1547|Emberglow|EA6759;17-1544|Burnt Sienna|C65D52;17-1553|Paprika|CE4D42;18-1454|Red Clay|C2452D;18-1555|Molten Lava|B5332E;17-1663|Bittersweet|D93744;17-1664|Poppy Red|DC343B;18-1660|Tomato|CE2939;18-1664|Fiery Red|D01C1F;18-1662|Flame Scarlet|CD212A;18-1763|High Risk Red|C71F2D;18-1550|Aurora Red|B93A32;18-1652|Rococco Red|BB363F;18-1661|Tomato Puree|C53346;18-1764|Lollipop|CC1C3B;18-1761|Ski Patrol|BB1237;19-1760|Scarlet|BC2B3D;19-1764|Lipstick Red|B31A38;19-1762|Crimson|AE0E36;19-1763|Formula One|BD162C;18-1655|Mars Red|BC2731;19-1761|Tango Red|AC0E2E;18-1663|Chinese Red|BE132D;19-1663|Ribbon Red|B92636;19-1664|True Red|BF1932;19-1557|Chili Pepper|9B1B30;14-1714|Quartz Pink|EFA6AA;15-1717|Pink Icing|EEA0A6;14-1513|Blossom|F2B2AE;14-1521|Peaches N Cream|F4A6A3;15-1621|Candlelight Peach|F8A39D;16-1720|Strawberry Ice|E78B90;16-1626|Peach Blossom|DE8286;15-1821|Flamingo Pink|F7969E;16-1723|Confetti|E6798E;17-1928|Bubblegum|EA738D;16-1735|Pink Lemonade|EE6D8A;17-1930|Camellia Rose|EB6081;17-1929|Rapture Rose|D16277;17-1927|Desert Rose|CF6977;15-1922|Geranium Pink|F6909D;15-1624|Conch Shell|FC8F9B;15-1626|Salmon Rose|FF8D94;16-1731|Strawberry Pink|F57F8E;17-1736|Sunkist Coral|EA6676;17-1744|Calypso Coral|EE5C6C;16-1620|Tea Rose|DC7178;17-1753|Geranium|DA3D58;17-1755|Paradise Pink|E4445E;18-1756|Teaberry|DC3855;18-1755|Rouge Red|E24666;18-1754|Raspberry|D32E5E;17-1842|Azalea|D42E5B;18-1856|Virtual Pink|C6174E;17-1740|Claret Red|C84C61;18-1741|Raspberry Wine|B63753;18-1852|Rose Red|C92351;18-1760|Barberry|BF1945;18-1945|Bright Rose|C51959;19-1860|Persian Red|A21441;19-1955|Cerise|A41247;13-2806|Pink Lady|EFC1D6;14-2710|Lilac Sachet|E9ADCA;14-2311|Prism Pink|F0A1BF;15-2215|Begonia Pink|EC9ABE;15-2718|Fuchsia Pink|DF88B7;15-2214|Rosebloom|E290B2;17-2520|Ibis Rose|CA628F;15-2216|Sachet Pink|F18AAD;16-2120|Wild Orchid|D979A2;15-2217|Aurora Pink|E881A6;17-2120|Chateau Rose|D2738F;15-1920|Morning Glory|EE819F;16-2126|Azalea Pink|E96A97;17-2127|Shocking Pink|DE5B8C;17-1937|Hot Pink|E55982;17-2033|Fandango Pink|E04F80;18-2120|Honeysuckle|D94F70;18-2043|Raspberry Sorbet|D2386C;17-1831|Carmine|BC4869;17-2031|Fuchsia Rose|C74375;18-2143|Beetroot Purple|CF2D71;16-2124|Pink Carnation|ED7A9E;17-2230|Carmine Rose|E35B8F;17-2036|Magenta|D23C77;18-2133|Pink Flambe|D3507A;18-2436|Fuchsia Purple|D33479;17-2227|Lilac Rose|BD4275;18-2336|Very Berry|B73275;17-2625|Super Pink|CE6BA4;17-2627|Phlox Pink|CE5E9A;18-2333|Raspberry Rose|CC4385;17-2624|Rose Violet|C0428A;18-2328|Fuchsia Red|AB3475;18-2326|Cactus Flower|A83E6C;18-2525|Magenta Haze|9D446E;11-2511|Shrinking Violet|F4E1E6;12-2904|Primrose Pink|EED4D9;14-1508|Silver Pink|DCB1AF;14-1511|Powder Pink|ECB2B3;16-1617|Mauveglow|D18489;16-1610|Brandied Apricot|CA848A;17-1718|Dusty Rose|BA797D;12-2102|Mauve Morn|ECD6D6;12-2902|Mauve Chalk|E5D0CF;12-1304|Pearl|F9DBD8;15-1611|Bridal Rose|D69FA2;15-1614|Blush|D1969A;18-1634|Baroque Rose|B35A66;18-1635|Slate Rose|B45865;17-1537|Mineral Red|B35457;18-1633|Garnet Rose|AC4B55;17-1633|Holly Berry|B44E5D;19-1759|American Beauty|A73340;19-1862|Jester Red|9E1030;19-1656|Rio Red|8A2232;19-1940|Rumba Red|7C2439;18-1631|Earth Red|95424E;19-1840|Deep Claret|973443;19-1655|Garnet|953640;19-1543|Brick Red|8C373E;19-1532|Rosewood|813639;19-1934|Tibetan Red|782A39;19-1650|Biking Red|77212E;18-1426|Apple Butter|844B4D;19-1524|Oxblood Red|70393F;19-1533|Cowhide|884344;19-1530|Burnt Russet|7E3940;19-1629|Ruby Wine|77333B;19-1726|Cordovan|702F3B;19-1725|Tawny Port|5C2C35;13-1407|Creole Pink|F7D5CC;13-1504|Peach Blush|E4CCC6;13-1406|Cloud Pink|F5D1C8;12-1212|Veiled Rose|F8CDC9;12-1207|Pearl Blush|F4CEC5;13-1310|English Rose|F4C6C3;14-1905|Lotus|E2C1C0;11-1408|Rosewater|F6DBD8;14-1309|Peach Whip|DBBEB7;14-1506|Rose Smoke|D3B4AD;15-1415|Coral Cloud|E2A9A1;15-1512|Misty Rose|CAA39A;15-1516|Peach Beige|D3A297;16-1516|Cameo Brown|C08A80;13-1409|Seashell Pink|F7C8C2;13-1408|Chintz Rose|EEC4BE;13-1510|Impatiens Pink|FFC4BC;14-1907|Peachskin|DFB8B6;15-1515|Mellow Rose|D9A6A1;16-1511|Rose Tan|D19C97;16-1518|Rosette|CE8E8B;17-1522|Mauvewood|A75D67;17-1623|Rose Wine|A4596D;17-1723|Malaga|9F5069;18-1725|Dry Rose|8C4759;18-1718|Hawthorn Rose|884C5E;18-1619|Maroon|834655;18-1420|Wild Ginger|7C4C53;19-2047|Sangria|982551;19-1850|Red Bud|962D49;18-2027|Beaujolais|80304C;19-2033|Anemone|842C48;19-2030|Beet Red|7A1F3D;19-2025|Red Plum|7C2946;19-2024|Rhododendron|722B3F;12-2906|Barely Pink|F8D7DD;12-1310|Blushing Bride|FBD3D9;12-2905|Cradle Pink|EDD0DD;13-2803|Pale Lilac|E1C6CC;13-1904|Chalk Pink|E6C5CA;12-2903|Light Lilac|DEC6D3;14-2305|Pink Nectar|D8AAB7;12-1305|Heavenly Pink|F4DEDE;13-2004|Potpourri|E7C9CA;12-1605|Crystal Pink|EDD0CE;12-1706|Pink Dogwood|F7D1D1;12-1708|Crystal Rose|FDC3C6;13-2005|Strawberry Cream|F4C3C4;13-1513|Gossamer Pink|FAC8C3;13-1906|Rose Shadow|F9C2CD;13-2010|Orchid Pink|F3BBCA;13-2006|Almond Blossom|F5BEC7;14-1909|Coral Blush|E6B2B8;14-1911|Candy Pink|F5B0BD;15-1816|Peony|ED9CA8;15-1912|Sea Pink|DE98AB;16-2215|Cashmere Rose|CE879F;16-1715|Wild Rose|CE8498;15-2210|Orchid Smoke|D294AA;16-1712|Polignac|C28799;16-1708|Lilas|B88995;16-2111|Mauve Orchid|B58299;16-2107|Orchid Haze|B0879B;13-2804|Parfait Pink|E9C3CF;13-2805|Pink Mist|E6BCCD;14-2307|Cameo Pink|DBA9B8;14-2808|Sweet Lilac|E8B5CE;14-3207|Pink Lavender|D9AFCA;14-3209|Pastel Lavender|D8A1C4;15-3214|Orchid|D198C5;15-2913|Lilac Chiffon|DE9BC4;16-2614|Moonlite Mauve|D28FB0;16-3118|Cyclamen|D687BA;16-3116|Opera Mauve|CA80B1;16-3115|Crocus|C67FAE;17-3014|Mulberry|A76C97;18-3025|Striking Purple|944E87;16-3320|Violet|C17FB5;17-3323|Iris Orchid|A767A2;18-3224|Radiant Orchid|AD5E99;17-3020|Spring Crocus|BA69A1;18-3230|Meadow Mauve|A9568C;18-3015|Amethyst|864D75;19-2428|Magenta Purple|6B264B;17-3023|Rosebud|B65F9A;18-3027|Purple Orchid|AD4D8C;19-2434|Festival Fuchsia|9E2C6A;18-2527|Baton Rouge|973C6C;19-2431|Boysenberry|85325C;19-2432|Raspberry Radiance|802A50;19-2430|Purple Potion|692746;17-2617|Dahlia Mauve|A64F82;18-3339|Vivid Viola|993C7C;19-2630|Wild Aster|92316F;18-3022|Deep Orchid|903F75;18-2320|Clover|8A3371;18-2929|Purple Wine|8C3573;19-2924|Hollyhock|823270;18-3331|Hyacinth Violet|8D4687;18-3324|Dahlia|843E83;19-3336|Sparkling Grape|773376;19-3138|Byzantium|853B7B;19-2820|Phlox|692D5D;19-3230|Grape Juice|682961;19-3022|Gloxinia|622E5A;13-3801|Crystal Gray|D7CBC4;14-1305|Mushroom|BDACA3;16-1509|Shadow Gray|BBA5A0;16-1703|Sphinx|AB9895;16-1506|Bark|A99592;16-1510|Fawn|AE9490;16-1508|Adobe Rose|BA9F99;15-1607|Pale Mauve|C6A4A4;16-1806|Woodrose|AE8C8E;16-1707|Deauville Mauve|AF9294;18-1807|Twilight Mauve|8B6F70;18-1612|Rose Taupe|806062;18-1512|Rose Brown|80565B;18-1616|Roan Rouge|885157;17-1510|Antler|957A76;18-1409|Peppercorn|6C5656;19-1606|Raisin|524144;19-1620|Huckleberry|5B4349;19-1621|Catawba Grape|5D3C43;19-1518|Puce|503938;19-1619|Fudge|493338;15-1511|Mahogany Rose|C5A193;17-1516|Burlwood|9B716B;18-1415|Marron|6E4C4B;19-1625|Decadent Chocolate|513235;19-1521|Red Mahogany|60373D;19-1623|Vineyard Wine|58363D;19-2118|Winetasting|492A34;19-1525|Port|663336;19-1526|Chocolate Truffle|612E35;19-1617|Burgundy|64313E;19-1522|Zinfandel|5C2935;19-1528|Windsor Wine|582B36;19-1627|Port Royale|502B33;19-1718|Fig|532D3B;15-2706|Violet Ice|C2ACB1;15-1905|Burnished Lilac|C5AEB1;15-2705|Keepsake Lilac|C0A5AE;16-3205|Mauve Shadows|B598A3;15-2205|Dawn Pink|BFA3AF;14-3204|Fragrant Lilac|CEADBE;15-3207|Mauve Mist|C49BD4;17-1608|Heather Rose|AD6D7F;17-1818|Red Violet|A35776;17-1612|Mellow Mauve|996378;17-1710|Bordeaux|96637B;18-1720|Violet Quartz|8B4963;18-1716|Damson|854C65;19-2410|Amaranth|6F3C56;15-1906|Zephyr|C89FA5;17-1610|Dusky Orchid|9A7182;18-2109|Grape Shake|886971;17-1511|Wistful Mauve|946C74;18-1709|Tulipwood|805466;18-1710|Grape Nectar|8D5C74;18-3011|Argyle Purple|895C79;17-1512|Nostalgia Rose|A4777E;17-1614|Deco Rose|985F68;18-1613|Renaissance Rose|865560;18-1614|Nocturne|7A4B56;18-1418|Crushed Berry|804F5A;19-2312|Crushed Violets|643A4C;19-1716|Mauve Wine|5B3644;18-1411|Plum Wine|674550;19-2311|Eggplant|613F4C;19-2014|Prune|603749;19-1608|Prune Purple|5C3A4D;19-2315|Grape Wine|5A2F43;19-2514|Italian Plum|533146;19-2520|Potent Purple|462639;16-3310|Lavender Herb|B18EAA;16-3307|Lavender Mist|AE90A7;17-3410|Valerian|9F7A93;18-3220|Very Grape|927288;18-3211|Grapeade|85677B;18-3012|Purple Gumdrop|7A596F;18-3013|Berry Conserve|765269;18-3418|Chinese Violet|835E81;18-3522|Crushed Grape|7A547F;18-3218|Concord Grape|7C5379;19-3424|Sunset Purple|6F456E;19-3325|Wood Violet|75406A;19-3223|Purple Passion|683D62;19-2524|Dark Purple|582147;18-3415|Grape Jam|725671;19-3323|Deep Purple|50314C;19-2814|Wineberry|5A395B;19-3518|Grape Royale|4F2D54;19-3218|Plum Purple|51304E;19-2009|Hortensia|553B50;19-2816|Blackberry Wine|4D3246;19-3714|Navy Cosmos|503B53;19-3215|Indigo|4C3957;19-3519|Purple Pennant|432C47;19-3316|Plum Perfect|473442;19-3619|Sweet Grape|4B3B4F;19-3217|Shadow Purple|4E334E;19-3520|Blackberry Cordial|3F2A47;19-3620|Purple Reign|56456B;19-3722|Mulberry Purple|493C62;19-3720|Gothic Grape|473951;19-3728|Grape|433455;19-3617|Mysterioso|46394B;19-3725|Purple Velvet|41354D;19-3712|Nightshade|433748;13-3802|Orchid Tint|DBD2DB;13-3803|Lilac Ash|D7CDCD;13-3804|Gray Lilac|D4CACD;14-3803|Hushed Violet|D1C0BF;15-3802|Cloud Gray|B7A9AC;17-1505|Quail|98868C;17-3808|Nirvana|A2919B;13-3805|Orchid Hush|CEC3D2;14-3805|Iris|BAAFBC;16-3304|Sea Fog|A5929D;17-1605|Elderberry|9D848E;18-1706|Black Plum|6C5765;18-1405|Flint|705861;19-1624|Sassafras|54353B;14-3904|Evening Haze|BDB8C7;14-3907|Thistle|B9B3C5;17-3910|Lavender Gray|9890A2;17-3906|Minimal Gray|948D99;17-3810|Purple Ash|8F8395;18-3710|Gray Ridge|847986;18-3712|Purple Sage|75697E;16-3812|Heirloom Lilac|9D96B2;16-3810|Wisteria|A198AF;17-3812|Dusk|897F98;17-3817|Daybreak|8981A0;18-3812|Cadet|6A6378;18-3714|Mulled Grape|675A74;19-3716|Purple Plumeria|473854;14-3903|Lilac Marble|C3BABF;15-0703|Ashes Of Roses|B5ACAB;16-3803|Gull Gray|A49CA0;17-2601|Zinc|92898A;17-3802|Gull|918C8F;18-1703|Shark|6D636B;18-1404|Sparrow|69595C;13-3406|Orchid Ice|E0D0DB;13-3405|Lilac Snow|E0C7D7;14-3206|Winsome Orchid|D4B9CB;15-3508|Fair Orchid|C0AAC0;15-3507|Lavender Frost|BDABBE;14-3710|Orchid Petal|BFB4CB;14-3812|Pastel Lilac|BDB0D0;14-3612|Orchid Bloom|C5AECF;15-3412|Orchid Bouquet|D1ACCE;16-3521|Lupine|BE9CC1;16-3416|Violet Tulle|C193C0;16-3617|Sheer Lilac|B793C0;16-3520|African Violet|B085B7;17-3313|Dusty Lavender|A1759C;17-3730|Paisley Purple|8B79B1;17-3619|Hyacinth|936CA7;17-3628|Amethyst Orchid|926AA6;18-3533|Dewberry|8B5987;18-3520|Purple Heart|745587;19-3526|Meadow Violet|764F82;19-3642|Royal Purple|603F83;18-3633|Deep Lavender|775496;18-3531|Royal Lilac|774D8E;19-3542|Pansy|653D7C;19-3438|Bright Violet|784384;19-3536|Amaranth Purple|6A397B;19-3540|Purple Magic|663271;19-3220|Plum|5A315D;18-3615|Imperial Palace|604E7A;18-3518|Patrician Purple|6C4E79;19-3622|Loganberry|5A4769;19-3514|Majesty|593761;19-3528|Imperial Purple|542C5D;19-3640|Crown Jewel|482D54;19-3731|Parachute Purple|392852;13-3820|Lavender Fog|D2C4D6;15-3620|Lavendula|BCA4CB;15-3817|Lavender|AFA4CE;17-3725|Bougainvillea|9884B9;16-3823|Violet Tulip|9E91C3;17-3615|Chalk Violet|8F7DA5;18-3718|Purple Haze|807396;16-3110|Smoky Grape|B88AAC;16-3525|Regal Orchid|A98BAF;16-3815|Viola|A692BA;17-3612|Orchid Mist|917798;18-3513|Grape Compote|6B5876;18-3715|Montana Grape|6C5971;18-3410|Vintage Violet|634F62;17-3826|Aster Purple|7D74A8;17-3834|Dahlia Purple|7E6EAC;18-3737|Passion Flower|6D5698;18-3838|Ultra Violet|5F4B8B;19-3748|Prism Violet|53357D;19-3737|Heliotrope|4F3872;19-3632|Petunia|4F3466;18-3828|Corsican Blue|646093;18-3834|Veronica|6D6695;18-3943|Blue Iris|5A5B9F;18-3840|Purple Opulence|60569A;19-3730|Gentian Violet|544275;19-3850|Liberty|4D448A;19-3847|Deep Blue|44377D;18-3930|Bleached Denim|646F9B;18-3817|Heron|62617E;19-3936|Skipper Blue|484A72;19-3832|Navy Blue|403F6F;19-3842|Deep Wisteria|443F6F;19-3839|Blue Ribbon|3A395F;19-3830|Astral Aura|363151;13-4105|Lilac Hint|D0D0DA;15-3807|Misty Lilac|BCB4C4;14-3905|Lavender Blue|C5C0D0;14-3911|Purple Heather|BAB8D3;15-3909|Cosmic Sky|AAAAC4;15-3910|Languid Lavender|A2A1BA;16-3907|Dapple Gray|9C9BA7;16-3931|Sweet Lavender|9A9BC1;16-3925|Easter Egg|919BC9;17-3930|Jacaranda|848DC5;17-3932|Deep Periwinkle|7C83BC;18-3833|Dusted Peri|696BA0;18-3944|Violet Storm|5C619D;18-3946|Baja Blue|5F6DB0;16-3930|Thistle Down|9499BB;17-3925|Persian Violet|8C8EB2;18-3820|Twilight Purple|66648B;19-3947|Orient Blue|47457A;19-3951|Clematis Blue|363B7C;19-3955|Royal Blue|3D428B;18-3963|Spectrum Blue|3D3C7C;17-3924|Lavender Violet|767BA5;17-3922|Blue Ice|70789B;18-3927|Velvet Morning|60688D;18-3932|Marlin|515B87;19-3939|Blueprint|2D3359;19-3940|Blue Depths|263056;19-3933|Medieval Blue|29304E;16-3911|Lavender Aura|9F99AA;17-3917|Stonewash|74809A;19-3919|Nightshadow Blue|4E5368;19-3928|Blue Indigo|49516D;19-3915|Graystone|4D495B;19-3926|Crown Blue|464B65;19-3935|Deep Cobalt|404466;13-4110|Arctic Ice|BFC7D6;14-4106|Gray Dawn|BBC1CC;14-4110|Heather|B7C0D6;16-3919|Eventide|959EB7;17-4030|Silver Lake Blue|618BB9;17-3936|Blue Bonnet|6384B8;18-3937|Blue Yonder|5A77A8;16-3920|Lavender Lustre|8C9CC1;17-3919|Purple Impression|858FB1;16-3929|Grapemist|8398CA;15-3930|Vista Blue|81A0D4;16-4031|Cornflower Blue|7391C8;17-3934|Persian Jewel|6E81BE;18-3935|Wedgewood|6479B3;14-4112|Skyway|ADBED3;14-4115|Cashmere Blue|A5B8D0;14-4121|Blue Bell|93B4D7;15-3920|Placid Blue|8CADD3;16-4020|Della Robbia Blue|7A9DCB;16-4032|Provence|658DC6;17-4037|Ultramarine|5B7EBD;16-4021|Allure|7291B4;17-3923|Colony Blue|65769A;18-4027|Moonlight Blue|506886;18-3928|Dutch Blue|4A638D;19-4039|Delft|3D5E8C;19-4044|Limoges|243F6C;19-4027|Estate Blue|233658;17-4015|Infinity|6E7E99;18-3921|Bijou Blue|4E5E7F;18-3920|Coastal Fjord|505D7E;19-4030|True Navy|3F5277;19-4026|Ensign Blue|384C67;19-4118|Dark Denim|35465E;19-4028|Insignia Blue|2F3E55;15-4319|Air Blue|77ACC7;16-4127|Heritage Blue|5D96BC;15-4323|Ethereal Blue|5CA6CE;16-4134|Bonnie Blue|539CCC;17-4131|Cendre Blue|3E7FA5;18-4036|Parisian Blue|4F7CA4;18-4232|Faience|2A6A8B;15-4225|Alaskan Blue|6DA9D2;16-4132|Little Boy Blue|6EA2D5;17-4139|Azure Blue|4D91C6;17-4027|Riviera|5879A2;18-4029|Federal Blue|43628B;18-4041|Star Sapphire|386192;19-4037|Bright Cobalt|385D8D;16-4120|Dusk Blue|7BA0C0;18-4039|Regatta|487AB7;18-4043|Palace Blue|346CB0;18-4051|Strong Blue|1F5DA0;19-4053|Turkish Sea|195190;19-4056|Olympian Blue|1A4C8B;19-4052|Classic Blue|0F4C81;17-4041|Marina|4F84C4;18-4141|Campanula|3272AF;18-4045|Daphne|0F5F9A;18-4148|Victoria Blue|08589D;19-4049|Snorkel Blue|034F84;19-4050|Nautical Blue|1A5091;19-4150|Princess Blue|00539C;18-3949|Dazzling Blue|3850A0;18-3945|Amparo Blue|4960A8;19-3950|Deep Ultramarine|384883;19-3952|Surf The Web|203C7F;19-3864|Mazarine Blue|273C76;19-4057|True Blue|1E4477;19-3938|Twilight Blue|313D64;15-3915|Kentucky Blue|A5B3CC;15-4020|Cerulean|9BB7D4;14-4214|Powder Blue|96B3D2;16-4019|Forever Blue|899BB8;17-3915|Tempest|79839B;17-3918|Country Blue|717F9B;17-3920|English Manor|7181A4;13-4103|Illusion Blue|C9D3DC;13-4304|Ballad Blue|C0CEDA;13-4308|Baby Blue|B5C7D3;14-4210|Celestial Blue|A3B4C4;15-4008|Blue Fog|9BABBB;18-3916|Flint Stone|677283;18-3910|Folkstone Gray|626879;14-4206|Pearl Blue|B0B7BE;17-4405|Monument|84898C;19-4220|Dark Slate|46515A;19-4110|Midnight Navy|34414E;19-4010|Total Eclipse|2C313D;19-4015|Blue Graphite|323137;19-4013|Dark Navy|232F36;13-4404|Ice Flow|C6D2D2;15-4305|Quarry|98A0A5;17-5102|Griffin|8D8F8F;19-3906|Dark Shadow|4A4B4D;19-4014|Ombre Blue|434854;19-4019|India Ink|3C3F4A;19-4104|Ebony|41424A;19-3925|Patriot Blue|363756;19-3810|Eclipse|343148;19-4025|Mood Indigo|353A4C;19-3920|Peacoat|2B2E43;19-3921|Black Iris|2B3042;19-4024|Dress Blues|2A3244;19-4023|Blue Nights|363B48;15-4105|Angel Falls|A3BDD3;15-4005|Dream Blue|A0BCD0;16-4013|Ashley Blue|8699AB;16-4010|Dusty Blue|8C9DAD;19-4227|Indian Teal|3C586B;19-4316|Stargazer|39505C;19-4229|Orion Blue|3E4F5C;15-4312|Forget Me Not|8FADBD;17-4021|Faded Denim|798EA4;17-4020|Blue Shadow|66829A;18-3922|Coronet Blue|59728E;18-4020|Captains Blue|557088;18-4025|Copen Blue|516B84;18-3918|China Blue|546477;17-4320|Adriatic Blue|5C899B;18-4220|Provincial Blue|5C798E;17-4123|Niagara|5487A4;17-4023|Blue Heaven|5B7E98;18-4026|Stellar|46647E;18-4018|Real Teal|405D73;19-4125|Majolica Blue|274357;12-4609|Starlight Blue|B5CED4;14-4307|Winter Sky|A9C0CB;14-4508|Stratosphere|9EC1CC;15-4309|Sterling Blue|A2B9C2;16-4109|Arona|879BA3;17-4111|Citadel|748995;18-4215|Blue Mirage|5C6D7C;14-4306|Cloud Blue|A2B6B9;14-4506|Ether|9EB6B8;16-4414|Cameo Blue|769DA6;16-4114|Stone Blue|829CA5;16-4411|Tourmaline|86A1A9;17-4412|Smoke Blue|6D8994;18-4217|Bluestone|577284;14-4313|Aquamarine|9DC3D4;14-4318|Sky Blue|8ABAD3;15-4415|Milky Blue|72A8BA;15-4421|Blue Grotto|5CACCE;15-4427|Norse Blue|4CA5C7;16-4530|Aquarius|3CADD4;16-4525|Maui Blue|52A2B4;16-4421|Blue Mist|5BACC3;15-4720|River Blue|38AFCD;16-4529|Cyan Blue|14A3C7;16-4427|Horizon Blue|289DBE;17-4328|Blue Moon|3686A0;17-4427|Bluejay|157EA0;18-4334|Mediterranian Blue|1478A7;14-4522|Bachelor Button|4ABBD5;16-4535|Blue Atoll|00B1D2;17-4432|Vivid Blue|0088B0;17-4540|Hawaiian Ocean|008DB9;17-4440|Blue Danube|0087B6;18-4535|Blue Jewel|007BAA;18-4537|Methyl Blue|0074A8;17-4435|Malibu Blue|008CC1;17-4336|Blithe|0084BD;18-4330|Swedish Blue|007EB1;17-4433|Dresden Blue|0086BB;17-4247|Diva Blue|007BB2;18-4252|Blue Aster|0077B3;18-4440|Cloisonne|0075AF;18-4140|French Blue|0072B5;18-4247|Brilliant Blue|0075B3;18-4244|Directoire Blue|0061A3;19-4151|Skydiver|00589B;19-4245|Imperial Blue|005A92;18-4032|Deep Water|266691;19-4035|Dark Blue|305679;12-4607|Pastel Blue|BCD3D5;12-4608|Clearwater|AAD5DB;13-4409|Blue Glow|B2D4DD;13-4809|Plume|A5CFD5;14-4512|Porcelain Blue|95C0CB;13-4411|Crystal Blue|A1C8DB;14-4516|Petit Four|87C2D4;12-4805|Wan Blue|CBDCDF;12-4610|Whispering Blue|C9DCDC;12-4604|Skylight|C8E0E0;14-4510|Aquatic|99C1CC;15-4712|Marine Blue|76AFB6;16-4612|Reef Waters|6F9FA9;17-4911|Arctic|648589;12-4806|Chalk Blue|CCDAD7;13-4804|Pale Blue|C4D6D3;13-4405|Misty Blue|BFCDCC;14-4504|Sky Gray|BCC8C6;14-4807|Surf Spray|B4C8C2;15-4706|Gray Mist|99AEAE;15-5207|Aquifer|89ACAC;12-5206|Blue Glass|C6E3E1;13-5306|Icy Morn|B0D3D1;14-4810|Canal Blue|9CC2C5;13-5309|Pastel Turquoise|99C5C4;15-5209|Aqua Haze|87B9BC;15-4715|Aqua Sea|6BAAAE;16-5121|Meadowbrook|60A0A3;12-5505|Glacier|C3DBD4;12-5409|Fair Aqua|B8E2DC;12-5209|Soothing Sea|C3E9E4;12-5410|Bleached Aqua|BCE3DF;13-4909|Blue Light|ACDFDD;13-4910|Blue Tint|9FD9D7;14-4811|Aqua Sky|7BC4C4;12-5204|Morning Mist|CFDFDB;14-4908|Harbor Gray|A8C0BB;14-4809|Eggshell Blue|A3CCC9;16-5114|Dusty Turquoise|649B9E;16-4719|Porcelain|5D9CA4;18-5610|Brittany Blue|4C7E86;18-4718|Hydro|426972;15-4707|Blue Haze|A5BCBB;15-5210|Nile Blue|76A7AB;16-4712|Mineral Blue|6D9192;17-4818|Bristol Blue|558F91;17-4919|Teal|478589;18-5308|Blue Spruce|486B67;18-5612|Sagebrush Green|567572;16-5806|Green Milieu|8A9992;16-5304|Jadeite|95A69F;16-5106|Blue Surf|90A8A4;17-5111|Oil Blue|658C88;17-5110|Trellis|6A8988;18-4612|North Atlantic|536D70;18-5112|Sea Pine|4C6969;16-4408|Slate|8C9FA1;16-4706|Silver Blue|8A9A9A;16-4404|Abyss|8F9E9D;17-4408|Lead|7A898F;18-4711|Stormy Sea|6E8082;18-4510|Trooper|697A7E;18-4011|Goblin Blue|5F7278;16-5804|Slate Gray|8A9691;17-5107|Chinois Green|7C8C87;18-5611|Dark Forest|556962;18-5606|Balsam Green|576664;19-0312|Beetle|55584C;19-5004|Urban Chic|464E4D;19-5212|Darkest Spruce|303D3C;19-4318|Mallard Blue|3A5C6E;18-4530|Celestial|006380;18-4225|Saxony Blue|1F6680;19-4340|Lyons Blue|005871;19-4234|Ink Blue|0B5369;19-4329|Corsair|18576C;19-4324|Legion Blue|1F495B;18-4320|Aegean Blue|4E6E81;18-4222|Bluesteel|35637C;18-4023|Blue Ashes|3B5F78;19-4127|Midnight|325B74;18-4231|Blue Sapphire|09577B;19-4342|Seaport|005E7D;19-4241|Moroccan Blue|0F4E67;19-4535|Ocean Depths|006175;19-4526|Blue Coral|1B5366;19-4826|Dragonfly|2A5C6A;19-4916|Pacific|1F595C;19-4820|Balsam|33565E;19-4517|Mediterranea|32575D;19-4726|Atlantic Deep|274E55;15-4717|Aqua|64A1AD;16-4610|Stillwater|70A4B0;16-4519|Delphinium Blue|6198AE;17-4421|Larkspur|3C7D90;17-4716|Storm Blue|47788A;18-4417|Tapestry|436573;18-4522|Colonial Blue|2D6471;16-4728|Peacock Blue|00A0B0;17-4735|Capri Breeze|008799;17-4728|Algiers Blue|00859C;17-4730|Caneel Bay|00849F;18-4525|Caribbean Sea|00819D;18-4528|Mosaic Blue|00758F;18-4432|Turkish Tile|00698B;14-4814|Angel Blue|83C5CD;14-4816|Blue Radiance|58C9D4;15-4722|Capri|44BBCA;15-4825|Blue Curacao|32BECC;16-4725|Scuba Blue|00ABC0;16-4834|Bluebird|009DAE;18-4733|Enamel Blue|007A8E;15-5218|Pool Blue|67BCB3;15-5217|Blue Turquoise|53B0AE;16-5123|Baltic|279D9F;17-4928|Lake Blue|008C96;18-4735|Tile Blue|008491;17-4724|Pagoda Blue|1A7F8E;18-4726|Biscay Bay|097988;13-5313|Aruba Blue|81D7D3;16-5127|Ceramic|00AAA9;17-5126|Viridian Green|009499;18-4930|Tropical Green|008786;17-5025|Navigate|008583;17-5029|Deep Peacock Blue|008381;17-5034|Lapis|008684;15-5519|Turquoise|45B5AA;15-5516|Waterfall|3AB0A2;16-5418|Lagoon|4D9E9A;16-5422|Bright Aqua|30A299;17-5421|Porcelain Green|108780;18-5128|Blue Grass|007C7A;18-4936|Fanfare|006D70;15-5425|Atlantis|00AF9F;16-5425|Pool Green|00AF9D;17-5330|Dynasty Green|008E80;17-5335|Spectra Green|009B8C;17-5130|Columbia|009288;17-5024|Teal Blue|007F7C;18-5020|Parasailing|00736C;16-5109|Wasabi|73A89E;16-5515|Beryl Green|619187;17-5513|Deep Sea|4F7C74;17-5722|Bottle Green|427D6D;18-5725|Galapagos Green|29685F;18-5418|Antique Green|29675C;19-5217|Storm|035453;16-5721|Marine Green|40A48E;16-5421|Sea Green|149C88;17-5528|Greenlake|007D69;18-5619|Tidepool|0A6F69;18-5620|Ivy|226C63;18-5424|Cadmium Green|00675B;18-5322|Alpine Green|005F56;16-5112|Canton|6DA29E;16-5412|Agate Green|599F99;16-5119|Sea Blue|549F98;17-5122|Latigo Bay|379190;17-5117|Green Blue Slate|358082;18-5121|Bayou|20706F;18-5115|North Sea|316C6B;18-5618|Deep Jungle|36716F;19-5226|Everglade|005B5D;19-4922|Teal Green|006361;18-4728|Harbor Blue|00656E;18-4834|Deep Lake|00656B;19-4524|Shaded Spruce|00585E;19-4914|Deep Teal|18454B;18-5410|Silver Pine|4E6866;19-4818|Mallard Green|405E5C;19-5408|Bistro Green|395551;19-5413|Jasper|335959;18-5315|Bayberry|255958;19-5414|June Bug|264A48;19-5320|Ponderosa Pine|203B3D;12-5407|Aqua Glass|D2E8E0;12-5406|Opal Blue|C3DDD6;12-5506|Dusty Aqua|C0DCCD;14-5711|Ocean Wave|8EC5B6;14-5413|Holiday|81C3B4;14-5713|Cascade|76C1B2;15-5711|Dusty Jade Green|7BB5A3;12-5808|Honeydew|BAE1D3;13-6009|Brook Green|AFDDCC;13-5714|Cabbage|87D7BE;14-5714|Lucite Green|7ACCB8;14-5718|Opal|77CFB7;15-5718|Biscay Green|55C6A9;15-5819|Spearmint|64BFA4;12-5408|Moonlight Jade|C7E5DF;12-5507|Bay|BAE5D6;13-5409|Yucca|A1D7C9;13-5412|Beach Glass|96DFCE;13-5414|Ice Green|87D8C3;14-5420|Cockatoo|58C8B6;15-5416|Florida Keys|56BEAB;14-5416|Bermuda|60C9B3;14-5721|Electric Green|4BC3A8;15-5421|Aqua Green|00B89F;16-5427|Billiard|00AA92;16-5533|Arcadia|00A28A;17-5430|Alhambra|008778;17-5633|Deep Green|009276;15-5728|Mint Leaf|00B694;16-5431|Peacock Green|00A78B;17-5638|Vivid Green|009E82;17-5641|Emerald|009473;17-5734|Viridis|00846B;18-5624|Shady Glade|006E5B;18-5338|Ultramarine Green|006B54;14-5706|Silt Green|A9BDB1;15-5706|Frosty Green|A3B5A6;16-5808|Iceberg Green|8C9C92;16-5907|Granite Green|86A293;16-5810|Green Bay|7E9285;16-5807|Lily Pad|818F84;17-6009|Laurel Wreath|616F65;16-5820|Green Spruce|589F7E;18-6216|Comfrey|5B7961;17-5912|Dark Ivy|5B7763;18-6018|Foliage Green|3E6F58;18-6114|Myrtle|4F6B58;18-5616|Posy Green|325B51;19-5920|Pineneedle|334D41;17-6212|Sea Spray|717E6F;18-6011|Duck Green|53665C;18-5622|Frosty Spruce|578270;18-5621|Fir|3A725F;19-5420|Evergreen|11574A;19-5511|Hunter Green|335749;19-5513|Dark Green|314F40;16-5815|Feldspar|729B8B;18-5718|Smoke Pine|3E6257;19-5411|Trekking Green|355048;18-5913|Garden Topiary|3E524B;19-5914|Jungle Green|3C4E47;19-5917|Sycamore|35463D;19-4906|Green Gables|324241;17-0613|Vetiver|807D6F;18-0312|Deep Lichen Green|6E6E5C;19-0309|Thyme|50574C;19-0417|Kombu Green|3A4032;19-6110|Deep Forest|37413A;19-0414|Forest Night|434237;19-0509|Rosin|36362D;13-6108|Celadon|B8CCBA;13-5305|Pale Aqua|C1CCC2;14-4505|Smoke|BFC8C3;13-4305|Foggy Dew|D1D5D0;14-4502|Mercury|BAC2BA;15-5704|Mineral Gray|B2B6AC;15-5205|Aqua Gray|A5B2AA;12-6206|Fairest Jade|D8E3D7;11-0304|Water Lily|DDE3D5;12-0108|Canary Green|D6DEC9;13-6006|Almost Aqua|CAD3C1;13-6106|Green Tint|C5CCC0;14-6007|Sea Foam|B7C2B2;16-0110|Desert Sage|A7AE9E;12-5404|Whisper Green|E0E6D7;13-6105|Celadon Tint|CBCEBE;13-0107|Dewkist|C4D1C2;13-6107|Green Lily|C1CEC1;14-6312|Cameo Green|AAC0AD;16-6008|Seagrass|959889;17-6206|Shadow|888D82;12-5504|Clearly Aqua|CEE1D4;13-6008|Misty Jade|BCD9C8;14-6008|Subtle Green|B5CBBB;14-5707|Aqua Foam|ADC3B4;13-5907|Gossamer Green|B2CFBE;15-5812|Lichen|9BC2B1;14-6011|Grayed Jade|9BBEA9;12-6205|Milky Green|CFDBD1;12-6208|Phantom Green|DCE4D7;13-6110|Mist Green|AACEBC;13-5911|Birds Egg Green|AACCB9;13-6208|Bok Choy|BCCAB3;15-6315|Smoke Green|A8BBA2;16-5917|Malachite Green|709A89;16-0220|Mistletoe|8AA282;16-6216|Basil|879F84;16-6318|Mineral Green|7A9B78;16-0224|Green Eyes|7D956D;17-0119|Turf Green|6F8C69;17-0220|Watercress|748C69;18-0121|Elm Green|547053;17-6323|Hedge Green|768A75;17-0210|Loden Frost|788F74;16-6116|Shale Green|739072;17-6319|Kashmir|6F8D6A;17-0123|Stone Green|658E67;18-0110|English Ivy|61845B;17-6219|Deep Grass Green|558367;17-0235|Piquant Green|769358;17-0230|Forest Green|6B8D53;17-0133|Fluorite Green|699158;18-0130|Cactus|53713D;19-0230|Garden Green|495E35;18-0125|Artichoke Green|4B6D41;18-0119|Willow Bough|59754D;17-0215|Aspen Green|7E9B76;17-6229|Medium Green|3C824E;18-6330|Juniper|3D7245;18-6320|Fairway|477050;18-0117|Vineyard Green|5F7355;18-0108|Dill|6F7755;19-6311|Greener Pastures|37503D;18-0420|Four Leaf Clover|616652;18-0317|Bronze Green|525F48;19-0323|Chive|4A5335;18-0322|Cypress|545A3E;19-0315|Black Forest|414F3C;19-0419|Rifle Green|414832;19-0415|Duffel Bag|394034;12-0109|Ambrosia|D2E7CA;13-6007|Spray|BED3BB;13-0116|Pastel Green|B4D3B2;15-6114|Hemlock|97C1A1;14-6316|Sprucestone|9FC09C;14-6319|Meadow|8BBA94;16-6324|Jadesheen|77A276;13-0117|Green Ash|A0DAA9;14-0127|Greengage|8BC28C;15-6120|Ming|7CB08A;14-6327|Zephyr Green|7CB083;14-6324|Peapod|82B185;15-6322|Light Grass Green|7CB68E;14-6329|Absinthe Green|76B583;14-6017|Neptune Green|7FBB9E;16-5919|Creme De Menthe|70A38D;16-5924|Winter Green|4F9E81;16-5825|Gumdrop Green|2EA785;16-5932|Holly Green|0F9D76;17-5735|Parakeet|008C69;18-5642|Golf Green|008763;14-6330|Spring Bud|6BCD9C;16-6030|Katydid|66BC91;15-6123|Jade Cream|60B892;16-5930|Ming Green|3AA278;16-6127|Greenbriar|4B9B69;18-6022|Leprechaun|378661;17-5923|Pine Green|3A795E;16-5942|Blarney|00A776;16-5938|Mint|00A170;17-5937|Deep Mint|009E6D;17-5936|Simply Green|009B75;18-5841|Pepper Green|007D60;18-5633|Bosphorus|007558;19-6026|Verdant Green|12674A;13-0111|Seacrest|BFD1B3;12-0317|Gleam|BFD1AD;14-0121|Nile Green|A7C796;15-6317|Quiet Green|9EBC97;15-6316|Fair Green|92AF88;15-6423|Forest Shade|91AC80;16-0228|Jade Green|759465;12-0225|Patina Green|B9EAB3;13-0221|Pistachio Green|A9D39E;14-0123|Arcadian Green|A3C893;15-6437|Grass Green|7BB369;15-6442|Bud Green|79B465;15-6428|Green Tea|86A96F;16-0123|Tendril|89A06B;13-0220|Paradise Green|B2E79F;14-0452|Lime Green|9FC131;15-0545|Jasmine Green|7EC845;15-0146|Green Flash|79C753;16-6340|Classic Green|39A845;17-0145|Online Lime|44883C;18-0135|Treetop|476A30;14-0156|Summer Green|7ED37F;14-6340|Spring Bouquet|6DCE87;16-6240|Island Green|2BAE66;15-6340|Irish Green|45BE76;15-6432|Shamrock|6FA26B;16-6329|Peppermint|699E6D;17-6333|Mint Green|487D49;16-6444|Poison Green|4DB560;16-6339|Vibrant Green|55A860;16-6138|Kelly Green|339C5E;15-5534|Bright Green|009B5C;17-6153|Fern Green|008C45;17-6030|Jelly Bean|008658;18-6024|Amazon|1F7349;13-0442|Green Glow|B0C965;14-0244|Bright Lime Green|97BC62;15-0343|Greenery|88B04B;16-0237|Foliage|75A14F;17-0336|Peridot|819548;16-0233|Meadow Green|739957;18-0538|Woodbine|7B7F32;14-0232|Jade Lime|A1CA7B;15-0336|Herbal Garden|9CAD60;15-0332|Leaf Green|9FAF6C;15-0341|Parrot Green|8DB051;16-0435|Dark Citron|A0AC4F;16-0230|Macaw Green|9BB53E;16-0235|Kiwi|7AAB55;13-0535|Sharp Green|C6EC7A;12-0435|Daiquiri Green|C9D77E;13-0540|Wild Lime|C3D363;15-0533|Linden Green|C4BF71;14-0445|Bright Chartreuse|B5BF50;14-0446|Tender Shoots|B5CC39;13-0550|Lime Punch|C0D725;12-0741|Sunny Lime|DFEF87;13-0645|Limeade|D3D95F;13-0650|Sulphur Spring|D5D717;15-0548|Citronelle|B8AF23;15-0543|Apple Green|B5B644;15-0646|Warm Olive|C7B63C;16-0840|Antique Moss|B9A023;12-0312|Lime Cream|D7E8BC;13-0319|Shadow Lime|CFE09D;13-0530|Lime Sherbet|CDD78A;13-0324|Lettuce Green|BED38E;13-0331|Sap Green|AFCB80;14-0226|Opaline Green|A3C57D;15-0523|Winter Pear|B0B487;11-0410|Sylvan Green|E7EACB;11-0205|Glass Green|ECEAD0;12-0607|Green Essence|E9EAC8;11-0609|Ethereal Green|F1ECCA;13-0614|Garden Glade|DCD8A8;12-0418|Hay|D3CCA3;13-0522|Pale Green|CBCE91;12-0521|Young Wheat|E1E3A9;12-0524|Citron|DFDE9B;12-0525|Luminary Green|E3EAA5;12-0520|Pale Lime Yellow|DFE69F;13-0633|Chardonnay|E7DF99;13-0333|Lima Bean|E1D590;12-0530|Charlock|E5E790;12-0426|Mellow Green|D5D593;14-0627|Shadow Green|CFC486;13-0532|Celery Green|C5CC7B;14-0434|Green Banana|BABC72;15-0538|Green Oasis|B0B454;15-0628|Leek Green|B7B17A;15-0525|Weeping Willow|B3B17B;15-0535|Palm|AFAF5E;16-0639|Golden Olive|AF9841;16-0540|Oasis|A3A04E;16-0532|Moss|A09D59;17-0840|Amber Green|9A803A;17-0836|Ecru Olive|927B3C;17-0636|Green Moss|857946;16-0726|Khaki|A39264;17-0929|Fennel Seed|998456;16-0632|Willow|9A8B4F;17-0843|Bronze Mist|9C7E41;18-0835|Dried Tobacco|997B38;18-0840|Tapenade|805D24;18-0832|Plantation|7A6332;13-0210|Fog Green|C2CBB4;13-0212|Tender Greens|C5CFB6;13-0608|Aloe Wash|D0D3B7;14-0114|Celadon Green|B5C1A5;15-6313|Laurel Green|ADBBA1;15-6310|Swamp|A8B197;15-6414|Reseda|A1AD92;12-0106|Meadow Mist|D3DEC4;12-0322|Butterfly|CADEA5;12-0315|White Jade|D4DBB2;12-0313|Seafoam Green|CBD5B1;13-0215|Reed|C3D3A8;14-0217|Seedling|C0CBA1;14-0115|Foam Green|B4C79C;13-0317|Lily Green|C5CF98;14-0425|Beechnut|C2C18D;14-0223|Nile|B4BB85;15-0531|Sweet Pea|A3A969;16-0439|Spinach Green|909B4C;16-0430|Fern|9AA067;17-0535|Green Olive|8D8B55;17-0324|Epsom|849161;18-0332|Grasshopper|77824A;17-0330|Turtle Green|81894E;18-0324|Calliste Green|757A4E;18-0435|Calla Green|6A6F34;18-0328|Cedar Green|5E6737;18-0228|Pesto|595F34;15-0326|Tarragon|A4AE77;16-0421|Sage|91946E;18-0525|Iguana|818455;17-0115|Oil Green|80856D;18-0422|Loden Green|6E7153;18-0426|Capulet Olive|656344;18-0316|Olivine|666B54;14-0216|Lint|B6BA99;15-0522|Pale Olive Green|B5AD88;15-0318|Sage Green|B2AC88;16-0518|Gray Green|A49A79;16-1118|Sponge|A49775;17-0618|Mermaid|817A65;17-0517|Dusky Green|746C57;16-0213|Tea|999B85;17-0510|Silver Sage|938B78;16-0713|Slate Green|A0987C;16-0613|Elm|A39F86;17-0525|Mosstone|858961;17-0620|Aloe|817A60;18-0622|Olive Drab|756D47;16-0526|Cedar|928E64;17-0625|Boa|8E855F;17-0627|Dried Herb|847A59;18-0527|Olive Branch|646A45;18-0629|Lizard|71643E;18-0430|Avocado|676232;18-0627|Fir Green|67592A;14-0418|Bog|BAB696;17-1019|Elmwood|8C7C61;18-0724|Gothic Olive|7C6E4F;18-0830|Butternut|7A643F;18-0825|Nutria|75663E;19-0622|Military Olive|63563B;19-0516|Dark Olive|574D35;15-6410|Moss Gray|AFAB97;14-6408|Abbey Stone|ABA798;18-0521|Burnt Olive|646049;18-0515|Dusty Olive|646356;19-0512|Ivy Green|585442;19-0515|Olive Night|535040;19-0511|Grape Leaf|545144;15-3800|Porpoise|A7A19E;16-3800|Satellite|9F8D89;18-1210|Driftwood|847A75;18-1304|Falcon|6D625B;19-0808|Morel|685C53;18-1108|Fallen Rock|807669;16-0205|Vintage Khaki|9A9186;16-1104|Crockery|A49887;16-1109|Greige|928475;17-1311|Desert Taupe|8D7E71;15-1307|White Pepper|B6A893;15-1304|Humus|B7A793;17-1316|Portabella|937B6A;18-1017|Caribou|816D5E;15-1114|Travertine|AE997D;16-1120|Starfish|B09A77;15-1218|Semolina|CEB899;16-0920|Curds And Whey|BCA483;17-1038|Tigers Eye|977C61;18-1029|Toasted Coconut|8B6A4F;19-0916|Rain Drum|5F4C40;11-0615|Pear Sorbet|F3EAC3;12-0718|Pineapple Slice|E7D391;12-0758|Yarrow|FACE6D;12-0717|Anise Flower|F4E3B5;11-0619|Flan|F6E3B4;12-0729|Sundress|EBCF89;12-0709|Macadamia|E4CFB6;12-0711|Lemon Meringue|F6E199;11-0622|Yellow Iris|EEE78E;12-0737|Goldfinch|F8DC6C;13-0756|Lemon Zest|F9D857;13-0759|Solar Power|F4BF3A;14-0851|Samoan Sun|FBC85F;16-1149|Desert Sun|C87629;18-1163|Pumpkin Spice|A05C17;16-1164|Orange Pepper|DF7500;17-1140|Marmalade|C16512;18-1249|Hawaiian Sunset|BB5C14;17-1342|Autumnal|A15325;18-1246|Umber|944A1F;17-1349|Exuberance|E86800;16-1363|Puffins Bill|E95C20;18-1148|Caramel Cafe|864C24;16-1449|Gold Flame|B45422;18-1345|Cinnamon Stick|9B4722;18-1340|Potters Clay|9E4624;18-1355|Rooibos Tea|A23C26;17-1360|Celosia Orange|E8703A;17-1461|Orangeade|E2552C;17-1449|Pureed Pumpkin|C34121;17-1463|Tangerine Tango|DD4124;18-1564|Poinciana|CA3422;17-1452|Koi|D15837;19-1662|Samba|A2242F;19-1757|Barbados Cherry|AA0A27;19-1758|Haute Red|A11729;18-1657|Salsa|AA182B;19-1559|Scarlet Sage|9D202F;19-1863|Scooter|941E32;19-1555|Red Dahlia|7D2027;19-1531|Sun Dried Tomato|752329;19-1337|Fired Brick|6A2E2A;19-1652|Rhubarb|77202F;19-1535|Syrah|6A282C;19-1930|Pomegranate|6C2831;19-1724|Cabernet|64242E;13-2807|Ballerina|F2CFDC;13-2802|Fairy Tale|F2C1D1;15-1506|Etherea|A5958F;16-1710|Foxglove|B98391;17-1609|Mesa Rose|A66E7A;18-1950|Jazzy|B61C50;19-2039|Granita|A52350;19-2041|Cherries Jubilee|A22452;18-2140|Cabaret|CB3373;19-2045|Vivacious|A32857;18-3628|Bellflower|9469A2;17-3617|English Lavender|9D7BB0;16-3817|Rhapsody|9F86AA;19-3628|Acai|46295A;19-3638|Tillandsia Purple|563474;18-3635|Picasso Lily|634878;18-3620|Mystical|5F4E72;15-3908|Icelandic Blue|A9ADC2;15-3912|Aleutian|9A9EB3;17-3933|Silver Bullet|81839A;18-3933|Blue Granite|717388;19-3815|Evening Blue|2A293E;19-3713|Deep Well|2C2A33;19-3924|Night Sky|2A2A35;16-3921|Blue Heron|96A3C7;16-4030|Hydrangea|849BCC;14-3949|Xenon Blue|B7C0D7;16-3922|Brunnera Blue|9BA9CA;19-3922|Sky Captain|262934;19-3923|Navy Blazer|282D3C;19-4020|Dark Sapphire|262B37;13-4111|Plein Air|BFCAD6;13-3920|Halogen Blue|BDC6DC;15-4030|Chambray Blue|9EB4D3;15-3932|Bel Air Blue|819AC1;19-3929|Vintage Indigo|4A556B;19-3953|Sodalite Blue|253668;19-4022|Parisian Night|323441;19-3964|Monaco Blue|274374;18-4034|Vallarta Blue|30658E;19-4011|Salute|282B34;19-4009|Outer Space|2F3441;19-4021|Blueberry|2C333E;19-4012|Carbon|272F38;19-4218|Vulcan|2D3036;13-4200|Omphalodes|B5CEDF;14-4317|Cool Blue|A5C5D9;18-4028|Bering Sea|4B5B6E;19-4121|Blue Wing Teal|2C4053;19-4033|Poseidon|123955;18-4434|Mykonos Blue|005780;19-4326|Reflecting Pond|203E4A;14-4311|Corydalis Blue|A9CADA;14-4310|Blue Topaz|78BDD4;14-4511|Gulf Stream|88C3D0;15-4714|Aquarelle|61AAB1;14-4812|Aqua Splash|85CED1;19-5220|Botanical Garden|12403C;19-5350|Scarab|23312D;13-4108|Nimbus Cloud|D5D5D8;14-4105|Micro Chip|BABCC0;16-5101|Wet Weather|929090;17-4014|Titanium|807D7F;18-4016|December Sky|767275;19-3900|Pavement|524D50;19-3901|Magnet|4D4B4F;16-3850|Silver Sconce|A19FA5;17-3911|Silver Filigree|7F7C81;17-3907|Quicksilver|7E7D88;17-1503|Storm Front|787376;18-3907|Tornado|5E5B60;18-5210|Eiffel Tower|5C5658;19-3927|Graphite|3B3B48;16-3915|Alloy|98979A;16-3916|Sleet|92949B;15-4307|Tradewinds|7F8793;18-3912|Grisaille|585E6F;19-3918|Periscope|46444C;18-4006|Quiet Shade|66676D;19-4215|Turbulence|4E545B;18-4214|Stormy Weather|58646D;19-3910|Iron Gate|4E5055;19-3907|Forged Iron|48464A;19-0201|Asphalt|434447;16-4703|Ghost Gray|9C9B98;18-5102|Brushed Nickel|73706F;16-4400|Mourning Dove|94908B;15-4306|Belgian Block|A3A9A6;18-5806|Agave Green|6B7169;19-5621|Cilantro|43544B;19-5406|Pine Grove|213631;19-6050|Eden|264E36;18-6030|Jolly Green|007844;19-5918|Mountain View|2E3D30;14-0116|Margarita|B5C38E;18-0523|Winter Moss|5B5A41;19-0307|Climbing Ivy|444940;19-0840|Delicioso|3F352F;19-0910|Mulch|433937;19-1106|Mole|392D2B;19-1109|Chocolate Torte|382E2D;19-1018|Ganache|34292A;19-3909|Black Bean|2E272A;19-1103|Espresso|363031;19-4008|Meteorite|2B2929;19-4004|Tap Shoe|2A2B2D;11-1001|White Alyssum|EFEBE7;11-0605|Jet Stream|EDE6DE;11-0106|Sweet Corn|F0EAD6;11-0110|Buttercream|EFE0CD;11-0515|Lemon Icing|F6EBC8;11-0607|Sugar Swizzle|F3EEE7;11-0608|Coconut Milk|F0EDE5;11-0623|Yellow Pear|ECE99B;11-1302|Sea Salt|F1E6DE;11-4001|Brilliant White|EDF1FE;11-4302|Cannoli Cream|F0EFE2;11-4801|Tofu|E8E3D9;12-0110|Pistachio Shell|D7CFBB;12-0646|Celandine|EBDF67;12-0742|Lemon Verbena|F3E779;12-1110|Creme De Peche|F5D6C6;12-1813|Marys Rose|F7D1D4;12-2901|Morganite|DFCDC6;12-2907|Rose Water|F8E0E7;12-4301|Almond Milk|D6CEBE;13-0443|Lime Popsicle|C0DB3A;13-0644|Golden Kiwi|F3DD3E;13-0646|Meadowlark|EAD94E;13-0651|Evening Primrose|CCDB1E;13-0849|Habanero Gold|FED450;13-0851|Minion Yellow|FED55D;13-0919|Soybean|D2C29D;13-0946|Jurassic Gold|E7AA56;13-1105|Brown Rice|C7BBA4;13-1125|Peach Quartz|F5B895;13-1208|Peachy Keen|E2BDB3;13-1308|Brazilian Sand|DACAB7;13-1511|Pink Salt|F7CDC7;13-1520|Rose Quartz|F7CAC9;13-2808|Ballet Slipper|EBCED5;13-3207|Cherry Blossom|F7CEE0;13-4104|Antarctica|C6C5C6;13-4201|Oyster Mushroom|C3C6C8;13-4720|Tanager Turquoise|91DCE8;13-4810|Limpet Shell|98DDDE;13-5410|Iced Aqua|ABD3DB;14-0340|Acid Lime|BADF30;14-0952|Spicy Mustard|D8AE47;14-1052|Kumquat|FBAA4C;14-1208|Irish Cream|C0AC92;14-1241|Orange Chiffon|F9AA7D;14-1315|Hazelnut|CFB095;14-1803|Sepia Rose|D4BAB6;14-3906|Raindrops|B1AAB3;14-3912|Zen Blue|9FA9BE;14-4107|Quiet Gray|B9BABD;14-4122|Airy Blue|92B6D5;14-4202|Harbor Mist|AFB1B4;14-4315|Sea Angel|98BFCA;14-4320|Baltic Sea|79B5DB;14-4615|Antigua Sand|83C2CD;14-4620|Island Paradise|95DEE3;14-4710|Tibetan Stone|82C2C7;15-0960|Mango Mojito|D69C2F;15-1020|Ginger Root|BFA58A;15-1040|Iced Coffee|B18F6A;15-1045|Autumn Blaze|D9922E;15-1051|Golden Orange|D7942D;15-1125|Porcini|CCA580;15-1151|Iceland Poppy|F4963A;15-1243|Papaya|FEA166;15-1262|Carrot Curl|FE8C18;15-1264|Turmeric|FE840E;15-1335|Tangelo|FE7E03;15-1425|Fenugreek|C0916C;15-1429|Dusted Clay|CC7357;15-1430|Pastry Shell|BD8C66;15-1520|Blooming Dahlia|EB9687;15-3520|Crocus Petal|B99BC5;15-3716|Purple Rose|B09FCA;15-3720|Lilac Breeze|B3A0C9;15-3919|Serenity|91A8D0;15-4428|Crystal Seas|5DAFCE;16-0543|Golden Lime|9A9738;16-0545|Split Pea|9C9A40;16-0550|Lentil Sprout|ABA44D;16-1103|Pure Cashmere|ADA396;16-1345|Sun Baked|D27F63;16-1347|Peach Caramel|C5733D;16-1348|Tomato Cream|C57644;16-1358|Orange Tiger|F96714;16-1438|Meerkat|A46F44;16-1453|Exotic Orange|F96531;16-1460|Dragon Fire|FC642D;16-1545|Coral Quartz|F77464;16-1548|Peach Echo|F7786B;16-1606|Purple Dove|98878C;16-3720|Sand Verbena|9F90C1;16-3905|Lilac Gray|9896A4;16-4033|Granada Sky|5D81BB;17-0630|Tree House|988C75;17-0949|Chai Tea|B1832F;17-1052|Roasted Pecan|93592B;17-1105|Roasted Cashew|918579;17-1108|Winter Twig|948A7A;17-1115|Petrified Oak|8D7960;17-1142|Argan Oil|8B593E;17-1145|Autumn Maple|C46215;17-1314|Sepia Tint|897560;17-1345|Spice Route|B95B3F;17-1361|Scarlet Ibis|F45520;17-1450|Summer Fig|BE4B3B;17-1708|Moonscape|725F69;17-1926|Fruit Dove|CE5B78;17-2034|Pink Yarrow|CE3175;17-2411|Toadstool|988088;17-3240|Bodacious|B76BA3;17-3520|Diffused Orchid|9879A2;17-3640|Fairy Wren|9479AF;17-3735|Sunlit Allium|9787BB;17-3914|Sharkskin|838487;17-3929|Pale Iris|8895C5;17-3940|Iolite|707BB4;17-4016|Gray Flannel|848182;17-4028|Riverside|4C6A92;17-4029|Quiet Harbor|5A789A;17-4032|Lichen Blue|5D89B3;17-4033|Pacific Coast|5480AC;17-4245|Ibiza Blue|007CB7;17-4429|Navagio Bay|3183A0;17-4530|Barrier Reef|0084A1;17-0530|Guacamole|797B3A;18-0107|Kale|5A7247;18-0220|Mayfly|65663F;18-0330|Twist Of Lime|4E632C;18-0625|Martini Olive|716A4D;18-1028|Emperador|684832;18-1049|Thai Curry|AB6819;18-1050|Honey Ginger|A86217;18-1155|Sugar Almond|935529;18-1325|Spiced Apple|783937;18-1440|Chili Oil|8E3C36;18-1506|Plum Truffle|675657;18-1541|Brandy Brown|73362A;18-1549|Valiant Poppy|BC322C;18-1551|Aura Orange|B4262A;18-1653|Toreador|B61032;18-1654|Lychee|BA0B32;18-1659|Goji Berry|B91228;18-1705|Arctic Dusk|735B6A;18-1708|Ephemera|6F5965;18-1759|Jalapeno Red|B2103C;18-1951|Love Potion|C01352;18-2045|Pink Peacock|C62168;18-3014|Grape Kiss|7B4368;18-3120|Willowherb|8E4483;18-3340|Charisma|632A60;18-3521|Plum Jam|624076;18-3530|Lavender Crystal|936A98;18-3540|Purple Sapphire|6F4685;18-3634|Chive Blossom|7D5D99;18-3839|Purple Corallite|5A4E8F;18-3908|Volcanic Glass|615C60;18-3917|Gray Blue|4D587A;18-3929|Blue Horizon|4E6482;18-3950|Iris Bloom|5B609E;18-4048|Nebulas Blue|2D62A3;18-4250|Indigo Bunting|006CA9;18-4430|Fjord Blue|007290;18-4538|Hawaiian Surf|0078A7;18-4630|Tahitian Tide|006B7E;18-5025|Quetzal Green|006865;18-5204|Granite Gray|615E5F;18-5845|Lush Meadow|006E51;19-0203|Gray Pinstripe|49494D;19-0403|Sea Turtle|5E5749;19-0413|Deep Depths|46483C;19-0510|Kalamata|5F5B4C;19-0823|Crocodile|5D5348;19-1110|Chocolate Plum|3C2D2E;19-1214|Chocolate Lab|5C3E35;19-1215|Shaved Chocolate|543B35;19-1224|Fondue Fudge|5D4236;19-1233|Tiramisu|634235;19-1234|Rocky Road|5A3E36;19-1419|Chicory Coffee|4A342E;19-1429|Smoked Paprika|6E362C;19-1432|Chocolate Fondant|56352D;19-1435|Cherry Mahogany|66352B;19-1534|Merlot|72262C;19-1536|Red Pear|7B3539;19-2420|Pickled Beet|4D233D;19-2429|Plum Caspia|61224A;19-2620|Winter Bloom|47243B;19-3425|Spiced Plum|6D4773;19-3750|Violet Indigo|3E285C;19-3831|Maritime Blue|27293D;19-3902|Obsidian|3A363B;19-3911|Black Beauty|26262A;19-3917|Blackened Pearl|4D4B50;19-3930|Odyssey Gray|434452;19-4003|Black Onyx|2B272B;19-4029|Navy Peony|223A5E;19-4031|Sargasso Sea|35435A;19-4034|Sailor Blue|0E3A53;19-4038|Gibraltar Sea|123850;19-4045|Lapis Blue|004B8D;19-4048|Baleine Blue|155187;19-4055|Galaxy Blue|2A4B7C;19-4120|Blue Opal|0F3B57;19-4122|Moonlit Ocean|293B4D;19-4126|Deep Dive|29495C;19-4536|Crystal Teal|00637C;19-4540|Deep Lagoon|005265;19-5030|Sea Moss|254445;19-5230|Forest Biome|184A45;19-5232|Rain Forest|15463E", "trumatch": "1-a||E73966;1-b||EB5D79;1-c||EF7E90;1-d||F29DA8;1-e||F7BBC0;1-f||FAD5D7;1-g||FDEFF0;1-h||FEF6F7;1-a1||DD3962;1-b1||E15A75;1-c1||E47A8B;1-d1||E897A2;1-e1||ECB4B9;1-f1||EFCCCF;1-d5||BC7D86;1-e5||BF9499;1-a2||D2385E;1-b2||D65770;1-c2||D97485;1-d2||DD909B;1-e2||E0ACB1;1-a5||B33553;1-b5||B64D61;1-c5||B96673;1-a3||C8375B;1-b3||CB546B;1-c3||CF707F;1-d3||D28A94;1-e3||D5A4A9;1-a6||AA344F;1-b6||AC4A5D;1-c6||AE616D;1-a4||BE3657;1-b4||C15167;1-c4||C46B79;1-d4||C7848D;1-e4||CA9CA2;1-a7||9F334B;1-b7||A24758;1-c7||A45C67;2-a||E4164C;2-b||E8485F;2-c||ED6D77;2-d||F19193;2-e||F6B2B1;2-f||FAD0CE;2-g||FDEDEB;2-h||FEF6F5;2-a1||DA194A;2-b1||DE475B;2-c1||E26972;2-d1||E78C8E;2-e1||EBABAA;2-f1||EFC8C6;2-d5||BB7476;2-e5||BE8D8D;2-a2||D01C47;2-b2||D44558;2-c2||D7656E;2-d2||DC8688;2-e2||DFA4A3;2-a5||B1213F;2-b5||B43F4D;2-c5||B7595F;2-a3||C61E45;2-b3||C94354;2-c3||CD6169;2-d3||D18082;2-e3||D49C9C;2-a6||A7233D;2-b6||AA3D4A;2-c6||AD555B;2-a4||BC1F42;2-b4||BF4151;2-c4||C35D65;2-d4||C67A7C;2-e4||C99595;2-a7||9D243A;2-b7||A03B46;2-c7||A35156;3-a||E8435D;3-b||EB6371;3-c||EF8288;3-d||F3A1A2;3-e||F7BDBC;3-f||FBD7D4;3-g||FDEFEE;3-h||FFF8F6;3-a1||DE425A;3-b1||E1606D;3-c1||E57E83;3-d1||E99B9C;3-e1||ECB6B5;3-f1||F0CECC;3-g1||F2E5E5;3-h1||F3EEED;3-a2||D34056;3-b2||D65C69;3-c2||DA787D;3-d2||DD9595;3-e2||E1ADAD;3-a5||B43B4C;3-b5||B7525B;3-c5||B9696D;3-a3||C93F53;3-b3||CC5964;3-c3||CF7378;3-d3||D38E8F;3-e3||D6A6A6;3-a6||AA3A49;3-b6||AC4F57;3-c6||AF6468;3-a4||BF3D50;3-b4||C25660;3-c4||C56E73;3-d4||C88889;3-e4||CB9E9E;3-a7||A03845;3-b7||A24B53;3-c7||A45F62;4-a||D5212C;4-b||DB483A;4-c||E26A52;4-d||E88D72;4-e||EFAE97;4-f||F5CDBD;4-g||FBEBE4;4-a1||CC232C;4-b1||D14739;4-c1||D8664F;4-d1||DE886E;4-e1||E5A791;4-f1||EAC5B6;4-d5||B4705C;4-e5||B98979;4-a2||C2242B;4-b2||C74538;4-c2||CD624C;4-d2||D3826A;4-e2||DAA08B;4-a5||A5272A;4-b5||A93F34;4-c5||AF5644;4-a3||B8252B;4-b3||BD4337;4-c3||C35E49;4-d3||C97C65;4-e3||CF9885;4-a6||9C2829;4-b6||A03D32;4-c6||A55341;4-a4||AF262A;4-b4||B44135;4-c4||BA5B47;4-d4||BF7761;4-e4||C4917F;4-a7||932829;4-b7||963B31;4-c7||9B4F3F;5-a||E41B36;5-b||E84947;5-c||ED6C5F;5-d||F2907F;5-e||F6B1A1;5-f||FAD0C4;5-g||FEECE6;5-h||FEF6F4;5-a1||DA1D36;5-b1||DE4746;5-c1||E2685C;5-d1||E78B7A;5-e1||EBAA9B;5-f1||EFC7BD;5-g1||F2E3DE;5-d5||BB7366;5-a2||CF1F35;5-b2||D34543;5-c2||D76458;5-d2||DC8475;5-e2||E0A294;5-a5||B02431;5-b5||B43F3D;5-c5||B7584E;5-a3||C52133;5-b3||C94341;5-c3||CD6055;5-d3||D17F70;5-e3||D59B8E;5-a6||A62530;5-b6||AA3E3B;5-c6||AD554A;5-a4||BB2232;5-b4||BF413F;5-c4||C35D52;5-d4||C6796B;5-e4||CA9488;5-a7||9C262F;5-b7||9F3C38;5-c7||A25147;6-a||E31C2A;6-b||E84939;6-c||ED6B51;6-d||F28F72;6-e||F6B097;6-f||FACFBE;6-g||FEECE4;6-h||FEF6F2;6-a1||D91F2A;6-b1||DE4738;6-c1||E2684F;6-d1||E78A6F;6-e1||EBA992;6-f1||EFC7B6;6-d5||BB725C;6-e5||BE8B79;6-a2||CF212A;6-b2||D34537;6-c2||D7644C;6-d2||DC846A;6-e2||E0A28C;6-a5||B02529;6-b5||B43F33;6-c5||B75844;6-a3||C5222A;6-b3||C94336;6-c3||CD6049;6-d3||D17E66;6-e3||D59A86;6-a6||A62629;6-b6||A93E32;6-c6||AD5441;6-a4||BA2429;6-b4||BF4134;6-c4||C25C47;6-d4||C77861;6-e4||CA9380;6-a7||9C2728;6-b7||9F3C30;6-c7||A2503E;7-a||E95028;7-b||ED6A3C;7-c||F18958;7-d||F5A479;7-e||F9BE9D;7-f||FCD6C1;7-g||FEF0E6;7-h||FFF8F3;7-a1||DF4E28;7-b1||E2673B;7-c1||E78455;7-d1||EB9E76;7-e1||EEB797;7-f1||F1CEBA;7-d5||BD8262;7-e5||C0957E;7-a2||D34B28;7-b2||D76339;7-c2||DB7E52;7-d2||DF9770;7-e2||E2AE91;7-a5||B44427;7-b5||B75735;7-c5||BA6D49;7-a3||C94928;7-b3||CD5F38;7-c3||D1794F;7-d3||D4906C;7-e3||D7A68B;7-a6||A94227;7-b6||AC5434;7-c6||B06946;7-a4||BF4728;7-b4||C25B37;7-c4||C6744C;7-d4||C98967;7-e4||CC9E85;7-a7||9F4027;7-b7||A25032;7-c7||A56343;8-a||F28A1D;8-b||F59C3E;8-c||F8AE5F;8-d||FAC182;8-e||FCD2A5;8-f||FEE3C7;8-g||FFF3E8;8-h||FFF9F4;8-a1||E7851E;8-b1||EB963D;8-c1||EDA75C;8-d1||EFB97E;8-e1||F1CA9F;8-f1||F3D9BF;8-d5||C1976A;8-e5||C2A585;8-a2||DC7F1F;8-b2||DF8F3C;8-c2||E1A059;8-d2||E3B079;8-e2||E5C099;8-a5||BA6E22;8-b5||BD7B37;8-c5||BF894F;8-a3||D17A20;8-b3||D4893A;8-c3||D69855;8-d3||D8A874;8-e3||DAB892;8-a6||B06922;8-b6||B27536;8-c6||B4824C;8-a4||C67421;8-b4||C98339;8-c4||CB9153;8-d4||CDA06F;8-e4||CEAF8C;8-a7||A56322;8-b7||A76F35;8-c7||A97B48;9-a||FFDA72;9-b||FFDF8B;9-c||FFE5A0;9-d||FFECB7;9-e||FFF1CC;9-f||FFF6E0;9-g||FFFBF1;9-h||FFFDF9;9-a1||F5D16E;9-b1||F5D686;9-c1||F5DB9B;9-d1||F5E2B0;9-e1||F5E7C4;9-f1||F5ECD7;9-d5||C5B892;9-e5||C5BCA3;9-a2||E9C76A;9-b2||E9CC81;9-c2||E9D195;9-d2||E9D7A9;9-e2||E9DCBC;9-a5||C5AA5E;9-b5||C5AE71;9-c5||C5B281;9-a3||DDBE67;9-b3||DDC27C;9-c3||DDC78E;9-d3||DDCDA2;9-e3||DDD2B4;9-a6||B9A05A;9-b6||B9A46C;9-c6||B9A87B;9-a4||D1B463;9-b4||D1B977;9-c4||D1BD89;9-d4||D2C39B;9-e4||D2C7AC;9-a7||AD9756;9-b7||AD9B66;9-c7||AD9E74;10-a||FFE166;10-b||FFE580;10-c||FFEB9B;10-d||FFEEB2;10-e||FFF4CA;10-f||FFF7DD;10-g||FFFCF2;10-h||FFFCF7;10-a1||F7D863;10-b1||F7DC7C;10-c1||F7E196;10-d1||F6E5AC;10-e1||F6EAC2;10-f1||F5EDD5;10-d5||C6BA8F;10-e5||C6BEA1;10-a2||EACE60;10-b2||EAD178;10-c2||EAD690;10-d2||EADAA5;10-e2||E9DFBA;10-a5||C6AF56;10-b5||C6B269;10-c5||C6B77E;10-a3||DFC45D;10-b3||DEC773;10-c3||DECC8A;10-d3||DED09E;10-e3||DED4B2;10-a6||BAA553;10-b6||BAA865;10-c6||BAAD78;10-a4||D3BA5A;10-b4||D3BD6F;10-c4||D3C284;10-d4||D2C597;10-e4||D2CAAA;10-a7||AE9B4F;10-b7||AE9E60;10-c7||AEA271;11-a||FFE400;11-b||FFE936;11-c||FFEC66;11-d||FFF08F;11-e||FFF5B2;11-f||FFF9D1;11-g||FFFBEC;11-a1||FADB00;11-b1||FADF36;11-c1||F9E264;11-d1||F8E68B;11-e1||F7EBAC;11-d5||C7BA75;11-e5||C6BE8F;11-a2||EDD000;11-b2||EDD437;11-c2||ECD761;11-d2||EBDB85;11-e2||EBDFA5;11-a5||C8B100;11-b5||C8B437;11-c5||C7B757;11-a3||E1C600;11-b3||E1CA37;11-c3||E0CD5E;11-d3||E0D080;11-e3||DFD59E;11-a6||BCA706;11-b6||BCAA37;11-c6||BBAD54;11-a4||D5BC00;11-b4||D5C037;11-c4||D4C25B;11-d4||D4C67B;11-e4||D3CA97;11-a7||B09D10;11-b7||B0A036;11-c7||AFA250;12-a||FFED00;12-b||FFEF34;12-c||FFF267;12-d||FFF590;12-e||FFF8B3;12-f||FFFBD2;12-g||FFFDED;12-h||FFFEF6;12-a1||FBE200;12-b1||FBE535;12-c1||FAE764;12-d1||F9EA8C;12-e1||F8EDAD;12-f1||F6F0CA;12-d5||C8BE76;12-e5||C7C190;12-a2||EED700;12-b2||EED936;12-c2||EDDC62;12-d2||ECDF86;12-e2||EBE2A6;12-a5||C9B700;12-b5||C9B937;12-c5||C8BB58;12-a3||E2CD00;12-b3||E2CF37;12-c3||E1D25E;12-d3||E0D481;12-e3||DFD79F;12-a6||BDAC01;12-b6||BDAE36;12-c6||BCB155;12-a4||D6C200;12-b4||D6C437;12-c4||D5C75C;12-d4||D4CA7C;12-e4||D3CC98;12-a7||B0A20C;12-b7||B0A436;12-c7||B0A651;13-a||FCE800;13-b||FDEB38;13-c||FFEF67;13-d||FFF290;13-e||FFF6B3;13-f||FEF9D2;13-g||FEFCED;13-a1||F1DE00;13-b1||F2E138;13-c1||F3E465;13-d1||F3E88C;13-e1||F4ECAD;13-f1||F3EFCA;13-d5||C3BC76;13-e5||C4C090;13-a2||E4D300;13-b2||E5D639;13-c2||E7D962;13-d2||E7DD86;13-e2||E8E1A6;13-a5||C1B300;13-b5||C2B638;13-c5||C3B958;13-a3||D9C900;13-b3||DACB39;13-c3||DBCF5F;13-d3||DBD281;13-e3||DCD69F;13-a6||B5A909;13-b6||B6AC38;13-c6||B7AF55;13-a4||CDBE00;13-b4||CEC139;13-c4||CFC45C;13-d4||CFC87C;13-e4||D0CB98;13-a7||A99F11;13-b7||AAA137;13-c7||ABA451;14-a||E4DD00;14-b||EAE23E;14-c||EDE769;14-d||F0EC90;14-e||F5F2B3;14-f||F7F6D1;14-g||FCFCED;14-a1||DAD400;14-b1||DFD93E;14-c1||E2DD66;14-d1||E6E28C;14-e1||EAE8AC;14-f1||EDECC9;14-d5||B8B875;14-e5||BCBD8F;14-a2||CFCA00;14-b2||D4CE3D;14-c2||D6D363;14-d2||DAD886;14-e2||DEDDA5;14-a5||AFAC10;14-b5||B3B03B;14-c5||B5B459;14-a3||C4C000;14-b3||C9C53C;14-c3||CCC860;14-d3||CFCD81;14-e3||D3D29E;14-a6||A5A316;14-b6||A9A63A;14-c6||ABAA55;14-a4||BAB608;14-b4||BFBB3C;14-c4||C1BE5D;14-d4||C4C37B;14-e4||C8C897;14-a7||9A9919;14-b7||9E9C39;14-c7||A09F51;15-a||CFD500;15-b||D7DB42;15-c||DEE16A;15-d||E7E890;15-e||EDEFB2;15-f||F3F5D1;15-g||FAFBED;15-h||FDFDF6;15-a1||C6CC03;15-b1||CDD142;15-c1||D4D767;15-d1||DCDF8B;15-e1||E2E5AC;15-f1||E9EBC9;15-d5||B1B575;15-e5||B6BA8F;15-a2||BCC20C;15-b2||C3C741;15-c2||C9CD64;15-d2||D1D486;15-e2||D7DAA4;15-a5||A0A61A;15-b5||A5AB3D;15-c5||ABAF59;15-a3||B3B911;15-b3||B9BE3F;15-c3||BFC360;15-d3||C7CA80;15-e3||CDD09E;15-a6||969D1C;15-b6||9CA13B;15-c6||A1A556;15-a4||AAB016;15-b4||B0B53E;15-c4||B5BA5D;15-d4||BCC07B;15-e4||C2C597;15-a7||8D941E;15-b7||92983A;15-c7||979C52;16-a||BFCE0F;16-b||C9D545;16-c||D2DC6B;16-d||DEE590;16-e||E6ECB2;16-f||EFF3D0;16-g||F8FAED;16-a1||B6C613;16-b1||C0CC44;16-c1||C9D368;16-d1||D4DB8B;16-e1||DCE2AB;16-f1||E5E9C8;16-d5||ABB375;16-e5||B2B88F;16-a2||ADBC17;16-b2||B6C243;16-c2||BFC964;16-d2||CAD185;16-e2||D1D8A4;16-a5||94A21E;16-b5||9BA73E;16-c5||A2AC59;16-a3||A5B41A;16-b3||ADB941;16-c3||B6C061;16-d3||C0C780;16-e3||C7CD9D;16-a6||8B9920;16-b6||929D3D;16-c6||99A356;16-a4||9DAB1D;16-b4||A5B040;16-c4||ACB65D;16-d4||B6BD7B;16-e4||BDC396;16-a7||839021;16-b7||89943B;16-c7||909952;17-a||B2CB3C;17-b||BED35C;17-c||CBDB7D;17-d||D6E39B;17-e||E2EBBA;17-f||EDF3D4;17-g||F8FAEF;17-h||FCFDF6;17-a1||AAC33B;17-b1||B6CA5A;17-c1||C2D278;17-d1||CDDA95;17-e1||D8E1B3;17-f1||E2E8CC;17-d5||A6B17D;17-e5||AEB894;17-a2||A2BA3A;17-b2||ADC157;17-c2||B9C874;17-d2||C3CF8F;17-e2||CDD7AB;17-a5||8AA037;17-b5||94A54E;17-c5||9DAB66;17-a3||9AB139;17-b3||A5B854;17-c3||B0BF6F;17-d3||B9C689;17-e3||C3CDA4;17-a6||829736;17-b6||8B9C4B;17-c6||94A261;17-a4||92A938;17-b4||9DAF51;17-c4||A7B56B;17-d4||B0BC83;17-e4||B9C39D;17-a7||7B8E34;17-b7||839348;17-c7||8B985C;18-a||00A03B;18-b||44AE52;18-c||72BC6E;18-d||98CB8E;18-e||B8DAAF;18-f||D5E9CE;18-g||EEF6EB;18-h||F8FBF5;18-a1||009A3A;18-b1||42A750;18-c1||6DB46B;18-d1||92C38A;18-e1||B0D1A8;18-f1||CCDFC6;18-g1||E3ECE2;18-d5||77A072;18-a2||009338;18-b2||3FA04E;18-c2||68AC66;18-d2||8BBA83;18-e2||A8C8A1;18-a5||008034;18-b5||398A46;18-c5||5A945A;18-a3||008D37;18-b3||3D994B;18-c3||64A462;18-d3||85B27E;18-e3||A0BE9A;18-a6||007A33;18-b6||378343;18-c6||568C56;18-a4||008736;18-b4||3B9248;18-c4||5F9D5E;18-d4||7EA978;18-e4||98B593;18-a7||007332;18-b7||347C40;18-c7||518452;19-a||009340;19-b||00A255;19-c||47B26E;19-d||7FC48E;19-e||A9D5AE;19-f||CCE5CD;19-g||EBF5EB;19-h||F5FAF5;19-a1||008D3E;19-b1||009C52;19-c1||45AB6B;19-d1||7ABC89;19-e1||A2CCA7;19-f1||C3DCC5;19-g1||E1EBE2;19-d5||659A71;19-a2||00873D;19-b2||009550;19-c2||42A367;19-d2||74B383;19-e2||9AC3A0;19-a5||007638;19-b5||008147;19-c5||3B8D5A;19-a3||00823B;19-b3||008F4D;19-c3||409C62;19-d3||6FAB7D;19-e3||93BA99;19-a6||007137;19-b6||007B45;19-c6||398656;19-a4||007C3A;19-b4||00884A;19-c4||3E955F;19-d4||6AA378;19-e4||8CB192;19-a7||006B35;19-b7||007442;19-c7||377E52;20-a||009556;20-b||00A46B;20-c||42B482;20-d||7DC59E;20-e||A8D6B9;20-f||CBE6D5;20-g||EBF5ED;20-h||F5FAF7;20-a1||008F54;20-b1||009E67;20-c1||40AD7D;20-d1||78BD98;20-e1||A1CDB3;20-f1||C2DCCD;20-g1||E1EBE4;20-d5||639B7D;20-a2||008951;20-b2||009763;20-c2||3DA578;20-d2||72B491;20-e2||99C4AB;20-a5||007749;20-b5||008358;20-c5||378E68;20-a3||00834F;20-b3||009060;20-c3||3C9E73;20-d3||6DAC8B;20-e3||92BBA3;20-a6||007246;20-b6||007C54;20-c6||368763;20-a4||007E4C;20-b4||008A5C;20-c4||3A966E;20-d4||68A485;20-e4||8BB29C;20-a7||006C43;20-b7||007550;20-c7||347F5E;21-a||8DC998;21-b||A1D1A7;21-c||B5DBB9;21-d||C6E2C8;21-e||D7EBD8;21-f||E6F2E6;21-g||F5FAF5;21-h||F9FCF9;21-a1||87C192;21-b1||9AC9A1;21-c1||AED2B2;21-d1||BDD9C0;21-e1||CDE1D0;21-f1||DCE8DD;21-g1||EBF0EC;21-d5||9AB19E;21-a2||81B88C;21-b2||93C09A;21-c2||A5C8AA;21-d2||B4CFB7;21-e2||C4D7C6;21-a5||6F9E79;21-b5||7EA485;21-c5||8EAB93;21-a3||7BB086;21-b3||8CB793;21-c3||9EBFA3;21-d3||ACC5B0;21-e3||BACDBE;21-a6||699673;21-b6||779B7F;21-c6||86A28B;21-a4||76A780;21-b4||85AE8D;21-c4||96B59B;21-d4||A3BCA7;21-e4||B1C3B5;21-a7||648D6D;21-b7||709277;21-c7||7E9883;22-a||56BA96;22-b||7CC6A5;22-c||97D0B7;22-d||B1DBC6;22-e||C9E5D6;22-f||DFEFE5;22-g||F1F8F5;22-a1||53B390;22-b1||77BE9F;22-c1||91C8B0;22-d1||A9D2BE;22-e1||C0DCCF;22-f1||D5E5DC;22-g1||E7EEEC;22-d5||8AAC9D;22-a2||4FAB8A;22-b2||71B598;22-c2||8ABFA8;22-d2||A2C8B6;22-e2||B7D2C5;22-a5||469377;22-b5||629C83;22-c5||77A491;22-a3||4CA384;22-b3||6CAD91;22-c3||84B6A1;22-d3||9ABFAE;22-e3||AFC8BC;22-a6||438B71;22-b6||5D937D;22-c6||719B89;22-a4||499C7E;22-b4||67A58B;22-c4||7EAD99;22-d4||93B6A6;22-e4||A6BEB4;22-a7||40836B;22-b7||588B75;22-c7||6A9281;23-a||0EB194;23-b||58BDA4;23-c||80C9B5;23-d||A3D6C5;23-e||BFE2D5;23-f||D8EDE4;23-g||F0F8F5;23-h||F7FBF9;23-a1||11AA8E;23-b1||55B59E;23-c1||7BC1AE;23-d1||9CCDBD;23-e1||B7D8CE;23-f1||CFE3DB;23-g1||E5EDEB;23-d5||80A89C;23-a2||14A288;23-b2||52AD96;23-c2||76B8A7;23-d2||95C4B5;23-e2||AECEC4;23-a5||1A8C76;23-b5||489582;23-c5||669E8F;23-a3||169B82;23-b3||4EA590;23-c3||71B09F;23-d3||8EBBAD;23-e3||A6C5BB;23-a6||1B8570;23-b6||458D7B;23-c6||619688;23-a4||18947C;23-b4||4B9D89;23-c4||6BA798;23-d4||88B2A4;23-e4||9EBBB3;23-a7||1D7D6A;23-b7||428574;23-c7||5B8D80;24-a||2EB6A8;24-b||65C2B5;24-c||88CDC3;24-d||A9D9D0;24-e||C4E4DD;24-f||DAEEE9;24-g||F1F9F7;24-a1||2DAFA1;24-b1||62BAAE;24-c1||82C5BB;24-d1||A2D0C8;24-e1||BCDBD4;24-f1||D1E4E0;24-g1||E7EEED;24-d5||84ABA4;24-a2||2CA79A;24-b2||5DB2A6;24-c2||7CBCB3;24-d2||9AC7BF;24-e2||B3D1CB;24-a5||2B9085;24-b5||52998F;24-c5||6CA19A;24-a3||2CA093;24-b3||5AAA9F;24-c3||77B3AB;24-d3||93BEB6;24-e3||AAC7C2;24-a6||2A897E;24-b6||4E9188;24-c6||669991;24-a4||2B988C;24-b4||56A298;24-c4||71ABA2;24-d4||8CB5AE;24-e4||A2BEB8;24-a7||298177;24-b7||4A8880;24-c7||609089;25-a||00A8AB;25-b||43B5B6;25-c||74C2C2;25-d||9AD0D1;25-e||B9DCDD;25-f||D5EAE9;25-g||EFF6F5;25-h||F7FBFB;25-a1||00A1A4;25-b1||41AEAF;25-c1||70BABB;25-d1||94C8C9;25-e1||B1D4D4;25-f1||CCE0E0;25-g1||E5ECEC;25-d5||7AA3A5;25-a2||009A9D;25-b2||3FA6A7;25-c2||6BB1B2;25-d2||8DBEC0;25-e2||A9CACA;25-a5||008587;25-b5||398F90;25-c5||5D9899;25-a3||009396;25-b3||3D9EA0;25-c3||66A9AA;25-d3||87B6B7;25-e3||A1C1C1;25-a6||007E80;25-b6||378788;25-c6||589091;25-a4||008D8F;25-b4||3B9798;25-c4||62A1A2;25-d4||80ADAF;25-e4||99B7B8;25-a7||007779;25-b7||367F80;25-c7||548889;26-a||00A0B0;26-b||00AEBB;26-c||55BDC8;26-d||86CBD4;26-e||AEDBE0;26-f||CEE7EA;26-g||EDF5F7;26-h||F5FBFA;26-a1||009AAA;26-b1||00A7B4;26-c1||52B5C0;26-d1||81C3CB;26-e1||A7D2D7;26-f1||C5DEE2;26-g1||E2EBED;26-d5||6AA0A6;26-a2||0093A2;26-b2||009FAC;26-c2||4FADB7;26-d2||7BBAC2;26-e2||9FC8CD;26-a5||00808C;26-b5||008994;26-c5||46959D;26-a3||008D9B;26-b3||0098A4;26-c3||4CA5AF;26-d3||76B2B9;26-e3||98BFC4;26-a6||007985;26-b6||00828C;26-c6||438D95;26-a4||008794;26-b4||00919D;26-c4||499DA7;26-d4||70A9B0;26-e4||91B6BB;26-a7||00727D;26-b7||007B84;26-c7||40848C;27-a||009CB2;27-b||00AABD;27-c||5DBAC9;27-d||8BC8D4;27-e||AED7DF;27-f||D0E7EB;27-g||EDF5F7;27-a1||0096AB;27-b1||00A3B6;27-c1||59B2C2;27-d1||85C0CB;27-e1||A7CED7;27-f1||C7DDE2;27-d5||6E9DA7;27-e5||89A9B0;27-a2||008FA3;27-b2||009CAD;27-c2||56AAB9;27-d2||7FB7C2;27-e2||9FC5CD;27-a5||007C8D;27-b5||088695;27-c5||4B929E;27-a3||00899C;27-b3||0095A5;27-c3||52A2B0;27-d3||79AEB9;27-e3||98BCC4;27-a6||007685;27-b6||0E7F8D;27-c6||488A96;27-a4||008395;27-b4||008E9E;27-c4||4F9BA8;27-d4||74A6B0;27-e4||91B3BA;27-a7||006F7E;27-b7||127885;27-c7||45828D;28-a||00A7C5;28-b||00B4CE;28-c||4EC2D6;28-d||83D0E0;28-e||ADDEE9;28-f||CDEAF1;28-g||EDF7FA;28-h||F5FBFC;28-a1||00A1BD;28-b1||00ADC6;28-c1||4CBACE;28-d1||7EC8D7;28-e1||A6D5E0;28-f1||C5E1E8;28-g1||E2EDF0;28-d5||69A4B0;28-a2||0099B4;28-b2||00A5BC;28-c2||49B2C4;28-d2||79BECD;28-e2||9FCBD6;28-a5||00859B;28-b5||008EA2;28-c5||4199A8;28-a3||0093AC;28-b3||009EB4;28-c3||47AABB;28-d3||73B6C3;28-e3||97C2CC;28-a6||007E93;28-b6||008799;28-c6||3F919F;28-a4||008CA4;28-b4||0096AB;28-c4||44A2B2;28-d4||6EADBA;28-e4||90B9C2;28-a7||00778A;28-b7||007F90;28-c7||3C8895;29-a||00B0BF;29-b||36BCC9;29-c||70C9D2;29-d||98D6DC;29-e||B8E1E6;29-f||D5EDF0;29-g||EFF8F8;29-h||F7FCFC;29-a1||00A9B8;29-b1||35B5C1;29-c1||6BC1CA;29-d1||92CDD3;29-e1||B0D8DD;29-f1||CCE3E7;29-g1||E5EEEE;29-d5||78A8AD;29-a2||00A2AF;29-b2||34ADB9;29-c2||67B8C0;29-d2||8CC4CA;29-e2||A8CED3;29-a5||008B97;29-b5||31959E;29-c5||5A9EA5;29-a3||009AA7;29-b3||33A5B0;29-c3||63B0B8;29-d3||85BBC0;29-e3||A0C5C9;29-a6||00848F;29-b6||308D96;29-c6||55959C;29-a4||0093A0;29-b4||329DA8;29-c4||5EA7AF;29-d4||7FB2B7;29-e4||99BBC0;29-a7||007D87;29-b7||2F848D;29-c7||518D93;30-a||00A0E1;30-b||00AEE6;30-c||00BDEB;30-d||6ECDF0;30-e||A0DCF5;30-f||C8EAF9;30-g||EAF7FD;30-h||F5FBFE;30-a1||009AD8;30-b1||00A7DC;30-c1||00B5E1;30-d1||6AC5E6;30-e1||9AD3EB;30-f1||BFE0EF;30-d5||58A1BC;30-e5||7FADC0;30-a2||0093CE;30-b2||00A0D2;30-c2||00ADD7;30-d2||65BCDB;30-e2||93C9E0;30-a5||007FB1;30-b5||008AB4;30-c5||0E95B8;30-a3||008DC4;30-b3||0099C8;30-c3||00A6CD;30-d3||61B3D1;30-e3||8CC0D6;30-a6||0079A7;30-b6||0083AA;30-c6||138DAD;30-a4||0086BB;30-b4||0092BF;30-c4||079EC3;30-d4||5DAAC7;30-e4||86B7CB;30-a7||00729D;30-b7||007BA0;30-c7||1785A3;31-a||009BD7;31-b||00A8DD;31-c||57B8E4;31-d||87C7EA;31-e||ACD7F0;31-f||CFE6F6;31-d5||6B9CB7;31-e5||87A9BD;31-a1||0095CE;31-b1||00A1D4;31-c1||54B1DB;31-d1||82BFE0;31-e1||A5CFE7;31-f1||C6DDEC;31-d6||6694AD;31-e6||80A0B2;31-a2||008EC5;31-b2||009ACA;31-c2||51A9D0;31-d2||7CB6D6;31-e2||9EC5DC;31-a5||007BA9;31-b5||0084AD;31-c5||4891B2;31-a3||0088BC;31-b3||0093C1;31-c3||4EA1C7;31-d3||77AECC;31-e3||96BCD2;31-a6||0074A0;31-b6||007DA3;31-c6||4589A8;31-a4||0082B3;31-b4||008CB7;31-c4||4B99BD;31-d4||71A6C2;31-e4||8FB3C8;31-a7||006E96;31-b7||03769A;31-c7||42819E;32-a||0096D3;32-b||00A4DA;32-c||54B4E1;32-d||84C4E7;32-e||ACD5EE;32-f||CCE4F4;32-g||ECF4FB;32-h||F4F9FD;32-a1||0090CB;32-b1||009ED1;32-c1||51ACD7;32-d1||7FBCDE;32-e1||A5CCE5;32-f1||C4DBEB;32-d5||6999B5;32-e5||87A7BB;32-a2||008AC2;32-b2||0096C7;32-c2||4EA4CD;32-d2||79B3D4;32-e2||9EC3DA;32-a5||0077A6;32-b5||0081AB;32-c5||468DB0;32-a3||0084B9;32-b3||0090BE;32-c3||4B9DC4;32-d3||74ABCA;32-e3||97BAD0;32-a6||00719E;32-b6||007BA2;32-c6||4385A6;32-a4||007EB0;32-b4||0089B5;32-c4||4995BA;32-d4||6FA3C0;32-e4||8FB1C6;32-a7||006A94;32-b7||037398;32-c7||407D9C;33-a||0098D2;33-b||45A7D9;33-c||73B5DF;33-d||98C5E6;33-e||B6D4ED;33-f||D3E5F4;33-g||EEF5FB;33-h||F7FAFD;33-a1||0092C9;33-b1||43A0D0;33-c1||6EAED6;33-d1||92BDDD;33-e1||AFCCE4;33-f1||CADCEB;33-d5||789AB4;33-e5||8FA7BA;33-a2||008CC0;33-b2||4099C6;33-c2||6AA5CC;33-d2||8BB4D3;33-e2||A7C3D9;33-a5||0078A5;33-b5||3B83AA;33-c5||5C8EAF;33-a3||0085B7;33-b3||3E92BD;33-c3||659EC3;33-d3||85ACC9;33-e3||9FBACF;33-a6||00729C;33-b6||397CA0;33-c6||5786A5;33-a4||007FAE;33-b4||3C8BB4;33-c4||6196B9;33-d4||7FA3BF;33-e4||97B1C5;33-a7||006B92;33-b7||377597;33-c7||537E9B;34-a||0074BA;34-b||0086C4;34-c||4797CD;34-d||7AACD8;34-e||A3C2E3;34-f||C7D9EE;34-g||E9F0F9;34-h||F4F8FC;34-a1||0070B3;34-b1||0080BC;34-c1||4491C5;34-d1||75A5CF;34-e1||9CBBDA;34-f1||BFD0E5;34-d5||6187A9;34-e5||8098B2;34-a2||006CAB;34-b2||007BB4;34-c2||428ABC;34-d2||709DC6;34-e2||95B2D0;34-a5||005E94;34-b5||006A9A;34-c5||3B76A1;34-a3||0067A4;34-b3||0075AB;34-c3||4084B3;34-d3||6B96BD;34-e3||8FAAC7;34-a6||00598C;34-b6||006492;34-c6||397098;34-a4||00639C;34-b4||0070A3;34-c4||3E7DAA;34-d4||668FB3;34-e4||88A1BD;34-a7||005484;34-b7||005F8A;34-c7||38698F;35-a||0069B0;35-b||007ABB;35-c||4E8EC6;35-d||7CA5D3;35-e||A4BDDF;35-f||C7D4EB;35-g||E9EDF7;35-h||F4F6FB;35-a1||0065A9;35-b1||0076B3;35-c1||4B88BE;35-d1||779ECA;35-e1||9DB5D6;35-f1||BFCBE2;35-d5||6381A5;35-e5||8194AF;35-a2||0061A2;35-b2||0170AB;35-c2||4882B5;35-d2||7297C1;35-e2||96ACCC;35-a5||00558C;35-b5||106193;35-c5||406F9C;35-a3||005D9B;35-b3||076BA3;35-c3||467CAD;35-d3||6D90B8;35-e3||8FA4C3;35-a6||005185;35-b6||135C8C;35-c6||3E6993;35-a4||005994;35-b4||0B679C;35-c4||4376A5;35-d4||6888AF;35-e4||889DBA;35-a7||004D7E;35-b7||165783;35-c7||3C638A;36-a||0057A0;36-b||2D69AC;36-c||5880BB;36-d||8098CA;36-e||A4B4D9;36-f||C7CEE7;36-g||E9EBF6;36-h||F4F4FA;36-a1||00549A;36-b1||2C65A5;36-c1||547AB3;36-d1||7A92C1;36-e1||9EACD0;36-f1||BEC6DE;36-d5||65769E;36-e5||818CAA;36-a2||005194;36-b2||2B619E;36-c2||5175AB;36-d2||758BB8;36-e2||96A4C7;36-a5||004780;36-b5||295488;36-c5||476493;36-a3||004E8D;36-b3||2B5C97;36-c3||4E6FA3;36-d3||7084B0;36-e3||8F9CBD;36-a6||00457A;36-b6||295081;36-c6||445F8B;36-a4||004B87;36-b4||2A5890;36-c4||4B6A9C;36-d4||6B7EA7;36-e4||8895B4;36-a7||004174;36-b7||284C7A;36-c7||415983;37-a||5485BF;37-b||7096C9;37-c||8EA7D2;37-d||A7B9DC;37-e||C1CCE6;37-f||D7DFF0;37-g||F0F3F9;37-h||F7F9FC;37-a1||5180B8;37-b1||6C90C1;37-c1||88A0CA;37-d1||A0B1D3;37-e1||B9C4DD;37-f1||CED6E6;37-d5||8390AD;37-e5||97A0B5;37-a2||4E7AAF;37-b2||6789B8;37-c2||8298C0;37-d2||99A9CA;37-e2||B0BBD3;37-a5||456896;37-b5||5A759E;37-c5||7082A5;37-a3||4B74A7;37-b3||6382B0;37-c3||7C91B8;37-d3||92A1C0;37-e3||A8B2C9;37-a6||42638E;37-b6||556F95;37-c6||6A7B9C;37-a4||486F9F;37-b4||5E7CA7;37-c4||768AAF;37-d4||8B99B7;37-e4||A0A9C0;37-a7||3F5D86;37-b7||51688C;37-c7||647392;38-a||223C8A;38-b||464C95;38-c||6463A5;38-d||8582B9;38-e||A6A3CE;38-f||C7C4E1;38-g||E8E6F2;38-h||F4F2F9;38-a1||213B85;38-b1||444A90;38-c1||60609F;38-d1||7F7DB2;38-e1||9F9CC5;38-f1||BEBCD8;38-g1||DEDDE9;38-d5||696692;38-a2||213A80;38-b2||41478A;38-c2||5C5B97;38-d2||7977AA;38-e2||9795BC;38-a5||213570;38-b5||3B3F78;38-c5||514F83;38-a3||21387B;38-b3||3F4584;38-c3||595791;38-d3||7471A2;38-e3||908EB3;38-a6||21336B;38-b6||393D72;38-c6||4D4B7C;38-a4||203776;38-b4||3D427E;38-c4||55538A;38-d4||6F6C9A;38-e4||8987AB;38-a7||223266;38-b7||373A6C;38-c7||4A4775;39-a||603383;39-b||764790;39-c||8B62A2;39-d||A383B8;39-e||B9A5CD;39-f||D4C7E1;39-g||EDE8F3;39-h||F6F2F8;39-a1||5D327E;39-b1||72458B;39-c1||865E9B;39-d1||9C7EB0;39-e1||B29EC5;39-f1||CBBFD8;39-g1||E3DFE9;39-d5||806790;39-a2||593179;39-b2||6D4385;39-c2||805A95;39-d2||9578A8;39-e2||A997BC;39-a5||4F2D6A;39-b5||5F3B74;39-c5||6E4E80;39-a3||563074;39-b3||68407F;39-c3||7A568E;39-d3||8E72A1;39-e3||A190B3;39-a6||4C2C65;39-b6||5B396E;39-c6||694A79;39-a4||532F70;39 b4||643E7A;39-c4||745287;39-d4||876D99;39-e4||9988AA;39-a7||492B60;39-b7||563668;39-c7||634672;40-a||9663A2;40-b||A479B1;40-c||B392C1;40-d||C2A9CF;40-e||D1C1DD;40-f||E3D7EA;40-g||F3EFF7;40-h||FAF7FB;40-a1||905F9C;40-b1||9D74A9;40-c1||AC8CB9;40-d1||B9A2C7;40-e1||C8B9D4;40-f1||D9CFE1;40-g1||E9E6ED;40-d5||9784A3;40-a2||895B95;40-b2||966FA2;40-c2||A386B1;40-d2||B19BBE;40-e2||BEB1CB;40-a5||764F80;40-b5||805F8B;40-c5||8C7297;40-a3||83578E;40-b3||8F6A9A;40-c3||9C80A8;40-d3||A893B5;40-e3||B5A8C2;40-a6||704B7A;40-b6||7A5A84;40-c6||846D8F;40-a4||7D5388;40-b4||886593;40-c4||9479A0;40-d4||A08CAC;40-e4||ACA0B8;40-a7||6A4773;40-b7||73557C;40-c7||7C6687;41-a||A55B9C;41-b||B073AC;41-c||BD8DBC;41-d||C9A7CD;41-e||D7BFDB;41-f||E5D7E9;41-g||F5EFF6;41-a1||9E5896;41-b1||A86FA5;41-c1||B587B4;41-d1||C1A0C5;41-e1||CEB7D3;41-f1||DBCEE0;41-g1||EBE5ED;41-d5||9D83A1;41-a2||96548F;41-b2||A06A9D;41-c2||AD81AC;41-d2||B799BC;41-e2||C4AFC9;41-a5||81497C;41-b5||895B87;41-c5||936F94;41-a3||8F5089;41-b3||996596;41-c3||A47BA5;41-d3||AF92B3;41-e3||BBA7C0;41-a6||7A4675;41-b6||825680;41-c6||8B698C;41-a4||894D83;41-b4||91608F;41-c4||9C759D;41-d4||A68BAA;41-e4||B19FB7;41-a7||74426F;41-b7||7A5279;41-c7||836384;42-a||C073AA;42-b||C88BBA;42-c||D1A0C7;42-d||DAB5D5;42-e||E3CAE1;42-f||EDDEED;42-g||F7F1F7;42-h||FCF9FC;42-a1||B86FA4;42-b1||C086B3;42-c1||C89ABF;42-d1||D1AECC;42-e1||DAC2D8;42-f1||E3D5E4;42-g1||EDE7EE;42-d5||A98EA8;42-a2||AF6A9C;42-b2||B67FAA;42-c2||BF93B7;42-d2||C7A6C3;42-e2||CFB9CF;42-a5||965C87;42-b5||9C6E93;42-c5||A37E9D;42-a3||A76596;42-b3||AE7AA3;42-c3||B68CAE;42-d3||BD9EBA;42-e3||C5B1C5;42-a6||8E5780;42-b6||93688B;42-c6||997895;42-a4||9F618F;42-b4||A5749B;42-c4||AC85A6;40-d4||B497B1;42-e4||BBA8BC;42-a7||855278;42-b7||8A6283;42-c7||90708C;43-a||E591BB;43-b||E9A3C7;43-c||ECB5D3;43-d||F0C7DD;43-e||F4D6E7;43-f||F8E5F0;43-g||FBF4F9;43-a1||DB8CB4;43-b1||DF9DC0;43-c1||E2AECA;43-d1||E6BFD5;43-e1||E9CEDE;43-f1||EDDCE7;43-g1||F1EBEF;43-d5||BA9CAF;43-a2||D085AC;43-b2||D496B7;43-c2||D7A6C1;43-d2||DAB6CB;43-e2||DEC5D4;43-a5||B17395;43-b5||B4819E;43-c5||B78FA6;43-a3||C680A5;43-b3||C98FAF;43-c3||CC9EB9;43-d3||D0AEC2;43-e3||D3BCCB;43-a6||A76E8D;43-b6||AA7B95;43-c6||AC879D;43-a4||BC7A9D;43-b4||BF89A7;43-c4||C297B0;43-d4||C5A5B9;43-e4||C8B3C1;43-a7||9D6784;43-b7||A0748C;43-c7||A27F94;44-a||B61B7E;44-b||C0468F;44-c||CA69A3;44-d||D48DBA;44-e||DFAFD0;44-f||EBCEE3;44-g||F6EBF4;44-h||FAF4F9;44-a1||AE1C7A;44-b1||B8448A;44-c1||C1659D;44-d1||CB88B3;44-e1||D5A8C8;44-f1||E1C6DA;44-g1||ECE2EA;44-d5||A47093;44-a2||A71D75;44-b2||AF4284;44-c2||B86196;44-d2||C182AB;44-e2||CBA0BF;44-a5||901F66;44-b5||963B73;44-c5||9D5482;44-a3||9F1E70;44-b3||A73F7F;44-c3||AF5D90;44-d3||B87CA4;44-e3||C199B6;44-a6||891F61;44-b6||8E396D;44-c6||95517B;44-a4||981E6B;44-b4||9F3D79;44-c4||A75989;44-d4||AE769C;44-e4||B792AE;44-a7||81205C;44-b7||863767;44-c7||8C4D74;45-a||EF87B0;45-b||F29CBE;45-c||F4B1CB;45-d||F7C3D8;45-e||F9D5E3;45-f||FCE5EE;45-d5||BF9AAB;45-e5||C1A7B3;45-a1||E582AA;45-b1||E796B7;45-c1||EAAAC4;45-d1||ECBCD0;45-e1||EECCDA;45-f1||F1DCE5;45-d6||B492A2;45-e6||B69EAA;45-a2||DA7DA2;45-b2||DC90AF;45-c2||DEA2BB;45-d2||E0B3C7;45-e2||E3C3D0;45-a5||B96C8C;45-b5||BB7D97;45-c5||BD8CA1;45-a3||CF779B;45-b3||D18AA8;45-c3||D39BB3;45-d3||D6ABBE;45-e3||D8BAC7;45-a6||AF6785;45-b6||B0768F;45-c6||B28499;45-a4||C57294;45-b4||C784A0;45-c4||C994AA;45-d4||CBA3B5;45-e4||CDB1BE;45-a7||A4627D;45-b7||A67087;45-c7||A77D8F;46-a||E34F85;46-b||E86D96;46-c||EB8DAC;46-d||F0A9BF;46-e||F3C2D3;46-f||F8D9E3;46-g||FDF1F4;46-a1||DA4D80;46-b1||DE6990;46-c1||E188A6;46-d1||E6A2B8;46-e1||E9BACB;46-f1||EDD0DA;46-g1||F2E8EB;46-d5||BA8698;46-a2||CF4B7B;46-b2||D3658A;46-c2||D6829F;46-d2||DB9BB0;46-e2||DDB2C2;46-a5||B1436B;46-b5||B45878;46-c5||B67189;46-a3||C54876;46-b3||C96184;46-c3||CC7D98;46-d3||D094A8;46-e3||D3AAB9;46-a6||A74166;46-b6||AA5572;46-c6||AC6C82;46-a4||BC4671;46-b4||BF5D7E;46-c4||C17791;46-d4||C58DA1;46-e4||C8A2B1;46-a7||9D3E60;46-b7||A0516B;46-c7||A2657B;47-a||E24179;47-b||E7638B;47-c||EA83A0;47-d||F0A2B6;47-e||F3BDCC;47-f||F8D7DF;47-g||FDEFF3;47-h||FEF8F9;47-a1||D84074;47-b1||DD6086;47-c1||E07E9A;47-d1||E59CAF;47-e1||E8B6C4;47-f1||EDCFD7;47-g1||F2E6E9;47-d5||BA8191;47-a2||CE3E70;47-b2||D25C80;47-c2||D57994;47-d2||DA95A8;47-e2||DDAEBC;47-a5||B03A61;47-b5||B3516F;47-c5||B56980;47-a3||C43D6B;47-b3||C8597B;47-c3||CB738D;47-d3||D08EA0;47-e3||D2A6B3;47-a6||A6385D;47-b6||A94E6A;47-c6||AB6479;47-a4||BA3B67;47-b4||BE5575;47-c4||C06E87;47-d4||C58899;47-e4||C89EAB;47-a7||9C3658;47-b7||9F4A64;47-c7||A15F72;48-a||E3007D;48-b||E8448F;48-c||EC6DA4;48-d||F093BC;48-e||F4B5D2;48-f||F9D3E4;48-g||FDEEF5;48-h||FEF6FA;48-a1||DA0078;48-b1||DE438A;48-c1||E26A9E;48-d1||E68EB5;48-e1||EAAECA;48-f1||EECADB;48-d5||BA7695;48-e5||BD8FA6;48-a2||CF0173;48-b2||D44284;48-c2||D76698;48-d2||DB88AD;48-e2||DEA6C1;48-a5||B21265;48-b5||B53C73;48-c5||B75983;48-a3||C6086F;48-b3||CA407F;48-c3||CD6291;48-d3||D082A6;48-e3||D49FB8;48-a6||A81660;48-b6||AB3A6D;48-c6||AD567D;48-a4||BC0E6A;48-b4||C03E79;48-c4||C35E8B;48-d4||C67C9E;48-e4||C997AF;48-a7||9E185B;48-b7||A13868;48-c7||A35175;49-a||A2722F;49-b||B18544;49-c||BD985F;49-d||CBAD80;49-e||D9C3A2;49-f||E8DAC4;49-g||F5EFE7;49-h||FBF7F3;49-a1||9B6D2F;49-b1||A97F43;49-c1||B5925C;49-d1||C2A77C;49-e1||D0BB9C;49-f1||DED1BD;49-d5||9D8867;49-e5||A89981;49-a2||93692E;49-b2||A17A41;49-c2||AC8B59;49-d2||B99F76;49-e2||C6B395;49-a5||7E5B2B;49-b5||8A693B;49-c5||93784E;49-a3||8C642D;49-b3||99743F;49-c3||A48555;49-d3||B09771;49-e3||BCAA8F;49-a6||77572B;49-b6||826439;49-c6||8A714B;49-a4||86602C;49-b4||926F3D;49-c4||9B7E52;49-d4||A7906C;49-e4||B3A288;49-a7||71522A;49-b7||7A5E37;49-c7||826B47;50-a||764333;50-b||8C5641;50-c||9F6E56;50-d||B38A74;50-e||C8AA98;50-f||DCC8BD;50-g||F0E9E4;50-h||F8F3F1;50-a1||724232;50-b1||86533F;50-c1||986A54;50-d1||AB8570;50-e1||BFA392;50-f1||D3C0B6;50-d5||8B6D5D;50-e5||9B8579;50-a2||6D4031;50-b2||80503D;50-c2||916550;50-d2||A37F6B;50-e2||B69B8C;50-a5||5F3A2D;50-b5||6F4737;50-c5||7D5847;50-a3||683E30;50-b3||7A4D3B;50-c3||8B614D;50-d3||9B7967;50-e3||AD9486;50-a6||5A392C;50-b6||694436;50-c6||765444;50-a4||643C2E;50-b4||754A3A;50-c4||845D4A;50-d4||947362;50-e4||A48D7F;50-a7||55372B;50-b7||634134;50-c7||6F5041;1-g7||ADA6A8;1-6g||B9B1B3;1-g5||C4BBBD;1-g4||D0C7C9;1-g3||DBD1D3;1-g2||E7DBDC;1-h2||E7E1E3;1-h1||F3ECED;5-g7||ADA4A2;5-g6||B9AFAD;5-g5||C4B9B6;5-g4||D0C4C1;5-g3||DBCECA;5-g2||E7D8D4;5-h2||E7E1E0;5-h1||F3ECEB;9-g7||AEADA9;9-g6||BAB9B5;9-g5||C6C4BF;9-g4||D2D0CA;9-g3||DDDBD4;9-g2||E8E5DE;9-g1||F4F0E8;9-h1||F4F2EF;13-g7||ADAEA7;13-g6||B9BAB1;13-g5||C4C5BC;13-g4||D0D1C7;13-g3||DCDCD0;13-g2||E7E7DA;13-g1||F3F2E4;13-h1||F5F4ED;17-g7||A9ADA8;17-g6||B5B8B2;17-g5||C0C4BD;17-g4||CCCFC8;17-g3||D7DAD1;17-g2||E2E5DB;17-g1||EDF0E6;17-h1||F1F2ED;21-g7||A8ADAC;21-g6||B3B8B7;21-g5||BEC4C2;21-g4||CACFCD;21-g3||D5DAD7;21-g2||DFE4E1;21-h2||E3E6E4;21-h1||EEF1EF;25-g7||A4AAAC;25-g6||AFB6B7;25-g5||BAC1C2;25-g4||C5CCCD;25-g3||CFD7D7;25-g2||DAE1E1;25-h2||E1E6E6;25-h1||EDF1F1;29-g7||A4ACAD;29-g6||AFB7B9;29-g5||BAC2C4;29-g4||C5CECF;29-g3||CFD8D9;29-g2||DAE3E3;29-h2||E1E6E7;29-h1||ECF1F2;33-g7||A4AAAF;33-g6||AEB5BB;33-g5||B9C0C6;33-g4||C4CCD1;33-g3||CFD6DC;33-g2||D9E0E6;33-g1||E4EBF1;33-h1||ECF0F3;37-g7||A4A8AE;37-g6||AFB4BA;37-g5||BABEC5;37-g4||C5CAD0;37-g3||D0D4DB;37-g2||DADEE5;37-g1||E5E9F0;37-h1||ECEEF2;41-g7||A8A6AC;41-g6||B3B1B7;41-g5||BEBBC2;41-g4||CAC7CE;41-g3||D5D0D8;41-g2||E0DBE2;41-h2||E4E2E6;41-h1||EFEDF1;45-g7||ADAAAE;45-g6||B9B5BA;45-g5||C5C0C4;45-g4||D1CCD0;45-g3||DCD6DA;45-g2||E7E0E5;45-h2||E8E4E7;45-h1||F3F0F2;48-g7||ADA5AB;48-g6||B8B0B6;48-g5||C4BAC1;48-g4||D0C6CC;48-g3||DBCFD6;48-g2||E6DAE1;48-h2||E7E1E5;48-h1||F3EDF0", "hks": "1 K||F8D66A;2 K||F2D400;3 K||FEDA00;4 K||FFC100;5 K||FFB600;6 K||FF8C00;7 K||FF6B00;8 K||FF5D02;10 K||F94711;11 K||FF916E;12 K||ED3422;13 K||EF181E;14 K||DF252B;15 K||C90230;16 K||A02031;17 K||9F1438;18 K||701A32;21 K||FD778F;22 K||F43133;23 K||E1023B;24 K||C2154C;25 K||CF004F;26 K||B90065;27 K||D9007F;28 K||B1004F;29 K||8F1980;31 K||C00079;32 K||C0005F;33 K||A400A5;34 K||6B278C;35 K||443188;36 K||58278C;37 K||4F2778;38 K||122E45;39 K||0059BC;40 K||0081B1;41 K||1A3553;42 K||00379A;43 K||0033BB;44 K||0055AA;45 K||454C99;46 K||0077A9;47 K||0081CE;48 K||0086BE;49 K||0073B1;50 K||00B2DC;51 K||00929D;52 K||008578;53 K||00B28F;54 K||00834D;55 K||007151;56 K||005A4C;57 K||007A3B;58 K||295B34;59 K||007577;60 K||008600;61 K||254D2A;62 K||5A5B1D;63 K||356B22;64 K||009020;65 K||00A500;66 K||68B500;67 K||5CBD00;68 K||D4B700;69 K||D6CB00;71 K||DD9728;72 K||D48105;73 K||B0762F;74 K||8B5F2A;75 K||765E28;76 K||533D2C;77 K||5B3928;78 K||743928;81 K||C25526;82 K||9E3D21;83 K||78382F;84 K||63322E;88 K||221F1D;89 K||A79B89;90 K||3A2F2F;91 K||99A19B;92 K||696E6E;93 K||495057;95 K||929188;96 K||76766F;97 K||343831;98 K||856945;99 K||989898;1 E||FAD666;2 E||EED82E;3 E||F9D922;4 E||FFC527;5 E||FFC037;6 E||FFA43C;7 E||FF813C;207 E||FF893E;8 E||FF7441;10 E||FD6B44;11 E||FF9C7E;12 E||EF5E49;13 E||F55A4F;14 E||E55149;15 E||E3495A;16 E||BC5959;17 E||C45163;18 E||A64C5B;21 E||FD8999;22 E||F65B4F;23 E||E64E5B;24 E||DD4E6E;25 E||D5487A;26 E||D24A85;27 E||DD3F8E;28 E||C44B68;29 E||B03F9A;31 E||CF448E;32 E||DB3F81;33 E||AD41A8;34 E||844AA3;35 E||5A5199;36 E||7753A9;37 E||6D508F;38 E||545F77;39 E||247ECB;40 E||008EB5;41 E||4C5D79;42 E||4A6AAD;43 E||435FBC;243 E||286BBB;44 E||157ABC;45 E||5861A2;46 E||208CB6;47 E||008FCD;48 E||0093BC;49 E||0094C5;50 E||03B4D6;51 E||009CA8;52 E||00988D;53 E||00B59D;54 E||009C75;55 E||00927A;56 E||388375;57 E||279E6C;58 E||5B8463;59 E||00969C;60 E||57A854;61 E||5C7A5C;62 E||878751;63 E||6A925C;64 E||44AC57;65 E||56B650;66 E||83C748;67 E||86C747;68 E||D3BB3E;69 E||DBD240;71 E||DDA14F;72 E||DB974A;73 E||C08E55;74 E||9F774A;75 E||947C4B;76 E||7C6654;77 E||886A5A;78 E||996552;81 E||D57248;82 E||B9694C;83 E||9F6358;84 E||835C55;88 E||544E4B;89 E||B1A695;90 E||635A52;91 E||9DA6A2;92 E||757776;93 E||575C62;95 E||98978E;96 E||807D77;97 E||535451;1 N||FFDC68;2 N||F9DC13;3 N||FFD800;4 N||FFC900;5 N||FFBC06;6 N||FF9E1C;7 N||FF7D21;8 N||FF6B2B;10 N||F6502F;11 N||FF9879;12 N||EC4E3B;13 N||ED3A40;14 N||E13F41;15 N||D53049;16 N||AD3A45;17 N||A93B50;18 N||954152;21 N||F77486;22 N||EC4446;23 N||D82740;24 N||D83866;25 N||CF2D5B;26 N||BF2F6C;27 N||D42975;28 N||B33859;29 N||A42B93;31 N||C2387C;32 N||C83375;33 N||A13397;34 N||774291;35 N||524993;36 N||6A468D;37 N||644385;38 N||41546A;39 N||0F69B5;40 N||0080AE;41 N||364E6D;42 N||2655AC;43 N||0D59AB;44 N||006AB3;45 N||475696;46 N||0084B2;47 N||007CBF;48 N||0081B1;49 N||007DAC;50 N||00B4D6;51 N||00909B;52 N||008C7F;53 N||00A686;54 N||009368;55 N||007B63;56 N||156459;57 N||008554;58 N||47704F;59 N||008089;60 N||4A993F;61 N||446344;62 N||787940;63 N||5C8649;64 N||28A144;65 N||50B543;66 N||7DBB2A;67 N||86C12E;68 N||D4BA28;69 N||D6CA18;71 N||E29E3E;72 N||DC9035;73 N||B57E40;74 N||997042;75 N||8D7545;76 N||645243;77 N||725547;78 N||8C5745;81 N||CD6740;82 N||B65B42;83 N||8B4D45;84 N||7A4F4A;88 N||43403E;89 N||A59984;90 N||544946;91 N||9AA29C;92 N||6A7070;93 N||535A5F;95 N||8F9085;96 N||8A8780;97 N||414440;2 Z||E4CD2B;3 Z||E6C930;4 Z||ECBA38;5 Z||EDB43E;6 Z||F2A142;7 Z||F4873D;8 Z||F17842;10 Z||EB6141;12 Z||E35340;13 Z||E45447;14 Z||E65D56;15 Z||DC4F57;16 Z||CA555A;18 Z||994E5A;22 Z||DD4F49;23 Z||D74E54;25 Z||CB496B;27 Z||D34887;33 Z||A4469C;34 Z||805296;37 Z||6D4F99;38 Z||4C566C;39 Z||2170B3;41 Z||506077;42 Z||4364A6;43 Z||4465AB;44 Z||1C73AE;46 Z||367F9F;47 Z||008BBA;48 Z||0094B3;50 Z||33A4BA;51 Z||0098A5;53 Z||00AA90;54 Z||009B6F;55 Z||0E9173;57 Z||238E5B;60 Z||5DA04B;61 Z||547353;62 Z||858549;63 Z||688C4C;64 Z||419D53;65 Z||4DB051;66 Z||80BD47;67 Z||76B83D;71 Z||E19D3B;72 Z||DC933E;76 Z||715B47;77 Z||785847;78 Z||92604C;82 Z||B9674D"};

const hexToRgb = (hex) => { const h = hex.replace("#", ""); return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]; };
const toHex2 = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
const darkenHex = (hex, f) => { const [r, g, b] = hexToRgb(hex); return "#" + toHex2(r * f) + toHex2(g * f) + toHex2(b * f); };

function parseLib(packed) {
  const out = [];
  for (const item of packed.split(";")) {
    const p = item.split("|");
    if (p.length < 3) continue;
    const code = p[0], name = p[1], hex = "#" + p[2];
    out.push({ code, name, hex, lab: srgbToLab(hexToRgb(hex)) });
  }
  return out;
}
const LIBS = {};
for (const k of SYSTEM_ORDER) if (PACKED[k]) LIBS[k] = parseLib(PACKED[k]);

const DISPLAY_OPTIONS = [["hex", "HEX"], ...SYSTEM_ORDER.filter((k) => LIBS[k] && LIBS[k].length).map((k) => [k, SYSTEM_META[k].sel])];

function ciede2000(L1, a1, b1, L2, a2, b2) {
  const rad = Math.PI / 180, deg = 180 / Math.PI;
  const C1 = Math.hypot(a1, b1), C2 = Math.hypot(a2, b2);
  const Cb = (C1 + C2) / 2;
  const G = 0.5 * (1 - Math.sqrt(Math.pow(Cb, 7) / (Math.pow(Cb, 7) + Math.pow(25, 7))));
  const a1p = (1 + G) * a1, a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1), C2p = Math.hypot(a2p, b2);
  let h1p = Math.atan2(b1, a1p) * deg; if (h1p < 0) h1p += 360;
  let h2p = Math.atan2(b2, a2p) * deg; if (h2p < 0) h2p += 360;
  const dLp = L2 - L1, dCp = C2p - C1p;
  let dhp;
  if (C1p * C2p === 0) dhp = 0;
  else { dhp = h2p - h1p; if (dhp > 180) dhp -= 360; else if (dhp < -180) dhp += 360; }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin((dhp * rad) / 2);
  const Lbp = (L1 + L2) / 2, Cbp = (C1p + C2p) / 2;
  let hbp;
  if (C1p * C2p === 0) hbp = h1p + h2p;
  else { const s = h1p + h2p; if (Math.abs(h1p - h2p) > 180) hbp = s < 360 ? (s + 360) / 2 : (s - 360) / 2; else hbp = s / 2; }
  const T = 1 - 0.17 * Math.cos((hbp - 30) * rad) + 0.24 * Math.cos((2 * hbp) * rad) + 0.32 * Math.cos((3 * hbp + 6) * rad) - 0.20 * Math.cos((4 * hbp - 63) * rad);
  const dTheta = 30 * Math.exp(-Math.pow((hbp - 275) / 25, 2));
  const Rc = 2 * Math.sqrt(Math.pow(Cbp, 7) / (Math.pow(Cbp, 7) + Math.pow(25, 7)));
  const Sl = 1 + (0.015 * Math.pow(Lbp - 50, 2)) / Math.sqrt(20 + Math.pow(Lbp - 50, 2));
  const Sc = 1 + 0.045 * Cbp, Sh = 1 + 0.015 * Cbp * T;
  const Rt = -Math.sin((2 * dTheta) * rad) * Rc;
  return Math.sqrt(Math.pow(dLp / Sl, 2) + Math.pow(dCp / Sc, 2) + Math.pow(dHp / Sh, 2) + Rt * (dCp / Sc) * (dHp / Sh));
}

function nearest(lab, sysKey, n) {
  const lib = LIBS[sysKey];
  if (!lib || !lib.length) return [];
  const scored = lib.map((c) => ({ code: c.code, name: c.name, hex: c.hex, dE: ciede2000(lab[0], lab[1], lab[2], c.lab[0], c.lab[1], c.lab[2]) }));
  scored.sort((a, b) => a.dE - b.dE);
  return scored.slice(0, n).map((m) => ({ code: m.code, name: m.name, hex: m.hex, pct: Math.max(0, 100 - m.dE) }));
}

function readableText(rgb) {
  const lin = rgb.map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); });
  const L = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  return L > 0.45 ? { color: "#171717", pill: "rgba(255,255,255,0.55)" } : { color: "#fafafa", pill: "rgba(0,0,0,0.38)" };
}

/* ───────────────────────────── UI ───────────────────────────── */

function Header() {
  return (
    <header className="sticky top-0 z-10 border-b border-neutral-300 bg-neutral-200/90 backdrop-blur">
      <div className="mx-auto max-w-md px-4 py-3 flex items-baseline justify-between">
        <h1 className="font-sans font-bold uppercase tracking-[0.2em] text-neutral-900 text-base">Mega<span className="text-neutral-400">·</span>Spec</h1>
        <p className="font-mono text-[11px] uppercase tracking-wider text-neutral-500">color extractor</p>
      </div>
    </header>
  );
}

function FanDeck() {
  const tones = ["#e7e7e7", "#d4d4d4", "#bdbdbd", "#a3a3a3", "#8a8a8a", "#a3a3a3", "#bdbdbd", "#d4d4d4", "#e7e7e7"];
  return (
    <div aria-hidden="true" className="flex items-end justify-center gap-[3px] h-20">
      {tones.map((t, i) => (
        <div key={i} style={{ backgroundColor: t, animationDelay: `${i * 40}ms` }} className="w-3 sm:w-4 rounded-full motion-safe:animate-[pulse_2.4s_ease-in-out_infinite]">
          <div style={{ height: `${36 + Math.abs(4 - i) * 6}px` }} />
        </div>
      ))}
    </div>
  );
}

function CameraButton({ compact, onClick }) {
  if (!HAS_CAMERA) return null;
  return (
    <button type="button" onClick={onClick} aria-label="Use camera" title="Use camera" className={(compact ? "px-3 py-2.5" : "w-full px-4 py-3.5") + " inline-flex items-center justify-center gap-2 rounded-xl border border-neutral-300 bg-neutral-100 font-sans text-sm font-medium text-neutral-700 transition-colors hover:bg-neutral-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900 focus-visible:ring-offset-2 focus-visible:ring-offset-neutral-100"}>
      <Camera className="h-4 w-4" strokeWidth={2} />
      {compact ? "" : "Use camera"}
    </button>
  );
}

function CameraCapture({ onCapture, onError, onClose }) {
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const [ready, setReady] = useState(false);

  function stopStream() {
    const s = streamRef.current;
    if (s) s.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
        if (cancelled) { stream.getTracks().forEach((t) => t.stop()); return; }
        streamRef.current = stream;
        const v = videoRef.current;
        if (v) {
          v.srcObject = stream;
          try { await v.play(); } catch (e) {}
          setReady(true);
        }
      } catch (e) {
        const n = e && e.name;
        if (n === "NotAllowedError" || n === "SecurityError") onError("cameraDenied");
        else onError("cameraUnavailable");
        onClose();
      }
    })();
    return () => { cancelled = true; stopStream(); };
  }, []);

  function snap() {
    const v = videoRef.current;
    if (!v || !v.videoWidth) return;
    const canvas = document.createElement("canvas");
    canvas.width = v.videoWidth;
    canvas.height = v.videoHeight;
    canvas.getContext("2d").drawImage(v, 0, 0);
    canvas.toBlob((blob) => {
      if (!blob) { onError("decodeFail"); onClose(); return; }
      stopStream();
      onCapture(new File([blob], "camera-" + Date.now() + ".jpg", { type: "image/jpeg" }));
      onClose();
    }, "image/jpeg", 0.92);
  }

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-black" role="dialog" aria-modal="true" aria-label="Camera">
      <div className="relative flex-1 overflow-hidden">
        <video ref={videoRef} playsInline autoPlay muted className="absolute inset-0 h-full w-full object-cover" />
        {!ready && <div className="absolute inset-0 grid place-items-center font-sans text-sm text-neutral-300">Starting camera…</div>}
        <button type="button" onClick={onClose} aria-label="Close camera" style={{ top: "max(1rem, env(safe-area-inset-top))" }} className="absolute right-4 inline-flex h-10 w-10 items-center justify-center rounded-full bg-black/50 text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white">
          <X className="h-5 w-5" strokeWidth={2} />
        </button>
      </div>
      <div style={{ paddingBottom: "max(1.5rem, env(safe-area-inset-bottom))" }} className="flex items-center justify-between gap-6 bg-black px-8 pt-5">
        <button type="button" onClick={onClose} className="font-sans text-sm text-neutral-300">Cancel</button>
        <button type="button" onClick={snap} disabled={!ready} aria-label="Capture photo" className="inline-flex h-16 w-16 items-center justify-center rounded-full border-4 border-white bg-white/90 transition-transform active:scale-95 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-black" />
        <span className="w-12" aria-hidden="true" />
      </div>
    </div>
  );
}

function InputControls({ compact, onUpload, onOpenCamera, busy }) {
  if (compact) {
    return (
      <div className="flex gap-2">
        <button type="button" onClick={onUpload} disabled={busy} className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-neutral-900 px-4 py-2.5 font-sans text-sm font-medium text-neutral-50 transition-colors hover:bg-neutral-800 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900 focus-visible:ring-offset-2 focus-visible:ring-offset-neutral-200">
          <Upload className="h-4 w-4" strokeWidth={2} />Replace image
        </button>
        <CameraButton compact onClick={onOpenCamera} />
      </div>
    );
  }
  return (
    <div className="w-full max-w-[20rem] space-y-3">
      <button type="button" onClick={onUpload} disabled={busy} className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-neutral-900 px-4 py-3.5 font-sans text-sm font-medium text-neutral-50 transition-colors hover:bg-neutral-800 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900 focus-visible:ring-offset-2 focus-visible:ring-offset-neutral-100">
        <Upload className="h-4 w-4" strokeWidth={2} />Upload image
      </button>
      <CameraButton onClick={onOpenCamera} />
    </div>
  );
}

function EmptyState({ onUpload, onOpenCamera, busy }) {
  return (
    <section className="flex flex-col items-center text-center gap-6 py-10">
      <FanDeck />
      <div className="space-y-1">
        <h2 className="font-sans text-lg font-medium text-neutral-800">Load an image to pull its colors</h2>
        <p className="font-sans text-sm text-neutral-500 max-w-[18rem]">Extract a palette, then match each color to HEX, RGB, Lab and fashion / print systems.</p>
      </div>
      <InputControls onUpload={onUpload} onOpenCamera={onOpenCamera} busy={busy} />
    </section>
  );
}

function ImagePreview({ image, busy }) {
  return (
    <section className="space-y-3">
      <div className="relative overflow-hidden rounded-xl border border-neutral-300 bg-neutral-300 min-h-[8rem]">
        <img src={image.previewUrl} alt={"Loaded image: " + image.name} className="w-full max-h-72 sm:max-h-96 object-contain" />
        {busy && <BusyOverlay label="reading image" />}
      </div>
      <p className="font-mono text-[11px] text-neutral-500 truncate">{image.name} · {image.width}×{image.height}px</p>
    </section>
  );
}

function BusyOverlay({ label }) {
  return (
    <div className="absolute inset-0 flex items-center justify-center bg-neutral-200/70">
      <span className="inline-flex items-center gap-2 font-mono text-xs uppercase tracking-wider text-neutral-700">
        <span className="h-3 w-3 rounded-full border-2 border-neutral-500 border-t-transparent motion-safe:animate-spin" />{label}
      </span>
    </div>
  );
}

function ErrorBanner({ message, onDismiss }) {
  return (
    <div role="alert" className="flex items-start gap-2 rounded-xl border border-neutral-400 bg-neutral-100 px-3 py-2.5">
      <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0 text-neutral-700" strokeWidth={2} />
      <p className="flex-1 font-sans text-sm text-neutral-700">{message}</p>
      <button type="button" onClick={onDismiss} aria-label="Dismiss message" className="shrink-0 rounded p-0.5 text-neutral-500 hover:text-neutral-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900">
        <X className="h-4 w-4" strokeWidth={2} />
      </button>
    </div>
  );
}

function ColorCountControl({ value, onChange, disabled }) {
  return (
    <div className={"flex items-center justify-between gap-4 rounded-xl border border-neutral-300 bg-neutral-100 px-4 py-3 " + (disabled ? "opacity-60" : "")}>
      <label htmlFor="ccount" className="font-sans text-sm text-neutral-600">Colors</label>
      <input id="ccount" type="range" min={1} max={12} value={value} disabled={disabled} onChange={(e) => onChange(Number(e.target.value))} aria-label="Number of colors to extract" className="flex-1 accent-neutral-900" />
      <span className="font-mono text-sm tabular-nums text-neutral-700 w-6 text-right">{value}</span>
    </div>
  );
}

function ToggleChip({ active, onToggle, label, disabled }) {
  return (
    <button type="button" onClick={onToggle} disabled={disabled} aria-pressed={active}
      className={"inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 font-sans text-xs transition-colors disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900 " +
        (active ? "border-neutral-900 bg-neutral-900 text-neutral-50" : "border-neutral-300 bg-neutral-100 text-neutral-600 hover:bg-neutral-200")}>
      {active ? <Check className="h-3.5 w-3.5" strokeWidth={2.5} /> : <span className="h-3.5 w-3.5 rounded-sm border border-neutral-400" />}
      {label}
    </button>
  );
}

function SystemSelect({ value, onChange, options }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-xl border border-neutral-300 bg-neutral-100 px-4 py-3">
      <label htmlFor="sys" className="font-sans text-sm text-neutral-600">Color system</label>
      <div className="relative">
        <select id="sys" value={value} onChange={(e) => onChange(e.target.value)}
          className="appearance-none bg-transparent font-mono text-sm text-neutral-800 pr-7 rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900">
          {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        <ChevronDown className="pointer-events-none absolute right-1 top-1/2 -translate-y-1/2 h-4 w-4 text-neutral-500" strokeWidth={2} />
      </div>
    </div>
  );
}

function SwatchTile({ bg, label, expanded, onSelect }) {
  const t = readableText(hexToRgb(bg));
  const dark = darkenHex(bg, 0.55);
  return (
    <button type="button" onClick={onSelect} aria-expanded={expanded} aria-label={"Color " + label + ", tap for detail"}
      className={"relative rounded-xl overflow-hidden border text-left transition-shadow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900 " + (expanded ? "" : "border-neutral-300")}
      style={expanded ? { borderColor: dark, boxShadow: "0 0 0 2px " + dark } : undefined}>
      <div className="h-20 flex items-end p-2 transition-colors duration-200" style={{ backgroundColor: bg }}>
        <span className="font-mono text-[10px] leading-tight px-1.5 py-0.5 rounded break-all" style={{ color: t.color, backgroundColor: t.pill }}>{label}</span>
      </div>
      <ChevronDown className={"absolute top-1.5 right-1.5 h-3.5 w-3.5 transition-transform " + (expanded ? "rotate-180" : "")} style={{ color: t.color }} strokeWidth={2.5} />
    </button>
  );
}

function ConversionRow({ label, value, note }) {
  const copy = useContext(CopyCtx);
  return (
    <div className="flex items-start justify-between gap-3 py-2 border-b border-neutral-200 last:border-0">
      <span className="font-mono text-[11px] uppercase tracking-wider text-neutral-500 shrink-0 pt-0.5">{label}</span>
      <button type="button" onClick={() => copy(value)} aria-label={"Copy " + label}
        className="group flex flex-col items-end text-right rounded pr-0.5 -mr-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900 active:opacity-60">
        <span className="flex items-center gap-1.5">
          <Copy className="h-3 w-3 text-neutral-300 group-hover:text-neutral-500 shrink-0" strokeWidth={2} />
          <span className="font-mono text-sm text-neutral-800 break-all">{value}</span>
        </span>
        {note && <span className="font-mono text-[10px] uppercase tracking-wider text-neutral-400 mt-0.5">{note}</span>}
      </button>
    </div>
  );
}

function MatchRow({ code, name, hex, pct, selected, inUse, interactive, onSelect }) {
  const copy = useContext(CopyCtx);
  const full = code + (name ? " " + name : "");
  const inner = (
    <>
      <span className="h-9 w-9 rounded-md border border-neutral-300 shrink-0" style={{ backgroundColor: hex }} />
      <span className="min-w-0 leading-tight">
        <span className="block font-mono text-[12px] text-neutral-800 truncate">{code}</span>
        {name ? <span className="block font-mono text-[11px] text-neutral-500 truncate">{name}</span> : null}
      </span>
    </>
  );
  return (
    <div className={"w-full flex items-center gap-1 rounded-lg transition-colors " + (selected ? "bg-neutral-200 ring-1 ring-neutral-400" : interactive ? "hover:bg-neutral-100" : "")}>
      {interactive ? (
        <button type="button" onClick={onSelect} aria-pressed={selected} aria-label={"Compare " + full}
          className="flex items-center gap-2.5 min-w-0 flex-1 py-1.5 pl-2 text-left rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900">
          {inner}
        </button>
      ) : (
        <div className="flex items-center gap-2.5 min-w-0 flex-1 py-1.5 pl-2">{inner}</div>
      )}
      {inUse && <span className="inline-flex items-center gap-1 shrink-0 rounded-full bg-neutral-900 text-neutral-50 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wider"><Check className="h-3 w-3" strokeWidth={3} />Use</span>}
      <span className="font-mono text-[11px] tabular-nums text-neutral-500 shrink-0">{pct.toFixed(1)}%</span>
      <button type="button" onClick={() => copy(full)} aria-label={"Copy " + full}
        className="shrink-0 p-2 rounded-md text-neutral-300 hover:text-neutral-800 hover:bg-neutral-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900 active:opacity-60">
        <Copy className="h-4 w-4" strokeWidth={2} />
      </button>
    </div>
  );
}

function InlineDetail({ color, onClose, system, chosenForColor, onChoose }) {
  const c = conversionsFor(color.rgb);
  const [compare, setCompare] = useState(null); // selected system only: { codeLabel, match }
  useEffect(() => { setCompare(null); }, [color, system]);
  const matches = useMemo(() => {
    const lab = srgbToLab(color.rgb);
    return SYSTEM_ORDER
      .filter((k) => LIBS[k] && LIBS[k].length)
      .map((k) => ({ key: k, meta: SYSTEM_META[k], rows: nearest(lab, k, SYSTEM_META[k].n || 5) }))
      .filter((s) => s.rows.length);
  }, [color]);
  const cc = chosenForColor || {};
  const selSection = system !== "hex" ? matches.find((s) => s.key === system) : null;
  const effChosen = selSection ? (cc[system] || selSection.rows[0]) : null;
  const pickCompare = (codeLabel, match) => setCompare((p) => (p && p.match.hex === match.hex && p.match.code === match.code ? null : { codeLabel, match }));
  const compareInUse = !!compare && !!effChosen && effChosen.hex === compare.match.hex && effChosen.code === compare.match.code;

  const right = compare ? compare.match : effChosen;
  const rightLabel = compare ? compare.codeLabel : (effChosen ? (selSection.meta.prefix + effChosen.code).trim() : "");
  const rightName = compare ? compare.match.name : (effChosen ? effChosen.name : null);
  const rightStatus = compare ? (compareInUse ? "your pick" : "preview") : "your pick";
  const lt = readableText(color.rgb);
  const rt = right ? readableText(hexToRgb(right.hex)) : null;

  return (
    <section aria-label={"Detail for " + c.hex} className="rounded-2xl border border-neutral-200 overflow-hidden" style={{ backgroundColor: "rgba(245,245,245,0.72)", backdropFilter: "blur(14px)", WebkitBackdropFilter: "blur(14px)", boxShadow: "0 6px 20px rgba(0,0,0,0.08)" }}>
      <div className="overflow-y-auto overscroll-contain" style={{ maxHeight: "72vh" }}>
        <div className="sticky top-0 border-b border-neutral-200" style={{ zIndex: 5, backgroundColor: "rgba(244,244,243,0.97)", backdropFilter: "blur(8px)", WebkitBackdropFilter: "blur(8px)" }}>
          <div className="flex items-center justify-between px-3 py-1.5">
            <span className="font-mono text-[10px] uppercase tracking-wider text-neutral-500 truncate">{system === "hex" ? "Detail" : selSection.meta.sel + " \u00B7 pick your match"}</span>
            <button type="button" onClick={onClose} aria-label="Close details" className="shrink-0 rounded p-0.5 text-neutral-500 hover:text-neutral-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900"><X className="h-4 w-4" strokeWidth={2} /></button>
          </div>
          <div className="flex" style={{ height: "88px" }}>
            <div className={(right ? "w-36 shrink-0" : "flex-1") + " flex items-end p-2 transition-colors duration-200"} style={{ backgroundColor: c.hex }}>
              <span className="font-mono text-[10px] leading-tight whitespace-nowrap px-1.5 py-0.5 rounded" style={{ color: lt.color, backgroundColor: lt.pill }}><span className="opacity-60">extracted</span> {c.hex}</span>
            </div>
            {right && (
              <div className="flex-1 min-w-0 flex items-end p-2 transition-colors duration-200" style={{ backgroundColor: right.hex, borderLeft: "1px solid rgba(0,0,0,0.12)" }}>
                <span className="font-mono text-[10px] leading-tight px-1.5 py-0.5 rounded break-words line-clamp-2 max-w-full" style={{ color: rt.color, backgroundColor: rt.pill }}><span className="opacity-60">{rightStatus}</span> {rightLabel}{rightName ? " " + rightName : ""}</span>
              </div>
            )}
          </div>
          {compare && (
            <div className="flex items-center justify-between gap-2 px-3 py-2 border-t border-neutral-200">
              <span className="font-mono text-[10px] text-neutral-500 truncate">{compareInUse ? "Current " + selSection.meta.sel + " pick" : "Set as your " + selSection.meta.sel + " pick?"}</span>
              <button type="button" onClick={() => onChoose(system, compare.match)} disabled={compareInUse}
                className={"shrink-0 inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-mono text-[10px] uppercase tracking-wider focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900 " + (compareInUse ? "bg-neutral-200 text-neutral-500 cursor-default" : "bg-neutral-900 text-neutral-50 hover:bg-neutral-800")}>
                <Check className="h-3 w-3" strokeWidth={3} />{compareInUse ? "In use" : "Use this"}
              </button>
            </div>
          )}
        </div>

        <div className="px-4 pt-1">
          <div className="py-1 font-mono text-[11px] uppercase tracking-wider text-neutral-500">Conversions</div>
          <ConversionRow label="HEX" value={c.hex} />
          <ConversionRow label="RGB" value={c.rgb.join(", ")} />
          <ConversionRow label="sRGB" value={c.srgb.map((v) => v.toFixed(3)).join(", ")} />
          <ConversionRow label="CMYK" value={c.cmyk.join(", ")} note="approx (no ICC profile)" />
          <ConversionRow label="Lab D65" value={c.lab.map((v) => v.toFixed(2)).join(", ")} />
          <ConversionRow label="Adobe RGB" value={c.adobe.join(", ")} />
        </div>

        <div className="px-3 pb-3 pt-2">
          <div className="flex items-center justify-between py-1 px-1">
            <span className="font-mono text-[11px] uppercase tracking-wider text-neutral-500">Nearest matches</span>
            <span className="font-mono text-[10px] uppercase tracking-wider text-neutral-400">approximate · unofficial</span>
          </div>
          <p className="font-mono text-[10px] text-neutral-400 px-1 pb-1">{system === "hex" ? "Pick a color system above to choose & swap matches." : "Tap a " + selSection.meta.sel + " match below, then \u201cUse this\u201d to set your pick."}</p>
          {matches.map((s) => {
            const interactive = system !== "hex" && s.key === system;
            return (
              <div key={s.key} className="py-1.5 border-t border-neutral-200">
                <div className="flex items-center gap-2 mb-1 px-1">
                  <span className="font-mono text-[11px] text-neutral-500">{s.meta.label}</span>
                  {interactive && <span className="font-mono text-[9px] uppercase tracking-wider text-neutral-900 bg-neutral-200 rounded px-1 py-0.5">selected</span>}
                </div>
                {s.rows.map((r, i) => {
                  const codeLabel = s.meta.prefix + r.code;
                  const selected = interactive && !!compare && compare.match.hex === r.hex && compare.match.code === r.code;
                  const inUse = interactive && !!effChosen && effChosen.hex === r.hex && effChosen.code === r.code;
                  return <MatchRow key={i} code={codeLabel} name={r.name} hex={r.hex} pct={r.pct} selected={selected} inUse={inUse} interactive={interactive} onSelect={interactive ? () => pickCompare(codeLabel, r) : undefined} />;
                })}
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

function Collapsible({ open, children }) {
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(open);
  const cached = useRef(children);
  if (open) cached.current = children;
  useEffect(() => {
    if (open) {
      setMounted(true);
      const id = requestAnimationFrame(() => requestAnimationFrame(() => setShown(true)));
      return () => cancelAnimationFrame(id);
    }
    setShown(false);
    const t = setTimeout(() => setMounted(false), 360);
    return () => clearTimeout(t);
  }, [open]);
  if (!mounted) return null;
  return (
    <div className="lg-collapse" data-open={shown ? "true" : "false"}>
      <div className="lg-inner">{open ? children : cached.current}</div>
    </div>
  );
}

function PaletteSection({ palette, extracting, expandedIndex, onToggle, system, onSystemChange, chosen, onChoose }) {
  const tiles = useMemo(() => {
    if (system === "hex") return palette.map((c) => ({ bg: c.hex, label: c.hex }));
    return palette.map((c, i) => {
      const m = (chosen[i] && chosen[i][system]) || nearest(srgbToLab(c.rgb), system, 1)[0];
      return m ? { bg: m.hex, label: m.code + " · " + m.pct.toFixed(1) + "%" } : { bg: c.hex, label: "—" };
    });
  }, [palette, system, chosen]);

  if (!palette.length && !extracting) return null;
  const rows = [];
  for (let i = 0; i < palette.length; i += 2) rows.push([i, i + 1].filter((n) => n < palette.length));
  return (
    <section aria-label="Extracted palette" className="space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="font-mono text-[11px] uppercase tracking-wider text-neutral-500">Palette · {palette.length}</h3>
        {extracting && (
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider text-neutral-500">
            <span className="h-2.5 w-2.5 rounded-full border-2 border-neutral-500 border-t-transparent motion-safe:animate-spin" />updating
          </span>
        )}
      </div>
      {palette.length ? (
        <>
          <SystemSelect value={system} onChange={onSystemChange} options={DISPLAY_OPTIONS} />
          <p className="font-mono text-[11px] text-neutral-400">Swatches show the selected system · tap a color for full detail</p>
          <div className="space-y-2">
            {rows.map((row, r) => (
              <React.Fragment key={r}>
                <div className="grid grid-cols-2 gap-2">
                  {row.map((i) => (
                    <SwatchTile key={i} bg={tiles[i].bg} label={tiles[i].label} expanded={i === expandedIndex} onSelect={() => onToggle(i)} />
                  ))}
                </div>
                <Collapsible open={row.includes(expandedIndex)}>
                  {row.includes(expandedIndex) ? (
                    <InlineDetail color={palette[expandedIndex]} onClose={() => onToggle(expandedIndex)} system={system} chosenForColor={chosen[expandedIndex] || {}} onChoose={(sysKey, match) => onChoose(expandedIndex, sysKey, match)} />
                  ) : null}
                </Collapsible>
              </React.Fragment>
            ))}
          </div>
        </>
      ) : (
        <div className="rounded-xl border border-neutral-300 bg-neutral-100 py-10 text-center font-mono text-xs uppercase tracking-wider text-neutral-500">extracting palette…</div>
      )}
    </section>
  );
}

/* ─ export helpers (F7) ─ */
const IN_FRAME = (() => { try { return window.self !== window.top; } catch (e) { return true; } })();

function tsStamp() {
  const d = new Date(), p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + "_" + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

function triggerDownload(blob, filename) {
  try {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 150);
    return true;
  } catch (e) {
    return false;
  }
}

function effectiveMatch(chosen, index, sysKey, lab) {
  const o = chosen && chosen[index] && chosen[index][sysKey];
  if (o) return o;
  return LIBS[sysKey] && LIBS[sysKey].length ? nearest(lab, sysKey, 1)[0] : null;
}

function exportCSVText(rows, chosen) {
  const headers = ["HEX", "RGB", "sRGB", "CMYK", "Lab D65", "Adobe RGB", "PMS", "PMS %", "TCX", "TCX Name", "TCX %", "HKS", "HKS %", "Trumatch", "Trumatch %"];
  const esc = (s) => { s = s == null ? "" : String(s); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const out = [headers.map(esc).join(",")];
  for (const { color, index } of rows) {
    const conv = conversionsFor(color.rgb);
    const e = (k) => effectiveMatch(chosen, index, k, conv.lab);
    const pms = e("pms"), tcx = e("tcx"), hks = e("hks"), tru = e("trumatch");
    const cells = [
      conv.hex,
      conv.rgb.join(", "),
      conv.srgb.map((v) => v.toFixed(3)).join(", "),
      conv.cmyk.join(", "),
      conv.lab.map((v) => v.toFixed(2)).join(", "),
      conv.adobe.join(", "),
      pms ? (SYSTEM_META.pms.prefix + pms.code).trim() : "", pms ? pms.pct.toFixed(1) : "",
      tcx ? tcx.code : "", tcx ? (tcx.name || "") : "", tcx ? tcx.pct.toFixed(1) : "",
      hks ? (SYSTEM_META.hks.prefix + hks.code).trim() : "", hks ? hks.pct.toFixed(1) : "",
      tru ? (SYSTEM_META.trumatch.prefix + tru.code).trim() : "", tru ? tru.pct.toFixed(1) : "",
    ];
    out.push(cells.map(esc).join(","));
  }
  return out.join("\n");
}

function drawPNG(rows, chosen, system, cb) {
  const W = 900, pad = 32, headerH = 88, rowH = 116, scale = 2;
  const H = headerH + rows.length * rowH + pad;
  const canvas = document.createElement("canvas");
  canvas.width = W * scale; canvas.height = H * scale;
  const ctx = canvas.getContext("2d");
  ctx.scale(scale, scale);
  ctx.fillStyle = "#e5e5e5"; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = "#171717";
  ctx.font = "700 28px ui-sans-serif, system-ui, -apple-system, sans-serif";
  ctx.fillText("MEGA\u00B7SPEC", pad, 48);
  ctx.fillStyle = "#737373";
  ctx.font = "13px ui-monospace, SFMono-Regular, Menlo, monospace";
  const sysLabel = system === "hex" ? "HEX" : (SYSTEM_META[system] ? SYSTEM_META[system].label : "HEX");
  ctx.fillText("COLOR EXTRACTOR \u00B7 " + sysLabel + " \u00B7 " + new Date().toLocaleString(), pad, 70);
  rows.forEach(({ color, index }, i) => {
    const y = headerH + i * rowH;
    const conv = conversionsFor(color.rgb);
    ctx.fillStyle = conv.hex;
    ctx.fillRect(pad, y, W - pad * 2, rowH - 16);
    const t = readableText(conv.rgb);
    ctx.fillStyle = t.color;
    let headline, secondary;
    if (system === "hex") {
      headline = conv.hex;
      const pms = effectiveMatch(chosen, index, "pms", conv.lab);
      const tcx = effectiveMatch(chosen, index, "tcx", conv.lab);
      const parts = [];
      if (pms) parts.push("PMS " + pms.code + " (" + pms.pct.toFixed(1) + "%)");
      if (tcx) parts.push("TCX " + tcx.code + (tcx.name ? " " + tcx.name : "") + " (" + tcx.pct.toFixed(1) + "%)");
      secondary = parts.join("     ");
    } else {
      const m = effectiveMatch(chosen, index, system, conv.lab);
      headline = m ? (SYSTEM_META[system].prefix + m.code + (m.name ? " " + m.name : "")).trim() : conv.hex;
      secondary = m ? conv.hex + "     \u00B7     " + m.pct.toFixed(1) + "% match" : conv.hex;
    }
    ctx.font = "700 26px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillText(headline, pad + 20, y + 40);
    if (secondary) { ctx.font = "14px ui-monospace, SFMono-Regular, Menlo, monospace"; ctx.fillText(secondary, pad + 20, y + 68); }
  });
  const dataUrl = (() => { try { return canvas.toDataURL("image/png"); } catch (e) { return null; } })();
  if (canvas.toBlob) canvas.toBlob((b) => cb(b, dataUrl), "image/png");
  else cb(null, dataUrl);
}

function ExportPreview({ out, onClose }) {
  const copy = useContext(CopyCtx);
  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-3 bg-black/40" onClick={onClose}>
      <div className="w-full max-w-md max-h-[85vh] flex flex-col rounded-2xl border border-neutral-300 bg-neutral-100 shadow-xl overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-4 py-3 border-b border-neutral-200">
          <span className="font-mono text-[11px] uppercase tracking-wider text-neutral-600 truncate">{out.filename}</span>
          <button type="button" onClick={onClose} aria-label="Close" className="shrink-0 rounded p-0.5 text-neutral-500 hover:text-neutral-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900"><X className="h-4 w-4" strokeWidth={2} /></button>
        </div>
        <p className="px-4 py-2 font-mono text-[10px] leading-relaxed text-neutral-500">Downloads are blocked inside the chat preview, so here is the file. {out.kind === "text" ? "Copy it below." : "Long-press the image to save it."} In the deployed app it downloads normally.</p>
        <div className="flex-1 overflow-auto px-4 pb-2 min-h-0">
          {out.kind === "text"
            ? <textarea readOnly value={out.text} onFocus={(e) => e.target.select()} className="w-full h-64 font-mono text-[10px] leading-snug text-neutral-800 bg-neutral-200 rounded-lg p-2 resize-none" />
            : <img src={out.url} alt="Palette swatch sheet" className="w-full rounded-lg border border-neutral-300" />}
        </div>
        <div className="flex gap-2 px-4 py-3 border-t border-neutral-200">
          {out.kind === "text" && (
            <button type="button" onClick={() => copy(out.text)} className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg border border-neutral-800 bg-neutral-900 text-neutral-50 px-2 py-2 font-mono text-xs uppercase tracking-wide hover:bg-neutral-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900"><Copy className="h-3.5 w-3.5" strokeWidth={2} />Copy all</button>
          )}
          <button type="button" onClick={onClose} className="rounded-lg border border-neutral-300 bg-neutral-100 px-4 py-2 font-mono text-xs uppercase tracking-wide text-neutral-600 hover:bg-neutral-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900">Close</button>
        </div>
      </div>
    </div>
  );
}

function ExportBar({ palette, selected, system, chosen, onToggle, onAll, onNone }) {
  const [out, setOut] = useState(null);
  const rows = palette.map((color, index) => ({ color, index })).filter((r) => selected.has(r.index));
  const n = rows.length;
  const stamp = () => "MEGA-SPEC_palette_" + tsStamp();
  const deliverText = (text, mime, filename) => {
    if (IN_FRAME) { setOut({ kind: "text", filename, text }); return; }
    triggerDownload(new Blob([text], { type: mime }), filename);
  };
  const doCSV = () => deliverText(exportCSVText(rows, chosen), "text/csv;charset=utf-8", stamp() + ".csv");
  const doPNG = () => drawPNG(rows, chosen, system, (blob, dataUrl) => {
    if (!IN_FRAME && blob) { triggerDownload(blob, stamp() + ".png"); return; }
    if (dataUrl) setOut({ kind: "image", filename: stamp() + ".png", url: dataUrl });
  });
  const actions = [["CSV", doCSV], ["PNG", doPNG]];

  return (
    <section aria-label="Export palette" className="space-y-2 rounded-2xl border border-neutral-300 bg-neutral-100 p-3">
      <div className="flex items-center justify-between">
        <span className="inline-flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider text-neutral-500"><Download className="h-3.5 w-3.5" strokeWidth={2} />Export · {n} of {palette.length}</span>
        <span className="flex items-center gap-1">
          <button type="button" onClick={onAll} className="font-mono text-[10px] uppercase tracking-wider text-neutral-500 hover:text-neutral-800 px-1.5 py-0.5 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900">All</button>
          <button type="button" onClick={onNone} className="font-mono text-[10px] uppercase tracking-wider text-neutral-500 hover:text-neutral-800 px-1.5 py-0.5 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900">None</button>
        </span>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {palette.map((c, i) => {
          const on = selected.has(i);
          const t = readableText(c.rgb);
          return (
            <button key={i} type="button" onClick={() => onToggle(i)} aria-pressed={on} aria-label={(on ? "Exclude " : "Include ") + c.hex + " from export"}
              className={"relative h-9 w-9 rounded-md border transition " + (on ? "border-neutral-500" : "border-neutral-300 opacity-40 hover:opacity-70") + " focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900"}
              style={{ backgroundColor: c.hex }}>
              {on && <Check className="absolute inset-0 m-auto h-4 w-4" style={{ color: t.color }} strokeWidth={3} />}
            </button>
          );
        })}
      </div>

      <div className="flex gap-2">
        {actions.map(([label, fn]) => (
          <button key={label} type="button" onClick={fn} disabled={n === 0}
            className={"flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg border px-2 py-2 font-mono text-xs uppercase tracking-wide transition " + (n === 0 ? "border-neutral-300 bg-neutral-100 text-neutral-400 opacity-60 cursor-not-allowed" : "border-neutral-800 bg-neutral-900 text-neutral-50 hover:bg-neutral-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900")}>
            <Download className="h-3.5 w-3.5" strokeWidth={2} />{label}
          </button>
        ))}
      </div>
      <p className="font-mono text-[10px] text-neutral-400">CSV = table, your chosen match per system · PNG = swatch sheet, headlines the selected system ({system === "hex" ? "HEX" : (SYSTEM_META[system] ? SYSTEM_META[system].sel : "HEX")})</p>
      {out && <ExportPreview out={out} onClose={() => setOut(null)} />}
    </section>
  );
}

/* ───────────────────────────────── App ───────────────────────────────── */

function Toast({ toast }) {
  return (
    <div aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-6 z-50 flex justify-center px-4">
      <div className={"transition-all duration-200 ease-out " + (toast.show ? "opacity-100 translate-y-0" : "opacity-0 translate-y-2")}>
        <div className={"flex items-center gap-2 rounded-full px-4 py-2 font-mono text-[12px] shadow-lg " + (toast.kind === "err" ? "bg-red-700 text-red-50" : "bg-neutral-900 text-neutral-50")}>
          {toast.kind === "err" ? <AlertTriangle className="h-3.5 w-3.5 shrink-0" strokeWidth={2} /> : <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={2.5} />}
          <span className="truncate max-w-xs">{toast.msg}</span>
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const fileInputRef = useRef(null);
  const [activeImage, setActiveImage] = useState(null);
  const [status, setStatus] = useState("idle"); // idle | decoding
  const [error, setError] = useState(null);
  const [colorCount, setColorCount] = useState(6);
  const [ignoreWhite, setIgnoreWhite] = useState(false);
  const [ignoreBlack, setIgnoreBlack] = useState(false);
  const [palette, setPalette] = useState([]);
  const [extracting, setExtracting] = useState(false);
  const [expandedIndex, setExpandedIndex] = useState(null);
  const [displaySystem, setDisplaySystem] = useState("hex");
  const [toast, setToast] = useState({ msg: "", kind: "ok", show: false });
  const toastTimer = useRef(null);
  const copy = async (text) => {
    const ok = await copyText(text);
    setToast({ msg: ok ? "Copied  " + text : "Couldn't copy — select and copy manually", kind: ok ? "ok" : "err", show: true });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast((t) => ({ ...t, show: false })), ok ? 1300 : 3000);
  };
  const [selected, setSelected] = useState(new Set());
  useEffect(() => { setSelected(new Set(palette.map((_, i) => i))); }, [palette]);
  const toggleSelected = (i) => setSelected((prev) => { const s = new Set(prev); s.has(i) ? s.delete(i) : s.add(i); return s; });
  const [chosen, setChosen] = useState({});
  useEffect(() => { setChosen({}); }, [palette]);
  const chooseMatch = (index, sysKey, match) => setChosen((prev) => ({ ...prev, [index]: { ...(prev[index] || {}), [sysKey]: match } }));

  useEffect(() => {
    if (!activeImage) { setPalette([]); return; }
    setExtracting(true);
    const id = setTimeout(() => {
      setPalette(extractPalette(activeImage.imageData, colorCount, { ignoreWhite, ignoreBlack }));
      setExpandedIndex(null);
      setExtracting(false);
    }, 160);
    return () => clearTimeout(id);
  }, [activeImage, colorCount, ignoreWhite, ignoreBlack]);

  const [cameraOpen, setCameraOpen] = useState(false);
  const triggerUpload = () => fileInputRef.current && fileInputRef.current.click();
  const openCamera = () => setCameraOpen(true);

  async function handleFile(file) {
    if (!file) return;
    setError(null);
    const cls = classify(file);
    if (cls === "unsupported") return setError(ERRORS.unsupported);
    setStatus("decoding");
    try {
      const res = await decodeToWorking(file);
      setActiveImage({ previewUrl: res.previewUrl, name: file.name, imageData: res.imageData, width: res.width, height: res.height });
    } catch (e) {
      setError(ERRORS[e.code] || ERRORS.decodeFail);
    } finally {
      setStatus("idle");
    }
  }

  const decoding = status === "decoding";

  return (
    <CopyCtx.Provider value={copy}>
    <div className="min-h-screen w-full bg-neutral-300 text-neutral-900 antialiased">
      <style>{`.lg-collapse{display:grid;grid-template-rows:0fr;transition:grid-template-rows .34s cubic-bezier(.22,.61,.36,1)}.lg-collapse[data-open="true"]{grid-template-rows:1fr}.lg-collapse>.lg-inner{overflow:hidden;min-height:0;opacity:0;transform:translateY(-6px) scale(.985);transition:opacity .26s ease,transform .34s cubic-bezier(.22,.61,.36,1)}.lg-collapse[data-open="true"]>.lg-inner{opacity:1;transform:none}@media(prefers-reduced-motion:reduce){.lg-collapse,.lg-collapse>.lg-inner{transition:none;transform:none;opacity:1}}`}</style>
      <Header />
      <input ref={fileInputRef} type="file" accept="image/*,.heic,.heif,.avif,.svg,.pdf,.tif,.tiff" className="hidden" onChange={(e) => { handleFile(e.target.files && e.target.files[0]); e.target.value = ""; }} />

      <main className="mx-auto max-w-md px-4 pb-10 space-y-4">
        {error && <div className="mt-4"><ErrorBanner message={error.text} onDismiss={() => setError(null)} /></div>}

        <div className="mt-4 rounded-2xl border border-neutral-300 bg-neutral-200 p-4 shadow-sm">
          {activeImage ? <ImagePreview image={activeImage} busy={decoding} /> : <EmptyState onUpload={triggerUpload} onOpenCamera={openCamera} busy={decoding} />}
        </div>

        {activeImage && (
          <>
            <InputControls compact onUpload={triggerUpload} onOpenCamera={openCamera} busy={decoding || extracting} />
            <ColorCountControl value={colorCount} onChange={setColorCount} disabled={decoding} />
            <div className="flex items-center gap-2">
              <span className="font-mono text-[11px] uppercase tracking-wider text-neutral-500">Ignore</span>
              <ToggleChip active={ignoreWhite} onToggle={() => setIgnoreWhite((v) => !v)} label="White" disabled={decoding} />
              <ToggleChip active={ignoreBlack} onToggle={() => setIgnoreBlack((v) => !v)} label="Black" disabled={decoding} />
            </div>
            <PaletteSection palette={palette} extracting={extracting} expandedIndex={expandedIndex} onToggle={(i) => setExpandedIndex((p) => (p === i ? null : i))} system={displaySystem} onSystemChange={setDisplaySystem} chosen={chosen} onChoose={chooseMatch} />
            <ExportBar palette={palette} selected={selected} system={displaySystem} chosen={chosen} onToggle={toggleSelected} onAll={() => setSelected(new Set(palette.map((_, i) => i)))} onNone={() => setSelected(new Set())} />
          </>
        )}

        <p className="pt-4 text-center font-mono text-[11px] leading-relaxed text-neutral-500">feature 7 · export live · csv · png</p>
      </main>
      {cameraOpen && <CameraCapture onCapture={handleFile} onError={(k) => setError(ERRORS[k])} onClose={() => setCameraOpen(false)} />}
      <Toast toast={toast} />
    </div>
    </CopyCtx.Provider>
  );
}
