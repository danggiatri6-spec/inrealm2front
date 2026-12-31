#!/usr/bin/env node
/**
 * generate_basic_scenes.mjs
 * ---------------------------------------------------------------------------
 * Zero-dependency generator for the 8 lightweight public "Basic Scene" packs
 * in the inrealm-scene-pack v1 format.
 *
 * Usage:
 *   node generate_basic_scenes.mjs
 *
 * Output:
 *   dist/basic-scenes/basic_*.zip   (8 archives, manifest + optional water + thumbnail)
 *
 * Each archive is deterministic: running the script again produces byte-identical
 * ZIP files. The script bundles a tiny software rasterizer, a baseline JPEG
 * encoder (4:2:0) and a ZIP writer so no npm packages are required.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const OUTPUT_DIR = path.join(__dirname, 'dist', 'basic-scenes');

const THUMB_WIDTH = 512;
const THUMB_HEIGHT = 320;
const SUPERSAMPLE = 2;

// ===========================================================================
// 1. Small math / color helpers
// ===========================================================================

const clamp = (v, lo = 0, hi = 1) => (v < lo ? lo : v > hi ? hi : v);
const lerp = (a, b, t) => a + (b - a) * t;
const mix = (a, b, t) => {
  const k = clamp(t);
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
};
const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};
const scaleColor = (c, k) => [c[0] * k, c[1] * k, c[2] * k];

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash1(i, seed) {
  let h = Math.imul(i | 0, 374761393) ^ Math.imul(seed | 0, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}

function hash2(ix, iy, seed) {
  let h = Math.imul(ix | 0, 374761393) ^ Math.imul(iy | 0, 668265263) ^ Math.imul(seed | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}

function vnoise1(x, seed) {
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3 - 2 * f);
  return lerp(hash1(i, seed), hash1(i + 1, seed), u);
}

function fbm1(x, seed, octaves = 3) {
  let amp = 0.5;
  let sum = 0;
  let norm = 0;
  let xx = x;
  for (let o = 0; o < octaves; o++) {
    sum += amp * vnoise1(xx, seed + o * 101);
    norm += amp;
    xx *= 2.03;
    amp *= 0.5;
  }
  return sum / norm;
}

function vnoise2(x, y, seed) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy, seed);
  const b = hash2(ix + 1, iy, seed);
  const c = hash2(ix, iy + 1, seed);
  const d = hash2(ix + 1, iy + 1, seed);
  return lerp(lerp(a, b, ux), lerp(c, d, ux), uy);
}

function fbm2(x, y, seed, octaves = 4) {
  let amp = 0.5;
  let sum = 0;
  let norm = 0;
  let xx = x;
  let yy = y;
  for (let o = 0; o < octaves; o++) {
    sum += amp * vnoise2(xx, yy, seed + o * 131);
    norm += amp;
    xx *= 2.02;
    yy *= 2.02;
    amp *= 0.5;
  }
  return sum / norm;
}

function sampleStops(stops, t) {
  if (t <= stops[0][0]) return stops[0][1];
  const last = stops[stops.length - 1];
  if (t >= last[0]) return last[1];
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (t >= a[0] && t <= b[0]) {
      const k = (t - a[0]) / Math.max(1e-9, b[0] - a[0]);
      return mix(a[1], b[1], k);
    }
  }
  return last[1];
}

function paletteAt(p, t) {
  const k = clamp(t);
  if (k < 0.5) return mix(p[0], p[1], k * 2);
  return mix(p[1], p[2], (k - 0.5) * 2);
}

// ===========================================================================
// 2. Tiny software rasterizer (logical coordinate space 512 x 320, 2x SSAA)
// ===========================================================================

class Raster {
  constructor(width, height, scale, seed) {
    this.w = width;
    this.h = height;
    this.s = scale;
    this.W = width * scale;
    this.H = height * scale;
    this.buf = new Float32Array(this.W * this.H * 3);
    this.rng = mulberry32(seed);
  }

  _blend(ix, iy, c, a) {
    if (a <= 0 || ix < 0 || iy < 0 || ix >= this.W || iy >= this.H) return;
    if (a > 1) a = 1;
    const i = (iy * this.W + ix) * 3;
    const b = this.buf;
    b[i] += (c[0] - b[i]) * a;
    b[i + 1] += (c[1] - b[i + 1]) * a;
    b[i + 2] += (c[2] - b[i + 2]) * a;
  }

  fillVertical(stops) {
    const b = this.buf;
    for (let iy = 0; iy < this.H; iy++) {
      const c = sampleStops(stops, (iy + 0.5) / this.H);
      for (let ix = 0; ix < this.W; ix++) {
        const i = (iy * this.W + ix) * 3;
        b[i] = c[0];
        b[i + 1] = c[1];
        b[i + 2] = c[2];
      }
    }
  }

  gradientRect(x0, y0, x1, y1, stops, alpha = 1) {
    const S = this.s;
    const ix0 = Math.max(0, Math.floor(x0 * S));
    const ix1 = Math.min(this.W - 1, Math.ceil(x1 * S));
    const iy0 = Math.max(0, Math.floor(y0 * S));
    const iy1 = Math.min(this.H - 1, Math.ceil(y1 * S));
    for (let iy = iy0; iy <= iy1; iy++) {
      const ly = (iy + 0.5) / S;
      const c = sampleStops(stops, clamp((ly - y0) / (y1 - y0)));
      for (let ix = ix0; ix <= ix1; ix++) {
        this._blend(ix, iy, c, alpha);
      }
    }
  }

  rect(x0, y0, x1, y1, c, a = 1) {
    const S = this.s;
    const ix0 = Math.max(0, Math.floor(x0 * S));
    const ix1 = Math.min(this.W - 1, Math.ceil(x1 * S));
    const iy0 = Math.max(0, Math.floor(y0 * S));
    const iy1 = Math.min(this.H - 1, Math.ceil(y1 * S));
    for (let iy = iy0; iy <= iy1; iy++) {
      for (let ix = ix0; ix <= ix1; ix++) this._blend(ix, iy, c, a);
    }
  }

  ellipse(cx, cy, rx, ry, c, a = 1, soft = 0) {
    const S = this.s;
    if (rx <= 0 || ry <= 0) return;
    const ix0 = Math.max(0, Math.floor((cx - rx) * S));
    const ix1 = Math.min(this.W - 1, Math.ceil((cx + rx) * S));
    const iy0 = Math.max(0, Math.floor((cy - ry) * S));
    const iy1 = Math.min(this.H - 1, Math.ceil((cy + ry) * S));
    for (let iy = iy0; iy <= iy1; iy++) {
      const ly = (iy + 0.5) / S;
      const dy = (ly - cy) / ry;
      for (let ix = ix0; ix <= ix1; ix++) {
        const lx = (ix + 0.5) / S;
        const dx = (lx - cx) / rx;
        const d = Math.sqrt(dx * dx + dy * dy);
        let wgt;
        if (soft > 0) wgt = smoothstep(1, 1 - soft, d);
        else wgt = d <= 1 ? 1 : 0;
        if (wgt > 0) this._blend(ix, iy, c, a * wgt);
      }
    }
  }

  polygon(points, fill, alpha = 1) {
    if (points.length < 3) return;
    const S = this.s;
    const pts = points.map(([x, y]) => [x * S, y * S]);
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of pts) {
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
    }
    const iy0 = Math.max(0, Math.floor(minY));
    const iy1 = Math.min(this.H - 1, Math.ceil(maxY));
    const isFn = typeof fill === 'function';
    for (let iy = iy0; iy <= iy1; iy++) {
      const sy = iy + 0.5;
      const xs = [];
      for (let i = 0; i < pts.length; i++) {
        const p1 = pts[i];
        const p2 = pts[(i + 1) % pts.length];
        if ((p1[1] <= sy && p2[1] > sy) || (p2[1] <= sy && p1[1] > sy)) {
          const t = (sy - p1[1]) / (p2[1] - p1[1]);
          xs.push(p1[0] + t * (p2[0] - p1[0]));
        }
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const ix0 = Math.max(0, Math.ceil(xs[k] - 0.5));
        const ix1 = Math.min(this.W - 1, Math.floor(xs[k + 1] - 0.5));
        for (let ix = ix0; ix <= ix1; ix++) {
          const lx = (ix + 0.5) / S;
          const ly = (iy + 0.5) / S;
          const c = isFn ? fill(lx, ly) : fill;
          this._blend(ix, iy, c, alpha);
        }
      }
    }
  }

  line(x0, y0, x1, y1, width, c, a = 1) {
    const S = this.s;
    const pad = width / 2 + 0.75;
    const ix0 = Math.max(0, Math.floor((Math.min(x0, x1) - pad) * S));
    const ix1 = Math.min(this.W - 1, Math.ceil((Math.max(x0, x1) + pad) * S));
    const iy0 = Math.max(0, Math.floor((Math.min(y0, y1) - pad) * S));
    const iy1 = Math.min(this.H - 1, Math.ceil((Math.max(y0, y1) + pad) * S));
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len2 = dx * dx + dy * dy;
    const half = width / 2;
    for (let iy = iy0; iy <= iy1; iy++) {
      const ly = (iy + 0.5) / S;
      for (let ix = ix0; ix <= ix1; ix++) {
        const lx = (ix + 0.5) / S;
        let t = len2 > 0 ? ((lx - x0) * dx + (ly - y0) * dy) / len2 : 0;
        t = clamp(t);
        const px = x0 + dx * t;
        const py = y0 + dy * t;
        const dist = Math.hypot(lx - px, ly - py);
        const cov = clamp((half + 0.45 - dist) * S);
        if (cov > 0) this._blend(ix, iy, c, a * cov);
      }
    }
  }

  /**
   * Fill every pixel at or below topFn(x). colorFn receives:
   * (lx, ly, topY, depth, slope), where slope = d(top)/dx.
   */
  fillBelow(topFn, colorFn, opts = {}) {
    const { x0 = 0, x1 = this.w, y0 = 0, y1 = this.h, alpha = 1 } = opts;
    const S = this.s;
    const ix0 = Math.max(0, Math.floor(x0 * S));
    const ix1 = Math.min(this.W, Math.ceil(x1 * S));
    const iy0 = Math.max(0, Math.floor(y0 * S));
    const iy1 = Math.min(this.H, Math.ceil(y1 * S));
    const n = ix1 - ix0;
    if (n <= 0) return;
    const tops = new Float32Array(n);
    const slopes = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const lx = (ix0 + i + 0.5) / S;
      tops[i] = topFn(lx);
      slopes[i] = topFn(lx + 0.75) - topFn(lx - 0.75);
    }
    for (let iy = iy0; iy < iy1; iy++) {
      const ly = (iy + 0.5) / S;
      for (let i = 0; i < n; i++) {
        const top = tops[i];
        if (ly >= top) {
          const lx = (ix0 + i + 0.5) / S;
          const c = colorFn(lx, ly, top, ly - top, slopes[i]);
          this._blend(ix0 + i, iy, c, alpha);
        }
      }
    }
  }

  radialGlow(cx, cy, radius, c, strength, power = 2) {
    const S = this.s;
    const ix0 = Math.max(0, Math.floor((cx - radius) * S));
    const ix1 = Math.min(this.W - 1, Math.ceil((cx + radius) * S));
    const iy0 = Math.max(0, Math.floor((cy - radius) * S));
    const iy1 = Math.min(this.H - 1, Math.ceil((cy + radius) * S));
    for (let iy = iy0; iy <= iy1; iy++) {
      const ly = (iy + 0.5) / S;
      for (let ix = ix0; ix <= ix1; ix++) {
        const lx = (ix + 0.5) / S;
        const d = Math.hypot(lx - cx, ly - cy) / radius;
        if (d < 1) this._blend(ix, iy, c, strength * Math.pow(1 - d, power));
      }
    }
  }

  vignette(strength = 0.16) {
    const b = this.buf;
    for (let iy = 0; iy < this.H; iy++) {
      const ny = (iy + 0.5) / this.H - 0.5;
      for (let ix = 0; ix < this.W; ix++) {
        const nx = (ix + 0.5) / this.W - 0.5;
        const d = Math.sqrt(nx * nx * 1.15 + ny * ny * 1.35) / 0.72;
        const k = 1 - strength * smoothstep(0.42, 1.05, d);
        const i = (iy * this.W + ix) * 3;
        b[i] *= k;
        b[i + 1] *= k;
        b[i + 2] *= k;
      }
    }
  }

  grain(amount = 2.2) {
    const b = this.buf;
    for (let i = 0; i < b.length; i += 3) {
      const n = (this.rng() - 0.5) * 2 * amount;
      b[i] += n;
      b[i + 1] += n;
      b[i + 2] += n;
    }
  }

  toRGBBuffer() {
    const outW = this.w;
    const outH = this.h;
    const S = this.s;
    const rgb = Buffer.alloc(outW * outH * 3);
    const inv = 1 / (S * S);
    for (let y = 0; y < outH; y++) {
      for (let x = 0; x < outW; x++) {
        let r = 0;
        let g = 0;
        let b = 0;
        for (let sy = 0; sy < S; sy++) {
          for (let sx = 0; sx < S; sx++) {
            const i = ((y * S + sy) * this.W + (x * S + sx)) * 3;
            r += this.buf[i];
            g += this.buf[i + 1];
            b += this.buf[i + 2];
          }
        }
        const o = (y * outW + x) * 3;
        rgb[o] = Math.round(clamp(r * inv, 0, 255));
        rgb[o + 1] = Math.round(clamp(g * inv, 0, 255));
        rgb[o + 2] = Math.round(clamp(b * inv, 0, 255));
      }
    }
    return rgb;
  }
}

// ===========================================================================
// 3. Drawing motifs shared by thumbnails
// ===========================================================================

function drawCloud(r, cx, cy, scale, rng, top, bottom, alpha = 0.72) {
  // Soft shadow underbody first.
  for (let i = 0; i < 9; i++) {
    const ox = (rng() - 0.5) * scale * 3.0;
    const oy = (rng() - 0.5) * scale * 0.42 + scale * 0.16;
    const rr = scale * (0.42 + rng() * 0.5);
    r.ellipse(cx + ox, cy + oy, rr * 1.35, rr * 0.68, bottom, alpha * 0.5, 0.8);
  }
  // Bright top puffs.
  for (let i = 0; i < 8; i++) {
    const ox = (rng() - 0.5) * scale * 2.55;
    const oy = -Math.abs(rng() - 0.5) * scale * 0.85 - scale * 0.02;
    const rr = scale * (0.36 + rng() * 0.46);
    const c = mix(top, bottom, clamp(0.15 + rng() * 0.3));
    r.ellipse(cx + ox, cy + oy, rr * 1.25, rr * 0.82, c, alpha, 0.78);
  }
  // Wispy trailing edge.
  r.ellipse(cx + scale * 0.85, cy + scale * 0.11, scale * 1.5, scale * 0.22, bottom, alpha * 0.35, 0.9);
}

