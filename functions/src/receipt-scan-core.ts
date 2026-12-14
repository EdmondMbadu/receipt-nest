// Pixel processing shared by the web camera and the server. Keep this module
// independent of browser, Node and Firebase APIs.
type Point = { x: number; y: number };
type Line = { slope: number; offset: number };
type Photo = { data: Uint8Array; width: number; height: number };
const tile = 4;
const distance = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);
const at = (line: Line, x: number) => line.slope * x + line.offset;

// Find a connected patch of paper at thumbnail scale. Texture distinguishes
// a pale patterned table from thermal paper, even when both are equally bright.
function paperPatch({ data, width, height }: Photo, minLight: number): Point[] {
  const cols = Math.ceil(width / tile);
  const rows = Math.ceil(height / tile);
  const density = new Uint8Array(cols * rows);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = (y * width + x) * 3;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      if (g < minLight || Math.max(r, g, b) - Math.min(r, g, b) > 32) continue;
      let min = 255, max = 0;
      for (let j = -1; j <= 1; j++) {
        const k = i + 1 + j * width * 3;
        min = Math.min(min, data[k - 3], data[k], data[k + 3]);
        max = Math.max(max, data[k - 3], data[k], data[k + 3]);
      }
      if (max - min < 14) density[Math.floor(y / tile) * cols + Math.floor(x / tile)]++;
    }
  }

  // Connect across short runs of ink without bridging large background gaps.
  const solid = density.map((v, i) => {
    if (v < 8 || i % cols === 0 || i % cols === cols - 1) return 0;
    return [i - 1, i + 1, i - cols, i + cols].filter(j => density[j] >= 8).length >= 2 ? 1 : 0;
  });
  const mask = solid.slice();
  for (let i = 0; i < density.length; i++) {
    if (!solid[i]) continue;
    for (const step of [1, cols]) {
      for (let j = 2; j <= 5; j++) {
        if (step === 1 && i % cols + j >= cols) break;
        if (solid[i + step * j]) {
          for (let k = 1; k < j; k++) mask[i + step * k] = 1;
          break;
        }
      }
    }
  }
  let largest: Point[] = [], second = 0;
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start]) continue;
    const queue = [start];
    mask[start] = 0;
    const patch: Point[] = [];
    for (let j = 0; j < queue.length; j++) {
      const i = queue[j], x = i % cols, y = Math.floor(i / cols);
      patch.push({ x: (x + .5) * tile, y: (y + .5) * tile });
      for (const next of [i - cols, i + cols, x ? i - 1 : -1, x + 1 < cols ? i + 1 : -1]) {
        if (mask[next]) {
          mask[next] = 0;
          queue.push(next);
        }
      }
    }
    if (patch.length > largest.length) {
      second = largest.length;
      largest = patch;
    } else second = Math.max(second, patch.length);
  }
  if (largest.length < mask.length * .08 || largest.length > mask.length * .93 || second > largest.length * .55) return [];
  return largest;
}

// Work in the approximate orientation of the paper. Quantiles suppress small
// protrusions where the patch runs into a similarly colored background.
function paperBounds(points: Point[]) {
  let bestArea = Infinity;
  let bounds = { left: 0, right: 0, top: 0, bottom: 0, angle: 0 };
  const n = Math.floor(points.length * .006);
  for (let degrees = -45; degrees < 45; degrees += 3) {
    const angle = degrees * Math.PI / 180, c = Math.cos(angle), s = Math.sin(angle);
    const xs = Float32Array.from(points, p => p.x * c + p.y * s).sort();
    const ys = Float32Array.from(points, p => p.y * c - p.x * s).sort();
    const left = xs[n], right = xs[xs.length - 1 - n], top = ys[n], bottom = ys[ys.length - 1 - n];
    const area = (right - left) * (bottom - top);
    if (area < bestArea) {
      bestArea = area;
      bounds = { left, right, top, bottom, angle };
    }
  }
  return bounds;
}

// Consensus fit keeps lettering, clipped corners and creases from moving an
// entire edge. Require evidence along most of the edge, including both ends.
function fitEdge(points: Point[], tolerance: number): Line | null {
  let best: Point[] = [];
  for (let i = 0; i < points.length; i += 2) {
    const a = points[i];
    for (let j = i + 1; j < points.length; j += 2) {
      const b = points[j];
      const slope = (b.y - a.y) / (b.x - a.x);
      if (Math.abs(slope) > .32) continue;
      const offset = a.y - slope * a.x;
      const near = points.filter(p => Math.abs(p.y - slope * p.x - offset) <= tolerance);
      if (near.length > best.length) best = near;
    }
  }
  if (best.length < 30) return null;
  const x = best.reduce((sum, p) => sum + p.x, 0) / best.length;
  const y = best.reduce((sum, p) => sum + p.y, 0) / best.length;
  const slope = best.reduce((sum, p) => sum + (p.x - x) * (p.y - y), 0) /
    best.reduce((sum, p) => sum + (p.x - x) ** 2, 0);
  return { slope, offset: y - slope * x };
}

