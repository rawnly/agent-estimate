/**
 * Ordered-dither raster engine, ported from dither-core in dither-kit-rs
 * (https://github.com/DeepanshuMishraa/dither-kit-rs, MIT/Apache-2.0).
 * Only the pieces the estimate chart needs: Bayer thresholds, OKLCH tone ramps, fills, a pixel grid.
 */

export type Rgba = readonly [r: number, g: number, b: number, a: number];

const mod = (v: number, n: number) => ((v % n) + n) % n;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

const B2 = [0, 2, 3, 1];
const B4: number[] = [];
const B8: number[] = [];
for (let y = 0; y < 4; y++)
  for (let x = 0; x < 4; x++) B4[y * 4 + x] = 4 * B2[(y % 2) * 2 + (x % 2)] + B2[(y >> 1) * 2 + (x >> 1)];
for (let y = 0; y < 8; y++)
  for (let x = 0; x < 8; x++) B8[y * 8 + x] = 4 * B4[(y % 4) * 4 + (x % 4)] + B2[((y >> 2) % 2) * 2 + ((x >> 2) % 2)];

export const bayer8 = (x: number, y: number) => (B8[mod(y, 8) * 8 + mod(x, 8)] + 0.5) / 64;
export const bayer4 = (x: number, y: number) => (B4[mod(y, 4) * 4 + mod(x, 4)] + 0.5) / 16;

export type Fill = "gradient" | "dotted" | "hatched" | "solid";

/** Whether a covered pixel with `intensity` (0..1) is lit. */
export function covers(fill: Fill, x: number, y: number, intensity: number): boolean {
  switch (fill) {
    case "gradient":
      return intensity > bayer8(x, y);
    case "dotted":
      return (
        mod(x, 2) === 0 &&
        mod(y + mod(Math.trunc(x / 2), 2), 2) === 0 &&
        intensity * 1.4 > bayer4(Math.trunc(x / 2), Math.trunc(y / 2))
      );
    case "hatched":
      return mod(x + y, 3) === 0 && 0.25 + intensity > bayer4(x, y);
    case "solid":
      return intensity > 0.02;
  }
}

export const TONES = { green: 150, blue: 250, purple: 300, pink: 350, orange: 55, red: 25, grey: 260 } as const;
export type Tone = keyof typeof TONES;

function oklchToSrgb(l: number, c: number, h: number): [number, number, number] | null {
  const rad = (h * Math.PI) / 180;
  const a = c * Math.cos(rad);
  const b = c * Math.sin(rad);
  const l_ = l + 0.39633778 * a + 0.21580376 * b;
  const m_ = l - 0.105561346 * a - 0.06385417 * b;
  const s_ = l - 0.08948418 * a - 1.2914855 * b;
  const [l3, m3, s3] = [l_ ** 3, m_ ** 3, s_ ** 3];
  const rgb = [
    4.0767417 * l3 - 3.3077116 * m3 + 0.23096994 * s3,
    -1.268438 * l3 + 2.6097574 * m3 - 0.34131938 * s3,
    -0.0041960863 * l3 - 0.7034186 * m3 + 1.7076147 * s3,
  ];
  if (rgb.some((v) => v < -1e-4 || v > 1 + 1e-4)) return null;
  const enc = (v: number) => {
    v = clamp(v, 0, 1);
    return Math.round((v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055) * 255);
  };
  return [enc(rgb[0]), enc(rgb[1]), enc(rgb[2])];
}

const shades = new Map<string, Rgba>();

/** A color along the tone's ramp: 0 near-black, 0.55 the signature color, 1 a pale highlight. */
export function shade(tone: Tone, level: number, alpha = 1): Rgba {
  const lv = Math.round(clamp(level, 0, 1) * 100) / 100;
  const key = `${tone}|${lv}|${alpha}`;
  const hit = shades.get(key);
  if (hit) return hit;
  const l = 0.22 + lv * 0.72;
  let c = (tone === "grey" ? 0.012 : 0.19) * clamp(1 - Math.abs(lv - 0.55) * 1.3, 0.25, 1);
  let rgb = oklchToSrgb(l, c, TONES[tone]);
  while (!rgb && c > 0) rgb = oklchToSrgb(l, (c = Math.max(0, c - 0.005)), TONES[tone]);
  const out: Rgba = [...(rgb ?? [0, 0, 0]), Math.round(clamp(alpha, 0, 1) * 255)];
  shades.set(key, out);
  return out;
}

/** Composite `c` over an opaque background. */
export function over(c: Rgba, bg: Rgba): Rgba {
  const a = c[3] / 255;
  return [
    Math.round(c[0] * a + bg[0] * (1 - a)),
    Math.round(c[1] * a + bg[1] * (1 - a)),
    Math.round(c[2] * a + bg[2] * (1 - a)),
    255,
  ];
}