function drawBirds(r, birds, color, alpha = 0.7) {
  for (const [x, y, s] of birds) {
    r.line(x - s, y + s * 0.35, x, y - s * 0.15, Math.max(0.8, s * 0.18), color, alpha);
    r.line(x, y - s * 0.15, x + s, y + s * 0.35, Math.max(0.8, s * 0.18), color, alpha);
  }
}

function drawPine(r, x, baseY, h, w, colors, opts = {}) {
  const { alpha = 1, tiers = 4, snow = false, trunk = [62, 46, 34] } = opts;
  r.line(x, baseY, x, baseY - h * 0.82, Math.max(1.4, w * 0.15), trunk, alpha);
  for (let i = 0; i < tiers; i++) {
    const f = tiers === 1 ? 0 : i / (tiers - 1);
    const topY = baseY - h + f * h * 0.5;
    const botY = topY + h * 0.48;
    const half = w * (0.34 + 0.22 * i);
    const c = Array.isArray(colors[0]) ? colors[i % colors.length] : colors;
    r.polygon(
      [
        [x, topY],
        [x - half, botY],
        [x + half, botY],
      ],
      c,
      alpha
    );
    // Sunlit left facet.
    r.polygon(
      [
        [x, topY],
        [x - half, botY],
        [x - half * 0.12, botY],
      ],
      mix(c, [236, 240, 206], 0.18),
      alpha * 0.5
    );
    if (snow) {
      r.polygon(
        [
          [x, topY],
          [x - half * 0.52, topY + h * 0.085],
          [x - half * 0.22, topY + h * 0.07],
          [x - half * 0.02, topY + h * 0.11],
          [x + half * 0.24, topY + h * 0.075],
          [x + half * 0.52, topY + h * 0.09],
        ],
        [244, 249, 252],
        alpha * 0.92
      );
    }
  }
}

function drawDeciduousTree(r, x, baseY, h, palette, rng, opts = {}) {
  const { alpha = 1, canopyW = h * 0.6, trunk = [73, 50, 37], density = 30 } = opts;
  const cy = baseY - h * 0.67;
  const trunkW = Math.max(2.0, h * 0.06);
  const forkY = baseY - h * 0.42;
  // Trunk and main forks.
  r.line(x + h * 0.025, baseY, x, forkY, trunkW, trunk, alpha);
  r.line(x + h * 0.01, baseY, x, forkY, trunkW * 0.42, mix(trunk, [186, 151, 103], 0.35), alpha * 0.75);
  r.line(x, forkY, x - h * 0.18, baseY - h * 0.6, trunkW * 0.55, trunk, alpha);
  r.line(x, forkY + h * 0.03, x + h * 0.21, baseY - h * 0.57, trunkW * 0.5, trunk, alpha);
  r.line(x - h * 0.08, forkY - h * 0.24, x - h * 0.27, cy + h * 0.02, trunkW * 0.34, trunk, alpha);
  r.line(x + h * 0.13, forkY - h * 0.25, x + h * 0.25, cy - h * 0.02, trunkW * 0.32, trunk, alpha);

  // Canopy shadow mass.
  for (let i = 0; i < density; i++) {
    const ang = rng() * Math.PI * 2;
    const rad = Math.sqrt(rng());
    const ox = Math.cos(ang) * rad * canopyW;
    const oy = Math.sin(ang) * rad * h * 0.31;
    const rr = h * (0.105 + rng() * 0.08);
    const sun = 0.44 - oy / (h * 0.62) - ox / (canopyW * 2.1) + (rng() - 0.5) * 0.3;
    r.ellipse(x + ox, cy + oy, rr * 1.22, rr, paletteAt(palette, sun * 0.55), alpha * 0.92, 0.12);
  }
  // Mid-tone clumps.
  for (let i = 0; i < Math.round(density * 0.72); i++) {
    const ang = rng() * Math.PI * 2;
    const rad = Math.sqrt(rng()) * 0.86;
    const ox = Math.cos(ang) * rad * canopyW * 0.85;
    const oy = Math.sin(ang) * rad * h * 0.26;
    const rr = h * (0.075 + rng() * 0.065);
    const sun = 0.55 - oy / (h * 0.55) - ox / (canopyW * 2.4) + (rng() - 0.5) * 0.25;
    r.ellipse(x + ox - canopyW * 0.08, cy + oy - h * 0.035, rr * 1.2, rr, paletteAt(palette, sun), alpha * 0.88, 0.12);
  }
  // Leaf sparkle / highlights.
  for (let i = 0; i < 34; i++) {
    const ang = rng() * Math.PI * 2;
    const rad = Math.sqrt(rng()) * 0.82;
    const ox = Math.cos(ang) * rad * canopyW * 0.88;
    const oy = Math.sin(ang) * rad * h * 0.25;
    const sun = 0.62 - oy / (h * 0.5) - ox / (canopyW * 2.0) + (rng() - 0.5) * 0.3;
    if (sun < 0.35) continue;
    const rr = h * (0.028 + rng() * 0.035);
    r.ellipse(x + ox - canopyW * 0.1, cy + oy - h * 0.05, rr * 1.3, rr * 0.85, paletteAt(palette, sun), alpha * 0.8, 0.2);
  }
}

function drawSaguaro(r, x, baseY, h) {
  const rng = mulberry32((Math.round(x * 131 + baseY * 17 + h * 7) | 0) >>> 0);
  const w = Math.max(5.5, h * 0.19);
  const dark = [38, 82, 59];
  const mid = [65, 108, 72];
  const hi = [120, 146, 88];
  // Ground shadow toward lower-right.
  r.ellipse(x + h * 0.16, baseY + 2.2, h * 0.36, h * 0.075, [103, 57, 46], 0.32, 0.7);
  // Main column + two arms (distance-to-segment gives rounded caps).
  r.line(x, baseY, x - 1.0, baseY - h, w, dark, 1);
  r.line(x - 2, baseY - 1, x - 3, baseY - h + 2, w * 0.38, hi, 0.72);
  r.line(x + 1.5, baseY - 1, x + 0.4, baseY - h + 2, w * 0.22, mid, 0.7);

  const arm1Y = baseY - h * 0.48;
  r.line(x, arm1Y, x - h * 0.27, arm1Y, w * 0.68, dark, 1);
  r.line(x - h * 0.27, arm1Y, x - h * 0.27, arm1Y - h * 0.31, w * 0.68, dark, 1);
  r.line(x - h * 0.27 - 1.5, arm1Y, x - h * 0.27 - 1.5, arm1Y - h * 0.31 + 2, w * 0.22, hi, 0.75);

  const arm2Y = baseY - h * 0.34;
  r.line(x, arm2Y, x + h * 0.24, arm2Y, w * 0.62, dark, 1);
  r.line(x + h * 0.24, arm2Y, x + h * 0.24, arm2Y - h * 0.35, w * 0.62, dark, 1);
  r.line(x + h * 0.24 - 1.2, arm2Y - 1, x + h * 0.24 - 1.2, arm2Y - h * 0.35 + 2, w * 0.2, mid, 0.8);

  // Vertical ribs and a few spine glints.
  r.line(x - w * 0.18, baseY - 3, x - w * 0.22, baseY - h + 5, 0.9, [151, 165, 102], 0.55);
  r.line(x + w * 0.2, baseY - 5, x + w * 0.16, baseY - h + 7, 0.8, [24, 57, 44], 0.45);
  for (let i = 0; i < 12; i++) {
    const yy = baseY - h * (0.12 + 0.74 * rng());
    r.ellipse(x - w * 0.35 + rng() * w * 0.65, yy, 0.7, 0.7, [222, 208, 152], 0.55, 0.5);
  }
}

function drawFern(r, x, y, length, angle, color, rng, alpha = 0.9) {
  const segs = 9;
  const pts = [];
  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const bend = 0.9 * t * t;
    const a = angle + bend * (angle > -Math.PI / 2 ? 0.55 : -0.55);
    pts.push([x + Math.cos(a) * length * t, y + Math.sin(a) * length * t + t * t * length * 0.16]);
  }
  for (let i = 0; i < segs; i++) {
    r.line(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], Math.max(0.8, 2.0 * (1 - i / segs)), color, alpha);
  }
  for (let i = 1; i < segs; i++) {
    const p = pts[i];
    const next = pts[Math.min(segs, i + 1)];
    const ang = Math.atan2(next[1] - p[1], next[0] - p[0]);
    const leafLen = length * 0.19 * (1 - i / (segs + 2));
    for (const side of [-1, 1]) {
      const la = ang + side * 1.05;
      r.line(p[0], p[1], p[0] + Math.cos(la) * leafLen, p[1] + Math.sin(la) * leafLen, 1.5, color, alpha * 0.9);
    }
  }
}

function streamRibbon(yStart, yEnd, centerFn, halfFn, step = 2) {
  const left = [];
  const right = [];
  for (let y = yStart; y <= yEnd; y += step) {
    const c = centerFn(y);
    const hw = halfFn(y);
    left.push([c - hw, y]);
    right.push([c + hw, y]);
  }
  return [...left, ...right.reverse()];
}

// ===========================================================================
// 4. The eight procedural thumbnails
// ===========================================================================

function renderOcean(seed) {
  const r = new Raster(THUMB_WIDTH, THUMB_HEIGHT, SUPERSAMPLE, seed);
  const rng = mulberry32(seed ^ 0x51a7c0de);

  r.fillVertical([
    [0, [15, 73, 148]],
    [0.24, [56, 143, 199]],
    [0.42, [168, 223, 233]],
    [0.49, [255, 226, 180]],
    [0.52, [99, 188, 199]],
    [1, [8, 58, 98]],
  ]);

  // Sun and haze.
  r.radialGlow(374, 82, 135, [255, 228, 172], 0.55, 2.0);
  r.radialGlow(374, 82, 52, [255, 244, 202], 0.72, 2.1);
  r.ellipse(374, 82, 17, 17, [255, 249, 219], 1, 0.1);

  // Clouds.
  for (const [cx, cy, sc, a] of [
    [88, 52, 30, 0.68],
    [142, 73, 21, 0.56],
    [286, 44, 26, 0.52],
    [452, 68, 25, 0.62],
    [228, 104, 19, 0.45],
  ]) {
    drawCloud(r, cx, cy, sc, rng, [255, 248, 238], [189, 213, 224], a);
  }

  // Distant island on the horizon.
  const islandTop = (x) =>
    160 -
    19 * Math.exp(-Math.pow((x - 92) / 42, 2)) -
    11 * Math.exp(-Math.pow((x - 137) / 20, 2)) -
    5 * Math.exp(-Math.pow((x - 56) / 18, 2)) +
    1.6 * Math.sin(x / 5.5);
  r.fillBelow(
    islandTop,
    (lx, ly, top, depth, slope) => {
      const base = mix([43, 104, 118], [76, 139, 142], clamp(depth / 24));
      return mix(base, [156, 198, 177], clamp(-slope * 0.55) * 0.55);
    },
    { x0: 28, x1: 176, y0: 126, y1: 160 }
  );

  // Sea base.
  r.gradientRect(0, 160, 512, 320, [
    [0, [114, 200, 205]],
    [0.08, [52, 157, 181]],
    [0.34, [22, 119, 154]],
    [0.68, [11, 86, 126]],
    [1, [6, 49, 88]],
  ]);
  r.rect(0, 159.6, 512, 161.2, [16, 84, 113], 0.55);

  // Wave texture with perspective.
  for (let k = 0; k < 44; k++) {
    const t = k / 43;
    const y = 164 + Math.pow(t, 1.62) * 148;
    const span = 16 + 112 * t;
    const count = Math.round(5 + 8 * t);
    for (let j = 0; j < count; j++) {
      const x = -10 + rng() * 530;
      const len = span * (0.3 + rng() * 0.95);
      const yy = y + (rng() - 0.5) * 4 * t;
      const c = rng() < 0.32 ? [190, 236, 228] : rng() < 0.5 ? [100, 190, 200] : [8, 64, 104];
      r.line(x, yy, x + len, yy + (rng() - 0.5) * 2.4 * t, 0.55 + 2.1 * t, c, 0.07 + 0.17 * t);
    }
  }

  // Sun glitter path.
  for (let k = 0; k < 44; k++) {
    const t = k / 43;
    const y = 164 + Math.pow(t, 1.34) * 150;
    const spread = 4 + 42 * t;
    const x = 374 + Math.sin(k * 2.3) * spread * 0.42 + (rng() - 0.5) * spread * 0.35;
    const len = 7 + 50 * t * (0.5 + rng() * 0.7);
    const c = rng() < 0.36 ? [255, 252, 226] : [255, 226, 159];
    r.line(x - len * 0.5, y, x + len * 0.5, y, 0.9 + 2.8 * t, c, 0.12 + 0.42 * t * rng());
  }

  // Foam line in front of the distant island.
  for (let x = 48; x <= 162; x += 4) {
    if (rng() < 0.72) r.line(x, 160.8 + rng() * 0.8, x + 5 + rng() * 5, 160.8 + rng() * 0.8, 1.2, [232, 247, 236], 0.46);
  }

  // Foreground sandbar (curving into the lower-left corner).
  const sandTop = (x) => 268 + 0.0038 * x * x - 0.08 * x + 1.2 * Math.sin(x / 11);
  r.fillBelow(
    sandTop,
    (lx, ly, top, depth) => {
      const grain = (fbm2(lx * 0.16, ly * 0.16, seed + 5, 3) - 0.5) * 26;
      if (depth < 5.5) {
        return mix([167, 137, 104], [230, 205, 160], clamp(depth / 5.5)).map((v) => v + grain * 0.4);
      }
      const base = mix([242, 219, 172], [196, 155, 108], clamp((depth - 5) / 58));
      return [base[0] + grain, base[1] + grain * 0.9, base[2] + grain * 0.7];
    },
    { x0: 0, x1: 168, y0: 255, y1: 320 }
  );

  // Wet foam edge and secondary ripple along the sandbar.
  let prev = null;
  for (let x = 0; x <= 146; x += 3) {
    const p = [x, sandTop(x) + 1.2 + 1.1 * Math.sin(x / 7)];
    if (prev) r.line(prev[0], prev[1], p[0], p[1], 2.8, [245, 250, 238], 0.76);
    prev = p;
  }
  r.line(0, sandTop(0) + 8, 122, sandTop(122) + 8, 1.4, [150, 203, 191], 0.36);

  // Sand grain speckles.
  for (let i = 0; i < 120; i++) {
    const x = rng() * 138;
    const y = sandTop(x) + 4 + rng() * (318 - sandTop(x));
    if (y > 318) continue;
    r.ellipse(x, y, 0.6 + rng() * 1.2, 0.5 + rng() * 0.7, rng() < 0.5 ? [154, 117, 82] : [255, 237, 192], 0.3 + rng() * 0.25, 0.4);
  }

  // Palm tree on the sandbar.
  const palmBaseX = 64;
  const palmBaseY = sandTop(palmBaseX) + 4;
  const crownX = 82;
  const crownY = 166;
  for (let i = 0; i < 16; i++) {
    const t0 = i / 16;
    const t1 = (i + 1) / 16;
    const bx = (t) => palmBaseX + 18 * t * t;
    const by = (t) => palmBaseY - (palmBaseY - crownY) * t;
    r.line(bx(t0), by(t0), bx(t1), by(t1), 7.6 - 4.6 * t0, [77, 53, 34], 1);
    r.line(bx(t0) - 1.2, by(t0), bx(t1) - 1.2, by(t1), 2.0 - 1.1 * t0, [137, 100, 57], 0.8);
  }
  r.ellipse(palmBaseX + 5, palmBaseY + 0.5, 14, 3.4, [143, 108, 76], 0.35, 0.7);

  const frondAngles = [-172, -148, -121, -94, -66, -38, -12, 16, 142];
  for (let fi = 0; fi < frondAngles.length; fi++) {
    const a0 = (frondAngles[fi] * Math.PI) / 180;
    const L = 44 + (fi % 3) * 7;
    const droop = fi === 8 ? 8 : 24;
    const segs = 10;
    let px = crownX;
    let py = crownY;
    for (let s = 1; s <= segs; s++) {
      const t = s / segs;
      const nx = crownX + Math.cos(a0) * L * t + Math.cos(a0 + Math.PI / 2) * 4 * Math.sin(t * 3);
      const ny = crownY + Math.sin(a0) * L * t + droop * t * t;
      const w = 3.3 * (1 - t * 0.78);
      r.line(px, py, nx, ny, w, fi % 2 ? [26, 78, 48] : [37, 98, 55], 0.96);
      // Leaflets.
      if (s > 1 && s < segs) {
        const la = Math.atan2(ny - py, nx - px);
        for (const side of [-1, 1]) {
          const ll = 10 * (1 - t * 0.5);
          r.line(nx, ny, nx + Math.cos(la + side * 0.95) * ll, ny + Math.sin(la + side * 0.95) * ll + 2.5, 1.6, [31, 87, 50], 0.85);
        }
      }
      px = nx;
      py = ny;
    }
  }
  r.ellipse(crownX - 4, crownY + 4, 5.2, 5.2, [85, 57, 34], 1, 0.15);
  r.ellipse(crownX + 4.2, crownY + 6, 4.8, 4.8, [73, 49, 31], 1, 0.15);

  // A few distant birds.
  drawBirds(
    r,
    [
      [236, 62, 5],
      [255, 52, 4],
      [272, 68, 3.6],
      [316, 88, 3.2],
    ],
    [43, 73, 91],
    0.64
  );

  r.vignette(0.14);
  r.grain(1.6);
  return r.toRGBBuffer();
}

