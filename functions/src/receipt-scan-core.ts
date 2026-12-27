// Pixel processing shared by the web camera and the server. Keep this module
// independent of browser, Node and Firebase APIs.
//
// Every dark pixel in a scan comes from a dark pixel in the photo. Nothing here
// reads, guesses or redraws text: the paper is found, flattened and evenly lit.
type Point = { x: number; y: number };
type Photo = { data: Uint8Array; width: number; height: number };
/** `outside` marks where the page continues past the edge of the photo. */
type Page = Photo & { outside?: Uint8Array; grid: Grid };
/** Where evenly spaced points of the page lie in the photo. */
interface Grid { cell: number; cols: number; rows: number; x: Float32Array; y: Float32Array; }
type Size = Pick<Photo, "width" | "height">;

/** The paper in a photo: its corners, and how far each side bows away from a straight line. */
export interface ReceiptOutline {
  /** Clockwise from the top left of the upright receipt. */
  corners: Point[];
  /** Offsets from the straight side at evenly spaced steps, for top, right, bottom and left. */
  bends: Point[][];
  /** Which small tiles of the picture are paper, and which are colored. */
  sheet?: Sheet;
}

/** A picture divided into tiles, starting at a point of the picture that the corners refer to. */
interface Sheet { x: number; y: number; cols: number; rows: number; tiles: Uint8Array; }
const PAPER = 1, COLORED = 2;

/** The same outline within a part of the picture that starts at this point. */
export function cropOutline({ corners, bends, sheet }: ReceiptOutline, x: number, y: number): ReceiptOutline {
  return {
    corners: corners.map(p => ({ x: p.x - x, y: p.y - y })), bends,
    sheet: sheet && { ...sheet, x: sheet.x - x, y: sheet.y - y }
  };
}

const TILE = 4;
const STEPS = 32;
const distance = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);
const clamp = (value: number, low: number, high: number) => value < low ? low : value > high ? high : value;

// ── Finding the paper ────────────────────────────────────────────────────────

/** Bring dim rooms and yellow bulbs to a common white, so one set of rules fits every photo. */
function balance({ data, width, height }: Photo): Photo {
  const tables: Uint8Array[] = [];
  const whites: number[] = [];
  for (let channel = 0; channel < 3; channel++) {
    const histogram = new Uint32Array(256);
    for (let i = channel; i < data.length; i += 3) histogram[data[i]]++;
    let left = width * height * .03, level = 255;
    while (level > 40 && (left -= histogram[level]) > 0) level--;
    whites.push(level);
  }
  // Limit the color correction: a red tablecloth is not a red light.
  const strongest = Math.max(...whites);
  for (const white of whites) {
    const gain = 235 / Math.max(white, strongest * .62);
    tables.push(Uint8Array.from({ length: 256 }, (_, value) => Math.min(255, Math.round(value * gain))));
  }
  const output = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i += 3) {
    output[i] = tables[0][data[i]];
    output[i + 1] = tables[1][data[i + 1]];
    output[i + 2] = tables[2][data[i + 2]];
  }
  return { data: output, width, height };
}

interface Texture { cols: number; rows: number; smooth: Uint8Array; light: Uint8Array; colored: Uint8Array; }

/** How much of each small tile is smooth and neutral, and how bright those parts are. */
function measureTexture({ data, width, height }: Photo): Texture {
  const cols = Math.ceil(width / TILE), rows = Math.ceil(height / TILE);
  const smooth = new Uint8Array(cols * rows), light = new Uint8Array(cols * rows), colored = new Uint8Array(cols * rows);
  const sums = new Uint32Array(cols * rows);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = (y * width + x) * 3;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const tile = Math.floor(y / TILE) * cols + Math.floor(x / TILE);
      if (Math.max(r, g, b) - Math.min(r, g, b) > 34) { colored[tile]++; continue; }
      let min = 255, max = 0;
      for (let j = -1; j <= 1; j++) {
        const k = i + 1 + j * width * 3;
        min = Math.min(min, data[k - 3], data[k], data[k + 3]);
        max = Math.max(max, data[k - 3], data[k], data[k + 3]);
      }
      if (max - min >= 18) continue;
      smooth[tile]++;
      sums[tile] += g;
    }
  }
  for (let i = 0; i < smooth.length; i++) light[i] = smooth[i] ? sums[i] / smooth[i] : 0;
  return { cols, rows, smooth, light, colored };
}

/**
 * The paper: the largest connected area of smooth, neutral tiles above a
 * brightness, along with any pieces of the same sheet beyond a band of print.
 */
function paperPatch({ cols, rows, smooth, light }: Texture, minLight: number): Point[] {
  const paper = (i: number) => smooth[i] >= 8 && light[i] >= minLight;
  const solid = new Uint8Array(cols * rows);
  for (let i = 0; i < solid.length; i++) {
    if (!paper(i)) continue;
    const x = i % cols;
    let neighbors = 0;
    if (x > 0 && paper(i - 1)) neighbors++;
    if (x + 1 < cols && paper(i + 1)) neighbors++;
    if (i >= cols && paper(i - cols)) neighbors++;
    if (i + cols < solid.length && paper(i + cols)) neighbors++;
    solid[i] = neighbors >= 2 ? 1 : 0;
  }
  // Connect across short runs of ink without bridging large background gaps.
  const mask = solid.slice();
  for (let i = 0; i < solid.length; i++) {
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
  const patches: { points: Point[]; light: number }[] = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start]) continue;
    const queue = [start];
    mask[start] = 0;
    const points: Point[] = [];
    let sum = 0, lit = 0;
    for (let j = 0; j < queue.length; j++) {
      const i = queue[j], x = i % cols, y = Math.floor(i / cols);
      points.push({ x: (x + .5) * TILE, y: (y + .5) * TILE });
      if (light[i]) { sum += light[i]; lit++; }
      for (const next of [i - cols, i + cols, x ? i - 1 : -1, x + 1 < cols ? i + 1 : -1]) {
        if (mask[next]) {
          mask[next] = 0;
          queue.push(next);
        }
      }
    }
    if (points.length > 12) patches.push({ points, light: sum / Math.max(1, lit) });
  }
  patches.sort((a, b) => b.points.length - a.points.length);
  if (!patches.length || patches[0].points.length < mask.length * .04) return [];

  // Bold headings and colored lines can cut a sheet in two.
  const base = patches[0].light;
  const { whole: sheet, rest } = gather(
    // Light falls off along a long receipt, so a piece as wide as the sheet may differ more.
    patches.map(patch => patch.points), (k, share) => Math.abs(patches[k].light - base) < base * (share > .8 ? .4 : .14), .04, .3
  );
  // Two similar sheets are ambiguous, and a page that fills the picture is already a scan.
  if (sheet.length < mask.length * .05 || sheet.length > mask.length * .93 ||
      rest.length && rest[0].length > sheet.length * .55) return [];
  return sheet;
}

/**
 * Add to the first piece every other one that carries on in the same column or
 * row. `across` is how far it may stick out, and `gap` how far away it may be.
 * `allowed` also learns how much of the breadth of that column or row it covers.
 */
function gather(pieces: Point[][], allowed: (k: number, share: number) => boolean, across: number, gap: number) {
  let whole = pieces[0];
  const waiting = pieces.map((_, k) => k).slice(1);
  // Pieces arrive largest first. A tiled or checkered table can leave hundreds.
  const candidates = waiting.slice(0, 24).filter(k => pieces[k].length > pieces[0].length * .008);
  for (let joined = true; joined && candidates.length;) {
    joined = false;
    const box = paperBounds(whole), c = Math.cos(box.angle), s = Math.sin(box.angle);
    const w = box.right - box.left, h = box.bottom - box.top, near = Math.min(w, h) * gap;
    for (let j = 0; j < candidates.length; j++) {
      const points = pieces[candidates[j]], most = points.length * .96;
      let inColumn = 0, inRow = 0, gapX = Infinity, gapY = Infinity;
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const p of points) {
        const x = p.x * c + p.y * s, y = p.y * c - p.x * s;
        x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
        const dx = Math.max(box.left - x, x - box.right), dy = Math.max(box.top - y, y - box.bottom);
        if (dx < w * across) { inColumn++; gapY = Math.min(gapY, dy); }
        if (dy < h * across) { inRow++; gapX = Math.min(gapX, dx); }
      }
      const column = inColumn > most && gapY < near && h > w * .5 && allowed(candidates[j], (x1 - x0) / w);
      if (column || inRow > most && gapX < near && w > h * .5 && allowed(candidates[j], (y1 - y0) / h)) {
        whole = whole.concat(points);
        waiting.splice(waiting.indexOf(candidates[j]), 1);
        candidates.splice(j, 1);
        joined = true;
        break;
      }
    }
  }
  return { whole, rest: waiting.map(k => pieces[k]) };
}

// Work in the approximate orientation of the paper. Quantiles suppress small
// protrusions where the patch runs into a similarly colored background.
function paperBounds(points: Point[]): Bounds {
  let bestArea = Infinity;
  let bounds: Bounds = { left: 0, right: 0, top: 0, bottom: 0, angle: 0 };
  const sample = points.length > 2500 ? points.filter((_, i) => i % Math.ceil(points.length / 2500) === 0) : points;
  const n = Math.floor(sample.length * .006);
  // Counting positions finds the quantiles without sorting them at every angle.
  let far = 0;
  for (const p of sample) far = Math.max(far, Math.abs(p.x) + Math.abs(p.y));
  const middle = Math.ceil(far) + 1, across = new Uint16Array(2 * middle + 1), down = new Uint16Array(2 * middle + 1);
  const quantile = (counts: Uint16Array, from: number, step: number) => {
    let i = from;
    for (let left = n - counts[i]; left >= 0; left -= counts[i]) i += step;
    return i - middle;
  };
  const measure = (degrees: number) => {
    const angle = degrees * Math.PI / 180, c = Math.cos(angle), s = Math.sin(angle);
    across.fill(0);
    down.fill(0);
    for (const p of sample) {
      across[Math.round(p.x * c + p.y * s) + middle]++;
      down[Math.round(p.y * c - p.x * s) + middle]++;
    }
    const left = quantile(across, 0, 1), right = quantile(across, 2 * middle, -1);
    const top = quantile(down, 0, 1), bottom = quantile(down, 2 * middle, -1);
    const area = (right - left) * (bottom - top);
    if (area < bestArea) {
      bestArea = area;
      bounds = { left, right, top, bottom, angle };
    }
  };
  for (let degrees = -45; degrees < 45; degrees += 3) measure(degrees);
  const center = bounds.angle * 180 / Math.PI;
  for (const offset of [-2, -1, 1, 2]) measure(center + offset);
  return bounds;
}