// On a smooth gray surface the texture test may join paper and background.
// Try a stricter cutoff between the border and the brightest part of the scene.
function backgroundCutoff({ data, width, height }: Photo): number {
  const border: number[] = [], scene: number[] = [];
  for (let y = 0; y < height; y += 4) {
    for (let x = 0; x < width; x += 4) {
      const value = data[3 * (y * width + x) + 1];
      scene.push(value);
      if (Math.min(x, y, width - x, height - y) < 8) border.push(value);
    }
  }
  const middle = border.sort((a, b) => a - b)[Math.floor(border.length / 2)];
  const high = scene.sort((a, b) => a - b)[Math.floor(scene.length * .94)];
  return high - middle > 20 ? middle + .28 * (high - middle) : 0;
}

function detect(photo: Photo, minLight = 100) {
  const points = paperPatch(photo, minLight);
  if (!points.length) return null;
  const box = paperBounds(points);
  const c = Math.cos(box.angle), s = Math.sin(box.angle);
  const unrotate = (x: number, y: number) => ({ x: x * c - y * s, y: y * c + x * s });
  const w = box.right - box.left, h = box.bottom - box.top;
  if (Math.min(w, h) < 68 || points.length * tile ** 2 < w * h * .53) return null;
  const tolerance = Math.max(3, Math.min(w, h) * .022);

  // Search perpendicular to each tentative edge for a sustained change from
  // neutral, light paper to a darker or more colorful background.
  function side(vertical: boolean, start: number, end: number, edge: number, inward: number) {
    const candidates: Point[] = [];
    const radius = Math.ceil(Math.min(w, h) * .10 + (end - start) * .035);
    for (let i = 0; i < 64; i++) {
      const x = start + (end - start) * (.05 + .90 * (i + .5) / 64);
      const light = (y: number) => {
        const p = vertical ? unrotate(y, x) : unrotate(x, y);
        const u = Math.floor(p.x), v = Math.floor(p.y);
        if (u < 0 || v < 0 || u >= photo.width || v >= photo.height) return NaN;
        const k = 3 * (u + v * photo.width);
        const r = photo.data[k], g = photo.data[k + 1], b = photo.data[k + 2];
        return Math.min(r, g, b);
      };
      let score = 0, y = 0;
      for (let d = -radius; d <= radius; d++) {
        const t = edge + d;
        const inner = light(t + inward), outer = light(t - inward);
        const deeper = light(t + 3 * inward), background = light(t - 3 * inward);
        if (inner < 95 || Math.abs(inner - deeper) > 24 || inner - outer < 12) continue;
        const strength = Math.min(85, .65 * (inner - outer) + .35 * (deeper - background)) - .8 * Math.abs(d);
        if (strength > score) { score = strength; y = t; }
      }
      if (score >= 10) candidates.push({ x, y });
    }
    const fit = fitEdge(candidates, tolerance);
    if (!fit) return null;
    const near = candidates.filter(p => Math.abs(p.y - at(fit, p.x)) < tolerance);
    if (!near.length || near[near.length - 1].x - near[0].x < (end - start) * .62) return null;
    return fit;
  }

  const left = side(true, box.top, box.bottom, box.left, 1);
  const right = side(true, box.top, box.bottom, box.right, -1);
  const top = side(false, box.left, box.right, box.top, 1);
  const bottom = side(false, box.left, box.right, box.bottom, -1);
  if (!left || !right || !top || !bottom) return null;
  const corner = (v: Line, u: Line) => {
    const x = at(v, u.offset) / (1 - u.slope * v.slope);
    return unrotate(x, at(u, x));
  };
  const corners = [corner(left, top), corner(right, top), corner(right, bottom), corner(left, bottom)];
  if (corners.some(p => p.x < 1 || p.y < 1 || p.x >= photo.width - 1 || p.y >= photo.height - 1)) return null;
  const lengths = corners.map((p, i) => distance(p, corners[(i + 1) % 4]));
  if (lengths.some((v, i) => v < .72 * lengths[(i + 2) % 4])) return null;
  // A sideways narrow paper is most useful in portrait orientation.
  if (lengths[0] > lengths[1] * 1.35) corners.unshift(corners.pop()!);
  return corners;
}