function renderGrass(seed) {
  const r = new Raster(THUMB_WIDTH, THUMB_HEIGHT, SUPERSAMPLE, seed);
  const rng = mulberry32(seed ^ 0x6a55a11);

  r.fillVertical([
    [0, [36, 114, 196]],
    [0.22, [88, 165, 219]],
    [0.38, [166, 213, 232]],
    [0.5, [231, 236, 208]],
    [1, [36, 91, 47]],
  ]);

  r.radialGlow(414, 62, 118, [255, 244, 196], 0.5, 2.0);
  r.ellipse(414, 62, 13, 13, [255, 251, 220], 0.96, 0.16);

  for (const [cx, cy, sc, a] of [
    [92, 76, 42, 0.88],
    [182, 55, 28, 0.7],
    [322, 88, 34, 0.74],
    [464, 84, 32, 0.76],
    [250, 42, 19, 0.5],
  ]) {
    drawCloud(r, cx, cy, sc, rng, [255, 255, 250], [177, 201, 222], a);
  }

  // Distant blue mountains.
  const backTop = (x) =>
    158 -
    42 * Math.exp(-Math.pow((x - 112) / 70, 2)) -
    52 * Math.exp(-Math.pow((x - 356) / 88, 2)) -
    18 * Math.exp(-Math.pow((x - 238) / 44, 2)) +
    5 * Math.sin(x / 17) +
    5 * (fbm1(x * 0.045, seed + 11) - 0.5);
  r.fillBelow(
    backTop,
    (lx, ly, top, depth, slope) => {
      const base = mix([151, 182, 202], [103, 143, 170], clamp(depth / 46));
      return mix(base, [235, 239, 232], clamp(-slope * 0.45) * 0.42);
    },
    { y0: 95, y1: 200 }
  );

  // Far rolling hill.
  const hill1 = (x) => 176 + 9 * Math.sin(x / 55 + 0.8) + 5 * Math.sin(x / 24 + 0.2) + 4 * (fbm1(x * 0.035, seed + 21) - 0.5);
  r.fillBelow(
    hill1,
    (lx, ly, top, depth, slope) => {
      const c = mix([127, 181, 119], [77, 143, 88], clamp(depth / 42));
      return mix(c, [181, 208, 130], clamp(-slope * 0.35) * 0.25 + (fbm2(lx * 0.05, ly * 0.05, seed + 22, 2) - 0.5) * 0.12);
    },
    { y0: 140, y1: 240 }
  );

  // Mid rolling hill.
  const hill2 = (x) => 207 + 16 * Math.sin(x / 70 + 2.1) + 7 * Math.sin(x / 31 + 0.6) + 2.5 * Math.sin(x / 13);
  r.fillBelow(
    hill2,
    (lx, ly, top, depth, slope) => {
      let c = mix([105, 174, 80], [53, 124, 58], clamp(depth / 72));
      const patch = fbm2(lx * 0.045, ly * 0.06, seed + 31, 3);
      c = mix(c, [140, 191, 85], clamp((patch - 0.52) * 1.6) * 0.32);
      c = mix(c, [189, 202, 113], clamp(-slope * 0.3) * 0.3);
      return c;
    },
    { y0: 172, y1: 280 }
  );

  // Small trees on the mid hill (right side) to give scale.
  const midTrees = [
    [366, 34, [30, 82, 50]],
    [390, 44, [28, 76, 49]],
    [415, 36, [34, 88, 49]],
    [447, 48, [27, 75, 47]],
    [474, 38, [34, 86, 52]],
  ];
  for (const [x, h, trunk] of midTrees) {
    const baseY = hill2(x) + 2;
    r.line(x, baseY, x, baseY - h * 0.72, 2.2, trunk, 0.9);
    for (let i = 0; i < 8; i++) {
      const ox = (rng() - 0.5) * h * 0.6;
      const oy = -h * (0.55 + rng() * 0.4);
      const rr = h * (0.18 + rng() * 0.13);
      const sun = clamp(0.55 - oy / (-h * 1.4) - ox / (h * 1.2) + (rng() - 0.5) * 0.3);
      r.ellipse(x + ox, baseY + oy, rr * 1.15, rr, mix([28, 83, 48], [103, 158, 76], sun), 0.88, 0.2);
    }
  }

  // Foreground meadow.
  const front = (x) => 243 + 10 * Math.sin(x / 94 + 0.5) + 5 * Math.sin(x / 37 + 2.2) + 2.2 * Math.sin(x / 15);
  r.fillBelow(
    front,
    (lx, ly, top, depth, slope) => {
      const n = fbm2(lx * 0.04, ly * 0.055, seed + 41, 3);
      let c = mix([130, 192, 80], [66, 141, 59], clamp(depth / 58));
      c = mix(c, [43, 110, 48], clamp((depth - 46) / 60) * 0.72);
      c = mix(c, [171, 202, 93], clamp((n - 0.5) * 1.6) * 0.3);
      c = mix(c, [199, 209, 116], clamp(-slope * 0.35) * 0.26);
      return c;
    },
    { y0: 220, y1: 320 }
  );

  // Winding dirt path.
  const pathCenter = (y) => {
    const t = clamp((y - 205) / 115);
    return 303 - 88 * Math.pow(t, 1.13) + 5 * Math.sin(t * 3.0);
  };
  const pathHalf = (y) => 1.3 + 31 * Math.pow(clamp((y - 205) / 115), 1.32);
  r.polygon(
    streamRibbon(205, 320, pathCenter, pathHalf, 2),
    (lx, ly) => {
      const t = clamp((ly - 205) / 115);
      const n = (fbm2(lx * 0.12, ly * 0.12, seed + 43, 2) - 0.5) * 16;
      const base = mix([221, 196, 147], [169, 132, 88], t * 0.82);
      return [base[0] + n, base[1] + n * 0.9, base[2] + n * 0.7];
    }
  );
  // Path ruts / edges and pebbles.
  for (const side of [-0.72, 0.72]) {
    let prev = null;
    for (let y = 210; y <= 320; y += 4) {
      const p = [pathCenter(y) + pathHalf(y) * side, y];
      if (prev) r.line(prev[0], prev[1], p[0], p[1], 1.2, [124, 95, 67], 0.24);
      prev = p;
    }
  }
  for (let i = 0; i < 55; i++) {
    const y = 214 + rng() * 105;
    const x = pathCenter(y) + (rng() * 2 - 1) * pathHalf(y) * 0.82;
    const rr = 0.8 + rng() * 1.8 * ((y - 205) / 115);
    r.ellipse(x, y, rr * 1.3, rr * 0.7, rng() < 0.5 ? [133, 107, 78] : [237, 215, 172], 0.34 + rng() * 0.25, 0.4);
  }
  const inPath = (x, y) => y >= 204 && Math.abs(x - pathCenter(y)) < pathHalf(y) + 2.5;

  // Grass blades.
  for (let i = 0; i < 850; i++) {
    const y = 244 + Math.pow(rng(), 0.72) * 75;
    const x = rng() * 520 - 4;
    if (inPath(x, y)) continue;
    const depthK = clamp((y - 240) / 80);
    const len = 2.5 + 8.5 * depthK * (0.45 + rng() * 0.7);
    const lean = (rng() - 0.5) * len * 0.9;
    const palette = rng();
    const c = palette < 0.3 ? [173, 204, 96] : palette < 0.62 ? [120, 184, 79] : palette < 0.88 ? [76, 148, 62] : [41, 107, 51];
    r.line(x, y, x + lean, y - len, 0.75 + depthK * 1.15, c, 0.32 + rng() * 0.38);
  }

  // Wildflowers.
  const flowerCols = [
    [255, 250, 231],
    [255, 222, 94],
    [255, 170, 183],
    [206, 180, 244],
    [255, 246, 213],
  ];
  for (let i = 0; i < 58; i++) {
    const y = 250 + Math.pow(rng(), 0.7) * 67;
    const x = rng() * 506 + 3;
    if (inPath(x, y)) continue;
    const k = clamp((y - 240) / 80);
    const rr = 1.0 + 1.5 * k * (0.6 + rng() * 0.6);
    const c = flowerCols[Math.floor(rng() * flowerCols.length)];
    r.line(x, y + rr * 1.4, x + (rng() - 0.5) * 3, y + rr * 4.2, 0.9, [52, 112, 49], 0.55);
    r.ellipse(x - rr * 0.72, y, rr * 0.75, rr * 0.55, c, 0.92, 0.25);
    r.ellipse(x + rr * 0.72, y, rr * 0.75, rr * 0.55, c, 0.92, 0.25);
    r.ellipse(x, y - rr * 0.55, rr * 0.65, rr * 0.8, c, 0.95, 0.25);
    r.ellipse(x, y + rr * 0.45, rr * 0.65, rr * 0.65, c, 0.92, 0.25);
    r.ellipse(x, y, rr * 0.4, rr * 0.4, [244, 182, 54], 1, 0.2);
  }

  drawBirds(
    r,
    [
      [266, 48, 5.2],
      [287, 39, 3.8],
      [301, 53, 3.0],
    ],
    [36, 67, 87],
    0.66
  );

  r.vignette(0.12);
  r.grain(1.4);
  return r.toRGBBuffer();
}