/** Solve a small symmetric system. */
function solve(matrix: Float64Array, vector: Float64Array): Float64Array {
  const n = vector.length, a = matrix.slice(), b = vector.slice();
  for (let i = 0; i < n; i++) {
    let pivot = i;
    for (let j = i + 1; j < n; j++) if (Math.abs(a[j * n + i]) > Math.abs(a[pivot * n + i])) pivot = j;
    if (pivot !== i) {
      for (let k = i; k < n; k++) [a[i * n + k], a[pivot * n + k]] = [a[pivot * n + k], a[i * n + k]];
      [b[i], b[pivot]] = [b[pivot], b[i]];
    }
    const scale = a[i * n + i] || 1e-9;
    for (let j = i + 1; j < n; j++) {
      const factor = a[j * n + i] / scale;
      if (!factor) continue;
      for (let k = i; k < n; k++) a[j * n + k] -= factor * a[i * n + k];
      b[j] -= factor * b[i];
    }
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let k = i + 1; k < n; k++) b[i] -= a[i * n + k] * b[k];
    b[i] /= a[i * n + i] || 1e-9;
  }
  return b;
}

type Curve = (x: number) => number;

/**
 * Follow one side of the paper. A consensus line keeps lettering, clipped
 * corners and creases from moving the whole edge; a gentle curve then follows
 * paper that has bowed or curled.
 */
function fitSide(points: (Point & { weight: number })[], start: number, end: number, size: number) {
  const loose = Math.max(4, size * .055);
  let best = { slope: 0, offset: 0 }, support = 0;
  for (let i = 0; i < points.length; i += 2) {
    const a = points[i];
    for (let j = i + 8; j < points.length; j += 3) {
      const b = points[j], slope = (b.y - a.y) / (b.x - a.x);
      if (Math.abs(slope) > .32) continue;
      const offset = a.y - slope * a.x;
      let total = 0;
      for (const p of points) {
        const miss = Math.abs(p.y - slope * p.x - offset) / loose;
        if (miss < 1) total += p.weight * (1 - miss * miss);
      }
      if (total > support) { support = total; best = { slope, offset }; }
    }
  }
  if (!support) return null;
  const middle = (start + end) / 2, half = (end - start) / 2;
  let curve: Curve = x => best.slope * x + best.offset;
  for (const tolerance of [loose, loose * .7, loose * .45, Math.max(2.5, loose * .3), Math.max(2, loose * .22)]) {
    const matrix = new Float64Array(16), vector = new Float64Array(4);
    for (const p of points) {
      const miss = (p.y - curve(p.x)) / tolerance;
      if (Math.abs(miss) >= 1) continue;
      const weight = p.weight * (1 - miss * miss) ** 2, t = (p.x - middle) / half;
      const basis = [1, t, t * t, t * t * t];
      for (let i = 0; i < 4; i++) {
        vector[i] += weight * basis[i] * p.y;
        for (let j = 0; j < 4; j++) matrix[i * 4 + j] += weight * basis[i] * basis[j];
      }
    }
    // Prefer a straight side unless the photo clearly shows otherwise.
    matrix[10] += matrix[0] * .02;
    matrix[15] += matrix[0] * .04;
    if (matrix[0] < 1e-6) return null;
    const c = solve(matrix, vector);
    curve = x => {
      const t = (x - middle) / half, u = clamp(t, -1.15, 1.15);
      return c[0] + c[1] * t + c[2] * u * u + c[3] * u * u * u;
    };
  }
  const close = Math.max(2.5, size * .012);
  const near = points.filter(p => Math.abs(p.y - curve(p.x)) <= close);
  const span = near.length ? near[near.length - 1].x - near[0].x : 0;
  return { curve, support: near.length, span: span / (end - start), strength: near.reduce((sum, p) => sum + p.weight, 0) / Math.max(1, near.length) };
}

function detect(photo: Photo, points: Point[], whole: boolean): { outline: ReceiptOutline; score: number } | null {
  const box = paperBounds(points);
  const c = Math.cos(box.angle), s = Math.sin(box.angle);
  const unrotate = (x: number, y: number) => ({ x: x * c - y * s, y: y * c + x * s });
  const w = box.right - box.left, h = box.bottom - box.top;
  const fill = points.length * TILE ** 2 / (w * h);
  if (Math.min(w, h) < 56 || fill < .5) return null;
  const { data, width, height } = photo;

  // Search perpendicular to each tentative side for a sustained change from
  // neutral, light paper to a darker or more colorful background.
  function side(vertical: boolean, start: number, end: number, edge: number, inward: number) {
    const candidates: (Point & { weight: number })[] = [];
    const radius = Math.ceil(Math.min(w, h) * .13 + (end - start) * .035);
    let outside = 0;
    const count = 72;
    for (let i = 0; i < count; i++) {
      const x = start + (end - start) * (.03 + .94 * (i + .5) / count);
      const light = (y: number) => {
        const p = vertical ? unrotate(y, x) : unrotate(x, y);
        const u = Math.floor(p.x), v = Math.floor(p.y);
        if (u < 0 || v < 0 || u >= width || v >= height) return -1;
        const k = 3 * (u + v * width);
        return Math.min(data[k], data[k + 1], data[k + 2]);
      };
      let score = 0, y = 0;
      for (let d = -radius; d <= radius; d++) {
        const t = edge + d;
        const inner = light(t + inward), outer = light(t - inward);
        if (inner < 40 || outer < 0) continue;
        const deeper = light(t + 3 * inward), background = light(t - 3 * inward);
        const limit = Math.max(16, inner * .11);
        if (Math.abs(inner - deeper) > limit || inner - outer < Math.max(5, inner * .045)) continue;
        const contrast = (.65 * (inner - outer) + .35 * (deeper - (background < 0 ? outer : background))) * 220 / Math.max(90, inner);
        const strength = Math.min(85, contrast) - .55 * Math.abs(d);
        if (strength > score) { score = strength; y = t; }
      }
      if (score >= 3) candidates.push({ x, y, weight: Math.min(1, score / 28) });
      // The paper runs out of the picture here.
      if (light(edge - inward * 5) < 0 || light(edge - inward * 9) < 0) outside++;
    }
    const fit = candidates.length >= 12 ? fitSide(candidates, start, end, Math.min(w, h)) : null;
    if (fit && fit.support >= 26 && fit.span > .6) {
      return { curve: fit.curve, quality: Math.min(1, fit.support / 50) * (.5 + .5 * fit.strength), clipped: false };
    }
    // The photo stops before the paper does. Clean up everything that it shows.
    if (outside < count * .15 || outside + candidates.length < count * .65) return null;
    let last = edge, missed = 0;
    for (const p of points) {
      const t = vertical ? p.x * c + p.y * s : p.y * c - p.x * s;
      if ((t - last) * inward < 0) last = t;
      if (fit && (t - fit.curve(vertical ? p.y * c - p.x * s : p.x * c + p.y * s)) * inward < -TILE) missed++;
    }
    const follow = fit && fit.support >= 10 && missed < points.length * .004;
    return { curve: follow ? fit.curve : () => last - inward * TILE, quality: .3, clipped: true };
  }

  const left = side(true, box.top, box.bottom, box.left, 1);
  const right = side(true, box.top, box.bottom, box.right, -1);
  if (!left || !right) return null;
  const top = side(false, box.left, box.right, box.top, 1);
  const bottom = side(false, box.left, box.right, box.bottom, -1);
  if (!top || !bottom) return null;
  const sides = [top, right, bottom, left];
  const clipped = sides.filter(value => value.clipped).length;
  // A screenshot also runs to the edge of its picture, and needs no cleaning.
  if (clipped > 2 || clipped && (whole || isDigital(photo, points))) return null;

  const built = buildOutline(sides.map(value => value.curve), box, photo, clipped ? .3 : .02);
  if (!built) return null;
  const quality = sides.reduce((sum, value) => sum + value.quality, 0) / 4;
  return { outline: built.outline, score: quality * Math.min(1, fill + .15) * Math.min(1, .55 + built.area) };
}

/** Paper photographed by a camera is never exactly one color. */
function isDigital({ data, width }: Photo, points: Point[]): boolean {
  const colors = new Map<number, number>();
  let most = 0;
  for (const p of points) {
    const i = 3 * (Math.floor(p.y) * width + Math.floor(p.x)), color = data[i] << 16 | data[i + 1] << 8 | data[i + 2];
    const seen = (colors.get(color) ?? 0) + 1;
    colors.set(color, seen);
    most = Math.max(most, seen);
  }
  return most > points.length * .5;
}

interface Bounds { left: number; right: number; top: number; bottom: number; angle: number; }

/** Turn four curves, given in the paper's own orientation, into corners and bends in the photo. */
function buildOutline([top, right, bottom, left]: Curve[], box: Bounds, { width, height }: Size, beyond = .02) {
  const c = Math.cos(box.angle), s = Math.sin(box.angle);
  const unrotate = (x: number, y: number) => ({ x: x * c - y * s, y: y * c + x * s });
  const meet = (v: Curve, u: Curve, x: number, y: number) => {
    for (let i = 0; i < 12; i++) { x = v(y); y = u(x); }
    return { x, y };
  };
  const flat = [
    meet(left, top, box.left, box.top), meet(right, top, box.right, box.top),
    meet(right, bottom, box.right, box.bottom), meet(left, bottom, box.left, box.bottom)
  ];
  const lengths = flat.map((p, i) => distance(p, flat[(i + 1) % 4]));
  if (Math.min(...lengths) < 50 || lengths.some((v, i) => v < .66 * lengths[(i + 2) % 4])) return null;

  const bend = (curve: Curve, vertical: boolean, a: Point, b: Point) => Array.from({ length: STEPS + 1 }, (_, i) => {
    const t = i / STEPS, x = a.x + (b.x - a.x) * t, y = a.y + (b.y - a.y) * t;
    return vertical ? unrotate(curve(y) - x, 0) : unrotate(0, curve(x) - y);
  });
  let corners = flat.map(p => unrotate(p.x, p.y));
  let bends = [
    bend(top, false, flat[0], flat[1]), bend(right, true, flat[1], flat[2]),
    bend(bottom, false, flat[3], flat[2]), bend(left, true, flat[0], flat[3])
  ];
  const slack = Math.max(width, height) * beyond;
  if (corners.some(p => p.x < -slack || p.y < -slack || p.x >= width + slack || p.y >= height + slack)) return null;
  // A sideways narrow paper is most useful in portrait orientation.
  if (lengths[0] > lengths[1] * 1.35) {
    corners = [corners[3], corners[0], corners[1], corners[2]];
    const flip = (values: Point[]) => values.slice().reverse();
    bends = [flip(bends[3]), bends[0], flip(bends[1]), bends[2]];
  }
  return { outline: { corners, bends } as ReceiptOutline, area: lengths[0] * lengths[1] / (width * height) };
}

