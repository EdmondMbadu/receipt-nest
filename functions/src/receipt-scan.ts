import sharp from "sharp";
import { findReceiptCorners, renderReceiptScan } from "./receipt-scan-core";

/** A scan is a separate view of source pixels. No OCR, text synthesis or edits to the upload. */
export async function scanReceipt(input: Buffer) {
  const image = sharp(input, { limitInputPixels: 55_000_000 }).rotate().flatten({ background: "white" });
  const small = await image.clone().resize(768, 768, { fit: "inside", withoutEnlargement: true })
    .toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
  const photo = { ...small.info, data: small.data };
  const corners = findReceiptCorners(photo);
  if (!corners) return null;
  const original = await image.resize(4096, 4096, { fit: "inside", withoutEnlargement: true })
    .greyscale().raw().toBuffer({ resolveWithObject: true });
  const page = renderReceiptScan({ ...original.info, data: original.data }, photo, corners);
  if (!page) return null;
  const { data, width, height } = page;
  const bytes = await sharp(data, { raw: { width, height, channels: 1 } })
    .toColourspace("b-w").jpeg({ quality: 94 }).toBuffer();
  return { bytes, width, height };
}