function renderSlopes(seed) {
  const r = new Raster(THUMB_WIDTH, THUMB_HEIGHT, SUPERSAMPLE, seed);
  const rng = mulberry32(seed ^ 0xa1b1e5);

  r.fillVertical([
    [0, [19, 67, 132]],
    [0.2, [54, 118, 178]],
    [0.38, [125, 181, 214]],
    [0.49, [218, 229, 218]],
    [0.55, [86, 122, 108]],
    [1, [30, 63, 53]],
  ]);

  r.radialGlow(88, 54, 115, [255, 243, 208], 0.44, 2.1);
  r.ellipse(88, 54, 12, 12, [255, 249, 222], 0.9, 0.18);

  for (const [cx, cy, sc, a] of [
    [196, 52, 26, 0.62],
    [286, 76, 20, 0.48],
    [430, 44, 24, 0.5],
    [36, 96, 18, 0.42],
  ]) {
    drawCloud(r, cx, cy, sc, rng, [255, 251, 239], [174, 199, 219], a);
  }

  // Far high peaks with snowcaps.
  const backTop = (x) =>
    158 -
    80 * Math.exp(-Math.pow((x - 120) / 62, 2)) -
    99 * Math.exp(-Math.pow((x - 272) / 55, 2)) -
    66 * Math.exp(-Math.pow((x - 425) / 68, 2)) -
    24 * Math.exp(-Math.pow((x - 346) / 30, 2)) +
    4 * Math.sin(x / 9) +
    5 * (fbm1(x * 0.055, seed + 51) - 0.5);
  r.fillBelow(
    backTop,
    (lx, ly, top, depth, slope) => {
      const elev = clamp((150 - ly) / 92);
      let c = mix([82, 112, 139], [124, 148, 167], elev);
      const lit = clamp(-slope * 0.42, -0.62, 0.62);
      c = lit >= 0 ? mix(c, [241, 236, 221], lit * 0.7) : mix(c, [40, 59, 90], -lit * 0.72);

      const snowDepth = 22 + 22 * fbm1(lx * 0.085, seed + 57) + 7 * Math.sin(lx * 0.14);
      const snowLine = 116 + 10 * Math.sin(lx * 0.04);
      if (ly < snowLine && depth < snowDepth) {
        const rockPoke = fbm2(lx * 0.11, ly * 0.11, seed + 59, 3);
        let snow = lit >= 0 ? mix([238, 243, 247], [255, 249, 232], lit * 0.85) : mix([187, 208, 228], [133, 163, 196], -lit * 0.9);
        if (rockPoke > 0.66 && depth > 7) snow = mix(snow, [90, 109, 131], clamp((rockPoke - 0.66) * 4.2) * 0.7);
        c = mix(c, snow, clamp((snowDepth - depth) / 5 + 0.25) * 0.95);
      }
      return c;
    },
    { y0: 30, y1: 200 }
  );

  // Mid mountains embracing a central valley.
  const midTop = (x) =>
    197 -
    113 * Math.exp(-Math.pow((x + 14) / 96, 2)) -
    106 * Math.exp(-Math.pow((x - 542) / 106, 2)) +
    10 * Math.sin(x / 37 + 1.2) +
    7 * (fbm1(x * 0.04, seed + 61) - 0.5);
  r.fillBelow(
    midTop,
    (lx, ly, top, depth, slope) => {
      const dn = clamp(depth / 86);
      let c = mix([87, 104, 112], [101, 134, 108], smoothstep(0, 0.46, dn));
      c = mix(c, [61, 104, 72], smoothstep(0.38, 1, dn));
      const lit = clamp(-slope * 0.5, -0.55, 0.58);
      c = lit >= 0 ? mix(c, [220, 208, 166], lit * 0.42) : mix(c, [35, 63, 76], -lit * 0.52);

      const tex = fbm2(lx * 0.075, ly * 0.085, seed + 67, 4);
      c = mix(c, [59, 72, 77], clamp((tex - 0.57) * 2.0) * 0.42);
      c = mix(c, [151, 169, 123], clamp((0.42 - tex) * 2.1) * 0.24);

      // Snow chutes / gullies on the upper slopes.
      const chute = Math.sin(lx * 0.17 + ly * 0.095 + fbm1(lx * 0.035, seed + 69) * 4.2);
      if (ly < 174 && chute > 0.72 && tex > 0.4) {
        const snowC = lit >= 0 ? [236, 241, 241] : [170, 193, 213];
        c = mix(c, snowC, clamp((chute - 0.72) * 3.1) * clamp((174 - ly) / 35) * 0.82);
      }
      return c;
    },
    { y0: 72, y1: 300 }
  );

  // Foreground alpine meadow / slope.
  const frontTop = (x) => 239 + 19 * Math.sin((x - 72) / 92 + 0.4) + 6 * Math.sin(x / 29 + 1.3) - 0.012 * x;
  r.fillBelow(
    frontTop,
    (lx, ly, top, depth, slope) => {
      let c = mix([131, 154, 97], [81, 129, 82], clamp(depth / 38));
      c = mix(c, [39, 83, 59], clamp((depth - 28) / 78) * 0.86);
      const tex = fbm2(lx * 0.055, ly * 0.065, seed + 73, 3);
      c = mix(c, [166, 162, 107], clamp((tex - 0.52) * 1.7) * 0.4);
      // Exposed rock slabs.
      if (tex > 0.62 && depth < 58) c = mix(c, [113, 112, 106], clamp((tex - 0.62) * 4.8) * 0.72);
      c = mix(c, [206, 195, 150], clamp(-slope * 0.4) * 0.24);
      return c;
    },
    { y0: 205, y1: 320 }
  );

  // Alpine pines and rocks on the foreground slope.
  const pines = [
    [28, 82, [31, 71, 58]],
    [58, 62, [35, 79, 61]],
    [96, 46, [42, 86, 63]],
    [447, 66, [31, 72, 58]],
    [477, 88, [27, 65, 55]],
    [502, 58, [35, 78, 60]],
    [326, 36, [43, 87, 63]],
  ];
  for (const [x, h, col] of pines) {
    const baseY = frontTop(x) + 5;
    drawPine(r, x, baseY, h, h * 0.34, [col, mix(col, [99, 134, 82], 0.25)], { trunk: [50, 42, 33] });
    r.ellipse(x + 4, baseY + 1, h * 0.24, 3.2, [22, 48, 40], 0.35, 0.6);
  }
  for (const [x, y, rx, ry] of [
    [180, 273, 11, 6],
    [203, 281, 6, 3.5],
    [393, 296, 14, 7],
    [414, 289, 6, 3.4],
    [126, 305, 8, 4],
  ]) {
    r.ellipse(x, y, rx, ry, [81, 83, 80], 0.95, 0.12);
    r.ellipse(x - rx * 0.2, y - ry * 0.35, rx * 0.68, ry * 0.5, [155, 154, 143], 0.7, 0.3);
  }

  // Fine grass tufts.
  for (let i = 0; i < 280; i++) {
    const y = 240 + Math.pow(rng(), 0.8) * 78;
    const x = rng() * 512;
    const len = 3 + (y - 240) * 0.09 * (0.5 + rng());
    r.line(x, y, x + (rng() - 0.5) * 5, y - len, 1.0, rng() < 0.55 ? [167, 169, 105] : [57, 104, 67], 0.3 + rng() * 0.32);
  }

  drawBirds(
    r,
    [
      [302, 38, 5],
      [322, 47, 3.5],
      [283, 51, 3],
    ],
    [36, 61, 84],
    0.58
  );

  r.vignette(0.16);
  r.grain(1.6);
  return r.toRGBBuffer();
}

function renderSnow(seed) {
  const r = new Raster(THUMB_WIDTH, THUMB_HEIGHT, SUPERSAMPLE, seed);
  const rng = mulberry32(seed ^ 0x5a0a5a0);

  r.fillVertical([
    [0, [19, 45, 86]],
    [0.2, [56, 90, 135]],
    [0.38, [128, 162, 195]],
    [0.49, [225, 225, 223]],
    [0.55, [185, 207, 228]],
    [1, [119, 151, 188]],
  ]);

  r.radialGlow(118, 91, 128, [255, 232, 208], 0.48, 2.2);
  r.radialGlow(118, 91, 36, [255, 246, 226], 0.78, 2.0);
  r.ellipse(118, 91, 13, 13, [255, 252, 241], 0.95, 0.16);

  for (const [cx, cy, sc, a] of [
    [225, 68, 36, 0.42],
    [330, 45, 46, 0.36],
    [446, 84, 42, 0.4],
    [56, 45, 28, 0.3],
  ]) {
    drawCloud(r, cx, cy, sc, rng, [225, 233, 242], [112, 140, 175], a);
  }

  // Distant frozen peaks.
  const backTop = (x) =>
    164 -
    89 * Math.exp(-Math.pow((x - 170) / 70, 2)) -
    104 * Math.exp(-Math.pow((x - 342) / 52, 2)) -
    66 * Math.exp(-Math.pow((x - 470) / 55, 2)) -
    35 * Math.exp(-Math.pow((x - 58) / 40, 2)) +
    5 * Math.sin(x / 11) +
    6 * (fbm1(x * 0.052, seed + 81) - 0.5);
  r.fillBelow(
    backTop,
    (lx, ly, top, depth, slope) => {
      const lit = clamp(-slope * 0.48, -0.72, 0.68);
      let c = lit >= 0 ? mix([232, 240, 248], [255, 247, 230], lit * 0.85) : mix([177, 201, 226], [122, 154, 193], -lit * 0.94);
      c = mix(c, [154, 180, 211], clamp(depth / 120) * 0.5);

      // Exposed dark rock bands on steeper snowy faces.
      const rock = fbm2(lx * 0.075 + 2.1, ly * 0.062 + 0.4, seed + 87, 4);
      const ridgeCuts = Math.abs(Math.sin(lx * 0.21 + ly * 0.045 + fbm1(lx * 0.03, seed + 89) * 4));
      if (depth > 6 && (rock > 0.62 || ridgeCuts < 0.12) && ly < 154) {
        const amt = Math.max(clamp((rock - 0.62) * 4.5), clamp((0.12 - ridgeCuts) * 4.5));
        c = mix(c, lit >= 0 ? [86, 99, 119] : [57, 76, 104], amt * 0.86);
      }
      const sparkle = fbm2(lx * 0.4, ly * 0.4, seed + 91, 2);
      if (sparkle > 0.76) c = mix(c, [255, 255, 250], (sparkle - 0.76) * 2.8);
      return c;
    },
    { y0: 34, y1: 205 }
  );

  // Mid snowy ridge.
  const midTop = (x) =>
    198 -
    48 * Math.exp(-Math.pow((x - 24) / 104, 2)) -
    41 * Math.exp(-Math.pow((x - 496) / 96, 2)) +
    10 * Math.sin(x / 53 + 0.8) +
    5 * (fbm1(x * 0.04, seed + 93) - 0.5);
  r.fillBelow(
    midTop,
    (lx, ly, top, depth, slope) => {
      const lit = clamp(-slope * 0.55, -0.62, 0.65);
      let c = lit >= 0 ? mix([241, 246, 251], [255, 245, 228], lit * 0.55) : mix([195, 216, 236], [140, 170, 204], -lit * 0.9);
      c = mix(c, [148, 178, 211], clamp(depth / 92) * 0.6);
      const drift = fbm2(lx * 0.045, ly * 0.065, seed + 97, 3);
      c = mix(c, [134, 165, 202], clamp((0.43 - drift) * 2.3) * 0.3);
      c = mix(c, [255, 253, 247], clamp((drift - 0.57) * 2.6) * 0.36);
      return c;
    },
    { y0: 120, y1: 300 }
  );

  // Foreground snowfield.
  const frontTop = (x) => 240 + 13 * Math.sin(x / 72 + 0.5) + 6 * Math.sin(x / 29 + 1.6) + 2 * Math.sin(x / 12);
  r.fillBelow(
    frontTop,
    (lx, ly, top, depth, slope) => {
      let c = mix([246, 249, 252], [215, 229, 242], clamp(depth / 54));
      c = mix(c, [178, 202, 228], clamp((depth - 38) / 85) * 0.65);
      const lit = clamp(-slope * 0.42, -0.35, 0.35);
      c = lit >= 0 ? mix(c, [255, 251, 239], lit * 0.6) : mix(c, [142, 173, 209], -lit * 0.72);
      const drift = fbm2(lx * 0.04, ly * 0.085, seed + 101, 3);
      c = mix(c, [137, 170, 208], clamp((0.44 - drift) * 2.2) * 0.28);
      c = mix(c, [250, 252, 253], clamp((drift - 0.58) * 2.6) * 0.35);
      return c;
    },
    { y0: 212, y1: 320 }
  );

  // Wind-carved snow ridges.
  for (const [x0, y0, x1, y1, bend] of [
    [14, 271, 150, 289, -8],
    [342, 281, 498, 268, 9],
    [116, 303, 266, 297, -5],
    [292, 311, 420, 305, 5],
  ]) {
    const mx = (x0 + x1) / 2;
    const my = (y0 + y1) / 2 + bend;
    let px = x0;
    let py = y0;
    for (let i = 1; i <= 12; i++) {
      const t = i / 12;
      const nx = (1 - t) * (1 - t) * x0 + 2 * (1 - t) * t * mx + t * t * x1;
      const ny = (1 - t) * (1 - t) * y0 + 2 * (1 - t) * t * my + t * t * y1;
      r.line(px, py + 1.5, nx, ny + 1.5, 2.4, [126, 160, 200], 0.28);
      r.line(px, py, nx, ny, 1.8, [255, 252, 245], 0.44);
      px = nx;
      py = ny;
    }
  }

  // Snow-laden pines.
  const pineData = [
    [34, 88, 1.0],
    [76, 74, 0.92],
    [112, 48, 0.84],
    [420, 46, 0.82],
    [455, 96, 1.0],
    [489, 76, 0.92],
  ];
  for (const [x, h, a] of pineData) {
    let baseY = frontTop(x) + 4;
    if (x > 90 && x < 150) baseY = midTop(x) + 6;
    if (x > 380 && x < 445) baseY = midTop(x) + 9;
    const col = [34, 70, 78];
    r.ellipse(x + 5, baseY + 1, h * 0.26, 3.4, [123, 157, 196], 0.5, 0.6);
    drawPine(r, x, baseY, h, h * 0.34, [col, [46, 88, 94], [58, 102, 103]], { snow: true, trunk: [49, 48, 47], alpha: a });
  }

  // Tiny distant pines along the mid ridge for depth.
  for (let i = 0; i < 16; i++) {
    const x = 136 + i * 17 + (rng() - 0.5) * 9;
    if (x > 372 && x < 425) continue;
    const h = 14 + rng() * 14;
    drawPine(r, x, midTop(x) + 5, h, h * 0.35, [59, 93, 111], { alpha: 0.62, tiers: 3 });
  }

  // Falling snow.
  for (let i = 0; i < 170; i++) {
    const x = rng() * 512;
    const y = rng() * 320;
    const rr = 0.55 + rng() * 1.75;
    r.ellipse(x, y, rr, rr, [250, 252, 255], 0.3 + rng() * 0.55, rr > 1.4 ? 0.6 : 0.25);
  }
  for (let i = 0; i < 12; i++) {
    const x = rng() * 512;
    const y = 30 + rng() * 270;
    const rr = 2.6 + rng() * 2.4;
    r.ellipse(x, y, rr, rr, [250, 252, 255], 0.14 + rng() * 0.16, 0.85);
  }

  r.vignette(0.17);
  r.grain(1.3);
  return r.toRGBBuffer();
}

