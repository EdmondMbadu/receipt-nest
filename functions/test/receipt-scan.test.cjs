const { test } = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { scanReceipt } = require('../lib/receipt-scan');
const { saveReceiptScan, isReceiptScanPath } = require('../lib/receipt-scan-storage');

// Synthetic pages keep private customer photos and platform-specific fonts out of the tests.
async function fixture({ blank = false, background = '#443322', rotated = false, double = false, clipped = false } = {}) {
  const marks = Array.from({ length: 18 }, (_, row) =>
    Array.from({ length: 24 }, (_, col) =>
      `<rect x="${28 + col * 12}" y="${44 + row * 45}" width="${col % 4 + 2}" height="15"/>`
    ).join('')).join('');
  const page = `<rect width="350" height="890" fill="url(#paper)"/>
    <g fill="#3a3a3a">${blank ? '' : marks}</g>`;
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1100">
    <defs><linearGradient id="paper" x1="0" y1="0" x2="0" y2="1">
      <stop stop-color="#fcfcfc"/><stop offset="1" stop-color="#b5b5b5"/>
    </linearGradient></defs>
    <rect width="900" height="1100" fill="${background}"/>
    ${double ? `<g transform="translate(50 90)">${page}</g><g transform="translate(500 90)">${page}</g>`
      : `<g transform="translate(430 ${clipped ? 280 : 535}) rotate(10) translate(-175 -445)">${page}</g>`}
    </svg>`);
  const image = sharp(svg);
  if (rotated) image.rotate(270).withMetadata({ orientation: 6 });
  return image.jpeg({ quality: 93 }).toBuffer();
}

test('straightens a shadowed receipt, retaining the first and last rows and dropping EXIF', async () => {
  const input = await fixture({ rotated: true });
  const copy = Buffer.from(input);
  const scan = await scanReceipt(input);
  assert.deepEqual(input, copy);
  assert.ok(scan);
  assert.ok(Math.abs(scan.width - 350) < 15 && Math.abs(scan.height - 890) < 20);
  const meta = await sharp(scan.bytes).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.channels, 1);
  assert.equal(meta.exif, undefined);
  const pixels = await sharp(scan.bytes).greyscale().raw().toBuffer();
  const band = y => pixels.subarray(y * scan.width, (y + 25) * scan.width);
  assert.ok(band(35).filter(v => v < 90).length > 650);
  assert.ok(band(800).filter(v => v < 90).length > 650);
  assert.ok(band(840).filter(v => v >= 248).length > scan.width * 24);
});

test('distinguishes neutral paper from a smooth gray table', async () => {
  assert.ok(await scanReceipt(await fixture({ background: '#909090' })));
});

test('declines blank, ambiguous, clipped or already digital pages', async () => {
  for (const options of [{ blank: true }, { double: true }, { clipped: true }]) {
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
