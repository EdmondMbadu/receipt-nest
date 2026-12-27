const TYPES: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  heic: 'image/heic', heif: 'image/heif', pdf: 'application/pdf'
};

/** The browser's own type when it is one we accept, otherwise the one its extension implies. */
export function receiptMimeType(file: { name: string; type: string }): string {
  const type = file.type.toLowerCase().split(';')[0].trim();
  if (Object.values(TYPES).includes(type) || type === 'image/jpg') return type;
  return TYPES[file.name.split('.').pop()?.toLowerCase() ?? ''] ?? type;
}