function renderStream(seed) {
  const r = new Raster(THUMB_WIDTH, THUMB_HEIGHT, SUPERSAMPLE, seed);
  const rng = mulberry32(seed ^ 0x57ea4a11);

  r.fillVertical([
    [0, [31, 108, 181]],
    [0.22, [80, 162, 216]],
    [0.4, [172, 217, 228]],
    [0.5, [223, 235, 202]],
    [0.58, [111, 166, 105]],
    [1, [30, 86, 51]],
  ]);

  r.radialGlow(398, 62, 124, [255, 242, 190], 0.54, 2.0);
  r.ellipse(398, 62, 14, 14, [255, 250, 217], 0.96, 0.14);

  for (const [cx, cy, sc, a] of [
    [76, 60, 34, 0.78],
    [180, 88, 24, 0.56],
    [300, 42, 30, 0.62],
    [468, 92, 26, 0.62],
    [234, 32, 16, 0.44],
  ]) {
    drawCloud(r, cx, cy, sc, rng, [255, 254, 244], [173, 203, 214], a);
  }

  // Far hill and hazy tree line.
  const backTop = (x) =>
    158 -
    35 * Math.exp(-Math.pow((x - 88) / 92, 2)) -
    29 * Math.exp(-Math.pow((x - 426) / 94, 2)) +
    6 * Math.sin(x / 36 + 0.6) +
    4 * (fbm1(x * 0.04, seed + 111) - 0.5);
  r.fillBelow(
    backTop,
    (lx, ly, top, depth, slope) => {
      const base = mix([104, 158, 126], [73, 127, 105], clamp(depth / 38));
      return mix(base, [172, 204, 150], clamp(-slope * 0.3) * 0.28);
    },
    { y0: 116, y1: 210 }
  );
  for (let i = 0; i < 34; i++) {
    const x = 4 + i * 15.5 + (rng() - 0.5) * 9;
    const h = 15 + rng() * 17;
    drawPine(r, x, backTop(x) + 6, h, h * 0.38, [72, 126, 100], { alpha: 0.72, tiers: 3 });
  }

  // Meadow base.
  const meadowTop = (x) => 181 + 8 * Math.sin(x / 48 + 0.7) + 4 * Math.sin(x / 21 + 1.1);
  r.fillBelow(
    meadowTop,
    (lx, ly, top, depth, slope) => {
      const n = fbm2(lx * 0.045, ly * 0.05, seed + 113, 3);
      let c = mix([119, 177, 92], [68, 140, 72], clamp(depth / 46));
      c = mix(c, [38, 99, 55], clamp((depth - 38) / 82) * 0.88);
      c = mix(c, [164, 194, 96], clamp((n - 0.5) * 1.6) * 0.32);
      c = mix(c, [201, 206, 122], clamp(-slope * 0.32) * 0.25);
      return c;
    },
    { y0: 166, y1: 320 }
  );

  // The meandering stream.
  const yH = 156;
  const yB = 320;
  const streamCenter = (y) => {
    const t = clamp((y - yH) / (yB - yH));
    return 274 + 26 * Math.sin(t * 2.3 + 0.1) * Math.pow(t, 0.75) - 8 * t;
  };
  const streamHalf = (y) => {
    const t = clamp((y - yH) / (yB - yH));
    return 1.4 + 105 * Math.pow(t, 1.38);
  };

  const waterPoly = streamRibbon(yH, yB, streamCenter, streamHalf, 2);
  r.polygon(waterPoly, (lx, ly) => {
    const t = clamp((ly - yH) / (yB - yH));
    const base = sampleStops(
      [
        [0, [145, 205, 206]],
        [0.28, [86, 177, 190]],
        [0.68, [43, 143, 170]],
        [1, [25, 107, 146]],
      ],
      t
    );
    const band = Math.sin(lx * 0.11 + ly * 0.075) * 5 + (fbm2(lx * 0.05, ly * 0.08, seed + 117, 2) - 0.5) * 14;
    return [base[0] + band, base[1] + band * 0.8, base[2] + band * 0.6];
  });

  // Shaded bank edges under the water line.
  for (const side of [-1, 1]) {
    let prev = null;
    for (let y = yH + 2; y <= yB; y += 3) {
      const p = [streamCenter(y) + side * (streamHalf(y) + 2.5), y];
      if (prev) r.line(prev[0], prev[1], p[0], p[1], 4.2 + 3.4 * ((y - yH) / 164), [51, 98, 62], 0.25);
      prev = p;
    }
  }

  // Flow-following ripples and highlights.
  const flowSeg = (y0, frac, length, width, color, alpha) => {
    let px = null;
    let py = null;
    for (let s = 0; s <= 4; s++) {
      const y = y0 + (length * s) / 4;
      const wiggle = 0.035 * Math.sin(s * 1.7 + y0);
      const x = streamCenter(y) + (frac + wiggle) * streamHalf(y);
      if (px !== null) r.line(px, py, x, y, width, color, alpha);
      px = x;
      py = y;
    }
  };
  for (let i = 0; i < 72; i++) {
    const y0 = 160 + rng() * 135;
    const half = streamHalf(y0);
    const frac = (rng() * 2 - 1) * 0.82;
    const len = 3 + half * (0.25 + rng() * 0.5);
    const t = (y0 - yH) / (yB - yH);
    if (rng() < 0.55) flowSeg(y0, frac, len, 0.8 + 1.9 * t, [199, 237, 231], 0.14 + 0.28 * rng());
    else flowSeg(y0, frac, len, 0.8 + 2.1 * t, [22, 92, 124], 0.12 + 0.24 * rng());
  }
  // Bright sun glints on the stream.
  for (let i = 0; i < 22; i++) {
    const y0 = 172 + rng() * 120;
    const half = streamHalf(y0);
    const frac = -0.15 + rng() * 0.45;
    flowSeg(y0, frac, 3 + half * (0.2 + rng() * 0.35), 1.1 + 1.7 * ((y0 - yH) / 164), [246, 251, 232], 0.28 + rng() * 0.32);
  }
  // Foam edges.
  for (const side of [-1, 1]) {
    for (let y = 170; y < 316; y += 7) {
      if (rng() < 0.22) continue;
      const y2 = y + 3 + rng() * 3;
      const x1 = streamCenter(y) + side * (streamHalf(y) - 1.4);
      const x2 = streamCenter(y2) + side * (streamHalf(y2) - 2.2);
      r.line(x1, y, x2, y2, 1.0 + 2.0 * ((y - yH) / 164), [225, 244, 232], 0.3 + rng() * 0.24);
    }
  }

  // Stepping stones / boulders in the stream.
  const stones = [
    [0.37, -0.1, 5.2],
    [0.5, 0.28, 7.2],
    [0.64, -0.32, 9.2],
    [0.79, 0.12, 12.5],
    [0.9, -0.1, 7.5],
  ];
  for (const [t, frac, rr] of stones) {
    const y = yH + t * (yB - yH);
    const x = streamCenter(y) + frac * streamHalf(y);
    r.ellipse(x, y + rr * 0.22, rr * 1.65, rr * 0.75, [26, 87, 114], 0.42, 0.6);
    r.ellipse(x, y + rr * 0.15, rr * 1.55, rr * 0.55, [205, 236, 229], 0.42, 0.6);
    r.ellipse(x, y, rr * 1.25, rr * 0.68, [95, 105, 101], 1, 0.14);
    r.ellipse(x - rr * 0.2, y - rr * 0.22, rr * 0.9, rr * 0.36, [169, 173, 159], 0.82, 0.3);
    r.ellipse(x + rr * 0.35, y + rr * 0.15, rr * 0.55, rr * 0.28, [59, 72, 74], 0.45, 0.4);
  }

  // Foreground framing trees (kept outside the stream corridor).
  drawDeciduousTree(r, 44, 292, 146, [[21, 72, 50], [42, 108, 58], [103, 161, 75]], rng, {
    canopyW: 64,
    trunk: [67, 50, 37],
    density: 34,
  });
  drawDeciduousTree(r, 470, 300, 128, [[24, 74, 48], [49, 112, 60], [114, 168, 79]], rng, {
    canopyW: 56,
    trunk: [66, 48, 35],
    density: 32,
  });
  drawDeciduousTree(r, 424, 244, 64, [[29, 82, 51], [58, 122, 65], [121, 169, 82]], rng, {
    canopyW: 29,
    trunk: [70, 52, 38],
    density: 20,
  });

  // Reeds and cattails on both banks.
  const inStream = (x, y) => Math.abs(x - streamCenter(y)) < streamHalf(y) + 4;
  const cattails = [
    [148, 271],
    [156, 278],
    [166, 272],
    [176, 258],
    [382, 267],
    [392, 277],
    [402, 263],
    [412, 284],
  ];
  for (const [x, y] of cattails) {
    const h = 22 + rng() * 16;
    const lean = (rng() - 0.5) * 10;
    r.line(x, y + 8, x + lean, y - h, 1.7, [69, 117, 61], 0.9);
    r.line(x + lean * 0.95, y - h + 2, x + lean * 1.02, y - h - 5, 3.8, [92, 61, 39], 0.95);
  }
  const reedSpots = [
    [142, 274, 12, 66],
    [150, 285, 14, 62],
    [376, 276, 14, 62],
    [388, 290, 16, 60],
  ];
  for (const [cx, cy, count, span] of reedSpots) {
    for (let i = 0; i < count; i++) {
      const bx = cx + (rng() - 0.5) * span;
      const by = cy + rng() * 18;
      if (inStream(bx, by)) continue;
      const h = 16 + rng() * 22;
      r.line(bx, by, bx + (rng() - 0.5) * 12, by - h, 1.2 + rng() * 0.8, rng() < 0.5 ? [91, 138, 66] : [59, 113, 62], 0.7 + rng() * 0.25);
    }
  }

  // Grass blades and flowers on the banks.
  for (let i = 0; i < 430; i++) {
    const y = 224 + Math.pow(rng(), 0.74) * 96;
    const x = rng() * 520 - 4;
    if (inStream(x, y)) continue;
    const len = 3 + ((y - 218) / 102) * 8 * (0.45 + rng() * 0.7);
    r.line(x, y, x + (rng() - 0.5) * len * 0.9, y - len, 0.8 + rng() * 1.2, rng() < 0.4 ? [161, 192, 95] : rng() < 0.72 ? [103, 166, 78] : [48, 113, 58], 0.34 + rng() * 0.36);
  }
  const flowerCols = [
    [255, 250, 232],
    [255, 220, 91],
    [255, 178, 191],
    [216, 191, 250],
  ];
  for (let i = 0; i < 42; i++) {
    const y = 246 + Math.pow(rng(), 0.72) * 68;
    const x = rng() * 500 + 6;
    if (inStream(x, y) || (x > 135 && x < 190 && y > 250) || (x > 368 && x < 425 && y > 250)) continue;
    const rr = 1.1 + ((y - 240) / 80) * 1.4;
    const c = flowerCols[Math.floor(rng() * flowerCols.length)];
    r.ellipse(x, y, rr * 1.1, rr * 0.75, c, 0.9, 0.22);
    r.ellipse(x, y, rr * 0.4, rr * 0.4, [243, 182, 55], 1, 0.2);
  }

  // Bush clusters at the outer edges.
  for (const [cx, cy, sc] of [
    [18, 289, 22],
    [496, 294, 24],
  ]) {
    for (let i = 0; i < 18; i++) {
      const ox = (rng() - 0.5) * sc * 2.2;
      const oy = (rng() - 0.5) * sc * 0.9;
      const rr = sc * (0.32 + rng() * 0.3);
      const sun = clamp(0.55 - oy / (sc * 1.4) - ox / (sc * 2.2) + (rng() - 0.5) * 0.3);
      r.ellipse(cx + ox, cy + oy, rr * 1.25, rr, mix([29, 83, 50], [95, 151, 74], sun), 0.92, 0.15);
    }
  }

  drawBirds(
    r,
    [
      [246, 59, 4.8],
      [266, 49, 3.7],
      [281, 65, 3.0],
    ],
    [44, 77, 91],
    0.6
  );

  r.vignette(0.13);
  r.grain(1.5);
  return r.toRGBBuffer();
}