/**
 * White paper on a white table has no brightness of its own to go by. Find the
 * block of print instead, then look outward from it for the faint line or
 * shadow where the paper ends.
 */
function detectByPrint(photo: Photo): ReceiptOutline | null {
  const { data, width, height } = photo;
  const grey = new Uint8Array(width * height);
  for (let i = 0; i < grey.length; i++) grey[i] = data[3 * i + 1];
  const light = close({ data: grey, width, height }, 7);
  const cell = 6, cols = Math.ceil(width / cell), rows = Math.ceil(height / cell);
  const counts = new Uint8Array(cols * rows);
  const print = new Uint8Array(grey.length), stack = new Int32Array(grey.length);
  for (let i = 0; i < grey.length; i++) print[i] = grey[i] < light[i] * .74 ? 1 : 0;
  // A long thin line is the shadow beside the paper, not lettering on it.
  for (let start = 0; start < print.length; start++) {
    if (print[start] !== 1) continue;
    let size = 0, x0 = width, x1 = 0, y0 = height, y1 = 0;
    stack[size++] = start;
    print[start] = 2;
    for (let j = 0; j < size; j++) {
      const i = stack[j], x = i % width, y = (i - x) / width;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      for (let v = Math.max(0, y - 1); v <= Math.min(height - 1, y + 1); v++) {
        for (let u = Math.max(0, x - 1); u <= Math.min(width - 1, x + 1); u++) {
          if (print[v * width + u] === 1) { print[v * width + u] = 2; stack[size++] = v * width + u; }
        }
      }
    }
    const long = Math.max(x1 - x0, y1 - y0);
    if (long > 50 && size < long * 7) for (let j = 0; j < size; j++) print[stack[j]] = 0;
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) if (print[y * width + x]) counts[Math.floor(y / cell) * cols + Math.floor(x / cell)]++;
  }
  // Lines of print sit close together. Join them into blocks.
  const reach = Math.max(3, Math.round(Math.max(cols, rows) * .035));
  const seen = new Uint8Array(cols * rows);
  const blocks: Point[][] = [];
  let total = 0;
  for (let start = 0; start < counts.length; start++) {
    if (counts[start] < 3) continue;
    total++;
    if (seen[start]) continue;
    const queue = [start];
    seen[start] = 1;
    for (let j = 0; j < queue.length; j++) {
      const cx = queue[j] % cols, cy = Math.floor(queue[j] / cols);
      for (let y = Math.max(0, cy - reach); y <= Math.min(rows - 1, cy + reach); y++) {
        for (let x = Math.max(0, cx - reach); x <= Math.min(cols - 1, cx + reach); x++) {
          const next = y * cols + x;
          if (counts[next] >= 3 && !seen[next]) { seen[next] = 1; queue.push(next); }
        }
      }
    }
    blocks.push(queue.map(i => ({ x: (i % cols + .5) * cell, y: (Math.floor(i / cols) + .5) * cell })));
  }
  if (!blocks.length) return null;
  blocks.sort((a, b) => b.length - a.length);
  const ink = gather(blocks, () => true, .16, .4).whole;
  if (ink.length < 60 || ink.length < total * .7) return null;
  const box: Bounds = paperBounds(ink);

  // Rows of print are sharpest when viewed exactly level.
  const marks: Point[] = [];
  const inBlock = new Uint8Array(cols * rows);
  for (const p of ink) inBlock[Math.floor(p.y / cell) * cols + Math.floor(p.x / cell)] = 1;
  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      const i = y * width + x;
      if (print[i] && inBlock[Math.floor(y / cell) * cols + Math.floor(x / cell)]) marks.push({ x, y });
    }
  }
  let sharpest = 0, angle = box.angle;
  const histogram = new Uint32Array(2 * (width + height));
  for (let step = -26; step <= 26; step++) {
    const candidate = box.angle + step * .5 * Math.PI / 180, c = Math.cos(candidate), s = Math.sin(candidate);
    histogram.fill(0);
    let score = 0;
    for (const p of marks) score += 2 * histogram[Math.round((p.y * c - p.x * s) / 2 + width)]++ + 1;
    if (score > sharpest) { sharpest = score; angle = candidate; }
  }
  const c = Math.cos(angle), s = Math.sin(angle);
  const xs = Float32Array.from(ink, p => p.x * c + p.y * s).sort(), ys = Float32Array.from(ink, p => p.y * c - p.x * s).sort();
  const level: Bounds = { left: xs[0] - cell, right: xs[xs.length - 1] + cell, top: ys[0] - cell, bottom: ys[ys.length - 1] + cell, angle };
  const w = level.right - level.left, h = level.bottom - level.top;
  if (Math.min(w, h) < 56) return null;

  let found = 0;
  const at = (x: number, y: number) => {
    const u = Math.round(x * c - y * s), v = Math.round(y * c + x * s);
    return u < 0 || v < 0 || u >= width || v >= height ? -1 : grey[v * width + u];
  };
  function side(vertical: boolean, start: number, end: number, edge: number, outward: number) {
    const candidates: (Point & { weight: number })[] = [], count = 72, limit = Math.round(Math.min(w, h) * .45);
    const line = new Float32Array(limit + 5);
    for (let i = 0; i < count; i++) {
      const x = start + (end - start) * (i + .5) / count;
      // Averaging along the edge brings a faint step out of the grain.
      let length = 0;
      for (; length < limit + 5; length++) {
        let sum = 0;
        for (let k = -8; k <= 8; k += 2) {
          const value = vertical ? at(edge + outward * length, x + k) : at(x + k, edge + outward * length);
          if (value < 0) { sum = -1; break; }
          sum += value;
        }
        if (sum < 0) break;
        line[length] = sum / 9;
      }
      let best = 0, y = 0;
      for (let d = 4; d + 4 < length; d++) {
        const inside = (line[d - 4] + line[d - 3] + line[d - 2]) / 3, outside = (line[d + 4] + line[d + 3] + line[d + 2]) / 3;
        // Either the paper and table differ, or the edge casts a thin shadow.
        const step = Math.abs(inside - outside), seam = Math.min(inside, outside) - (line[d - 1] + 2 * line[d] + line[d + 1]) / 4;
        const strength = Math.max(step, seam) - d * .008;
        if (strength > best) { best = strength; y = edge + outward * d; }
      }
      if (best >= 2) candidates.push({ x, y, weight: Math.min(1, best / 10) });
    }
    const fit = candidates.length >= 24 ? fitSide(candidates, start, end, Math.min(w, h)) : null;
    if (fit && fit.support >= 24 && fit.span > .55) { found++; return fit.curve; }
    const margin = Math.min(w, h) * .05;
    return () => edge + outward * margin;
  }
  const curves = [
    side(false, level.left, level.right, level.top, -1), side(true, level.top, level.bottom, level.right, 1),
    side(false, level.left, level.right, level.bottom, 1), side(true, level.top, level.bottom, level.left, -1)
  ];
  // Without at least two real edges this may be a screenshot or a page of a book.
  return found >= 2 ? buildOutline(curves, level, photo)?.outline ?? null : null;
}

/** Everything the sheet covers, following it into soft shadows that were too dark to begin with. */
function coveredTiles({ cols, rows, smooth, light, colored }: Texture, points: Point[]): Sheet {
  const tiles = new Uint8Array(cols * rows), queue: number[] = [];
  for (let i = 0; i < tiles.length; i++) if (colored[i] > TILE * TILE * .5) tiles[i] = COLORED;
  for (const p of points) {
    const i = Math.floor(p.y / TILE) * cols + Math.floor(p.x / TILE);
    tiles[i] = PAPER;
    queue.push(i);
  }
  for (let j = 0; j < queue.length; j++) {
    const i = queue[j], x = i % cols;
    if (!light[i]) continue;
    for (const next of [x ? i - 1 : -1, x + 1 < cols ? i + 1 : -1, i - cols, i + cols]) {
      if (next < 0 || next >= tiles.length || tiles[next] || smooth[next] < 8) continue;
      if (Math.abs(light[next] - light[i]) > light[i] * .14) continue;
      tiles[next] = PAPER;
      queue.push(next);
    }
  }
  return { x: 0, y: 0, cols, rows, tiles };
}

/**
 * Locate the receipt in a small, packed RGB thumbnail. Several brightness
 * levels are tried, because a white receipt on a white table, one crossed by a
 * shadow and one in a dim room each stand out at a different level.
 */
export function findReceipt(photo: Photo, quick = false): ReceiptOutline | null {
  const even = balance(photo), texture = measureTexture(even);
  let best: { outline: ReceiptOutline; score: number; points: Point[] } | null = null;
  const tried = new Set<number>();
  for (const level of quick ? [120, 170] : [150, 110, 80, 60, 180, 198, 210, 220]) {
    const points = paperPatch(texture, level);
    // Often several levels outline the very same sheet.
    if (!points.length || tried.has(points.length)) continue;
    tried.add(points.length);
    const found = detect(even, points, quick);
    if (found && (!best || found.score > best.score)) best = { ...found, points };
    if (best && best.score > .8) break;
  }
  const outline = best && !quick ? { ...best.outline, sheet: coveredTiles(texture, best.points) } : best?.outline ?? null;
  if (best && (quick || best.score > .3)) return outline;
  return (quick ? null : detectByPrint(even)) ?? outline;
}

/** Just the corners, for the live camera guide, which waits until the whole receipt is in view. */
export function findReceiptCorners(photo: Photo): Point[] | null {
  return findReceipt(photo, true)?.corners ?? null;
}

// ── Flattening the paper ─────────────────────────────────────────────────────

type Map2D = (u: number, v: number, out: Point) => void;

