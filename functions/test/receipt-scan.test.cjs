const { test } = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { scanReceipt } = require('../lib/receipt-scan');
const { saveReceiptScan, isReceiptScanPath } = require('../lib/receipt-scan-storage');

// Synthetic pages keep private customer photos and platform-specific fonts out of the tests.
async function fixture({
  blank = false, background = '#443322', rotated = false, double = false, clipped = false, extra = '', dim = 1, sheet = '', rows = true, soft = 0, scale = 1
} = {}) {
  const marks = Array.from({ length: 18 }, (_, row) =>
    Array.from({ length: 24 }, (_, col) =>
      `<rect x="${28 + col * 12}" y="${44 + row * 45}" width="${col % 4 + 2}" height="15"/>`
    ).join('')).join('');
  const page = `${sheet || '<rect width="350" height="890" fill="url(#paper)"/>'}
    <g fill="#3a3a3a">${blank || !rows ? '' : marks}</g>${extra}`;
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 1100" width="${900 * scale}" height="${1100 * scale}">
    <defs><linearGradient id="paper" x1="0" y1="0" x2="0" y2="1">
      <stop stop-color="#fcfcfc"/><stop offset="1" stop-color="#b5b5b5"/>
    </linearGradient><filter id="through"><feGaussianBlur stdDeviation="1.8"/></filter></defs>
    <rect width="900" height="1100" fill="${background}"/>
    ${double ? `<g transform="translate(50 90)">${page}</g><g transform="translate(500 90)">${page}</g>`
      : `<g transform="translate(430 ${clipped ? 280 : 535}) rotate(10) translate(-175 -445)">${page}</g>`}
    </svg>`);
  const image = sharp(svg).linear(dim, 0);
  if (soft) image.blur(soft);
  if (rotated) image.rotate(270).withMetadata({ orientation: 6 });
  return image.jpeg({ quality: 93 }).toBuffer();
}

// Dark pixels in each of ten strips from top to bottom, ignoring the soft rims of the strokes.
async function inkRows(scan, strips = 10) {
  const pixels = await sharp(scan.bytes).greyscale().raw().toBuffer();
  const rows = new Array(strips).fill(0);
  for (let i = 0; i < pixels.length; i++) if (pixels[i] < 110) rows[Math.floor(i / pixels.length * strips)]++;
  return rows;
}

test('straightens a shadowed receipt, retaining the first and last rows and dropping EXIF', async () => {
  const input = await fixture({ rotated: true });
  const copy = Buffer.from(input);
  const scan = await scanReceipt(input);
  assert.deepEqual(input, copy);
  assert.ok(scan);
  // Small print is enlarged. The page keeps its shape, with an even margin around the print.
  assert.ok(scan.width > 900 && scan.width < 1200);
  const print = { width: 23 * 12 + 5, height: 17 * 45 + 15, margin: .045 * 350 };
  const shape = (print.height + 2 * print.margin) / (print.width + 2 * print.margin);
  assert.ok(Math.abs(scan.height / scan.width - shape) < .03);
  const meta = await sharp(scan.bytes).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.channels, 1);
  assert.equal(meta.exif, undefined);
  const pixels = await sharp(scan.bytes).greyscale().raw().toBuffer();
  const share = (from, to, test) => {
    const band = pixels.subarray(Math.round(scan.height * from) * scan.width, Math.round(scan.height * to) * scan.width);
    return band.filter(test).length / band.length;
  };
  // Level rows are solid across their own height and leave clean paper between them.
  assert.ok(share(.022, .036, v => v < 90) > .2);
  assert.ok(share(.964, .978, v => v < 90) > .2);
  assert.ok(share(.05, .066, v => v >= 248) > .995);
  assert.ok(share(.988, 1, v => v >= 248) > .995);
  // The shaded end comes out as black as the bright end.
  const rows = await inkRows(scan);
  assert.ok(Math.min(...rows) > Math.max(...rows) * .65, rows.join());
});

test('finds a receipt in a dim room, on white, and beside a hand', async () => {
  assert.ok(await scanReceipt(await fixture({ dim: .4 })));
  const white = await fixture({ background: '#f4f4f4', extra: '<rect x="349" width="2" height="890" fill="#777"/><rect y="889" width="350" height="2" fill="#777"/>' });
  assert.ok(await scanReceipt(white));
  assert.ok(await scanReceipt(await fixture({ extra: '<ellipse cx="350" cy="600" rx="28" ry="70" fill="#c78d6b"/>' })));
});

test('keeps faint print, pen strokes, small stops and everything below a colored line', async () => {
  const plain = await scanReceipt(await fixture());
  const before = await inkRows(plain, 18);
  const compare = async extra => (await inkRows(await scanReceipt(await fixture({ extra })), 18)).map((n, i) => n - before[i]);
  const gap = row => 44 + row * 45 + 24;

  // Heat-faded lettering, at a quarter of the usual contrast.
  const faint = await compare(Array.from({ length: 12 }, (_, i) =>
    `<rect x="${40 + i * 20}" y="${gap(8)}" width="4" height="12" fill="#b4b4b4"/>`).join(''));
  const total = rows => rows.reduce((sum, n) => sum + Math.max(0, n), 0);
  assert.ok(total(faint) > 4000, faint.join());

  const pen = await compare(`<path d="M60 ${gap(12) + 6}q20 -14 40 0t40 0t40 0t40 0" fill="none" stroke="#7d9cc4" stroke-width="3"/>`);
  assert.ok(total(pen) > 4000, pen.join());

  const stop = await compare(`<rect x="317" y="${44 + 5 * 45 + 11}" width="4" height="4" fill="#3a3a3a"/>`);
  assert.ok(Math.max(...stop) > 80, stop.join());

  // A band of colored print must not be mistaken for the end of the paper.
  const red = await scanReceipt(await fixture({ extra: `<rect x="4" y="${44 + 12 * 45 - 6}" width="342" height="30" fill="#c0392b"/>` }));
  assert.ok(Math.abs(red.height - plain.height) < plain.height * .03);
  assert.ok((await inkRows(red))[9] > 1000);
});

test('leaves out print from the back of the paper, and keeps equally pale print on the front', async () => {
  // At the resolution of a phone photo, where the front of the page is crisp.
  const scale = 3, before = await inkRows(await scanReceipt(await fixture({ scale })), 18);
  const gap = row => 44 + row * 45 + 19;
  // Pale bold shapes between the rows, as large advertising looks from behind.
  const shapes = filter => Array.from({ length: 16 }, (_, row) => [30, 105, 185, 260].map((x, i) =>
    `<path d="M${x + row % 3 * 6} ${gap(row)}h${34 + i * 4}v5h-${12 + i}v15h-9v-15h-13z"/>`).join('')).join('')
    .replace(/^/, `<g fill="#000" opacity=".2" ${filter}>`) + '</g>';
  const added = async extra => (await inkRows(await scanReceipt(await fixture({ extra, scale })), 18))
    .reduce((sum, n, i) => sum + Math.max(0, n - before[i]), 0);
  const through = await added(shapes('filter="url(#through)"')), front = await added(shapes(''));
  assert.ok(front > 60000, `front ${front}`);
  assert.ok(through < front * .03, `back ${through} of ${front}`);
});

test('clears the table where a corner is torn off, but not a corner in shadow', async () => {
  const torn = await scanReceipt(await fixture({
    // Slats with bright edges, so that the gap is not simply one dark shape.
    background: '#5b3a1e', scale: 2,
    sheet: `<path d="M0 0H350V890H0Z" fill="#5b3a1e"/>${Array.from({ length: 12 }, (_, i) =>
      `<path d="M0 ${745 + i * 12}H350" stroke="#d9c3a5" stroke-width="5"/>`).join('')}
      <path d="M0 0H350V890H125L0 745Z" fill="url(#paper)"/>`, rows: false,
    extra: '<g fill="#3a3a3a">' + Array.from({ length: 15 }, (_, row) => Array.from({ length: 24 }, (_, col) =>
      `<rect x="${28 + col * 12}" y="${44 + row * 45}" width="${col % 4 + 2}" height="15"/>`).join('')).join('') + '</g>',
  }));
  assert.ok(torn);
  const pixels = await sharp(torn.bytes).greyscale().raw().toBuffer();
  // Nothing but the fifteen rows is left: the page ends in its usual margin.
  const last = pixels.findLastIndex(v => v < 128), scale = torn.width / (281 + 31.5);
  assert.ok(Math.abs(last / torn.width / scale - (15.75 + 14 * 45 + 15)) < 12, `${last / torn.width / scale}`);
  const whole = await inkRows(await scanReceipt(await fixture()), 18);
  const shaded = await inkRows(await scanReceipt(await fixture({
    extra: '<path d="M0 700H150V890H0Z" fill="#000" opacity=".35"/>',
  })), 18);
  assert.ok(shaded[17] > whole[17] * .85, `${shaded[17]} of ${whole[17]}`);
});

test('keeps the bars of a dense barcode in a soft photo', async () => {
  // Narrow bars and gaps blur together into grey, which is not a shadow to be brightened away.
  const sizes = [1.2, 1.2, 2.4, 1.2, 3.6, 2.4, 1.2, 3.6, 1.2, 1.2, 2.4, 3.6, 1.2], bars = [];
  for (let x = 70, i = 0; x < 280; i++) { bars.push([x, sizes[i * 5 % 13]]); x += sizes[i * 5 % 13] + sizes[i * 7 % 13]; }
  const scan = await scanReceipt(await fixture({
    rows: false, soft: 2.4, scale: 3,
    extra: `<g fill="#2a2a2a">${bars.map(([x, w]) => `<rect x="${x}" y="300" width="${w}" height="90"/>`).join('')}
      ${[60, 120, 180, 480, 540, 600, 660, 720, 780, 830].map(y => `<rect x="40" y="${y}" width="250" height="12"/>`).join('')}</g>`,
  }));
  assert.ok(scan);
  const pixels = await sharp(scan.bytes).greyscale().raw().toBuffer(), unit = scan.width / (250 + 31.5);
  const at = x => Math.round((x - 40 + 15.75) * unit), y = Math.round((345 - 60 + 15.75) * unit);
  // Bars closer together than the blur have merged in the photo itself. Every other one must survive.
  let found = 0;
  for (let x = at(68); x < at(284); x++) if (pixels[y * scan.width + x] < 128 && pixels[y * scan.width + x - 1] >= 128) found++;
  assert.ok(found > bars.length * .92, `${found} of ${bars.length} bars`);
});

test('levels the lines of a crumpled receipt', async () => {
  // Every line rises and dips twice, by more than half the height of its letters.
  const wave = (x, row) => 9 * Math.sin(x / 350 * Math.PI * 4 + row * .35);
  const extra = '<g fill="#3a3a3a">' + Array.from({ length: 18 }, (_, row) => Array.from({ length: 24 }, (_, col) =>
    `<rect x="${28 + col * 12}" y="${44 + row * 45 + wave(28 + col * 12, row)}" width="${col % 4 + 2}" height="15"/>`
  ).join('')).join('') + '</g>';
  const spread = async options => {
    const scan = await scanReceipt(await fixture(options)), pixels = await sharp(scan.bytes).greyscale().raw().toBuffer();
    // Share of the page height that holds any part of a line.
    let filled = 0;
    for (let y = 0; y < scan.height; y++) {
      if (pixels.subarray(y * scan.width, (y + 1) * scan.width).filter(v => v < 128).length > scan.width * .02) filled++;
    }
    return filled / scan.height;
  };
  const straight = await spread({}), crumpled = await spread({ rows: false, extra });
  assert.ok(crumpled < straight * 1.35, `${crumpled} against ${straight}`);
});

test('distinguishes neutral paper from a smooth gray table', async () => {
  assert.ok(await scanReceipt(await fixture({ background: '#909090' })));
});

test('cleans up everything the photo shows of a receipt that runs out of the frame', async () => {
  const scan = await scanReceipt(await fixture({ clipped: true }));
  assert.ok(scan);
  const rows = await inkRows(scan);
  assert.ok(rows[0] > 0 && Math.min(...rows.slice(1)) > Math.max(...rows) * .5, rows.join());
});

test('declines blank, ambiguous or already digital pages', async () => {
  for (const options of [{ blank: true }, { double: true }]) {
    assert.equal(await scanReceipt(await fixture(options)), null, JSON.stringify(options));
  }
  const digital = await sharp({ create: { width: 600, height: 900, channels: 3, background: 'white' } })
    .composite([{ input: Buffer.from('<svg width="500" height="100"><rect width="350" height="20"/></svg>') }])
    .png().toBuffer();
  assert.equal(await scanReceipt(digital), null);
});

test('publishes a private derivative once and removes stale writes', async () => {
  const original = 'users/owner/receipts/photo.jpg';
  const input = await fixture();
  for (const state of ['running', 'deleted', 'superseded', 'replaced', 'already-scanned']) {
    let saved, update, deleted;
    const ref = {
      parent: { parent: { id: 'owner' } }, id: 'r',
      firestore: { runTransaction: fn => fn({
        get: async () => ({
          exists: state !== 'deleted',
          get: field => ({
            'processingAttempt.id': state === 'superseded' ? 'later' : 'current',
            'file.storagePath': state === 'replaced' ? 'different.jpg' : original,
            'scan.storagePath': state === 'already-scanned' ? 'prior.jpg' : null,
          })[field],
        }),
        update: (_, fields) => { update = fields; },
      }) },
    };
    const bucket = { file: path => ({
      save: async (bytes, options) => { saved = { path, bytes, options }; },
      delete: async () => { deleted = path; },
    }) };
    await saveReceiptScan(ref, bucket, 'current', original, input);
    assert.ok(isReceiptScanPath('owner', 'r', saved.path));
    assert.ok(!isReceiptScanPath('owner', 'other', saved.path));
    assert.ok(!isReceiptScanPath('another', 'r', saved.path));
    assert.ok(!isReceiptScanPath('owner', 'r', original));
    assert.equal(saved.options.metadata.cacheControl, 'private, no-store');
    assert.equal(saved.options.metadata.contentType, 'image/jpeg');
    assert.equal(saved.options.preconditionOpts.ifGenerationMatch, 0);
    if (state === 'running') {
      assert.deepEqual(Object.keys(update), ['scan']);
      assert.equal(update.scan.sizeBytes, saved.bytes.length);
      assert.equal(update.scan.storagePath, saved.path);
      assert.equal(deleted, undefined);
    } else {
      assert.equal(update, undefined);
      assert.equal(deleted, saved.path);
    }
  }
});