function renderDesert(seed) {
  const r = new Raster(THUMB_WIDTH, THUMB_HEIGHT, SUPERSAMPLE, seed);
  const rng = mulberry32(seed ^ 0xde5e471);

  r.fillVertical([
    [0, [32, 92, 158]],
    [0.17, [82, 144, 191]],
    [0.33, [195, 198, 180]],
    [0.45, [252, 211, 154]],
    [0.5, [255, 186, 112]],
    [0.56, [237, 164, 94]],
    [1, [139, 74, 57]],
  ]);

  r.radialGlow(359, 97, 146, [255, 220, 154], 0.58, 2.05);
  r.radialGlow(359, 97, 54, [255, 244, 199], 0.8, 2.0);
  r.ellipse(359, 97, 19, 19, [255, 247, 208], 0.98, 0.14);

  for (const [cx, cy, sc, a] of [
    [84, 67, 32, 0.35],
    [196, 104, 22, 0.28],
    [462, 56, 28, 0.3],
    [284, 57, 18, 0.24],
  ]) {
    drawCloud(r, cx, cy, sc, rng, [255, 232, 199], [203, 153, 125], a);
  }

  // Distant mesa.
  const mesaTop = (x) => {
    const plateau = smoothstep(26, 58, x) * (1 - smoothstep(128, 160, x));
    return 164 - 22 * plateau - 9 * Math.exp(-Math.pow((x - 96) / 48, 2)) + 2.4 * Math.sin(x / 9) * plateau;
  };
  r.fillBelow(
    mesaTop,
    (lx, ly, top, depth) => {
      const strata = 0.5 + 0.5 * Math.sin(ly * 0.55 + fbm1(lx * 0.05, seed + 121) * 2.0);
      const base = mix([193, 127, 88], [151, 96, 84], clamp(depth / 28));
      return mix(base, [211, 148, 102], strata * 0.18);
    },
    { x0: 18, x1: 172, y0: 135, y1: 174 }
  );

  // Far dune.
  const farTop = (x) => 176 + 8 * Math.sin(x / 49 + 0.3) - 7 * Math.sin(x / 112 + 0.5) + 2 * Math.sin(x / 17);
  r.fillBelow(
    farTop,
    (lx, ly, top, depth, slope) => {
      const lit = clamp(-slope * 0.95, -1, 1);
      let c = lit >= 0 ? mix([202, 138, 96], [242, 193, 128], lit * 0.9) : mix([164, 101, 79], [204, 139, 95], 1 + lit * 0.8);
      return mix(c, [211, 145, 97], clamp(depth / 55) * 0.3);
    },
    { y0: 150, y1: 260 }
  );

  // Mid dune.
  const midTop = (x) => 207 + 20 * Math.sin(x / 77 + 1.15) + 8 * Math.sin(x / 31 + 0.3) + 1.8 * Math.sin(x / 13);
  r.fillBelow(
    midTop,
    (lx, ly, top, depth, slope) => {
      const lit = clamp(0.5 - slope * 1.02, 0, 1);
      let c = mix([162, 91, 68], [243, 188, 111], smoothstep(0.12, 0.88, lit));
      c = mix(c, [154, 82, 64], clamp(depth / 110) * 0.32);
      const ripple = Math.sin(lx * 0.42 + ly * 1.4 + fbm1(lx * 0.025, seed + 127) * 5.0) * 4.2;
      return [c[0] + ripple, c[1] + ripple * 0.75, c[2] + ripple * 0.55];
    },
    { y0: 162, y1: 330 }
  );

  // Main foreground dune.
  const frontTop = (x) =>
    258 -
    64 * Math.exp(-Math.pow((x - 280) / 128, 2)) +
    15 * Math.sin(x / 74 + 0.9) +
    4 * (fbm1(x * 0.04, seed + 129) - 0.5);
  r.fillBelow(
    frontTop,
    (lx, ly, top, depth, slope) => {
      const lit = clamp(0.5 - slope * 0.96, 0, 1);
      let c = mix([137, 72, 57], [241, 181, 102], smoothstep(0.1, 0.9, lit));
      c = mix(c, [122, 64, 55], clamp((depth - 34) / 130) * 0.58);
      const tex = (fbm2(lx * 0.055, ly * 0.07, seed + 131, 3) - 0.5) * 15;
      c = [c[0] + tex, c[1] + tex * 0.82, c[2] + tex * 0.62];
      const ripple = Math.sin(lx * 0.34 + ly * 1.7 + fbm1(lx * 0.028, seed + 133) * 4.4);
      if (lit > 0.45) c = mix(c, [255, 218, 150], clamp(ripple - 0.55) * 0.2);
      else c = mix(c, [102, 53, 51], clamp(ripple - 0.45) * 0.18);
      return c;
    },
    { y0: 160, y1: 320 }
  );

  // Warm crest highlight along the main dune.
  let prevCrest = null;
  for (let x = 0; x <= 512; x += 4) {
    const p = [x, frontTop(x) + 1.2];
    if (prevCrest) {
      const isCrest = x > 190 && x < 390;
      r.line(prevCrest[0], prevCrest[1], p[0], p[1], isCrest ? 2.2 : 1.2, [255, 216, 146], isCrest ? 0.42 : 0.2);
    }
    prevCrest = p;
  }

  // Wind ripples drawn on the foreground dune faces.
  for (let i = 0; i < 34; i++) {
    const x0 = rng() * 470 + 10;
    const y0 =frontTop(x0) + 14 + rng() * 86;
    const len = 32 + rng() * 72;
    const c = rng() < 0.58 ? [255, 221, 154] : [116, 58, 50];
    const a = 0.1 + rng() * 0.12;
    let px = x0;
    let py = y0;
    for (let s = 1; s <= 8; s++) {
      const t = s / 8;
      const nx = x0 + len * t;
      const ny = y0 + 7 * Math.sin(t * Math.PI) + 2.2 * Math.sin(t * 8 + i);
      if (ny > 317 || nx > 508) break;
      if (ny > frontTop(nx) + 3) r.line(px, py, nx, ny, 1.0 + rng() * 0.8, c, a);
      px = nx;
      py = ny;
    }
  }

  // Saguaro cacti on the left foreground.
  drawSaguaro(r, 82, frontTop(82) + 2, 54);
  drawSaguaro(r, 118, frontTop(118) + 2, 36);

  // Dry desert shrub on the right foreground.
  const shrubX = 418;
  const shrubY = frontTop(shrubX) + 22;
  r.ellipse(shrubX + 6, shrubY + 2, 24, 5, [104, 57, 48], 0.34, 0.7);
  for (let i = 0; i < 26; i++) {
    const a = -Math.PI * (0.12 + rng() * 0.76);
    const len = 10 + rng() * 20;
    const bx = shrubX + (rng() - 0.5) * 16;
    r.line(bx, shrubY, bx + Math.cos(a) * len, shrubY + Math.sin(a) * len, 1.2 + rng() * 1.0, rng() < 0.45 ? [107, 87, 56] : [146, 110, 63], 0.76);
  }
  for (let i = 0; i < 8; i++) {
    const x = 388 + rng() * 98;
    const y = 292 + rng() * 22;
    const rr = 1.2 + rng() * 2.4;
    r.ellipse(x, y, rr * 1.35, rr * 0.72, rng() < 0.5 ? [109, 63, 51] : [171, 106, 71], 0.75, 0.35);
  }

  // Subtle heat shimmer near the horizon.
  for (let i = 0; i < 7; i++) {
    const y = 158 + i * 5 + rng() * 2;
    r.line(rng() * 120, y, 380 + rng() * 120, y + (rng() - 0.5) * 2, 2.2, [255, 229, 184], 0.07 + rng() * 0.05);
  }

  drawBirds(
    r,
    [
      [230, 54, 5.4],
      [251, 43, 4.0],
      [268, 58, 3.2],
    ],
    [65, 66, 69],
    0.6
  );

  r.vignette(0.15);
  r.grain(1.7);
  return r.toRGBBuffer();
}

function renderAutumn(seed) {
  const r = new Raster(THUMB_WIDTH, THUMB_HEIGHT, SUPERSAMPLE, seed);
  const rng = mulberry32(seed ^ 0xa07a4a11);

  r.fillVertical([
    [0, [38, 98, 164]],
    [0.2, [93, 150, 195]],
    [0.37, [192, 190, 174]],
    [0.46, [251, 211, 159]],
    [0.52, [255, 176, 107]],
    [0.6, [101, 68, 46]],
    [1, [57, 38, 28]],
  ]);

  r.radialGlow(414, 69, 132, [255, 224, 160], 0.58, 2.05);
  r.radialGlow(414, 69, 40, [255, 246, 208], 0.76, 2.0);
  r.ellipse(414, 69, 15, 15, [255, 248, 214], 0.96, 0.14);

  for (const [cx, cy, sc, a] of [
    [82, 70, 35, 0.58],
    [170, 52, 23, 0.44],
    [304, 86, 29, 0.46],
    [466, 104, 24, 0.48],
    [254, 38, 18, 0.32],
  ]) {
    drawCloud(r, cx, cy, sc, rng, [255, 229, 200], [189, 151, 145], a);
  }

  // Far hills in warm violet/amber haze.
  const farTop = (x) =>
    166 -
    31 * Math.exp(-Math.pow((x - 92) / 96, 2)) -
    23 * Math.exp(-Math.pow((x - 424) / 112, 2)) +
    7 * Math.sin(x / 43 + 1.0) +
    4 * (fbm1(x * 0.04, seed + 141) - 0.5);
  r.fillBelow(
    farTop,
    (lx, ly, top, depth, slope) => {
      const base = mix([185, 128, 91], [117, 92, 107], clamp(depth / 40));
      return mix(base, [232, 171, 105], clamp(-slope * 0.35) * 0.4);
    },
    { y0: 118, y1: 220 }
  );

  // Mid hill covered in a mosaic of autumn canopy colour.
  const midTop = (x) => 186 + 12 * Math.sin(x / 62 + 0.6) + 6 * Math.sin(x / 27 + 1.4) - 0.012 * (x - 210);
  r.fillBelow(
    midTop,
    (lx, ly, top, depth, slope) => {
      let c = mix([195, 143, 82], [137, 88, 60], clamp(depth / 62));
      c = mix(c, [225, 163, 89], clamp((fbm2(lx * 0.06, ly * 0.07, seed + 143, 3) - 0.5) * 1.6) * 0.3);
      return c;
    },
    { y0: 150, y1: 290 }
  );
  const autumnBlobs = [
    [202, 111, 53],
    [176, 72, 43],
    [224, 153, 57],
    [151, 91, 47],
    [133, 86, 55],
    [235, 177, 77],
  ];
  for (let i = 0; i < 260; i++) {
    const x = rng() * 512;
    const base = midTop(x);
    const y = base + 3 + Math.pow(rng(), 0.8) * 42;
    const depthK = clamp((y - base) / 42);
    const rr = 3.2 + rng() * 5.6 + depthK * 2.2;
    const c = autumnBlobs[Math.floor(rng() * autumnBlobs.length)];
    const shade = 1 - depthK * 0.22 + (rng() - 0.5) * 0.14;
    r.ellipse(x, y, rr * 1.3, rr * 0.82, scaleColor(c, shade), 0.58 + rng() * 0.28, 0.22);
  }
  // A few far trees with trunks showing.
  for (const [x, h, pal] of [
    [52, 42, [97, 42, 34, 190, 81, 44, 230, 139, 63]],
    [138, 34, [110, 47, 32, 199, 92, 43, 236, 158, 65]],
    [474, 44, [120, 65, 29, 216, 128, 40, 246, 189, 78]],
  ]) {
    const baseY = midTop(x) + 5;
    drawDeciduousTree(r, x, baseY, h, [[pal[0], pal[1], pal[2]], [pal[3], pal[4], pal[5]], [pal[6], pal[7], pal[8]]], rng, {
      canopyW: h * 0.46,
      trunk: [69, 45, 34],
      density: 16,
      alpha: 0.92,
    });
  }

  // Foreground amber hill.
  const frontTop = (x) =>
    234 + 15 * Math.sin(x / 82 + 2.0) + 6 * Math.sin(x / 33 + 0.4) + 0.018 * (x - 256) + 2 * Math.sin(x / 13);
  r.fillBelow(
    frontTop,
    (lx, ly, top, depth, slope) => {
      const n = fbm2(lx * 0.045, ly * 0.06, seed + 147, 3);
      let c = mix([197, 141, 66], [146, 93, 49], clamp(depth / 42));
      c = mix(c, [90, 57, 38], clamp((depth - 30) / 86) * 0.82);
      c = mix(c, [228, 177, 82], clamp((n - 0.52) * 1.7) * 0.3);
      c = mix(c, [242, 196, 109], clamp(-slope * 0.35) * 0.26);
      return c;
    },
    { y0: 205, y1: 320 }
  );

  // Winding path through the autumn clearing.
  const pathCenter = (y) => {
    const t = clamp((y - 204) / 116);
    return 315 - 60 * t + 11 * Math.sin(t * 3.05);
  };
  const pathHalf = (y) => 1.2 + 30 * Math.pow(clamp((y - 204) / 116), 1.3);
  r.polygon(
    streamRibbon(204, 320, pathCenter, pathHalf, 2),
    (lx, ly) => {
      const t = clamp((ly - 204) / 116);
      const n = (fbm2(lx * 0.12, ly * 0.12, seed + 149, 2) - 0.5) * 17;
      const base = mix([224, 196, 148], [158, 112, 75], t * 0.86);
      return [base[0] + n, base[1] + n * 0.85, base[2] + n * 0.65];
    }
  );
  // Dappled light and edge shading on the path.
  for (let i = 0; i < 16; i++) {
    const y = 220 + rng() * 96;
    const x = pathCenter(y) + (rng() * 2 - 1) * pathHalf(y) * 0.65;
    r.ellipse(x, y, 5 + rng() * 10, 2 + rng() * 3.2, [255, 225, 158], 0.14 + rng() * 0.12, 0.7);
  }
  for (const side of [-1, 1]) {
    let prev = null;
    for (let y = 208; y <= 320; y += 4) {
      const p = [pathCenter(y) + side * (pathHalf(y) + 1.0), y];
      if (prev) r.line(prev[0], prev[1], p[0], p[1], 1.8, [92, 57, 36], 0.28);
      prev = p;
    }
  }
  const inPath = (x, y) => y >= 203 && Math.abs(x - pathCenter(y)) < pathHalf(y) + 2.2;

  // Golden grass on the foreground hill.
  for (let i = 0; i < 420; i++) {
    const y = 238 + Math.pow(rng(), 0.76) * 82;
    const x = rng() * 520 - 4;
    if (inPath(x, y)) continue;
    const len = 2.5 + ((y - 235) / 85) * 8 * (0.45 + rng() * 0.7);
    const c = rng() < 0.35 ? [232, 184, 88] : rng() < 0.68 ? [194, 139, 64] : rng() < 0.88 ? [141, 89, 48] : [100, 62, 39];
    r.line(x, y, x + (rng() - 0.5) * len, y - len, 0.8 + rng() * 1.1, c, 0.34 + rng() * 0.34);
  }

  // Three hero trees in autumn palettes.
  drawDeciduousTree(r, 98, frontTop(98) + 5, 138, [[106, 35, 32], [196, 64, 36], [241, 140, 57]], rng, {
    canopyW: 65,
    trunk: [66, 43, 33],
    density: 36,
  });
  drawDeciduousTree(r, 421, frontTop(421) + 4, 108, [[127, 70, 28], [222, 143, 42], [250, 201, 86]], rng, {
    canopyW: 52,
    trunk: [70, 48, 35],
    density: 32,
  });
  drawDeciduousTree(r, 351, frontTop(351) + 2, 64, [[115, 45, 33], [190, 83, 43], [232, 150, 65]], rng, {
    canopyW: 31,
    trunk: [69, 46, 34],
    density: 22,
  });

  // Fallen leaf litter on the hill (skip path).
  const leafCols = [
    [232, 145, 57],
    [206, 88, 42],
    [244, 187, 76],
    [171, 66, 39],
    [191, 111, 48],
    [251, 209, 105],
  ];
  for (let i = 0; i < 180; i++) {
    const y = 226 + Math.pow(rng(), 0.7) * 93;
    const x = rng() * 512;
    if (inPath(x, y)) continue;
    const k = clamp((y - 220) / 100);
    const len = 1.8 + 3.4 * k * (0.5 + rng());
    const a = rng() * Math.PI;
    r.line(x, y, x + Math.cos(a) * len, y + Math.sin(a) * len * 0.45, 1.1 + rng() * 1.2 * k, leafCols[Math.floor(rng() * leafCols.length)], 0.54 + rng() * 0.34);
  }

  // Falling leaves drifting through the scene.
  for (let i = 0; i < 62; i++) {
    const x = rng() * 512;
    const y = 40 + rng() * 242;
    const len = 2.8 + rng() * 4.2;
    const a = rng() * Math.PI * 2;
    const c = leafCols[Math.floor(rng() * leafCols.length)];
    r.line(x, y, x + Math.cos(a) * len, y + Math.sin(a) * len, 1.6 + rng() * 1.3, c, 0.62 + rng() * 0.3);
  }

  drawBirds(
    r,
    [
      [262, 50, 5.2],
      [284, 40, 3.8],
      [300, 56, 3.1],
      [238, 64, 2.8],
    ],
    [52, 61, 75],
    0.58
  );

  r.vignette(0.16);
  r.grain(1.6);
  return r.toRGBBuffer();
}