/** From the flat page (0–1 in each direction) to the photographed, possibly bowed, sheet. */
function pageMap({ corners: [a, b, c, d], bends }: ReceiptOutline): Map2D {
  const dx = a.x - b.x + c.x - d.x, dy = a.y - b.y + c.y - d.y;
  const det = (b.x - c.x) * (d.y - c.y) - (d.x - c.x) * (b.y - c.y);
  const g = (dx * (d.y - c.y) - dy * (d.x - c.x)) / det;
  const h = (dy * (b.x - c.x) - dx * (b.y - c.y)) / det;
  const offset = (side: Point[], t: number, weight: number, out: Point) => {
    const position = clamp(t, 0, 1) * STEPS, i = Math.min(STEPS - 1, Math.floor(position)), f = position - i;
    out.x += weight * (side[i].x + f * (side[i + 1].x - side[i].x));
    out.y += weight * (side[i].y + f * (side[i + 1].y - side[i].y));
  };
  return (u, v, out) => {
    const scale = 1 / (1 + g * u + h * v);
    out.x = (a.x + ((1 + g) * b.x - a.x) * u + ((1 + h) * d.x - a.x) * v) * scale;
    out.y = (a.y + ((1 + g) * b.y - a.y) * u + ((1 + h) * d.y - a.y) * v) * scale;
    // Position along each straight side, allowing for its foreshortening.
    const along = (1 + g) * u * scale, down = (1 + h) * v * scale;
    offset(bends[0], along, 1 - v, out);
    offset(bends[2], along, v, out);
    offset(bends[3], down, 1 - u, out);
    offset(bends[1], down, u, out);
  };
}

/** Vertical straightening of the print, as offsets in units of page width on a small grid. */
interface Straightening {
  /** Broad curves: a cubic across the page at each of these heights. */
  rows: number; terms: Float64Array;
  /** Small local bumps on top of them, at evenly spaced points. */
  bumps?: { rows: number; cols: number; values: Float64Array };
}
const POWERS = 3;

function lift({ rows, terms, bumps }: Straightening, u: number, y: number): number {
  const position = clamp(y, 0, 1) * (rows - 1), i = Math.min(rows - 2, Math.floor(position)), f = position - i;
  const t = 2 * u - 1;
  let power = t, total = 0;
  for (let k = 0; k < POWERS; k++) {
    const a = terms[i * POWERS + k], b = terms[(i + 1) * POWERS + k];
    total += power * (a + f * (b - a));
    power *= t;
  }
  if (bumps) {
    const { cols, values } = bumps, down = clamp(y, 0, 1) * (bumps.rows - 1), across = clamp(u, 0, 1) * (cols - 1);
    const j = Math.min(bumps.rows - 2, Math.floor(down)), k = Math.min(cols - 2, Math.floor(across)), at = j * cols + k;
    const g = down - j, h = across - k;
    total += (values[at] * (1 - h) + values[at + 1] * h) * (1 - g) + (values[at + cols] * (1 - h) + values[at + cols + 1] * h) * g;
  }
  return total;
}

/**
 * Printed lines are straight; curled paper bends them. Compare how rows of ink
 * line up between neighboring columns, and find the smooth surface that makes
 * them level again. Pages without enough print are left as they are.
 */
function straighten(page: Photo): Straightening {
  const { data, width, height } = page;
  const rows = clamp(Math.round(height / width * 5), 5, 20);
  const result: Straightening = { rows, terms: new Float64Array(rows * POWERS) };
  const light = paperLight(page);
  const ink = new Float32Array(data.length);
  for (let i = 0; i < ink.length; i++) ink[i] = Math.max(0, 1 - data[i] / Math.max(40, light[i]) - .06);

  const strips = 13;
  const reach = Math.max(4, Math.round(width * .022)), window = Math.round(width * .11), hop = Math.round(width * .055);
  for (let pass = 0; pass < 5; pass++) {
    const profiles = readStrips(ink, width, height, strips, result);
    const size = rows * POWERS, matrix = new Float64Array(size * size), vector = new Float64Array(size);
    let evidence = 0;
    for (const gap of [1, 2, 3]) {
      for (let k = 0; k + gap < strips; k++) {
        const a = profiles[k], b = profiles[k + gap];
        const ta = 2 * (k + .5) / strips - 1, tb = 2 * (k + gap + .5) / strips - 1;
        for (let start = 0; start + window < height; start += hop) {
          const match = compare(a, b, start, window, reach);
          if (!match) continue;
          // Rows of b sit `shift` lower than rows of a.
          const y = (start + window / 2) / height, position = y * (rows - 1);
          const i = Math.min(rows - 2, Math.floor(position)), f = position - i;
          const weight = match.weight / gap;
          evidence += weight;
          const basis: [number, number][] = [];
          let pa = ta, pb = tb;
          for (let p = 0; p < POWERS; p++) {
            basis.push([i * POWERS + p, (pb - pa) * (1 - f)], [(i + 1) * POWERS + p, (pb - pa) * f]);
            pa *= ta; pb *= tb;
          }
          for (const [m, x] of basis) {
            vector[m] += weight * x * match.shift / width;
            for (const [n, z] of basis) matrix[m * size + n] += weight * x * z;
          }
        }
      }
    }
    if (evidence < 6) return result;
    // Neighboring heights bend alike, and strong bends need strong evidence.
    const stiff = evidence * .002;
    for (let i = 0; i < size; i++) matrix[i * size + i] += evidence * (i % POWERS === 0 ? .0004 : .0015);
    for (let i = 0; i + 1 < rows; i++) {
      for (let p = 0; p < POWERS; p++) {
        const m = i * POWERS + p, n = m + POWERS;
        matrix[m * size + m] += stiff; matrix[n * size + n] += stiff;
        matrix[m * size + n] -= stiff; matrix[n * size + m] -= stiff;
      }
    }
    const change = solve(matrix, vector);
    let largest = 0;
    for (let i = 0; i < size; i++) {
      result.terms[i] = clamp(result.terms[i] + change[i], -.14, .14);
      largest = Math.max(largest, Math.abs(change[i]));
    }
    if (largest < .0006) break;
  }
  levelBumps(ink, width, height, result);
  return result;
}

/** Ink per row in each of several columns, read along the surface found so far. */
function readStrips(ink: Float32Array, width: number, height: number, strips: number, shape: Straightening): Float32Array[] {
  const STEP = 8, lifts = new Float32Array(Math.ceil(height / STEP) + 2);
  return Array.from({ length: strips }, (_, k) => {
    const profile = new Float32Array(height);
    for (let x = Math.floor(k * width / strips); x < Math.floor((k + 1) * width / strips); x += 2) {
      for (let j = 0; j < lifts.length; j++) lifts[j] = lift(shape, (x + .5) / width, j * STEP / height) * width;
      for (let y = 0; y < height; y++) {
        const j = Math.floor(y / STEP), source = y + lifts[j] + (y / STEP - j) * (lifts[j + 1] - lifts[j]);
        const i = Math.floor(source), f = source - i;
        if (i < 0 || i + 1 >= height) continue;
        profile[y] += ink[i * width + x] * (1 - f) + ink[(i + 1) * width + x] * f;
      }
    }
    // Lettering varies along a line. Its rhythm from row to row does not.
    let previous = profile[0];
    for (let y = 1; y + 1 < height; y++) {
      const smooth = (previous + 2 * profile[y] + profile[y + 1]) / 4;
      previous = profile[y];
      profile[y] = smooth;
    }
    return profile;
  });
}

/**
 * Paper from a pocket is crumpled, so a line can rise and dip more than once.
 * With the broad curves gone, level what is left between close neighbors. The
 * surface stays smooth, and stays put wherever there is no print to go by.
 */
function levelBumps(ink: Float32Array, width: number, height: number, shape: Straightening) {
  const cols = 11, rows = clamp(Math.round(height / width * 13), 8, 56), size = rows * cols, band = 2 * cols;
  const bumps = shape.bumps = { rows, cols, values: new Float64Array(size) };
  const strips = 17, reach = Math.max(3, Math.round(width * .015)), window = Math.round(width * .062), hop = Math.round(width * .021);
  for (let pass = 0; pass < 5; pass++) {
    const profiles = readStrips(ink, width, height, strips, shape);
    // Only neighbors in this grid interact, so a narrow band holds the whole system.
    const matrix = new Float64Array(size * band), vector = new Float64Array(size);
    const add = (m: number, n: number, value: number) => { if (n <= m) matrix[m * band + m - n] += value; };
    let evidence = 0;
    // Codes and logos are far denser than lettering, and say nothing about lines.
    const starts = Math.max(0, Math.ceil((height - window) / hop)), amounts = new Float32Array(strips * starts);
    profiles.forEach((profile, k) => {
      for (let n = 0; n < starts; n++) for (let y = n * hop; y < n * hop + window; y++) amounts[k * starts + n] += profile[y];
    });
    const inked = amounts.filter(amount => amount > 0).sort(), dense = (inked[Math.floor(inked.length * .5)] ?? 0) * 3.2;
    for (const gap of [1, 2, 3]) {
      for (let k = 0; k + gap < strips; k++) {
        for (let n = 0; n < starts; n++) {
          if (Math.max(amounts[k * starts + n], amounts[(k + gap) * starts + n]) > dense) continue;
          const start = n * hop, match = compare(profiles[k], profiles[k + gap], start, window, reach);
          if (!match) continue;
          const weight = match.weight / gap, down = (start + window / 2) / height * (rows - 1);
          const j = Math.min(rows - 2, Math.floor(down)), g = down - j, parts: [number, number][] = [];
          for (const [strip, sign] of [[k, -1], [k + gap, 1]]) {
            const across = (strip + .5) / strips * (cols - 1), i = Math.min(cols - 2, Math.floor(across)), h = across - i;
            for (const [row, share] of [[j, 1 - g], [j + 1, g]]) {
              parts.push([row * cols + i, sign * share * (1 - h)], [row * cols + i + 1, sign * share * h]);
            }
          }
          evidence += weight;
          for (const [m, x] of parts) {
            vector[m] += weight * x * match.shift / width;
            for (const [n, z] of parts) add(m, n, weight * x * z);
          }
        }
      }
    }
    if (evidence < 6) return;
    const typical = evidence / size;
    // Pull toward a flat, smooth surface: the change from the current one is what is solved for.
    const pull = (points: [number, number][], strength: number) => {
      let now = 0;
      for (const [m, x] of points) now += x * bumps.values[m];
      for (const [m, x] of points) {
        vector[m] -= strength * x * now;
        for (const [n, z] of points) add(m, n, strength * x * z);
      }
    };
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        const at = j * cols + i;
        pull([[at, 1]], typical * .006);
        if (i && i + 1 < cols) pull([[at - 1, 1], [at, -2], [at + 1, 1]], typical * .03);
        if (j + 1 < rows) pull([[at, 1], [at + cols, -1]], typical * .05);
      }
    }
    const change = solveBand(matrix, vector, band);
    let largest = 0;
    for (let i = 0; i < size; i++) {
      bumps.values[i] = clamp(bumps.values[i] + change[i], -.05, .05);
      largest = Math.max(largest, Math.abs(change[i]));
    }
    if (largest < .0008) break;
  }
}

