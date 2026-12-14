import { createHash, randomUUID } from "node:crypto";
import type * as admin from "firebase-admin";

type Bucket = ReturnType<admin.storage.Storage["bucket"]>;

function prefix(userId: string, receiptId: string) {
  const key = createHash("sha256").update(receiptId).digest("hex");
  return `users/${userId}/receipts/scan_${key}_`;
}

// Never use an arbitrary path from a deleted document for an admin deletion.
export function isReceiptScanPath(userId: string, receiptId: string, path: unknown): path is string {
  const root = prefix(userId, receiptId);
  return typeof path === "string" && path.startsWith(root) && /^[a-f0-9-]{36}\.jpg$/.test(path.slice(root.length));
}

export async function saveReceiptScan(
  ref: admin.firestore.DocumentReference, bucket: Bucket, attemptId: string, originalPath: string, input: Buffer
) {
  const { scanReceipt } = await import("./receipt-scan.js");
  const result = await scanReceipt(input);
  if (!result) return;
  const userId = ref.parent.parent!.id;
  const storagePath = prefix(userId, ref.id) + randomUUID() + ".jpg";
  const file = bucket.file(storagePath);
  await file.save(result.bytes, {
    resumable: false,
    preconditionOpts: { ifGenerationMatch: 0 },
    metadata: {
      contentType: "image/jpeg", cacheControl: "private, no-store",
      metadata: { firebaseStorageDownloadTokens: randomUUID() },
    },
  });

  // A customer can delete a receipt or an admin can retry it while scanning.
  // Publish only to this attempt, and never replace the original file.
  let attached = false;
  try {
    attached = await ref.firestore.runTransaction(async tx => {
      const snap = await tx.get(ref);
      if (!snap.exists || snap.get("processingAttempt.id") !== attemptId ||
          snap.get("file.storagePath") !== originalPath || snap.get("scan.storagePath")) return false;
      tx.update(ref, {
        scan: { storagePath, width: result.width, height: result.height, sizeBytes: result.bytes.length, version: 1 },
      });
      return true;
    });
  } finally {
    if (!attached) await file.delete({ ignoreNotFound: true });
  }
}