function renderForest(seed) {
  const r = new Raster(THUMB_WIDTH, THUMB_HEIGHT, SUPERSAMPLE, seed);
  const rng = mulberry32(seed ^ 0xf04e57);

  r.fillVertical([
    [0, [63, 118, 128]],
    [0.3, [132, 174, 158]],
    [0.48, [190, 208, 174]],
    [0.58, [114, 150, 111]],
    [1, [20, 44, 31]],
  ]);
  r.radialGlow(390, 28, 215, [255, 243, 180], 0.5, 2.0);
  r.radialGlow(390, 28, 70, [255, 249, 214], 0.62, 2.0);

  // Soft far ridge and mist.
  const farTop = (x) => 205 - 18 * Math.sin(x / 72 + 0.6) - 9 * Math.sin(x / 29 + 1.3);
  r.fillBelow(
    farTop,
    (lx, ly, top, depth) => mix([115, 151, 123], [75, 116, 94], clamp(depth / 80)),
    { y0: 165, y1: 300 }
  );

  // Far tree silhouettes in atmospheric haze.
  for (let i = 0; i < 38; i++) {
    const x = -6 + i * 14.2 + (rng() - 0.5) * 9;
    const h = 48 + rng() * 62;
    const baseY = 208 + rng() * 10;
    const c = mix([102, 140, 118], [125, 158, 128], rng() * 0.5);
    drawPine(r, x, baseY, h, h * 0.32, [c, mix(c, [166, 190, 150], 0.25)], { alpha: 0.58, tiers: 4, trunk: [84, 103, 86] });
  }
  // Mist bands.
  for (const [cx, cy, rx, ry, a] of [
    [110, 184, 128, 15, 0.2],
    [306, 198, 175, 17, 0.24],
    [458, 188, 112, 13, 0.17],
    [220, 222, 160, 14, 0.16],
  ]) {
    r.ellipse(cx, cy, rx, ry, [225, 233, 205], a, 0.95);
  }

  // Mid-ground pines left and right, leaving a lit clearing in the centre.
  const midPines = [
    [18, 66, 112, 0.92],
    [54, 84, 134, 0.94],
    [96, 74, 126, 0.92],
    [136, 62, 108, 0.88],
    [176, 56, 94, 0.84],
    [212, 42, 76, 0.78],
    [316, 46, 82, 0.8],
    [348, 68, 112, 0.88],
    [386, 58, 102, 0.88],
    [428, 82, 132, 0.93],
    [468, 72, 120, 0.92],
    [500, 88, 138, 0.95],
  ];
  for (const [x, h, w, a] of midPines) {
    const baseY = 274 + (rng() - 0.5) * 22;
    const palette = [
      [31, 74, 57],
      [45, 91, 66],
      [67, 111, 74],
    ];
    drawPine(r, x, baseY, h, w * 0.46, palette, { alpha: a, tiers: 5, trunk: [48, 45, 35] });
  }

  // Forest floor.
  const floorTop = (x) => 251 + 11 * Math.sin(x / 67 + 0.8) + 5 * Math.sin(x / 23 + 1.2) + 2 * Math.sin(x / 11);
  r.fillBelow(
    floorTop,
    (lx, ly, top, depth, slope) => {
      const n = fbm2(lx * 0.05, ly * 0.075, seed + 151, 3);
      let c = mix([77, 111, 67], [48, 84, 53], clamp(depth / 26));
      c = mix(c, [24, 52, 36], clamp((depth - 18) / 64) * 0.88);
      c = mix(c, [117, 135, 75], clamp((n - 0.55) * 1.8) * 0.28);
      c = mix(c, [26, 54, 37], clamp((0.43 - n) * 2.0) * 0.28);
      c = mix(c, [166, 166, 93], clamp(-slope * 0.3) * 0.16);
      return c;
    },
    { y0: 232, y1: 320 }
  );

  // Winding path into the clearing.
  const pathCenter = (y) => {
    const t = clamp((y - 236) / 84);
    return 274 + 11 * Math.sin(t * 3.0) + 31 * t;
  };
  const pathHalf = (y) => 1.3 + 35 * Math.pow(clamp((y - 236) / 84), 1.26);
  r.polygon(
    streamRibbon(236, 320, pathCenter, pathHalf, 2),
    (lx, ly) => {
      const t = clamp((ly - 236) / 84);
      const n = (fbm2(lx * 0.11, ly * 0.11, seed + 153, 2) - 0.5) * 16;
      const base = mix([150, 141, 103], [79, 74, 55], t * 0.88);
      return [base[0] + n, base[1] + n * 0.9, base[2] + n * 0.65];
    }
  );
  // Dappled sunlight spots on the path.
  for (const [x, y, rx, ry, a] of [
    [279, 251, 9, 3, 0.28],
    [293, 268, 14, 4, 0.22],
    [269, 283, 11, 4, 0.18],
    [316, 299, 18, 5, 0.2],
    [285, 310, 12, 4, 0.14],
  ]) {
    r.ellipse(x, y, rx, ry, [246, 225, 153], a, 0.75);
  }

  // Light shafts descending from the upper-right canopy gap.
  for (const [poly, a] of [
    [[[392, 0], [420, 0], [304, 320], [214, 320]], 0.095],
    [[[366, 0], [386, 0], [196, 286], [136, 282]], 0.07],
    [[[423, 0], [443, 0], [402, 320], [330, 320]], 0.065],
  ]) {
    r.polygon(poly, [255, 241, 174], a);
  }

  // Foreground framing trunks and roots.
  for (const [x, w, lean, shade] of [
    [20, 31, -6, 0.93],
    [492, 36, 7, 0.96],
  ]) {
    const topX = x + lean;
    r.polygon(
      [
        [topX - w * 0.52, -10],
        [topX + w * 0.52, -10],
        [x + w * 0.62, 336],
        [x - w * 0.62, 336],
      ],
      (lx, ly) => {
        const ridge = 0.5 + 0.5 * Math.sin(lx * 0.9 + fbm1(ly * 0.04, seed + 157) * 4.5);
        const base = mix([32, 43, 32], [68, 69, 48], ridge * 0.5);
        const lightSide = x < 256 ? clamp((lx - (x - w * 0.5)) / w) * 0.14 : clamp(((x + w * 0.5) - lx) / w) * 0.2;
        return mix(base, [171, 157, 101], lightSide * (0.4 + ridge * 0.6));
      },
      shade
    );
    // Bark fissures.
    for (let i = 0; i < 9; i++) {
      const ox = (rng() - 0.5) * w * 0.72;
      const y0 = rng() * 250;
      const len = 26 + rng() * 88;
      r.line(x + ox + lean * (1 - y0 / 320), y0, x + ox + (rng() - 0.5) * 5 + lean * (1 - (y0 + len) / 320), y0 + len, 1.1 + rng() * 1.7, rng() < 0.5 ? [20, 31, 25] : [98, 91, 62], 0.38 + rng() * 0.22);
    }
    // Root flare.
    r.polygon(
      [
        [x - w * 0.5, 286],
        [x - w * 1.2, 318],
        [x - w * 0.35, 320],
        [x + w * 0.25, 300],
      ],
      [31, 42, 31],
      0.88
    );
  }

  // Hanging canopy masses across the top, with a gap for the light.
  const canopyCols = [
    [25, 60, 43],
    [40, 80, 52],
    [62, 102, 62],
    [88, 124, 74],
  ];
  for (let i = 0; i < 76; i++) {
    const x = rng() * 540 - 14;
    const y = -18 + rng() * 84 - 18 * Math.exp(-Math.pow((x - 390) / 70, 2));
    const rr = 18 + rng() * 30;
    const sun = clamp(0.58 - (y - 25) / 105 - (x - 390) / 520 + (rng() - 0.5) * 0.24);
    const c = canopyCols[Math.min(3, Math.max(0, Math.floor(sun * 4 + rng() * 0.6)))];
    r.ellipse(x, y, rr * 1.35, rr * 0.8, c, 0.76 + rng() * 0.18, 0.24);
  }
  // Bright leaf glints at the canopy gap.
  for (let i = 0; i < 28; i++) {
    const x = 335 + rng() * 155;
    const y = -4 + rng() * 62;
    const rr = 2 + rng() * 4.2;
    r.ellipse(x, y, rr * 1.4, rr * 0.8, rng() < 0.5 ? [158, 174, 95] : [244, 235, 163], 0.42 + rng() * 0.32, 0.35);
  }

  // Ferns and undergrowth in the foreground corners.
  const fernCols = [
    [43, 88, 55],
    [62, 111, 62],
    [92, 136, 72],
  ];
  for (const [x, y, len, ang] of [
    [26, 306, 64, -0.85],
    [70, 312, 54, -0.55],
    [102, 318, 48, -0.3],
    [474, 314, 58, -2.25],
    [440, 320, 48, -2.55],
    [392, 322, 40, -2.85],
  ]) {
    drawFern(r, x, y, len, ang, fernCols[Math.floor(rng() * fernCols.length)], rng, 0.9);
  }

  // Small mushrooms near the left root.
  for (const [x, y, s] of [
    [84, 311, 1],
    [96, 315, 0.72],
  ]) {
    r.line(x, y, x, y - 8 * s, 2.3 * s, [223, 208, 174], 0.9);
    r.ellipse(x, y - 8 * s, 6.2 * s, 3.8 * s, [173, 62, 45], 0.95, 0.14);
    r.ellipse(x - 2.2 * s, y - 9.2 * s, 1.2 * s, 0.9 * s, [248, 235, 200], 0.9, 0.2);
    r.ellipse(x + 2.4 * s, y - 8.4 * s, 1.0 * s, 0.8 * s, [248, 235, 200], 0.9, 0.2);
  }

  // Fireflies / sunlit motes in the clearing.
  for (let i = 0; i < 42; i++) {
    const x = 220 + rng() * 230;
    const y = 150 + rng() * 155;
    const rr = 0.9 + rng() * 1.9;
    const a = 0.38 + rng() * 0.45;
    r.ellipse(x, y, rr * 3.4, rr * 3.4, [255, 237, 156], a * 0.2, 0.96);
    r.ellipse(x, y, rr, rr, [255, 244, 178], a, 0.5);
  }

  r.vignette(0.2);
  r.grain(1.7);
  return r.toRGBBuffer();
}

// ===========================================================================
// 5. Scene definitions (the single source of truth for manifests)
// ===========================================================================

const OCEAN_CAPS = { sky: true, ocean: true, river_lake: false, season: false, wind: true, foliage_scale: false };
const LAND_CAPS = { sky: true, ocean: false, river_lake: false, season: true, wind: true, foliage_scale: true };
const DRY_CAPS = { sky: true, ocean: false, river_lake: false, season: false, wind: true, foliage_scale: false };
const RIVER_CAPS = { sky: true, ocean: false, river_lake: true, season: true, wind: true, foliage_scale: true };
const SNOW_CAPS = { sky: true, ocean: false, river_lake: false, season: true, wind: true, foliage_scale: false };

const SCENES = [
  {
    slug: 'basic_ocean',
    title: 'Basic - Ocean',
    description: 'A lightweight open-ocean starter scene with a calm glass sea, gentle swell and a warm horizon.',
    ground_type: 'ocean',
    ocean_enabled: true,
    capabilities: OCEAN_CAPS,
    water: { water_mode: 0, water_level: 20.0, wave_height: 0.48, glass_sea: 0.35 },
    render: renderOcean,
    seed: 101,
  },
  {
    slug: 'basic_grass',
    title: 'Basic - Grass',
    description: 'A lightweight rolling-grassland starter scene with open skies, wildflowers and gentle wind.',
    ground_type: 'grassland',
    ocean_enabled: false,
    capabilities: LAND_CAPS,
    render: renderGrass,
    seed: 202,
  },
  {
    slug: 'basic_slopes',
    title: 'Basic - Slopes',
    description: 'A lightweight alpine-slope starter scene with layered peaks, snow-capped ridges and a green valley.',
    ground_type: 'alpine',
    ocean_enabled: false,
    capabilities: LAND_CAPS,
    render: renderSlopes,
    seed: 303,
  },
  {
    slug: 'basic_snow',
    title: 'Basic - Snow',
    description: 'A lightweight snowy starter scene with frosted peaks, wind-carved snowfields and winter weather.',
    ground_type: 'snow',
    ocean_enabled: false,
    capabilities: SNOW_CAPS,
    env_settings: { season_mode: 3, weather_mode: 3 },
    render: renderSnow,
    seed: 404,
  },
  {
    slug: 'basic_stream',
    title: 'Basic - Stream',
    description: 'A lightweight meadow-stream starter scene with a winding stream, stepping stones and lush banks.',
    ground_type: 'stream',
    ocean_enabled: false,
    capabilities: RIVER_CAPS,
    water: { water_mode: 2, water_level: 20.0, wave_height: 0.18 },
    render: renderStream,
    seed: 505,
  },
  {
    slug: 'basic_desert',
    title: 'Basic - Desert',
    description: 'A lightweight sunlit desert starter scene with warm dunes, wind ripples and saguaro cacti.',
    ground_type: 'desert',
    ocean_enabled: false,
    capabilities: DRY_CAPS,
    render: renderDesert,
    seed: 606,
  },
  {
    slug: 'basic_autumn',
    title: 'Basic - Autumn',
    description: 'A lightweight autumn starter scene with amber hills, red-gold maples and drifting leaves.',
    ground_type: 'autumn',
    ocean_enabled: false,
    capabilities: LAND_CAPS,
    env_settings: { season_mode: 2 },
    render: renderAutumn,
    seed: 707,
  },
  {
    slug: 'basic_forest',
    title: 'Basic - Forest',
    description: 'A lightweight woodland starter scene with layered pines, soft mist, ferns and shafts of sunlight.',
    ground_type: 'forest',
    ocean_enabled: false,
    capabilities: LAND_CAPS,
    render: renderForest,
    seed: 808,
  },
];