// Inverse projective mapping from the output rectangle to the photographed
// quadrilateral. Bilinear sampling retains antialiased strokes and barcode gaps.
function rectify(photo: Photo, [a, b, c, d]: Point[]): Photo | null {
  const width = Math.round(Math.max(distance(a, b), distance(c, d)));
  const height = Math.round(Math.max(distance(a, d), distance(b, c)));
  if (width < 220 || height < 320 || width * height > 9_000_000) return null;
  const dx = a.x - b.x + c.x - d.x, dy = a.y - b.y + c.y - d.y;
  const det = (b.x - c.x) * (d.y - c.y) - (d.x - c.x) * (b.y - c.y);
  const g = (dx * (d.y - c.y) - dy * (d.x - c.x)) / det;
  const h = (dy * (b.x - c.x) - dx * (b.y - c.y)) / det;
  const data = new Uint8Array(width * height);
  const pad = Math.min(width, height) * .006;
  const src = photo.data;
  for (let y = 0; y < height; y++) {
    const v = (pad + (height - 2 * pad) * y / height) / height;
    const x0 = a.x + ((1 + h) * d.x - a.x) * v;
    const y0 = a.y + ((1 + h) * d.y - a.y) * v;
    for (let x = 0; x < width; x++) {
      const u = (pad + (width - 2 * pad) * x / width) / width;
      const scale = 1 / (1 + g * u + h * v);
      const sx = (x0 + ((1 + g) * b.x - a.x) * u) * scale;
      const sy = (y0 + ((1 + g) * b.y - a.y) * u) * scale;
      const i = Math.floor(sx) + Math.floor(sy) * photo.width;
      const j = i + photo.width;
      const fx = sx - Math.floor(sx), fy = sy - Math.floor(sy);
      data[y * width + x] = Math.round(
        (src[i] + fx * (src[i + 1] - src[i])) * (1 - fy) +
        (src[j] + fx * (src[j + 1] - src[j])) * fy
      );
    }
  }
  return { data, width, height };
}

// Grayscale morphological closing (sliding maximum then minimum) estimates
// local paper brightness across ink strokes, shadows and sharp fold lines.
function paperLight(photo: Photo) {
  const { data, width, height } = photo;
  const radius = Math.max(5, Math.round(Math.min(width, height) * .016));
  const work = new Uint8Array(data.length), light = new Uint8Array(data.length);
  const queue = new Int32Array(Math.max(width, height));
  function pass(src: Uint8Array, dest: Uint8Array, count: number, start: number, step: number, direction: number) {
    let first = 0, end = 0;
    for (let x = 0; x < count + radius; x++) {
      if (first < end && queue[first] < x - 2 * radius) first++;
      if (x < count) {
        const v = src[start + x * step];
        while (first < end && direction * (src[start + queue[end - 1] * step] - v) <= 0) end--;
        queue[end++] = x;
      }
      if (x >= radius) dest[start + (x - radius) * step] = src[start + queue[first] * step];
    }
  }
  for (let y = 0; y < height; y++) pass(data, work, width, y * width, 1, 1);
  for (let x = 0; x < width; x++) pass(work, light, height, x, width, 1);
  for (let y = 0; y < height; y++) pass(light, work, width, y * width, 1, -1);
  for (let x = 0; x < width; x++) pass(work, light, height, x, width, -1);
  return light;
}

// A curled corner can leave a sliver of table inside the fitted rectangle.
// Only clear the very edge if a continuous blank gutter separates it from ink.
function cleanMargins({ width, height, data }: Photo) {
  const limit = Math.round(.026 * Math.min(width, height));
  function clear(origin: number, step: number, stride: number, length: number) {
    let blank = 0;
    for (let i = 0; i < limit; i++) {
      let marks = 0;
      for (let j = limit; j < length - limit; j++) {
        if (data[origin + step * i + stride * j] < 190) marks++;
      }
      blank = marks === 0 ? blank + 1 : 0;
      if (blank < Math.max(2, limit / 6)) continue;
      for (let j = 0; j < length; j++) {
        for (let k = 0; k <= i; k++) data[origin + step * k + stride * j] = 255;
      }
      return;
    }
  }
  clear(0, width, 1, width);
  clear(data.length - width, -width, 1, width);
  clear(0, 1, width, height);
  clear(width - 1, -1, width, height);
}

