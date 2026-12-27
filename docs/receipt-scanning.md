# Automatic receipt scans

## What changes for customers

ReceiptNest displays a clean, scrollable scan when it can identify a single sheet of receipt paper. The original upload remains available from the same screen. The scan uses the photographed pixels, so signatures, handwritten notes and the merchant's typography stay part of the document. The scanner never reconstructs prices, invents missing characters or redraws a barcode.

For a single photo, the native app and website start displaying the image and preparing a smaller scan as soon as the picker returns. The customer can compare the original, fit the whole page, scroll through the print or tap Upload immediately. The photo stays local until the customer confirms. The saved scan can differ slightly because the server works from the full upload. Turning off automatic scanning in the web uploader sets `file.scanEnabled` to false for that photo.

During an ordinary single upload, Continue browsing minimizes the transfer. Keep the app open while it uploads. The mobile activity bar follows the transfer across tabs, supports retry with the same receipt ID and switches to processing only after the database acknowledges the receipt. Unfinished transfers live in memory. Once saved, the reference to the processing receipt can survive an app restart. Guided uploads and mobile batches retain their existing transfer screens. Batches still process accepted photos individually in the cloud.

## Why the original matters

A long, narrow receipt can occupy only a third of a phone photo's width. Fitting that entire photo into a small screen shrinks the print again. Global brightness adjustments also leave the shadowed end gray or wash out faint text at the brighter end. Cropping to the paper, correcting perspective and showing the page at the width of the viewer address the size problem. Flattening the page and measuring the paper's own brightness everywhere address uneven light, bowed paper and faint ink.

The main limit is the information present in the photo. Glare, motion blur, faded ink and a missing corner can hide details. A white receipt on a white counter is found by its print, then by the faint step or shadow at its edges, and can still be missed when neither shows. A receipt that runs out of the frame is cleaned up as far as the photo shows it. When the scanner cannot establish the sides, finds two similar sheets or sees too little or too much ink, it skips the derivative. A successful detection can still have imperfections. Customers can always compare the original. Encourage them to include all four corners, use even lighting and place one receipt on a contrasting surface.

## Processing and retention

- Flutter decodes a preview up to 1,536 pixels on its long edge and runs the pixel work on a separate isolate. The website reads only the part of the photo that holds the receipt, so narrow receipts keep their detail. A selection shares its preview across review, transfer and reading. Disposal releases the scan. Browser uploads use object URLs and a dedicated worker with an HTML canvas fallback. Neither client waits for this optional preview to begin uploading.
- On mobile, a known free profile starts the quota and identity checks together. The fresh plan and existing receipt checks still determine whether an upload can proceed. The website uses the Firestore snapshot ID, saving a second write after creating the receipt.
- The browser and Cloud Functions share the pixel processing in `functions/src/receipt-scan-core.ts`. Server decoding respects image orientation. The native app has its own port of the earlier algorithm, so its local preview looks different from the saved scan until it is updated.
- **Finding the paper.** Exposure is evened out first, so one set of rules covers dim rooms and warm bulbs. The detector tries several brightness levels, joins pieces of one sheet that bold headings or colored lines have separated, and follows each side with a gentle curve. It declines competing sheets and screenshots.
- **Flattening.** The page is unrolled between its curved sides. Printed lines should be level, so the renderer compares rows of ink across the page. A first pass removes broad curves and a second one levels the small bumps of crumpled paper. Codes and logos do not guide it. Pages with little print are left as they are.
- **Cleaning.** Darkness is measured against the bare paper around it, which removes shadows, creases and color casts. Each area is then scaled by the strength of its own print, so faded lettering, pencil and pen come out as black as the rest. Print is enlarged to at least 1,080 pixels across for smooth edges, up to 1,500 for large photos.
- **Print on the back.** Many stores advertise on the back of the paper, which shows through as a pale mirror image. It is recognized by being pale, larger and softer than the print on the front, and by running down the page. A single pale mark, such as a stamp, is never treated as the back. Pencil, pen and faded print are pale but crisp, and stay.
- **Missing corners.** The detector records which parts of the picture are paper. Where a corner is torn or curls away, the table beyond it is cleared. A corner in shadow is kept.
- **Barcodes.** Slight blur makes narrow bars paler than wide ones, so each is compared with the gaps beside it. Bars that have merged in the photo cannot be separated.
- **Removing marks.** Specks are judged against the size of the lettering. Folds must be thin, straight and much paler than the print around them. When in doubt a mark stays: a stray speck is harmless, while a lost decimal point or signature is not. `functions/test/receipt-scan.test.cjs` covers faint print, pen strokes, small stops, content beyond a colored line, print from the back, torn corners, dense barcodes and crumpled paper. Keep those cases passing.
- The output is a grayscale JPEG without the original EXIF metadata. The scanner makes no model calls.
- `processReceipt` and `processAdminReceiptRetry` run the scan alongside the existing extraction using the same download. Validated results can be committed while the scan is saving. The worker still waits for any outstanding scan work before exiting. Extraction keeps its original input, including the existing HEIC conversion. Saved email receipts, recovered PDF pages and PDFs bypass scanning. Receipts already carrying a scan are skipped.
- The original remains in `file`. The optional `scan` map records the storage path, pixel dimensions, byte size and version. Version 3 is the current renderer. Earlier scans stay as they are unless their receipts are reprocessed. Each successful scan adds one image and a Firestore transaction. It does not create a second receipt or count against the receipt limit. Category and folder exports still use the originals.
- Publication checks the receipt, source path and attempt before attaching a scan. A stale attempt removes its unused output. The retryable `cleanupReceiptScan` deletion trigger checks both the account and receipt identity before deleting the derivative.