function buildManifest(scene) {
  const manifest = {
    format: 'inrealm-scene-pack',
    formatVersion: 1,
    scene: {
      id: scene.slug,
      title: scene.title,
      description: scene.description,
    },
    ground_type: scene.ground_type,
    ocean_enabled: scene.ocean_enabled,
    capabilities: {
      sky: scene.capabilities.sky,
      ocean: scene.capabilities.ocean,
      river_lake: scene.capabilities.river_lake,
      season: scene.capabilities.season,
      wind: scene.capabilities.wind,
      foliage_scale: scene.capabilities.foliage_scale,
    },
  };
  if (scene.env_settings) {
    manifest.env_settings = { ...scene.env_settings };
  }
  manifest.content = {
    models: [],
    thumbnail: 'thumbnails/preview.jpg',
  };
  if (scene.water) {
    manifest.content.water = 'water/water.json';
  }
  return manifest;
}

function serializeWater(water) {
  // Preserve the literal 20.0 spelling requested by the spec while remaining valid JSON.
  return `${JSON.stringify(water, null, 2).replace(/"water_level": 20(?=\s*[,}])/, '"water_level": 20.0')}\n`;
}

// ===========================================================================
// 6. Baseline JPEG encoder (YCbCr 4:2:0, standard Huffman tables)
// ===========================================================================

const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];

const STD_LUMA_Q = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];

const STD_CHROMA_Q = [
  17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
];

const DC_LUMA_BITS = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const DC_LUMA_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const AC_LUMA_BITS = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125];
const AC_LUMA_VALS = [
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08,
  0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
  0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
  0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
  0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6,
  0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
  0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
];
const DC_CHROMA_BITS = [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
const DC_CHROMA_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const AC_CHROMA_BITS = [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 119];
const AC_CHROMA_VALS = [
  0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91,
  0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0, 0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
  0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
  0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
  0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4,
  0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
  0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
];

function buildHuffmanTable(bits, values) {
  const expected = bits.reduce((a, b) => a + b, 0);
  if (expected !== values.length) {
    throw new Error(`Huffman table mismatch: bits=${expected}, values=${values.length}`);
  }
  const table = new Map();
  let code = 0;
  let idx = 0;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < bits[len - 1]; i++) {
      table.set(values[idx++], { code, len });
      code++;
    }
    code <<= 1;
  }
  return table;
}

const H_DC_LUMA = buildHuffmanTable(DC_LUMA_BITS, DC_LUMA_VALS);
const H_AC_LUMA = buildHuffmanTable(AC_LUMA_BITS, AC_LUMA_VALS);
const H_DC_CHROMA = buildHuffmanTable(DC_CHROMA_BITS, DC_CHROMA_VALS);
const H_AC_CHROMA = buildHuffmanTable(AC_CHROMA_BITS, AC_CHROMA_VALS);

const DCT_COS = Array.from({ length: 8 }, (_, x) => Array.from({ length: 8 }, (_, u) => Math.cos(((2 * x + 1) * u * Math.PI) / 16)));
const DCT_C = [1 / Math.SQRT2, 1, 1, 1, 1, 1, 1, 1];

function fdctBlock(block, out, tmp) {
  for (let y = 0; y < 8; y++) {
    for (let u = 0; u < 8; u++) {
      let s = 0;
      for (let x = 0; x < 8; x++) s += block[y * 8 + x] * DCT_COS[x][u];
      tmp[y * 8 + u] = s;
    }
  }
  for (let v = 0; v < 8; v++) {
    for (let u = 0; u < 8; u++) {
      let s = 0;
      for (let y = 0; y < 8; y++) s += tmp[y * 8 + u] * DCT_COS[y][v];
      out[v * 8 + u] = 0.25 * DCT_C[u] * DCT_C[v] * s;
    }
  }
}

class JpegBitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.n = 0;
  }

  write(code, len) {
    for (let i = len - 1; i >= 0; i--) {
      this.acc = (this.acc << 1) | ((code >> i) & 1);
      this.n++;
      if (this.n === 8) {
        this.bytes.push(this.acc);
        if (this.acc === 0xff) this.bytes.push(0x00);
        this.acc = 0;
        this.n = 0;
      }
    }
  }

  finish() {
    if (this.n > 0) {
      const pad = 8 - this.n;
      this.acc = (this.acc << pad) | ((1 << pad) - 1);
      this.bytes.push(this.acc);
      if (this.acc === 0xff) this.bytes.push(0x00);
      this.acc = 0;
      this.n = 0;
    }
    return Buffer.from(this.bytes);
  }
}

function jpegCategory(v) {
  let x = Math.abs(v);
  let s = 0;
  while (x > 0) {
    s++;
    x >>= 1;
  }
  return s;
}

function jpegAmplitude(v, s) {
  return v >= 0 ? v : v + (1 << s) - 1;
}

function scaleQuantTable(base, quality) {
  const scale = quality < 50 ? Math.floor(5000 / quality) : 200 - 2 * quality;
  return Uint8Array.from(base, (q) => clamp(Math.floor((q * scale + 50) / 100), 1, 255));
}

function encodeJpeg(rgb, width, height, quality = 88) {
  if (width % 16 !== 0 || height % 16 !== 0) {
    throw new Error('JPEG 4:2:0 encoder requires width and height divisible by 16');
  }
  const qL = scaleQuantTable(STD_LUMA_Q, quality);
  const qC = scaleQuantTable(STD_CHROMA_Q, quality);

  const header = [];
  const u8 = (v) => header.push(v & 0xff);
  const u16 = (v) => header.push((v >> 8) & 0xff, v & 0xff);

  // SOI
  u8(0xff);
  u8(0xd8);

  // APP0 / JFIF
  u8(0xff);
  u8(0xe0);
  u16(16);
  for (const ch of 'JFIF\0') u8(ch.charCodeAt(0));
  u8(1);
  u8(1);
  u8(0);
  u16(1);
  u16(1);
  u8(0);
  u8(0);

  // DQT (luma id 0, chroma id 1)
  u8(0xff);
  u8(0xdb);
  u16(67);
  u8(0);
  for (let i = 0; i < 64; i++) u8(qL[i]);
  u8(0xff);
  u8(0xdb);
  u16(67);
  u8(1);
  for (let i = 0; i < 64; i++) u8(qC[i]);

  // SOF0 (baseline, 8-bit, 3 components, Y 4:2:0, Cb/Cr 4:2:0)
  u8(0xff);
  u8(0xc0);
  u16(17);
  u8(8);
  u16(height);
  u16(width);
  u8(3);
  u8(1);
  u8(0x22);
  u8(0);
  u8(2);
  u8(0x11);
  u8(1);
  u8(3);
  u8(0x11);
  u8(1);

  // DHT
  const emitHuffmanSegment = (cls, id, bits, vals) => {
    u8(0xff);
    u8(0xc4);
    u16(2 + 1 + 16 + vals.length);
    u8((cls << 4) | id);
    for (const b of bits) u8(b);
    for (const v of vals) u8(v);
  };
  emitHuffmanSegment(0, 0, DC_LUMA_BITS, DC_LUMA_VALS);
  emitHuffmanSegment(1, 0, AC_LUMA_BITS, AC_LUMA_VALS);
  emitHuffmanSegment(0, 1, DC_CHROMA_BITS, DC_CHROMA_VALS);
  emitHuffmanSegment(1, 1, AC_CHROMA_BITS, AC_CHROMA_VALS);

  // SOS
  u8(0xff);
  u8(0xda);
  u16(12);
  u8(3);
  u8(1);
  u8(0x00);
  u8(2);
  u8(0x11);
  u8(3);
  u8(0x11);
  u8(0);
  u8(63);
  u8(0);

  // Precompute YCbCr.
  const n = width * height;
  const Y = new Float32Array(n);
  const Cb = new Float32Array(n);
  const Cr = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 3) {
    const rr = rgb[p];
    const gg = rgb[p + 1];
    const bb = rgb[p + 2];
    Y[i] = clamp(0.299 * rr + 0.587 * gg + 0.114 * bb, 0, 255) - 128;
    Cb[i] = clamp(-0.168736 * rr - 0.331264 * gg + 0.5 * bb + 128, 0, 255) - 128;
    Cr[i] = clamp(0.5 * rr - 0.418688 * gg - 0.081312 * bb + 128, 0, 255) - 128;
  }

  const bw = new JpegBitWriter();
  const block = new Float64Array(64);
  const tmp = new Float64Array(64);
  const dctOut = new Float64Array(64);
  const coeff = new Int32Array(64);
  const prevDC = [0, 0, 0];

  const encodeBlock = (comp, qTable) => {
    fdctBlock(block, dctOut, tmp);
    for (let k = 0; k < 64; k++) {
      const nat = ZIGZAG[k];
      coeff[k] = Math.round(dctOut[nat] / qTable[nat]);
    }
    const isLuma = comp === 0;
    const dcTable = isLuma ? H_DC_LUMA : H_DC_CHROMA;
    const acTable = isLuma ? H_AC_LUMA : H_AC_CHROMA;

    const diff = coeff[0] - prevDC[comp];
    prevDC[comp] = coeff[0];
    const dcSize = jpegCategory(diff);
    const dcHuff = dcTable.get(dcSize);
    if (!dcHuff) throw new Error(`Missing DC Huffman code for symbol ${dcSize}`);
    bw.write(dcHuff.code, dcHuff.len);
    if (dcSize > 0) bw.write(jpegAmplitude(diff, dcSize), dcSize);

    let run = 0;
    for (let k = 1; k < 64; k++) {
      const v = coeff[k];
      if (v === 0) {
        run++;
        continue;
      }
      while (run > 15) {
        const zrl = acTable.get(0xf0);
        bw.write(zrl.code, zrl.len);
        run -= 16;
      }
      const size = jpegCategory(v);
      const symbol = (run << 4) | size;
      const acHuff = acTable.get(symbol);
      if (!acHuff) throw new Error(`Missing AC Huffman code for symbol 0x${symbol.toString(16)}`);
      bw.write(acHuff.code, acHuff.len);
      bw.write(jpegAmplitude(v, size), size);
      run = 0;
    }
    if (run > 0) {
      const eob = acTable.get(0x00);
      bw.write(eob.code, eob.len);
    }
  };

  const mcuCols = width / 16;
  const mcuRows = height / 16;
  for (let my = 0; my < mcuRows; my++) {
    for (let mx = 0; mx < mcuCols; mx++) {
      const baseX = mx * 16;
      const baseY = my * 16;

      // Four Y blocks: TL, TR, BL, BR.
      for (let by = 0; by < 2; by++) {
        for (let bx = 0; bx < 2; bx++) {
          for (let y = 0; y < 8; y++) {
            const sy = baseY + by * 8 + y;
            for (let x = 0; x < 8; x++) {
              block[y * 8 + x] = Y[sy * width + baseX + bx * 8 + x];
            }
          }
          encodeBlock(0, qL);
        }
      }

      // One Cb block and one Cr block from 2x2 averaged chroma.
      for (let comp = 1; comp <= 2; comp++) {
        const plane = comp === 1 ? Cb : Cr;
        for (let y = 0; y < 8; y++) {
          for (let x = 0; x < 8; x++) {
            const sx = baseX + x * 2;
            const sy = baseY + y * 2;
            const i0 = sy * width + sx;
            const i1 = i0 + 1;
            const i2 = i0 + width;
            const i3 = i2 + 1;
            block[y * 8 + x] = (plane[i0] + plane[i1] + plane[i2] + plane[i3]) * 0.25;
          }
        }
        encodeBlock(comp, qC);
      }
    }
  }

  const scan = bw.finish();
  const tail = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([Buffer.from(header), scan, tail]);
}

// ===========================================================================
// 7. Minimal ZIP writer (deflate / store, UTF-8 names)
// ===========================================================================

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Deterministic DOS timestamp: 2026-01-01 00:00:00.
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

function createZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const crc = crc32(raw);
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    const useStore = deflated.length >= raw.length;
    const payload = useStore ? raw : deflated;
    const method = useStore ? 0 : 8;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    localParts.push(local, payload);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4); // Unix, ZIP 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(((0o100644 << 16) >>> 0), 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);

    offset += local.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

// ===========================================================================
// 8. Build all packs
// ===========================================================================

function buildScenePack(scene) {
  const manifest = buildManifest(scene);
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const rgb = scene.render(scene.seed);
  if (rgb.length !== THUMB_WIDTH * THUMB_HEIGHT * 3) {
    throw new Error(`${scene.slug}: unexpected thumbnail buffer length ${rgb.length}`);
  }
  const jpg = encodeJpeg(rgb, THUMB_WIDTH, THUMB_HEIGHT, 88);

  const entries = [{ name: 'manifest.json', data: Buffer.from(manifestJson, 'utf8') }];
  if (scene.water) {
    entries.push({ name: 'water/water.json', data: Buffer.from(serializeWater(scene.water), 'utf8') });
  }
  entries.push({ name: 'thumbnails/preview.jpg', data: jpg });

  return { manifest, jpg, zip: createZip(entries) };
}

function main() {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  console.log(`Output directory: ${OUTPUT_DIR}`);
  console.log('');

  const started = Date.now();
  for (const scene of SCENES) {
    const { jpg, zip } = buildScenePack(scene);
    const zipPath = path.join(OUTPUT_DIR, `${scene.slug}.zip`);
    fs.writeFileSync(zipPath, zip);
    console.log(
      `  + ${scene.slug}.zip  ${String(zip.length).padStart(7)} bytes  (thumb ${String(jpg.length).padStart(6)} bytes)  [${scene.title}]`
    );
  }
  console.log('');
  console.log(`Generated ${SCENES.length} scene packs in ${((Date.now() - started) / 1000).toFixed(2)}s.`);
  console.log('Next: node verify_basic_scenes.mjs');
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  main();
}

export { SCENES, buildManifest, buildScenePack, encodeJpeg, createZip, crc32, THUMB_WIDTH, THUMB_HEIGHT };