/** Solve a symmetric positive system stored as its lower band, by Cholesky decomposition. */
function solveBand(matrix: Float64Array, vector: Float64Array, band: number): Float64Array {
  const n = vector.length, x = vector.slice();
  for (let i = 0; i < n; i++) {
    for (let j = Math.max(0, i - band + 1); j <= i; j++) {
      let sum = matrix[i * band + i - j];
      for (let k = Math.max(0, i - band + 1, j - band + 1); k < j; k++) sum -= matrix[i * band + i - k] * matrix[j * band + j - k];
      matrix[i * band + i - j] = i === j ? Math.sqrt(Math.max(1e-12, sum)) : sum / matrix[j * band];
    }
  }
  for (let i = 0; i < n; i++) {
    for (let k = Math.max(0, i - band + 1); k < i; k++) x[i] -= matrix[i * band + i - k] * x[k];
    x[i] /= matrix[i * band];
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let k = i + 1; k < Math.min(n, i + band); k++) x[i] -= matrix[k * band + k - i] * x[k];
    x[i] /= matrix[i * band];
  }
  return x;
}

/** The vertical offset that best lines up two rows-of-ink profiles, if there is a clear one. */
function compare(a: Float32Array, b: Float32Array, start: number, count: number, reach: number) {
  if (start < reach || start + count + reach >= b.length) return null;
  let meanA = 0, energyA = 0;
  for (let y = start; y < start + count; y++) meanA += a[y];
  meanA /= count;
  for (let y = start; y < start + count; y++) energyA += (a[y] - meanA) ** 2;
  if (energyA < count * .02) return null;
  const scores = new Float32Array(2 * reach + 1);
  let best = 0;
  for (let shift = -reach; shift <= reach; shift++) {
    let meanB = 0, energyB = 0, product = 0;
    for (let y = start; y < start + count; y++) meanB += b[y + shift];
    meanB /= count;
    for (let y = start; y < start + count; y++) {
      const v = b[y + shift] - meanB;
      energyB += v * v;
      product += (a[y] - meanA) * v;
    }
    // Lines of print repeat, so favor the smallest shift that explains the match.
    const score = energyB < count * .02 ? 0 : product / Math.sqrt(energyA * energyB) - .12 * Math.abs(shift) / reach;
    scores[shift + reach] = score;
    if (score > scores[best]) best = shift + reach;
  }
  if (scores[best] < .42 || best === 0 || best === 2 * reach) return null;
  const before = scores[best - 1], peak = scores[best], after = scores[best + 1];
  const curve = before - 2 * peak + after;
  const fraction = curve < 0 ? clamp(.5 * (before - after) / curve, -.5, .5) : 0;
  return { shift: best - reach + fraction, weight: (peak - .3) ** 2 * Math.min(1, energyA / count) };
}

/** Read the photo along the flattened page. Cubic sampling keeps small print smooth when enlarged. */
function rectify(photo: Photo, map: Map2D, width: number, height: number, shape?: Straightening): Page {
  const data = new Uint8Array(width * height), src = photo.data, stride = photo.width;
  const maxX = photo.width - 3, maxY = photo.height - 3;
  // The page curves gently, so positions between points on a grid can be interpolated.
  const cell = 16, cols = Math.ceil(width / cell) + 1, rows = Math.ceil(height / cell) + 1;
  const gx = new Float32Array(cols * rows), gy = new Float32Array(cols * rows), at = { x: 0, y: 0 };
  const inset = .004;
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const u = i * cell / width;
      let v = j * cell / height;
      if (shape) v += lift(shape, u, v) * width / height;
      map(inset + (1 - 2 * inset) * u, clamp(inset * width / height + (1 - 2 * inset * width / height) * v, 0, 1), at);
      gx[j * cols + i] = at.x;
      gy[j * cols + i] = at.y;
    }
  }
  const partial = gx.some(x => x < -1 || x > photo.width + 1) || gy.some(y => y < -1 || y > photo.height + 1);
  const outside = partial ? new Uint8Array(width * height) : undefined;
  // Weights for each 1/64 of a pixel, in 1/1024 so that the loop stays in whole numbers.
  const cubic = new Int32Array(4 * 65);
  for (let i = 0; i <= 64; i++) {
    const t = i / 64;
    cubic[i * 4] = Math.round(1024 * ((-.5 * t + 1) * t - .5) * t);
    cubic[i * 4 + 2] = Math.round(1024 * ((-1.5 * t + 2) * t + .5) * t);
    cubic[i * 4 + 3] = Math.round(1024 * (.5 * t - .5) * t * t);
    cubic[i * 4 + 1] = 1024 - cubic[i * 4] - cubic[i * 4 + 2] - cubic[i * 4 + 3];
  }
  for (let y = 0; y < height; y++) {
    const j = Math.floor(y / cell), fy = y / cell - j;
    for (let i = 0; i < cols - 1; i++) {
      const k = j * cols + i;
      const x0 = gx[k] + fy * (gx[k + cols] - gx[k]), x1 = gx[k + 1] + fy * (gx[k + cols + 1] - gx[k + 1]);
      const y0 = gy[k] + fy * (gy[k + cols] - gy[k]), y1 = gy[k + 1] + fy * (gy[k + cols + 1] - gy[k + 1]);
      const stepX = (x1 - x0) / cell, stepY = (y1 - y0) / cell, from = i * cell, to = Math.min(width, from + cell);
      let sx = x0 - .5, sy = y0 - .5;
      for (let x = from; x < to; x++, sx += stepX, sy += stepY) {
        // Positions are positive here, so truncating is the same as rounding down.
        const px = (sx < 1 ? 1 : sx > maxX ? maxX : sx) * 64 + .5 | 0, py = (sy < 1 ? 1 : sy > maxY ? maxY : sy) * 64 + .5 | 0;
        const wx = (px & 63) << 2, wy = (py & 63) << 2;
        const a = cubic[wx], b = cubic[wx + 1], c = cubic[wx + 2], d = cubic[wx + 3];
        const p = ((py >> 6) - 1) * stride + (px >> 6) - 1, q = p + stride, r = q + stride, t = r + stride;
        const total = cubic[wy] * (src[p] * a + src[p + 1] * b + src[p + 2] * c + src[p + 3] * d) +
          cubic[wy + 1] * (src[q] * a + src[q + 1] * b + src[q + 2] * c + src[q + 3] * d) +
          cubic[wy + 2] * (src[r] * a + src[r + 1] * b + src[r + 2] * c + src[r + 3] * d) +
          cubic[wy + 3] * (src[t] * a + src[t + 1] * b + src[t + 2] * c + src[t + 3] * d);
        const value = total + 524288 >> 20;
        data[y * width + x] = value < 0 ? 0 : value > 255 ? 255 : value;
        if (outside && (sx < 0 || sy < 0 || sx > photo.width - 1 || sy > photo.height - 1)) outside[y * width + x] = 1;
      }
    }
  }
  return { data, width, height, outside, grid: { cell, cols, rows, x: gx, y: gy } };
}

// ── Cleaning the page ────────────────────────────────────────────────────────

// Grayscale morphological closing (sliding maximum then minimum) estimates
// local paper brightness across ink strokes, shadows and sharp fold lines.
function close(page: Photo, radius: number): Uint8Array {
  const { data, width, height } = page;
  const work = new Uint8Array(data.length), light = new Uint8Array(data.length);
  const queue = new Int32Array(Math.max(width, height) + radius + 1);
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

/** The same over a wide area, where a third of the detail is plenty. */
function closeWide({ data, width, height }: Photo, radius: number): Float32Array {
  const step = 3, cols = Math.ceil(width / step), rows = Math.ceil(height / step);
  const small = new Uint8Array(cols * rows), far = new Float32Array(data.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const k = Math.floor(y / step) * cols + Math.floor(x / step), value = data[y * width + x];
      if (value > small[k]) small[k] = value;
    }
  }
  const closed = Float32Array.from(close({ data: small, width: cols, height: rows }, Math.round(radius / step)));
  enlarge(closed, cols, rows, step, width, height, (y, row) => far.set(row, y * width));
  return far;
}

/** Sliding average over a square, in place of a Gaussian blur. */
function soften(data: Float32Array, width: number, height: number, radius: number) {
  const line = new Float32Array(Math.max(width, height));
  function pass(count: number, start: number, step: number) {
    let sum = 0, inside = 0;
    for (let x = 0; x < count + radius; x++) {
      if (x < count) { sum += line[x] = data[start + x * step]; inside++; }
      if (x > 2 * radius) { sum -= line[x - 2 * radius - 1]; inside--; }
      if (x >= radius) data[start + (x - radius) * step] = sum / inside;
    }
  }
  if (radius < 1) return;
  for (let y = 0; y < height; y++) pass(width, y * width, 1);
  for (let x = 0; x < width; x++) pass(height, x, width);
}

/** Enlarge a coarse map to page size. */
function enlarge(coarse: Float32Array, cols: number, rows: number, cell: number, width: number, height: number, row: (y: number, values: Float32Array) => void) {
  const values = new Float32Array(width), from = new Int32Array(width), blend = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    const u = clamp((x + .5) / cell - .5, 0, cols - 1);
    from[x] = Math.min(Math.max(0, cols - 2), Math.floor(u));
    blend[x] = u - from[x];
  }
  const line = new Float32Array(cols + 1);
  for (let y = 0; y < height; y++) {
    const v = clamp((y + .5) / cell - .5, 0, rows - 1), j = Math.min(Math.max(0, rows - 2), Math.floor(v)), f = v - j;
    const k = j * cols, next = rows > 1 ? cols : 0;
    for (let i = 0; i < cols; i++) line[i] = coarse[k + i] + f * (coarse[k + next + i] - coarse[k + i]);
    line[cols] = line[cols - 1];
    for (let x = 0; x < width; x++) {
      const i = from[x], a = line[i];
      values[x] = a + blend[x] * (line[i + 1] - a);
    }
    row(y, values);
  }
}