## Website uploads on a phone

- Phones open their own camera, photo library and file picker through ordinary file inputs. The live video scanner remains on computers with a webcam. It held a video stream and a full page of photos in memory together, which made phone browsers reload the page.
- The sheet closes as soon as the customer taps Upload. `ReceiptUploadsService` owns the transfer, so changing tabs does not interrupt it. The bar above the tabs shows sending, reading, ready, review and failure, and Retry sends the same file again. Closing or reloading the browser tab does stop an unfinished transfer.
- Photos over the size limit are re-encoded just under it. Every other photo is uploaded byte for byte.
- Lists show small previews made on the device, three at a time, only for tiles near the screen, and keep them in IndexedDB. Download links and failures are remembered, so a missing file is requested once instead of continuously.
- When the model is busy (429 or 503) the worker asks again after about one and then about three seconds. Other errors are reported immediately.

## Measurements for version 2

Twelve generated photos with known text covered shadows, curls, creases, dim light, a white table, very faded print and a patterned table. Tesseract read the scans; the figures compare renderers and do not predict accuracy for real merchants.

| Measurement | Version 1 | Version 2 |
|---|---:|---:|
| Photos scanned | 9 of 12 | 12 of 12 |
| Characters read correctly, counting a declined photo as none | 72% | 98% |
| Prices read correctly | 112 of 153 | 152 of 153 |

Further photos with a QR code, signatures in pen and pencil, handwriting, a thumb over the edge and very small faded print were checked by eye. On the same machine the new preview takes about 0.8 seconds in Chrome where the earlier one took 0.3. The photo itself still appears at once and can be uploaded without waiting.

## Measurements for version 3

A customer's scan of a crumpled receipt with advertising on the back showed what the first test photos had missed. Eight more were generated with print on the back, torn and curled corners, crumples, soft focus and a worn print head.

| Measurement on those eight | Version 2 | Version 3 |
|---|---:|---:|
| Characters read correctly | 73% | 98% |
| Prices read correctly | 44 of 56 | 55 of 56 |

The twelve earlier photos score the same as before. Every QR code that can be read in a photo can also be read in its scan.

## Preview timing of version 1 on December 14, 2026

Local measurements used the same 4.21 MB JPEG on a Mac. Both tests ran ten times. The Flutter widget test cleared the Flutter image cache before each sample, returned the original file from a simulated camera picker and checked for the scan after each test frame. The Chrome test started a new production worker for each file and waited for the resulting preview to decode.

| Measurement | Median | Slowest |
|---|---:|---:|
| Flutter selection to scan in the review screen | 163 ms | 265 ms |
| Chrome worker creation through preview decode | 165 ms | 173 ms |

The timings exclude the system camera, physical phone hardware, network transfer and AI. The subsecond target applies to a readable local preview. In 30 completed, non-retry inline production runs from December 7–14, the median time from the creation event to worker completion was 5.04 seconds, with 9.39 seconds at the 95th percentile. Median extraction took 3.64 seconds. These logs predate the new scanner and exclude client upload time.

The configuration keeps the minimum instance count at zero. The new workers limit concurrent image processing to two requests per instance to bound memory use. This may change scaling and cold starts under bursts. No keepalive calls or additional model requests are introduced. Monitor usage and latency before considering paid warm capacity.

## Validation and rollout

With version 1, the supplied patterned-background example produced a 1,070 × 3,433 scan from a 4.21 MB JPEG. The scan occupied 0.67 MB in addition to the original. A local Apple Vision check read the total, and the decoded barcode and QR payloads matched the source. The supplied digital receipt was skipped. These are individual examples, not an estimate of accuracy across merchants.

Deploy the cleanup trigger alongside the two receipt workers, publish the web build and release the companion Flutter app. Older clients continue to display the original. Existing records are unchanged unless reprocessed. No historical backfill is scheduled.

Before a broad release, check a physical camera upload and gallery upload on both iOS and Android against a staging project. Inspect the smallest totals, bottom line, barcodes and full-screen zoom. Compare the downloaded original with the uploaded bytes and verify that deleting a receipt removes its scan. Track the native `native_receipt_preview` duration and detection rate separately from upload and result timings. Compare `resultMs` (worker start to finishing the result transaction), `scanMs` and `workerMs` against event delivery, scan storage growth and extraction failures.