// The torn end of a roll can be slanted relative to the print. Find the
// slope that concentrates dark pixels in horizontal rows near each end.
function printSlope({ width, height, data }: Photo, from: number, to: number) {
  const xs: number[] = [], ys: number[] = [];
  for (let y = Math.floor(from * height); y < to * height; y++) {
    for (let x = 0; x < width; x += Math.max(2, Math.floor(width / 200))) {
      if (data[y * width + x] < 140) { xs.push(x); ys.push(y); }
    }
  }
  const rows = new Uint32Array(height + width);
  let slope = 0, best = 0;
  for (let i = 0; i <= 32; i++) {
    const skew = Math.ceil(i / 2) * (i % 2 ? 1 : -1) * .004;
    rows.fill(0);
    let score = 0;
    for (let j = 0; j < xs.length; j++) {
      const row = Math.round((ys[j] + width / 2 - skew * xs[j]) / 2);
      score += 2 * rows[row]++ + 1;
    }
    if (score > best) { slope = skew; best = i === 0 ? score * 1.08 : score; }
  }
  return slope;
}

function levelPrint(page: Photo) {
  const top = printSlope(page, .03, .34), bottom = printSlope(page, .66, .97);
  if (!top && !bottom) return;
  const { width, height, data } = page;
  // Keep a slightly tilted scan if leveling could push print off either end.
  const topRows = Math.ceil(Math.abs(top) * width / 2) + 1;
  const bottomRows = Math.ceil(Math.abs(bottom) * width / 2) + 1;
  if (data.subarray(0, topRows * width).some(pixel => pixel < 140) ||
      data.subarray((height - bottomRows) * width).some(pixel => pixel < 140)) return;
  const output = new Uint8Array(data.length).fill(255);
  for (let y = 0; y < height; y++) {
    const slope = top + (bottom - top) * Math.min(1, Math.max(0, (y / height - .18) / .64));
    for (let x = 0; x < width; x++) {
      const sy = y + (x - width / 2) * slope;
      if (sy < 0 || sy >= height - 1) continue;
      const i = Math.floor(sy) * width + x;
      output[y * width + x] = Math.round(data[i] + (data[i + width] - data[i]) * (sy - Math.floor(sy)));
    }
  }
  data.set(output);
}

/** Locate four supported edges in a small, packed RGB thumbnail. */
export function findReceiptCorners(photo: Photo) {
  let corners = detect(photo);
  if (!corners) {
    const cutoff = backgroundCutoff(photo);
    if (cutoff > 100) corners = detect(photo, cutoff);
  }
  return corners;
}

// Estimate ink density in a local window using two sliding sums.
function localMean({ width, height, data }: Photo) {
  const radius = Math.max(2, Math.round(width * .01));
  const horizontal = new Uint8Array(data.length), result = new Uint8Array(data.length);
  function mean(src: Uint8Array, dest: Uint8Array, start: number, n: number, step: number) {
    let sum = 0;
    for (let x = 0; x < n + radius; x++) {
      if (x < n) sum += src[start + step * x];
      if (x > 2 * radius) sum -= src[start + step * (x - 2 * radius - 1)];
      if (x >= radius) {
        const count = Math.min(n, x + 1) - Math.max(0, x - 2 * radius);
        dest[start + step * (x - radius)] = Math.round(sum / count);
      }
    }
  }
  for (let y = 0; y < height; y++) mean(data, horizontal, y * width, width, 1);
  for (let x = 0; x < width; x++) mean(horizontal, result, x, height, width);
  return result;
}

/** Resample the original grayscale pixels using the thumbnail coordinates. */
export function renderReceiptScan(original: Photo, thumbnail: Pick<Photo, "width" | "height">, corners: Point[]) {
  const page = rectify(original, corners.map(p => ({
    x: p.x * original.width / thumbnail.width,
    y: p.y * original.height / thumbnail.height,
  })));
  if (!page) return null;
  const { data } = page;
  const light = paperLight(page);
  const local = localMean(page);
  let ink = 0;
  for (let i = 0; i < data.length; i++) {
    const contrast = (light[i] - data[i]) / Math.max(90, light[i]);
    const density = Math.max(0, (light[i] - local[i]) / Math.max(90, light[i]));
    // Preserve white gaps in dense barcodes while lifting faint thermal print.
    data[i] = Math.max(0, Math.min(255, Math.round(255 - (contrast - .081 - density * .42) * 790)));
    if (data[i] < 130) ink++;
  }
  if (ink < data.length * .008 || ink > data.length * .32) return null;
  cleanMargins(page);
  levelPrint(page);
  return page;
}