/** Brightness of the bare paper everywhere on the page, including underneath the ink. */
function paperLight(page: Photo): Uint8Array {
  const { data, width, height } = page;
  const cell = Math.max(1, Math.round(width / 300));
  const cols = Math.ceil(width / cell), rows = Math.ceil(height / cell);
  // The brighter half of each cell ignores ink without chasing single noisy pixels.
  const small = new Uint8Array(cols * rows);
  for (let j = 0; j < rows; j++) {
    const top = j * cell, bottom = Math.min(height, top + cell);
    for (let i = 0; i < cols; i++) {
      const left = i * cell, right = Math.min(width, left + cell);
      let mean = 0;
      for (let y = top; y < bottom; y++) for (let k = y * width + left, end = y * width + right; k < end; k++) mean += data[k];
      mean /= (bottom - top) * (right - left);
      let sum = 0, above = 0;
      for (let y = top; y < bottom; y++) {
        for (let k = y * width + left, end = y * width + right; k < end; k++) if (data[k] >= mean) { sum += data[k]; above++; }
      }
      small[j * cols + i] = above ? sum / above : mean;
    }
  }
  const coarse = { data: small, width: cols, height: rows };
  // Lettering is thinner than a crease or the edge of a shadow. Following the
  // page closely absorbs those, wherever they are too faint to be a bold shape.
  const fine = close(coarse, Math.max(2, Math.round(cols * .0072)));
  const near = close({ data: fine, width: cols, height: rows }, Math.max(3, Math.round(cols * .017)));
  // A bold logo is wider than the neighborhood above and would be mistaken for
  // shadow. Where the page is far darker than its surroundings, look further out.
  const far = closeWide({ data: near, width: cols, height: rows }, Math.round(cols * .075));
  // Packed bars and codes blur into grey and pass for shadow too. Shadow is
  // smooth, while a code is busy with dark and light all over.
  const busy = new Float32Array(small.length);
  for (let i = 0; i < busy.length; i++) busy[i] = 1 - Math.min(small[i], near[i]) / Math.max(1, near[i]);
  soften(busy, cols, rows, Math.max(2, Math.round(cols * .012)));
  const smooth = new Float32Array(small.length);
  for (let i = 0; i < smooth.length; i++) {
    const bold = clamp((.8 - fine[i] / Math.max(1, near[i])) / .1, 0, 1);
    const shade = fine[i] + bold * (near[i] - fine[i]);
    const lightness = near[i] / Math.max(1, far[i]);
    const code = clamp((busy[i] - .17) / .08, 0, 1) * clamp((.97 - lightness) / .06, 0, 1);
    const solid = Math.max(code, clamp((.56 - lightness) / .1, 0, 1));
    smooth[i] = shade + solid * (far[i] - shade);
  }
  soften(smooth, cols, rows, 1);
  soften(smooth, cols, rows, 1);
  const light = new Uint8Array(data.length);
  enlarge(smooth, cols, rows, cell, width, height, (y, row) => {
    for (let x = 0; x < width; x++) light[y * width + x] = row[x] + .5;
  });
  return light;
}

/** Darkness of the print relative to the paper, 0–1, with the grain of the photo measured. */
function inkMap(page: Photo) {
  const { data } = page, light = paperLight(page);
  const ink = new Float32Array(data.length);
  for (let i = 0; i < ink.length; i++) ink[i] = Math.max(0, 1 - data[i] / Math.max(24, light[i]));
  // Half of the page is bare paper. The spread of its own contrast is the noise.
  const histogram = new Uint32Array(200);
  let count = 0;
  for (let i = 0; i < ink.length; i += 7) { histogram[Math.min(199, Math.floor(ink[i] * 400))]++; count++; }
  let level = 0;
  for (let seen = 0; level < 199 && seen < count * .5; level++) seen += histogram[level];
  return { ink, light, noise: Math.max(.004, level / 400) };
}

/**
 * Find print that belongs to the back of the paper. Many stores advertise there,
 * and it shows through as a pale mirror image between the lines. It is set
 * larger than the receipt itself, and light spreads on its way through the
 * sheet, so its edges are softer and further apart than those of the print on
 * the front. Marks that are both pale and soft are left out, when they run down
 * the page. A faded line, pencil or a light pen is pale but still crisp.
 */
function showsThrough(ink: Float32Array, width: number, height: number, cell: number, cols: number, rows: number) {
  // Work at about 500 points across, which also averages out most of the grain.
  const step = Math.max(1, Math.round(width / 500)), w = Math.floor(width / step), h = Math.floor(height / step);
  const small = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let v = 0; v < step; v++) for (let k = (y * step + v) * width + x * step, end = k + step; k < end; k++) sum += ink[k];
      small[y * w + x] = sum / step ** 2;
    }
  }
  soften(small, w, h, 1);
  // How much the page changes over a short and a longer distance. Crisp edges
  // complete most of their change at once.
  const near = new Float64Array(cols * rows), far = new Float64Array(cols * rows), points = new Uint16Array(cols * rows);
  const peak = new Float32Array(cols * rows), LONG = 4;
  // A small histogram for each cell finds its darkest marks without sorting.
  const BINS = 200, levels = new Uint16Array(cols * rows * BINS);
  for (let y = 0; y + LONG < h; y++) {
    for (let x = 0; x + LONG < w; x++) {
      const i = y * w + x, k = Math.floor((y + .5) * step / cell) * cols + Math.floor((x + .5) * step / cell), value = small[i];
      near[k] += (small[i + 1] - value) ** 2 + (small[i + w] - value) ** 2;
      far[k] += (small[i + LONG] - value) ** 2 + (small[i + LONG * w] - value) ** 2;
      points[k]++;
      levels[k * BINS + Math.min(BINS - 1, value * BINS | 0)]++;
    }
  }
  for (let k = 0; k < peak.length; k++) {
    if (!points[k]) continue;
    let left = Math.floor(points[k] * .06), level = BINS - 1;
    while (level > 0 && (left -= levels[k * BINS + level]) >= 0) level--;
    peak[k] = (level + .5) / BINS;
  }
  // Ordinary bare paper shows what the grain alone contributes.
  const order = Array.from(peak.keys()).filter(k => points[k]).sort((a, b) => far[a] / points[a] - far[b] / points[b]);
  const bare = order.slice(Math.floor(order.length * .1), Math.floor(order.length * .35));
  let grainNear = 0, grainFar = 0, count = 0;
  for (const k of bare) { grainNear += near[k]; grainFar += far[k]; count += points[k]; }
  grainNear /= Math.max(1, count); grainFar /= Math.max(1, count);
  const grain = bare.map(k => peak[k]).sort((a, b) => a - b)[Math.floor(bare.length * .9)] ?? 0;
  const crispness = (cells: number[]) => {
    let a = 0, b = 0;
    for (const k of cells) { a += near[k] - grainNear * points[k]; b += far[k] - grainFar * points[k]; }
    return b > 0 ? Math.max(0, a) / b : 0;
  };
  // Where nothing is darker than the grain of ordinary paper, there is no print.
  const bareCells = Uint8Array.from(peak, value => value < grain * 1.25 ? 1 : 0);
  const drop = new Uint8Array(cols * rows), front = new Uint8Array(cols * rows), none = { drop, front, bare: bareCells, level: 0 };
  const strongest = peak.slice().sort()[Math.floor(peak.length * .92)];
  const print = Array.from(peak.keys()).filter(k => peak[k] > strongest * .6), sharpness = crispness(print);
  if (!sharpness) return none;
  const lowest = Math.max(strongest * .045, grain * 1.35), pale = (k: number) => peak[k] > lowest && peak[k] < strongest * .5;
  // The rim of a dark letter is crisp whatever lies behind it, so judge a mark
  // by the parts that stand clear of the lettering.
  const clear = (k: number) => {
    const x = k % cols, y = Math.floor(k / cols);
    for (let j = Math.max(0, y - 1); j <= Math.min(rows - 1, y + 1); j++) {
      for (let i = Math.max(0, x - 1); i <= Math.min(cols - 1, x + 1); i++) if (peak[j * cols + i] >= strongest * .5) return false;
    }
    return true;
  };
  const seen = new Uint8Array(cols * rows);
  const regions: { cells: number[]; level: number; crisp: number; known: boolean; size: number }[] = [];
  for (let start = 0; start < peak.length; start++) {
    if (seen[start] || !pale(start)) continue;
    const cells = [start];
    seen[start] = 1;
    for (let j = 0; j < cells.length; j++) {
      const x = cells[j] % cols, y = Math.floor(cells[j] / cols);
      for (const next of [x ? cells[j] - 1 : -1, x + 1 < cols ? cells[j] + 1 : -1, y ? cells[j] - cols : -1, y + 1 < rows ? cells[j] + cols : -1]) {
        if (next >= 0 && !seen[next] && pale(next)) { seen[next] = 1; cells.push(next); }
      }
    }
    // Judge the region by its clearest marks, not by the paper around them.
    const level = cells.map(k => peak[k]).sort((a, b) => b - a)[Math.floor(cells.length * .2)];
    const marks = cells.filter(k => peak[k] > level * .55), apart = marks.filter(clear), known = apart.length >= 4;
    regions.push({ cells, level, crisp: crispness(known ? apart : marks) / sharpness, known, size: marks.length });
  }

  // One soft mark proves nothing, and may be a stamp. Advertising on the back
  // covers a good part of the page and carries on down the length of it.
  const soft = regions.filter(region => region.known && region.crisp < .82 && region.level > strongest * .08);
  const covered = soft.reduce((sum, region) => sum + region.size, 0);
  const crisp = regions.filter(region => region.known && region.crisp >= .82).reduce((sum, region) => sum + region.size, 0);
  const bands = new Set(soft.flatMap(region => region.cells.map(k => Math.floor(Math.floor(k / cols) / rows * 8))));
  if (covered < print.length * .05 || covered < crisp || bands.size < 4) return none;
  soft.sort((a, b) => a.level - b.level);
  let share = covered * .85, level = 0;
  for (const region of soft) { level = region.level; if ((share -= region.size) <= 0) break; }
  for (const region of regions) {
    const back = region.known ? region.crisp < (region.level < level * 1.3 ? 1 : .84) : region.level < level * 1.3;
    if (back) for (const k of region.cells) drop[k] = 1;
    else if (region.known) for (const k of region.cells) front[k] = 1;
  }
  return { drop, front, bare: bareCells, level };
}

/**
 * How dark printing is in each part of the page. Dividing by it gives a worn
 * print head or a heat-faded line the same black as the rest, while bare paper
 * keeps a floor so its grain is never mistaken for lettering.
 */
