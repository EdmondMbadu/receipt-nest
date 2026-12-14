# Automatic receipt scans

## What changes for customers

ReceiptNest displays a clean, scrollable scan when it can identify a single sheet of receipt paper. The original upload remains available from the same screen. The scan uses the photographed pixels, so signatures, handwritten notes and the merchant's typography stay part of the document. The scanner never reconstructs prices, invents missing characters or redraws a barcode.

For a single photo, the native app and website start displaying the image and preparing a smaller scan as soon as the picker returns. The customer can compare the original, fit the whole page, scroll through the print or tap Upload immediately. The photo stays local until the customer confirms. The saved scan can differ slightly because the server works from the full upload. Turning off automatic scanning in the web uploader sets `file.scanEnabled` to false for that photo.

During an ordinary single upload, Continue browsing minimizes the transfer. Keep the app open while it uploads. The mobile activity bar follows the transfer across tabs, supports retry with the same receipt ID and switches to processing only after the database acknowledges the receipt. Unfinished transfers live in memory. Once saved, the reference to the processing receipt can survive an app restart. Guided uploads and mobile batches retain their existing transfer screens. Batches still process accepted photos individually in the cloud.

## Why the original matters

A long, narrow receipt can occupy only a third of a phone photo's width. Fitting that entire photo into a small screen shrinks the print again. Global brightness adjustments also leave the shadowed end gray or wash out faint text at the brighter end. Cropping to the paper, correcting perspective and showing the page at the width of the viewer address the size problem. Local contrast correction addresses uneven light.

The main limit is the information present in the photo. Glare, motion blur, faded ink and a missing corner can hide details. The scanner can miss a white receipt on a white counter. When it cannot establish four edges or sees too little or too much ink, it skips the derivative. A successful detection can still have imperfections. Customers can always compare the original. Encourage them to include all four corners, use even lighting and place one receipt on a contrasting surface.

## Processing and retention

- Flutter decodes a preview up to 1,536 pixels on its long edge and runs the pixel work on a separate isolate. A selection shares its preview across review, transfer and reading. Disposal releases the scan. Browser uploads use object URLs and a dedicated worker with an HTML canvas fallback. Neither client waits for this optional preview to begin uploading.
- On mobile, a known free profile starts the quota and identity checks together. The fresh plan and existing receipt checks still determine whether an upload can proceed. The website uses the Firestore snapshot ID, saving a second write after creating the receipt.
- The browser and Cloud Functions share the pixel processing in `functions/src/receipt-scan-core.ts`. Server decoding respects image orientation. The detector finds smooth, light areas, estimates the paper angle and fits each edge from repeated contrast measurements. It rejects weak boundaries and competing paper regions.
- The renderer maps the photographed quadrilateral onto a rectangle, estimates local paper brightness, adjusts contrast according to nearby ink density and levels slanted print when margins permit. The output is a grayscale JPEG without the original EXIF metadata. The scanner makes no model calls.
- `processReceipt` and `processAdminReceiptRetry` run the scan alongside the existing extraction using the same download. Validated results can be committed while the scan is saving. The worker still waits for any outstanding scan work before exiting. Extraction keeps its original input, including the existing HEIC conversion. Saved email receipts, recovered PDF pages and PDFs bypass scanning. Receipts already carrying a scan are skipped.
- The original remains in `file`. The optional `scan` map records the storage path, pixel dimensions, byte size and version. Each successful scan adds one image and a Firestore transaction. It does not create a second receipt or count against the receipt limit. Category and folder exports still use the originals.
- Publication checks the receipt, source path and attempt before attaching a scan. A stale attempt removes its unused output. The retryable `cleanupReceiptScan` deletion trigger checks both the account and receipt identity before deleting the derivative.

## Preview timing on December 14, 2026

Local measurements used the same 4.21 MB JPEG on a Mac. Both tests ran ten times. The Flutter widget test cleared the Flutter image cache before each sample, returned the original file from a simulated camera picker and checked for the scan after each test frame. The Chrome test started a new production worker for each file and waited for the resulting preview to decode.

| Measurement | Median | Slowest |
|---|---:|---:|
| Flutter selection to scan in the review screen | 163 ms | 265 ms |
| Chrome worker creation through preview decode | 165 ms | 173 ms |

The timings exclude the system camera, physical phone hardware, network transfer and AI. The subsecond target applies to a readable local preview. In 30 completed, non-retry inline production runs from December 7–14, the median time from the creation event to worker completion was 5.04 seconds, with 9.39 seconds at the 95th percentile. Median extraction took 3.64 seconds. These logs predate the new scanner and exclude client upload time.

The configuration keeps the minimum instance count at zero. The new workers limit concurrent image processing to two requests per instance to bound memory use. This may change scaling and cold starts under bursts. No keepalive calls or additional model requests are introduced. Monitor usage and latency before considering paid warm capacity.

## Validation and rollout

The supplied patterned-background example produced a 1,070 × 3,433 scan from a 4.21 MB JPEG. The scan occupied 0.67 MB in addition to the original. A local Apple Vision check read the total, and the decoded barcode and QR payloads matched the source. The supplied digital receipt was skipped. These are individual examples, not an estimate of accuracy across merchants.

Deploy the cleanup trigger alongside the two receipt workers, publish the web build and release the companion Flutter app. Older clients continue to display the original. Existing records are unchanged unless reprocessed. No historical backfill is scheduled.

Before a broad release, check a physical camera upload and gallery upload on both iOS and Android against a staging project. Inspect the smallest totals, bottom line, barcodes and full-screen zoom. Compare the downloaded original with the uploaded bytes and verify that deleting a receipt removes its scan. Track the native `native_receipt_preview` duration and detection rate separately from upload and result timings. Compare `resultMs` (worker start to finishing the result transaction), `scanMs` and `workerMs` against event delivery, scan storage growth and extraction failures.