export class PixelGrid {
  readonly width: number;
  readonly height: number;
  private readonly cells: (Rgba | null)[];

  constructor(width: number, height: number) {
    this.width = Math.max(0, Math.floor(width));
    this.height = Math.max(0, Math.floor(height));
    this.cells = new Array(this.width * this.height).fill(null);
  }

  set(x: number, y: number, c: Rgba): void {
    if (x >= 0 && y >= 0 && x < this.width && y < this.height) this.cells[y * this.width + x] = c;
  }

  get(x: number, y: number): Rgba | null {
    return x >= 0 && y >= 0 && x < this.width && y < this.height ? this.cells[y * this.width + x] : null;
  }

  /** Horizontal runs of identical color, for renderers that draw rectangles. */
  *runs(): Generator<{ x: number; y: number; len: number; color: Rgba }> {
    for (let y = 0; y < this.height; y++) {
      let x = 0;
      while (x < this.width) {
        const c = this.get(x, y);
        if (!c) {
          x++;
          continue;
        }
        let len = 1;
        while (x + len < this.width && this.get(x + len, y)?.join() === c.join()) len++;
        yield { x, y, len, color: c };
        x += len;
      }
    }
  }
}

/** Bresenham line; `dash` > 1 lights every n-th pixel. */
export function line(g: PixelGrid, x0: number, y0: number, x1: number, y1: number, c: Rgba, dash = 1): void {
  const dx = Math.abs(x1 - x0);
  const dy = -Math.abs(y1 - y0);
  const sx = x0 < x1 ? 1 : -1;
  const sy = y0 < y1 ? 1 : -1;
  let err = dx + dy;
  for (let step = 0; ; step++) {
    if (dash <= 1 || step % dash === 0) g.set(x0, y0, c);
    if (x0 === x1 && y0 === y1) break;
    const e2 = 2 * err;
    if (e2 >= dy) {
      err += dy;
      x0 += sx;
    }
    if (e2 <= dx) {
      err += dx;
      y0 += sy;
    }
  }
}

/** A dithered bar from row `top` down to the bottom of the grid, as dither-core's bar chart draws it. */
export function bar(g: PixelGrid, x0: number, x1: number, top: number, tone: Tone, fill: Fill, alpha = 1): void {
  const h = g.height;
  const ty = Math.round(top);
  for (let y = ty; y < h; y++) {
    const t = 1 - (y - top) / Math.max(1, h - 1 - top);
    for (let x = x0; x <= Math.max(x0, x1); x++) {
      if (y === ty || covers(fill, x, y, 0.3 + 0.7 * t)) g.set(x, y, shade(tone, y === ty ? 0.82 : 0.32 + 0.38 * t, alpha));
    }
  }
}

/** Braille bits for (column, row) inside a 2×4 cell. */
const BRAILLE_BITS = [
  [0x01, 0x02, 0x04, 0x40],
  [0x08, 0x10, 0x20, 0x80],
];

export interface BrailleCell {
  char: string;
  /** Averaged color of the lit dots, composited over the background; null when the cell is empty. */
  color: Rgba | null;
}

/** Pack the grid into braille cells (2×4 dots each), one averaged color per cell. */
export function toBraille(g: PixelGrid, bg: Rgba): BrailleCell[][] {
  const rows: BrailleCell[][] = [];
  for (let cy = 0; cy < Math.ceil(g.height / 4); cy++) {
    const row: BrailleCell[] = [];
    for (let cx = 0; cx < Math.ceil(g.width / 2); cx++) {
      let bits = 0;
      let [r, gg, b, wsum] = [0, 0, 0, 0];
      for (let dx = 0; dx < 2; dx++)
        for (let dy = 0; dy < 4; dy++) {
          const c = g.get(cx * 2 + dx, cy * 4 + dy);
          if (!c || c[3] === 0) continue;
          bits |= BRAILLE_BITS[dx][dy];
          // Brighter dots weigh more, so a few highlights still read as highlights.
          const o = over(c, bg);
          const w = 0.25 + (0.2126 * o[0] + 0.7152 * o[1] + 0.0722 * o[2]) / 255 + c[3] / 255;
          r += o[0] * w;
          gg += o[1] * w;
          b += o[2] * w;
          wsum += w;
        }
      row.push(
        bits === 0
          ? { char: " ", color: null }
          : { char: String.fromCodePoint(0x2800 + bits), color: [Math.round(r / wsum), Math.round(gg / wsum), Math.round(b / wsum), 255] },
      );
    }
    rows.push(row);
  }
  return rows;
}
