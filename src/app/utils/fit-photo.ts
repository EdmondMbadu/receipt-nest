const LONGEST_EDGE = 4096;

/**
 * Some phones save photos larger than the upload limit. Rather than turn a good
 * receipt away, re-encode it just under the limit. Smaller files are returned
 * untouched, so the original is still what gets stored.
 */
export async function fitPhoto(file: File, maxBytes: number): Promise<File> {
  if (file.size < maxBytes || !file.type.startsWith('image/')) return file;
  let image: ImageBitmap | undefined;
  try {
    image = await createImageBitmap(file, { imageOrientation: 'from-image' });
    for (const [edge, quality] of [[LONGEST_EDGE, .92], [LONGEST_EDGE, .8], [3000, .8]] as const) {
      const scale = Math.min(1, edge / Math.max(image.width, image.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(image.width * scale);
      canvas.height = Math.round(image.height * scale);
      const context = canvas.getContext('2d');
      if (!context) return file;
      context.imageSmoothingQuality = 'high';
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
      canvas.width = canvas.height = 0; // Phones reclaim canvas memory late.
      if (blob && blob.size < maxBytes) {
        return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg', lastModified: file.lastModified });
      }
    }
  } catch {
    // The usual size message explains the problem.
  } finally {
    image?.close();
  }
  return file;
}

/** Safari reads iPhone HEIC photos itself. Other browsers need the converter, which is slow and heavy. */
export async function readablePhoto(file: File, cancelled: () => boolean): Promise<Blob | null> {
  try {
    (await createImageBitmap(file)).close();
    return file;
  } catch { /* This browser cannot decode HEIC. */ }
  if (cancelled()) return null;
  const heic2any = (await import('heic2any')).default;
  if (cancelled()) return null;
  const converted = await heic2any({ blob: file, toType: 'image/jpeg', quality: .9 });
  return Array.isArray(converted) ? converted[0] : converted;
}