function inkStrength(ink: Float32Array, light: Uint8Array, width: number, height: number, noise: number) {
  const cell = Math.max(6, Math.round(width * .017)), cols = Math.ceil(width / cell), rows = Math.ceil(height / cell);
  let brightness = 0;
  for (let i = 0; i < light.length; i += 97) brightness += light[i];
  brightness /= Math.ceil(light.length / 97);
  // Grain stands out more in shadow, so the bar for calling something ink is higher there.
  const floorAt = (i: number, j: number) => {
    const y = Math.min(height - 1, Math.round((j + .5) * cell)), x = Math.min(width - 1, Math.round((i + .5) * cell));
    return Math.max(.05, noise * 3.2 * clamp(brightness / Math.max(20, light[y * width + x]), 1, 3));
  };
  // Leave the back of the paper out, so that nothing is measured against it.
  const back = showsThrough(ink, width, height, cell, cols, rows);
  const strengths = new Float32Array(cols * rows), weights = new Float32Array(cols * rows);
  const overall = new Uint32Array(256), histogram = new Uint32Array(256);
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      histogram.fill(0);
      let marks = 0, area = 0;
      const floor = Math.max(floorAt(i, j), back.level * 1.15);
      for (let y = j * cell; y < Math.min(height, (j + 1) * cell); y++) {
        for (let x = i * cell; x < Math.min(width, (i + 1) * cell); x++) {
          area++;
          const value = ink[y * width + x];
          if (value < floor) continue;
          marks++;
          histogram[Math.min(255, Math.floor(value * 256))]++;
        }
      }
      if (marks < area * .02) continue;
      let left = Math.max(1, marks * .14), level = 255;
      while (level > 0 && (left -= histogram[level]) > 0) level--;
      strengths[j * cols + i] = level / 256;
      weights[j * cols + i] = Math.min(1, marks / (area * .12));
      overall[level] += marks;
    }
  }
  let total = 0;
  for (const value of overall) total += value;
  let left = total * .3, typical = 255;
  while (typical > 0 && (left -= overall[typical]) > 0) typical--;

  for (let i = 0; i < weights.length; i++) if (back.drop[i] || back.bare[i]) weights[i] = 0;

  // Fill the gaps between letters from their neighbors.
  const sums = strengths.map((value, i) => value * weights[i]), spread = weights.slice();
  soften(sums, cols, rows, 1); soften(spread, cols, rows, 1);
  const result = new Float32Array(cols * rows);
  for (let i = 0; i < result.length; i++) {
    const around = spread[i] > .004 ? sums[i] / spread[i] : typical / 256;
    // A faint character keeps its own level beside a dark one.
    const own = weights[i];
    const least = Math.max(floorAt(i % cols, Math.floor(i / cols)) * 1.35, typical / 256 * (spread[i] > .004 ? .16 : .45),
      Math.min(typical / 256 * .8, back.level * 3.2));
    result[i] = back.drop[i] ? Math.max(around, typical / 256 * .8) : Math.max(least, own ? around + own * .65 * (strengths[i] - around) : around);
  }
  // Marks no darker than this came through the paper, unless they are known to be on the front.
  const through = (x: number, y: number) => back.front[Math.floor(y / cell) * cols + Math.floor(x / cell)] ? 0 : back.level * 1.3;
  return { cell, cols, rows, values: result, typical: typical / 256, through };
}

/**
 * Clear the table where a corner of the sheet is torn off or curls away. From
 * the middle of the page outward, a side only moves inward for good: where the
 * paper comes back further along, whatever interrupted it was print. A corner
 * in shadow is left alone, since it comes out as clean paper.
 */
function clearTable({ data, width, height, grid }: Page, sheet: Sheet, kx: number, ky: number) {
  const { cell, cols, rows } = grid, middle = Math.floor(rows / 2);
  const tileAt = (k: number) => {
    const x = Math.floor((grid.x[k] / kx - sheet.x) / TILE), y = Math.floor((grid.y[k] / ky - sheet.y) / TILE);
    return x < 0 || y < 0 || x >= sheet.cols || y >= sheet.rows ? 0 : sheet.tiles[y * sheet.cols + x];
  };
  const tile = Math.max(1, TILE * kx * width / Math.max(1, Math.hypot(grid.x[cols - 1 + middle * cols] - grid.x[middle * cols], grid.y[cols - 1 + middle * cols] - grid.y[middle * cols])));
  for (const fromLeft of [true, false]) {
    const reach = new Float32Array(rows).fill(-1);
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i + 1 < cols; i++) {
        const k = j * cols + (fromLeft ? i : cols - 1 - i);
        if (tileAt(k) === PAPER && tileAt(fromLeft ? k + 1 : k - 1) === PAPER) { reach[j] = i * cell; break; }
      }
    }
    for (const step of [1, -1]) {
      const end = step > 0 ? rows - 1 : 0;
      let least = Infinity;
      for (let j = end; j !== middle; j -= step) {
        if (reach[j] >= 0) least = Math.min(least, reach[j]);
        reach[j] = least;
      }
      for (let j = middle; j !== end + step; j += step) if (reach[j] === Infinity || reach[j] < 0) reach[j] = j === middle ? 0 : reach[j - step];
      const cut = (y: number) => {
        const v = y / cell, j = Math.min(rows - 2, Math.floor(v)), value = reach[j] + (v - j) * (reach[j + 1] - reach[j]);
        return value < Math.max(cell, tile) * 1.5 ? 0 : Math.min(width, Math.round(value - cell * .5 - tile * .5));
      };
      const from = step > 0 ? middle * cell : 0, to = step > 0 ? height : middle * cell;
      let area = 0, dark = 0, colored = 0, points = 0;
      for (let y = from; y < to; y++) {
        const count = cut(y);
        for (let n = 0; n < count; n++) if (data[y * width + (fromLeft ? n : width - 1 - n)] < 128) dark++;
        area += count;
        if (y % cell) continue;
        for (let n = 0; n < count; n += cell) {
          points++;
          if (tileAt(y / cell * cols + (fromLeft ? n / cell : cols - 1 - n / cell)) === COLORED) colored++;
        }
      }
      if (!area || dark < area * .22 && colored < points * .4) continue;
      for (let y = from; y < to; y++) {
        const count = cut(y);
        // Tiles only locate the edge roughly. Follow whatever dark table is left
        // from there, but nothing that stands clear of it.
        const at = (n: number) => y * width + (fromLeft ? n : width - 1 - n);
        let end = count;
        if (count) {
          const limit = Math.min(width, count + Math.round(cell + tile * 2));
          for (let n = count, blank = 0; n < limit && blank < 2; n++) {
            if (data[at(n)] < 200) { end = n + 1; blank = 0; } else blank++;
          }
        }
        for (let n = 0; n < end; n++) data[at(n)] = 255;
      }
    }
  }
}

/**
 * Remove what is not print: specks of dust, faint fold lines and slivers of
 * table along the border. Anything close to lettering is kept, so a decimal
 * point can never be mistaken for a speck.
 */
function removeMarks(page: Photo, ink: Float32Array, typical: number, through: (x: number, y: number) => number) {
  const { data, width, height } = page;
  const labels = new Int32Array(data.length), parents = [0];
  const find = (i: number) => { while (parents[i] !== i) i = parents[i] = parents[parents[i]]; return i; };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (data[i] > 176) continue;
      let label = x > 0 ? labels[i - 1] : 0;
      if (y > 0) {
        for (let k = x > 0 ? -1 : 0; k <= (x + 1 < width ? 1 : 0); k++) {
          const above = labels[i - width + k];
          if (!above) continue;
          if (!label) label = above;
          else {
            const a = find(label), b = find(above);
            if (a !== b) parents[Math.max(a, b)] = Math.min(a, b);
          }
        }
      }
      if (!label) { label = parents.length; parents.push(label); }
      labels[i] = label;
    }
  }
  const count = parents.length;
  const area = new Uint32Array(count), dark = new Float32Array(count);
  const xx = new Float64Array(count), yy = new Float64Array(count), xy = new Float64Array(count);
  const xs = new Float64Array(count), ys = new Float64Array(count);
  const x0 = new Int32Array(count).fill(width), x1 = new Int32Array(count).fill(-1);
  const y0 = new Int32Array(count).fill(height), y1 = new Int32Array(count).fill(-1);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (!labels[i]) continue;
      const k = labels[i] = find(labels[i]);
      area[k]++;
      dark[k] += ink[i];
      xs[k] += x; ys[k] += y; xx[k] += x * x; yy[k] += y * y; xy[k] += x * y;
      if (x < x0[k]) x0[k] = x;
      if (x > x1[k]) x1[k] = x;
      if (y < y0[k]) y0[k] = y;
      if (y > y1[k]) y1[k] = y;
    }
  }

  // Judge specks against the size of the lettering, which differs between a till
  // roll and a full page. Heights are weighted by ink so that dust has no say.
  const heights = new Float32Array(Math.ceil(width * .06) + 1);
  let printed = 0;
  for (let k = 1; k < count; k++) {
    const h = y1[k] - y0[k] + 1;
    if (h < 6 || h >= heights.length || x1[k] - x0[k] > h * 4) continue;
    heights[h] += area[k];
    printed += area[k];
  }
  let letter = 6;
  for (let seen = heights[letter]; letter < heights.length - 1 && seen < printed * .3;) seen += heights[++letter];
  // A full stop is roughly a sixth as wide as the letters are tall.
  const dot = Math.max(3, letter ** 2 / 36), border = width * .025, edge = Math.max(2, width * .004);
  const drop = new Uint8Array(count);
  // Folds are thin and perfectly straight. Pen strokes are neither.
  const isStraight = (k: number) => {
    const n = area[k], mx = xs[k] / n, my = ys[k] / n;
    const a = xx[k] / n - mx * mx, b = yy[k] / n - my * my, c = xy[k] / n - mx * my;
    const spread = Math.sqrt((a - b) ** 2 / 4 + c * c), most = (a + b) / 2 + spread, least = Math.max(0, (a + b) / 2 - spread);
    // A straight bar varies across its length only by its own thickness.
    const length = Math.sqrt(12 * most), thickness = n / length;
    return length > 7 * thickness && least < thickness ** 2 / 4 + (length * .008) ** 2;
  };
  // Where the letters are, on a coarse grid about one line of print tall.
  const cell = Math.max(4, Math.round(width * .02)), cols = Math.ceil(width / cell), rows = Math.ceil(height / cell);
  const letters = new Uint8Array(cols * rows), folds: number[] = [];
  const shade = new Float32Array(cols * rows), weight = new Float32Array(cols * rows);
  const besideEdge = (distance: number, k: number) =>
    x0[k] < distance || y0[k] < distance || x1[k] >= width - distance || y1[k] >= height - distance;
  for (let k = 1; k < count; k++) {
    if (!area[k]) continue;
    const w = x1[k] - x0[k] + 1, h = y1[k] - y0[k] + 1, strength = dark[k] / area[k];
    if (strength < through(x0[k] + w / 2, y0[k] + h / 2)) { drop[k] = 1; continue; }
    const long = Math.max(w, h), flat = w > h;
    const touching = besideEdge(edge, k);
    // A strip of table runs along the border. Anything reaching further in may
    // be a ruled line, along with whatever is written across it.
    const along = flat ? y0[k] < edge || y1[k] >= height - edge : x0[k] < edge || x1[k] >= width - edge;
    const inBorder = flat ? y1[k] < border || y0[k] > height - border : x1[k] < border || x0[k] > width - border;
    if (long > letter * 2.5 && (inBorder && long > 5 * Math.min(w, h) || along && Math.min(w, h) < width * .07) ||
        besideEdge(edge * 2, k) && inBorder && long > letter * 1.3 && long > 3 * Math.min(w, h) ||
        touching && long < letter * .6 || touching && inBorder && strength < typical * .6) { drop[k] = 1; continue; }
    if (long > Math.max(width * .025, letter) && strength < typical * .5 && isStraight(k)) { folds.push(k); continue; }
    // Paper grain is small, pale and on its own. It must not vouch for more grain.
    const grain = strength < typical * .4 && long < letter * .35;
    if (area[k] >= dot * 1.6 && strength > typical * .12 && !grain) {
      for (let j = Math.floor(y0[k] / cell); j <= Math.floor(y1[k] / cell); j++) {
        for (let i = Math.floor(x0[k] / cell); i <= Math.floor(x1[k] / cell); i++) {
          const at = j * cols + i;
          letters[at] = 1;
          shade[at] += dark[k];
          weight[at] += area[k];
        }
      }
    }
  }
  // A fold is much fainter than the lettering around it. A ruled line is not.
  for (const k of folds) {
    let sum = 0, total = 0;
    for (let j = Math.max(0, Math.floor(y0[k] / cell) - 3); j <= Math.min(rows - 1, Math.floor(y1[k] / cell) + 3); j++) {
      for (let i = Math.max(0, Math.floor(x0[k] / cell) - 3); i <= Math.min(cols - 1, Math.floor(x1[k] / cell) + 3); i++) {
        sum += shade[j * cols + i];
        total += weight[j * cols + i];
      }
    }
    if (!total || dark[k] / area[k] < .74 * sum / total) drop[k] = 1;
  }
  const beside = (k: number) => {
    const cx = Math.floor((x0[k] + x1[k]) / 2 / cell), cy = Math.floor((y0[k] + y1[k]) / 2 / cell);
    for (let j = Math.max(0, cy - 1); j <= Math.min(rows - 1, cy + 1); j++) {
      for (let i = Math.max(0, cx - 1); i <= Math.min(cols - 1, cx + 1); i++) if (letters[j * cols + i]) return true;
    }
    return false;
  };
  for (let k = 1; k < count; k++) {
    if (!area[k] || drop[k]) continue;
    const tiny = area[k] < Math.max(2, dot * .1);
    const pale = dark[k] / area[k] < typical * .4 && Math.max(x1[k] - x0[k], y1[k] - y0[k]) < letter * .35;
    if (tiny || (pale || area[k] < dot * 1.6) && !beside(k)) drop[k] = 1;
  }
  let left = width, right = -1, top = height, bottom = -1;
  for (let k = 1; k < count; k++) {
    if (!area[k] || drop[k]) continue;
    left = Math.min(left, x0[k]); right = Math.max(right, x1[k]);
    top = Math.min(top, y0[k]); bottom = Math.max(bottom, y1[k]);
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (data[i] === 255) continue;
      if (labels[i]) { if (drop[labels[i]]) data[i] = 255; continue; }
      // The soft rim of a stroke belongs to it. Grey on its own does not.
      let rim = false;
      for (let j = Math.max(0, y - 1); !rim && j <= Math.min(height - 1, y + 1); j++) {
        for (let k = Math.max(0, x - 1); k <= Math.min(width - 1, x + 1); k++) {
          const label = labels[j * width + k];
          if (label && !drop[label]) { rim = true; break; }
        }
      }
      if (!rim) data[i] = 255;
    }
  }
  return right < 0 ? null : { left, right, top, bottom };
}

