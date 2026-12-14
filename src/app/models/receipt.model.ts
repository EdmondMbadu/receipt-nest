import { Timestamp, serverTimestamp } from 'firebase/firestore';

/**
 * Receipt processing status workflow:
 * uploaded → processing → extracted → needs_review → final
 */
export type ReceiptStatus = 'uploaded' | 'processing' | 'extracted' | 'needs_review' | 'final';

/**
 * Source of extraction data
 */
export type ExtractionSource = 'document_ai' | 'gemini' | 'manual' | 'email_rules';

/**
 * How the merchant was matched
 */
export type MerchantMatchType = 'exact' | 'fuzzy' | 'alias' | 'ai' | 'manual';

/**
 * How the category was assigned
 */
export type CategoryAssignmentType = 'ai' | 'user' | 'rule' | 'default';

/**
 * Extracted field with confidence score
 */
export interface ExtractedField<T> {
  value: T;
  confidence: number;
  rawText?: string;
}

/**
 * Line item from receipt (optional, for detailed receipts)
 */
export interface LineItem {
  description: string;
  amount: number;
  quantity?: number;
}

/**
 * File metadata stored in Firebase Storage
 */
export interface ReceiptFile {
  storagePath: string;
  scanEnabled?: boolean;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: Timestamp | ReturnType<typeof serverTimestamp>;
}

/** Provenance for one receipt recovered from a larger upload. */
export interface ReceiptSourceBundle {
  recoveryId: string;
  sourceReceiptId: string;
  storagePath: string;
  originalName: string;
  page: number;
  pageCount: number;
  sha256: string;
  receiptSha256: string;
}

/**
 * Extraction results from Document AI or Gemini
 */
export interface ExtractionResult {
  source: ExtractionSource;
  processedAt?: Timestamp | ReturnType<typeof serverTimestamp>;

  totalAmount?: ExtractedField<number>;
  currency?: ExtractedField<string>;
  date?: ExtractedField<string>; // ISO date string YYYY-MM-DD
  supplierName?: ExtractedField<string>;
  lineItems?: LineItem[];
  transferAmount?: ExtractedField<number>;
  fees?: ExtractedField<number>;
  recipientAmount?: ExtractedField<number>;
  transactionType?: 'purchase' | 'money_transfer' | 'refund' | 'unknown';
  reviewReasons?: string[];

  overallConfidence: number;
  rawResponse?: string; // For debugging, optional
}

/**
 * Normalized merchant information
 */
export interface ReceiptMerchant {
  canonicalId?: string;
  canonicalName: string;
  rawName: string;
  matchConfidence: number;
  matchedBy: MerchantMatchType;
}

/**
 * Category classification
 */
export interface ReceiptCategory {
  id: string;
  name: string;
  confidence: number;
  assignedBy: CategoryAssignmentType;
}

export interface ReceiptEmailMetadata {
  pipelineVersion?: number;
  sourceStoragePath?: string | null;
  rawStoragePath?: string | null;
  documentStoragePath?: string | null;
  initialHtmlStoragePath?: string | null;
  originalFormat?: 'rfc822' | 'provider_payload';
  renderStatus?: 'queued' | 'rendering' | 'ready' | 'failed';
  renderRequestId?: string;
  renderAttempts?: number;
  renderError?: string;
  missingAssets?: number;
  renderDurationMs?: number;
  from?: string;
  to?: string;
  subject?: string;
  messageId?: string | null;
  ingestMode?: 'attachment' | 'text_fallback';
  textStoragePath?: string | null;
  htmlStoragePath?: string | null;
  pdfStoragePath?: string | null;
  previewStoragePath?: string | null;
  pdfGenerated?: boolean;
  previewGenerated?: boolean;
  ingestedAt?: Timestamp | ReturnType<typeof serverTimestamp>;
}

/**
 * Main Receipt document stored in Firestore
 * Collection: users/{userId}/receipts/{receiptId}
 */
export interface Receipt {
  id: string;
  userId: string;

  // Status & workflow
  status: ReceiptStatus;

  // File storage
  file: ReceiptFile;
  scan?: { storagePath: string; width: number; height: number; sizeBytes: number; version: number };
  sourceBundle?: ReceiptSourceBundle;

  // Extraction results (populated after processing)
  extraction?: ExtractionResult;

  // Normalized merchant (populated after extraction)
  merchant?: ReceiptMerchant;

  // Category classification (populated after extraction)
  category?: ReceiptCategory;

  // Final values (user-confirmed or high-confidence extracted)
  totalAmount?: number;
  currency?: string;
  date?: string; // ISO date string YYYY-MM-DD

  // User-editable fields
  notes?: string;
  tags?: string[];
  email?: ReceiptEmailMetadata;

  // Timestamps
  processedAt?: Timestamp | ReturnType<typeof serverTimestamp>;
  createdAt: Timestamp | ReturnType<typeof serverTimestamp>;
  updatedAt: Timestamp | ReturnType<typeof serverTimestamp>;
}

/** The original remains the source of record. Only preview scans owned by this user. */
export function receiptScanPath(receipt: Receipt): string | undefined {
  const path = receipt.scan?.storagePath;
  const prefix = `users/${receipt.userId}/receipts/scan_`;
  if (receipt.email || receipt.sourceBundle || !receipt.file?.mimeType?.startsWith('image/')) return;
  return typeof path === 'string' && path.startsWith(prefix) && /^[a-f0-9_-]+\.jpg$/.test(path.slice(prefix.length))
    ? path : undefined;
}

export function receiptPreviewPath(receipt: Receipt): string {
  return receiptScanPath(receipt) || receipt.file?.storagePath;
}

/**
 * Create a new receipt document (before upload processing)
 */
export function createReceiptDocument(
  userId: string,
  receiptId: string,
  file: ReceiptFile
): Receipt {
  return {
    id: receiptId,
    userId,
    status: 'uploaded',
    file,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  };
}
