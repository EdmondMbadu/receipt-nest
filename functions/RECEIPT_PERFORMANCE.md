# Receipt processing performance

The package entry point is `lib/bootstrap.js`. Firestore receipt workers load only the receipt-processing module; Firebase discovery and other function targets retain the complete original `index` exports. Conversion libraries are loaded for HEIC/HEIF inputs, and archived-email extraction is loaded for the corresponding administrative retry. The Vertex model client is reused, with a new request containing the original file bytes for every receipt. Extraction responses are not cached.

The deployed original-upload worker retains 1 CPU, 1 GiB memory, concurrency 80 and maximum 10 instances. Minimum instances remains **zero**. One warm instance at this size would add approximately USD 12.96 per 30-day idle month before credits and normal usage, above the user's USD 5 budget, so it was not enabled. Published pricing: https://cloud.google.com/run/pricing.

## Evidence and scope

A historical 30-day sample contained 111 invocation durations: median 4.891 seconds and p90 9.113 seconds. Of 71 matched model calls, median model time was 3.516 seconds and p90 4.702 seconds. Historical cold requests (47 samples) spent median 4.341 seconds before model start; warm requests (24 samples) spent median 0.466 seconds. These groups span revisions and are not a controlled before/after comparison.

Five-process local startup benchmarks measured median 231 ms for the full entry point versus 137 ms for the receipt worker, with 1192 versus 798 loaded modules and approximately 143 versus 93 MiB RSS. This measures module startup, not end-to-end receipt latency.

Direct Cloud Storage input was evaluated with synthetic JPEG, PNG, WebP and PDF receipts. Both paths produced matching expected merchant, date, amount, currency and category, but direct storage was slower on three of four pairs. The production worker therefore retains its existing inline original-byte transport. No compression, downsampling, model change, prompt change or thinking-budget change was shipped.

The existing parser, merchant/category rules, validation, retry ownership, concurrent-edit merging and receipt history are preserved. Regression verification: 207 backend tests passed with one opt-in browser integration test skipped, 15 additional comparisons against the previous compiled worker passed, and all 74 mobile tests passed.

## Ongoing timing checks

`Receipt processing timing` logs contain event delivery, claim, file preparation, extraction, merchant, category, commit and total worker timings. These timing events exclude receipt contents. A completed invocation can still produce a receipt requiring review; it is not a claim that all fields were validated.

From the functions directory:

```sh
gcloud logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name="processreceipt" AND jsonPayload.message="Receipt processing timing"' --project=receipt-nest --freshness=7d --limit=1000 --format=json | node scripts/report-receipt-speed.cjs
```

Compare production p50/p90/p95 on the same file types and comparable traffic before claiming an end-to-end improvement. Cold starts remain possible with minimum instances zero. Keeping a server warm requires separate approval of the recurring idle charge.


## 27 November 2026 follow-up

A read-only eight-day log sample contained 52 instrumented processing/model pairs. The current revision contributed 41 runs: median receipt-creation-to-worker-completion was 5.594 seconds (p95 9.370 seconds), excluding phone upload and client result delivery. Median extraction was 3.970 seconds, so millisecond final extraction is not demonstrated under unchanged model, image, and quality settings. Phase medians are not additive.

The receipt state module still imported the entire email/HTML pipeline only for its version string. Version metadata now lives in `email-pipeline-version.ts`; email intelligence re-exports the identical `email-extraction-v6` value. Normal receipt workers no longer load email intelligence/content, Cheerio, or sanitize-html at startup. Email retry still loads its implementation when required.

Alternated fresh Node 22 processes (two warmups plus 12 measured samples per variant) measured local median startup 132.4 → 82.8 ms, CPU 168.1 → 98.9 ms, RSS 93.0 → 80.0 MiB, and modules 798 → 535. This is a modest module-startup improvement, not a measured production end-to-end improvement. No model, prompt, input transport/bytes, image conversion, extraction parsing, validation, or runtime/scaling settings changed; no new API calls or warm instances were added.

Verification: 17 offline contract/dependency checks passed, including comparisons with the previous compiled worker; the full backend suite passed 213 tests, with zero failures and one existing opt-in browser integration skipped. New tests protect both worker startup boundaries and shared email-version metadata. Do not rerun customer receipts or infer a production speedup from the local benchmark alone.