/** The same white margin on every side, however tightly the paper was cut or photographed. */
function trim(page: Photo, box: { left: number; right: number; top: number; bottom: number }): Photo {
  const margin = Math.round(page.width * .045);
  const width = box.right - box.left + 1 + 2 * margin, height = box.bottom - box.top + 1 + 2 * margin;
  const data = new Uint8Array(width * height).fill(255);
  const from = Math.max(0, box.left - margin), to = Math.min(page.width, box.right + 1 + margin);
  for (let y = 0; y < height; y++) {
    const row = box.top - margin + y;
    if (row < 0 || row >= page.height) continue;
    data.set(page.data.subarray(row * page.width + from, row * page.width + to), y * width + from - box.left + margin);
  }
  return { data, width, height };
}

/**
 * In a barcode, slight blur leaves narrow bars much paler than wide ones, and
 * judging them by the same measure would lose them. Where ink is that dense,
 * compare each point with the darkest and lightest right beside it instead.
 */
function separateBars(ink: Float32Array, width: number, height: number, strengths: Float32Array, cell: number, cols: number, rows: number) {
  const density = new Float32Array(cols * rows), across = new Float32Array(cols * rows), along = new Float32Array(cols * rows);
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      let sum = 0, count = 0;
      for (let y = j * cell; y < Math.min(height, (j + 1) * cell); y += 2) {
        for (let x = i * cell; x < Math.min(width, (i + 1) * cell); x += 2) {
          const at = y * width + x, value = ink[at];
          sum += value;
          count++;
          if (x + 2 < width) across[j * cols + i] += Math.abs(ink[at + 2] - value);
          if (y + 2 < height) along[j * cols + i] += Math.abs(ink[at + 2 * width] - value);
        }
      }
      density[j * cols + i] = sum / Math.max(1, count);
    }
  }
  for (const map of [density, across, along]) soften(map, cols, rows, 1);
  const reach = Math.max(3, Math.round(width * .0055)), line = new Float32Array(cell + 2 * reach);
  // Written back at the end, so that no cell is compared with a changed neighbor.
  const pending: [number, number, number, Float32Array][] = [];
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const strength = strengths[j * cols + i];
      // Bars all run one way. Lettering and square codes change in both directions.
      const a = across[j * cols + i], b = along[j * cols + i], upright = a > b;
      if (density[j * cols + i] < strength * .28 || Math.max(a, b) < 3 * Math.min(a, b)) continue;
      const from = i * cell, to = Math.min(width, from + cell);
      const result = new Float32Array((to - from) * cell);
      for (let y = j * cell; y < Math.min(height, (j + 1) * cell); y++) {
        if (upright) for (let n = 0; n < to - from + 2 * reach; n++) line[n] = ink[y * width + clamp(from - reach + n, 0, width - 1)];
        for (let x = from; x < to; x++) {
          let low = 1, high = 0;
          for (let n = 0; n <= 2 * reach; n++) {
            const value = upright ? line[x - from + n] : ink[clamp(y - reach + n, 0, height - 1) * width + x];
            if (value < low) low = value;
            if (value > high) high = value;
          }
          const value = ink[y * width + x], contrast = high - low;
          // Solid ink has no gap beside it, and is left as it is.
          const local = high > strength * .3
            ? clamp((contrast / strength - .14) / .12, 0, 1) * clamp((.62 - low / strength) / .14, 0, 1) : 0;
          result[(y - j * cell) * (to - from) + x - from] = local ? value + local * ((value - low) / contrast * strength - value) : value;
        }
      }
      pending.push([from, j * cell, to - from, result]);
    }
  }
  for (const [x, y, w, values] of pending) {
    for (let v = 0; v * w < values.length && y + v < height; v++) ink.set(values.subarray(v * w, (v + 1) * w), (y + v) * width + x);
  }
}

/** The clean page: evenly black print on white paper. Null when there is no print to show. */
export function renderReceiptScan(original: Photo, thumbnail: Size, outline: ReceiptOutline, targetWidth = 1500): Photo | null {
  const kx = original.width / thumbnail.width, ky = original.height / thumbnail.height;
  const grow = (p: Point) => ({ x: p.x * kx, y: p.y * ky });
  const paper: ReceiptOutline = { corners: outline.corners.map(grow), bends: outline.bends.map(side => side.map(grow)) };
  const [a, b, c, d] = paper.corners;
  const across = (distance(a, b) + distance(c, d)) / 2, down = (distance(a, d) + distance(b, c)) / 2;
  if (across < 90 || down < 110) return null;
  const aspect = down / across;
  // Small print is enlarged so that its edges stay smooth. Large photos are not reduced below the target.
  let width = Math.round(clamp(across, Math.min(targetWidth, 1080), targetWidth));
  if (width * width * aspect > 9_000_000) width = Math.floor(Math.sqrt(9_000_000 / aspect));
  const height = Math.round(width * aspect);

  const map = pageMap(paper);
  const draftWidth = Math.min(width, 560);
  const shape = straighten(rectify(original, map, draftWidth, Math.round(draftWidth * aspect)));
  const page = rectify(original, map, width, height, shape);

  const { ink, light, noise } = inkMap(page);
  // Grain is finer than any stroke. Average it away in proportion to how strong it is.
  const enlarged = width / across;
  const blur = noise > .03 ? Math.round(clamp(noise * 30 * Math.max(1, enlarged), 1, 3)) : enlarged > 1.6 ? 1 : 0;
  if (blur) soften(ink, width, height, blur);
  // Blur and enlargement close up the inside of small figures. Undo some of it
  // where the photo is clean enough, so that a 0 stays open and an 8 is not a 3.
  const sharpen = clamp(1 - noise * 18, 0, .75);
  if (sharpen > .1) {
    const wide = ink.slice();
    soften(wide, width, height, Math.max(1, Math.round(width * .0022)));
    for (let i = 0; i < ink.length; i++) ink[i] = clamp(ink[i] + sharpen * (ink[i] - wide[i]), 0, 1);
  }
  const { cell, cols, rows, values, typical, through } = inkStrength(ink, light, width, height, blur ? noise * .6 : noise);
  if (typical < .07) return null;
  separateBars(ink, width, height, values, cell, cols, rows);
  let marks = 0;
  const { data } = page;
  enlarge(values, cols, rows, cell, width, height, (y, strength) => {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      // Half of full strength is the middle of a stroke's edge, so letters keep their weight.
      const t = clamp((ink[i] / strength[x] - .32) / .34, 0, 1);
      data[i] = Math.round(255 * (1 - t * t * (3 - 2 * t)));
      if (data[i] < 128) marks++;
    }
  });
  if (page.outside) for (let i = 0; i < data.length; i++) if (page.outside[i]) data[i] = 255;
  if (marks < data.length * .004 || marks > data.length * .42) return null;
  if (outline.sheet) clearTable(page, outline.sheet, kx, ky);
  const box = removeMarks(page, ink, typical, through);
  return box ? trim(page, box) : null;
}
