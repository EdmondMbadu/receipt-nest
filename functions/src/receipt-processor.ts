/**
 * Receipt Processor Cloud Function
 *
 * Triggered when a new receipt is uploaded.
 * Preserves the existing Gemini extraction and receipt validation pipeline.
 */

import { onDocumentCreated, onDocumentDeleted, onDocumentUpdated } from "firebase-functions/v2/firestore";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { logger } from "firebase-functions";
import * as admin from "firebase-admin";
import { VertexAI } from "@google-cloud/vertexai";
import { performance } from "node:perf_hooks";
import { assertAdmin } from "./authz";
import { claimReceiptAttempt, finishReceiptAttempt } from "./receipt-processing-state";
import { isReceiptScanPath, saveReceiptScan } from "./receipt-scan-storage";
import { emailRetrySource, processingFailure, RECEIPT_MODEL_ID } from "./receipt-issue-policy";

// Types
interface ExtractedField<T> {
  value: T;
  confidence: number;
  rawText?: string;
}

interface ExtractionResult {
  source: "gemini" | "manual";
  processedAt: admin.firestore.FieldValue;
  totalAmount?: ExtractedField<number>;
  currency?: ExtractedField<string>;
  date?: ExtractedField<string>;
  supplierName?: ExtractedField<string>;
  aiCategory?: string;
  overallConfidence: number;
}


interface ReceiptMerchant {
  canonicalId?: string;
  canonicalName: string;
  rawName: string;
  matchConfidence: number;
  matchedBy: "exact" | "fuzzy" | "alias" | "ai" | "manual";
}

interface ReceiptCategory {
  id: string;
  name: string;
  confidence: number;
  assignedBy: "ai" | "user" | "rule" | "default";
}

interface ReceiptDoc {
  status?: string;
  skipProcessing?: boolean;
  notes?: string;
  totalAmount?: number;
  currency?: string;
  date?: string;
  merchant?: {
    canonicalName?: string;
    rawName?: string;
  };
  category?: {
    name?: string;
  };
}

// Configuration
const PROJECT_ID = process.env.GCLOUD_PROJECT || "receipt-nest";
const VERTEX_LOCATION = "us-central1"; // Vertex AI location


// Default categories for classification
const CATEGORIES = [
  { id: "groceries", name: "Groceries", keywords: ["grocery", "supermarket", "whole foods", "trader joe", "kroger", "aldi", "publix", "safeway", "piggly wiggly", "food lion", "h-e-b", "heb", "wegmans", "sprouts", "market basket"] },
  { id: "restaurants", name: "Restaurants & Dining", keywords: ["restaurant", "cafe", "coffee", "starbucks", "mcdonalds", "uber eats", "doordash", "grubhub", "chipotle", "chick-fil-a", "wendy", "burger king", "subway", "pizza", "taco bell", "denny", "ihop", "waffle house", "panera", "panda express", "popeyes", "dunkin", "tim hortons", "five guys", "wingstop", "buffalo wild wings", "applebee", "olive garden", "red lobster", "outback", "cracker barrel", "cheesecake factory", "dine-in", "takeout", "bistro", "grill", "bakery", "deli", "sushi", "ramen", "pho", "thai", "wok", "kitchen"] },
  { id: "shopping", name: "Shopping", keywords: ["amazon", "target", "walmart", "costco", "best buy", "retail", "dollar tree", "dollar general", "family dollar", "five below", "big lots", "sam's club", "bj's", "marshalls", "tj maxx", "ross", "burlington", "bed bath", "ikea", "wayfair", "etsy", "ebay"] },
  { id: "transportation", name: "Transportation", keywords: ["uber", "lyft", "parking", "transit", "metro", "bus", "toll", "taxi", "cab", "rideshare", "train", "amtrak", "subway fare", "e-zpass", "sunpass"] },
  { id: "gas_fuel", name: "Gas & Fuel", keywords: ["gas", "fuel", "shell", "chevron", "exxon", "mobil", "bp", "valero", "marathon", "citgo", "sunoco", "speedway", "racetrac", "quiktrip", "wawa", "sheetz", "casey", "pilot", "loves", "flying j", "circle k", "7-eleven", "petro", "gasoline", "diesel", "gallon"] },
  { id: "entertainment", name: "Entertainment", keywords: ["movie", "netflix", "spotify", "gaming", "concert", "amc", "regal", "cinemark", "hulu", "disney+", "hbo", "paramount", "apple tv", "youtube premium", "twitch", "xbox", "playstation", "nintendo", "steam", "theater", "theatre", "museum", "zoo", "aquarium", "amusement", "theme park", "bowling", "arcade", "cinema", "ticket"] },
  { id: "subscriptions", name: "Subscriptions", keywords: ["subscription", "monthly", "recurring", "membership", "adobe", "microsoft 365", "google one", "dropbox", "icloud", "aws", "premium", "annual plan", "autopay"] },
  { id: "utilities", name: "Utilities & Bills", keywords: ["electric", "water", "internet", "phone", "utility", "gas bill", "sewage", "trash", "at&t", "verizon", "t-mobile", "comcast", "xfinity", "spectrum", "cox", "frontier", "windstream", "power", "energy", "pgn", "pg&e", "duke energy", "fpl", "cable", "broadband", "cellular", "wireless"] },
  { id: "healthcare", name: "Healthcare", keywords: ["pharmacy", "doctor", "hospital", "cvs", "walgreens", "rite aid", "medical", "dental", "vision", "optometrist", "clinic", "urgent care", "lab", "prescription", "copay", "health", "therapy", "physical therapy", "chiropractic", "dermatology", "pediatric"] },
  { id: "travel", name: "Travel & Hotels", keywords: ["hotel", "flight", "airline", "airbnb", "booking", "marriott", "hilton", "hyatt", "motel", "resort", "vrbo", "expedia", "kayak", "priceline", "delta", "united", "american airlines", "southwest", "jetblue", "spirit", "frontier airlines", "cruise", "hostel", "lodge", "inn"] },
  { id: "education", name: "Education", keywords: ["school", "university", "college", "tuition", "textbook", "course", "udemy", "coursera", "skillshare", "masterclass", "training", "seminar", "workshop", "tutorial", "academy", "learning", "student", "campus bookstore"] },
  { id: "personal", name: "Personal Care", keywords: ["salon", "barber", "spa", "massage", "nail", "hair", "beauty", "cosmetic", "skincare", "sephora", "ulta", "bath & body", "waxing", "facial", "manicure", "pedicure", "grooming", "lash"] },
  { id: "home_garden", name: "Home & Garden", keywords: ["home depot", "lowes", "lowe's", "menards", "ace hardware", "true value", "hardware", "lumber", "plumbing", "electrical supply", "nursery", "garden center", "landscaping", "paint", "flooring", "renovation", "repair"] },
  { id: "clothing", name: "Clothing & Apparel", keywords: ["nike", "adidas", "gap", "old navy", "h&m", "zara", "uniqlo", "forever 21", "nordstrom", "macy's", "macys", "jcpenney", "kohl's", "kohls", "aeropostale", "american eagle", "lululemon", "under armour", "puma", "foot locker", "shoes", "apparel", "clothing", "fashion", "dress", "suit", "tailor"] },
  { id: "gifts_donations", name: "Gifts & Donations", keywords: ["gift", "donation", "charity", "church", "tithe", "offering", "gofundme", "nonprofit", "red cross", "salvation army", "goodwill", "united way", "hallmark", "card shop", "flower shop", "florist", "bouquet"] },
  { id: "pets", name: "Pets", keywords: ["pet", "petsmart", "petco", "veterinarian", "vet", "animal hospital", "dog", "cat", "puppy", "kitten", "pet food", "chewy", "groomer", "kennel", "boarding"] },
  { id: "fitness", name: "Fitness & Sports", keywords: ["gym", "fitness", "crossfit", "planet fitness", "la fitness", "anytime fitness", "orangetheory", "equinox", "ymca", "ywca", "peloton", "sporting goods", "dick's sporting", "rei", "sports authority", "athletic", "workout", "yoga studio", "martial arts", "swimming pool"] },
  { id: "money_transfers", name: "Money transfers", keywords: ["western union", "moneygram", "remittance", "money transfer"] },
  { id: "other", name: "Other", keywords: [] },
];

const VALID_CATEGORY_NAMES = CATEGORIES.map((c) => c.name);
const USER_RECEIPT_STORAGE_PREFIX = "users/";

const updateUserReceiptCount = async (userId: string, delta: number) => {
  const userRef = admin.firestore().doc(`users/${userId}`);
  await userRef.set(
    {
      receiptCount: admin.firestore.FieldValue.increment(delta),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
};

const buildUserReceiptStoragePrefix = (userId: string) => `${USER_RECEIPT_STORAGE_PREFIX}${userId}/receipts/`;

const isOwnedReceiptStoragePath = (userId: string, storagePath: unknown): storagePath is string =>
  typeof storagePath === "string" && storagePath.startsWith(buildUserReceiptStoragePrefix(userId));

export const onReceiptCreatedUpdateUserCount = onDocumentCreated(
  {
    document: "users/{userId}/receipts/{receiptId}",
    region: "us-central1",
  },
  async (event) => {
    const { userId, receiptId } = event.params;

    try {
      await updateUserReceiptCount(userId, 1);
    } catch (error) {
      logger.error("Failed to increment user receipt count", { userId, receiptId, error });
    }
  }
);

export const cleanupReceiptScan = onDocumentDeleted(
  { document: "users/{userId}/receipts/{receiptId}", region: "us-central1", retry: true },
  async event => {
    const path = event.data?.get("scan.storagePath");
    if (!isReceiptScanPath(event.params.userId, event.params.receiptId, path)) return;
    await admin.storage().bucket().file(path).delete({ ignoreNotFound: true });
  }
);

export const onReceiptDeletedUpdateUserCount = onDocumentDeleted(
  {
    document: "users/{userId}/receipts/{receiptId}",
    region: "us-central1",
  },
  async (event) => {
    const { userId, receiptId } = event.params;

    try {
      const userRef = admin.firestore().doc(`users/${userId}`);
      await admin.firestore().runTransaction(async (transaction) => {
        const userSnap = await transaction.get(userRef);
        const currentCount = Number(userSnap.get("receiptCount") ?? 0);
        transaction.set(
          userRef,
          {
            receiptCount: Math.max(0, currentCount - 1),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      });
    } catch (error) {
      logger.error("Failed to decrement user receipt count", { userId, receiptId, error });
    }
  }
);

/**
 * Simple, robust Gemini extraction for receipts
 * Single pass with clear instructions - optimized for reliability
 */
let sharedReceiptModel: ReturnType<VertexAI["getGenerativeModel"]> | undefined;
function receiptModel() {
  if (sharedReceiptModel) return sharedReceiptModel;
  const vertexAI = new VertexAI({
    project: PROJECT_ID,
    location: VERTEX_LOCATION,
  });

  // Reuse the same model client; extraction settings are intentionally unchanged.
  sharedReceiptModel = vertexAI.getGenerativeModel({
    model: RECEIPT_MODEL_ID,
    generationConfig: {
      temperature: 0.1,
      maxOutputTokens: 1024,
      responseMimeType: "application/json",
    },
  });

  return sharedReceiptModel;
}

const BUSY_WAITS_MS = [1_000, 3_000];

/**
 * The model turns requests away when it is busy (429 or 503). Those requests
 * did no work, so asking again shortly is safe and saves the customer a retry.
 * Every other error is reported at once.
 */
async function whenAvailable<T>(request: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await request();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const busy = /\b(429|503)\b|RESOURCE_EXHAUSTED|too many requests/i.test(message);
      if (!busy || attempt >= BUSY_WAITS_MS.length) throw error;
      const waitMs = Math.round(BUSY_WAITS_MS[attempt] * (1 + Math.random() * .5));
      logger.warn("Receipt model busy, asking again", { attempt: attempt + 1, waitMs });
      await new Promise(resolve => setTimeout(resolve, waitMs));
    }
  }
}

async function extractWithGemini(
  fileBuffer: Buffer,
  mimeType: string
): Promise<ExtractionResult> {
  const model = receiptModel();

  // Normalize mimeType for Gemini
  const supportedMimeTypes = ["image/jpeg", "image/png", "image/gif", "image/webp", "application/pdf"];
  let geminiMimeType = mimeType;
  if (!supportedMimeTypes.includes(mimeType)) {
    logger.info(`Unsupported mimeType ${mimeType} for Gemini, using image/jpeg`);
    geminiMimeType = "image/jpeg";
  }

  const base64Image = fileBuffer.toString("base64");

  const categoryList = VALID_CATEGORY_NAMES.join(", ");

  const prompt = `You are a receipt parser. Extract these fields from the receipt image:

{
  "total": 123.45,
  "totalEvidence": "Amount Paid $123.45",
  "merchant": "Store Name",
  "date": "2024-01-15",
  "dateEvidence": "Payment date: January 15, 2024",
  "currency": "USD",
  "category": "Groceries"
}

Instructions:
- Read every page, including tax and payment summaries on later pages.
- total: The FINAL total amount paid, including tax. Prefer an explicit completed "Payments", "Amount Paid", "Paid", "Amount Charged" or payment-summary amount. A paid invoice can show Payments 19.95 and Balance Due 0.00: total is 19.95, never the zero outstanding balance. Balance Due/Amount Due is the unpaid remainder, not the payment. Without completed-payment evidence, use the document's final invoice/order/grand total including tax. Never substitute subtotal, tax, credits, a future/scheduled payment or an unrelated account balance. Return null if no supported total exists; do not choose the largest number.
- totalEvidence: Quote the source label and amount supporting total. For a paid invoice use its payment row, not its balance due.
- merchant: The store or business name, usually at the top of the receipt. Remove any store numbers like "#1234".
- date: The actual transaction/payment date in YYYY-MM-DD format. Prefer the completed payment's date when a payment summary is present, even if the invoice has an earlier issue date. Otherwise use the purchase/transaction date, then invoice date. Never use due dates, service-period boundaries, appointment dates or delivery dates.
- dateEvidence: Quote the source label and date supporting date.
- currency: Default to "USD" for US receipts.
- category: Classify the receipt into EXACTLY one of these categories: ${categoryList}. Examine the line items, merchant name, and overall context of the receipt to determine the best fit. Use "Other" ONLY if none of the categories fit.

Return ONLY the JSON object, no other text.`;

  logger.info("Starting Gemini extraction", {
    model: RECEIPT_MODEL_ID,
    mimeType: geminiMimeType,
    bufferSize: fileBuffer.length,
    inputMode: "inline"
  });

  const modelStart = performance.now();
  const modelResult = await whenAvailable(() => model.generateContent({
    contents: [
      {
        role: "user",
        parts: [
          { inlineData: { mimeType: geminiMimeType, data: base64Image } },
          { text: prompt },
        ],
      },
    ],
  }));

  logger.info("Receipt model timing", {
    model: RECEIPT_MODEL_ID, inputMode: "inline",
    durationMs: Math.round(performance.now() - modelStart),
    promptTokens: modelResult.response.usageMetadata?.promptTokenCount,
    outputTokens: modelResult.response.usageMetadata?.candidatesTokenCount,
    totalTokens: modelResult.response.usageMetadata?.totalTokenCount,
  });
  const responseText = modelResult.response.candidates?.[0]?.content?.parts?.[0]?.text || "";
  logger.info("Gemini raw response", { text: responseText });

  // Handle empty response
  if (!responseText || responseText.trim() === "") {
    logger.error("Gemini returned empty response");
    throw new Error("Gemini returned empty response");
  }

  // Parse the response
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(responseText);
  } catch (parseError) {
    // Try to extract JSON from the response if it's wrapped in markdown
    const jsonMatch = responseText.match(/\{[\s\S]*?\}/);
    if (jsonMatch) {
      try {
        parsed = JSON.parse(jsonMatch[0]);
      } catch {
        logger.error("Failed to parse extracted JSON", { responseText, extracted: jsonMatch[0] });
        throw new Error("Failed to parse Gemini response as JSON");
      }
    } else {
      logger.error("Failed to parse Gemini response - no JSON found", { responseText });
      throw new Error("Failed to parse Gemini response as JSON");
    }
  }

  logger.info("Gemini parsed response", parsed);

  const totalCandidates = [
    parsed.total,
    parsed.totalAmount,
    parsed.total_amount,
    parsed.amount,
    parsed.amount_paid,
    parsed.grandTotal,
    parsed.grand_total,
    parsed.finalTotal,
    parsed.final_total,
    parsed.balance,
    parsed.amountDue,
    parsed.amount_due,
  ];
  const totalValue = totalCandidates
    .map((value) => parsePositiveNumber(value))
    .find((value): value is number => value !== undefined);

  // Extract merchant
  let merchantValue: string | undefined;
  const merchantRaw =
    parsed.merchant ??
    parsed.supplier ??
    parsed.vendor ??
    parsed.store ??
    parsed.businessName ??
    parsed.business_name ??
    parsed.merchantName ??
    parsed.merchant_name;
  if (merchantRaw) {
    const merchant = String(merchantRaw).trim();
    if (merchant.length > 0 && !['null', 'unknown', 'n/a', 'none'].includes(merchant.toLowerCase())) {
      // Clean up merchant name - remove store numbers
      merchantValue = merchant.replace(/#\s*\d+/g, '').replace(/\s+/g, ' ').trim();
    }
  }

  // Extract date
  let dateValue: string | undefined;
  const dateRaw =
    parsed.date ??
    parsed.transactionDate ??
    parsed.transaction_date ??
    parsed.purchaseDate ??
    parsed.purchase_date;
  if (dateRaw) {
    const dateStr = String(dateRaw);
    if (dateStr && !['null', 'unknown', 'n/a'].includes(dateStr.toLowerCase())) {
      dateValue = parseDate(dateStr) || undefined;
    }
  }

  // Extract currency
  const currencyRaw =
    parsed.currency ??
    parsed.currencyCode ??
    parsed.currency_code;
  const currencyValue = currencyRaw ? String(currencyRaw).toUpperCase() : 'USD';

  // Extract AI category
  const categoryRaw = parsed.category ?? parsed.categoryName ?? parsed.category_name;
  let aiCategory: string | undefined;
  if (categoryRaw) {
    const catStr = String(categoryRaw).trim();
    if (catStr && !['null', 'unknown', 'n/a', 'none'].includes(catStr.toLowerCase())) {
      aiCategory = catStr;
    }
  }

  // Calculate confidence - be generous to avoid needs_review
  let confidence = 0.85;
  if (!totalValue || totalValue <= 0) {
    confidence = 0.5;
  } else if (!merchantValue) {
    confidence = 0.75;
  }

  logger.info("Final extraction values", {
    total: totalValue,
    merchant: merchantValue,
    date: dateValue,
    currency: currencyValue,
    aiCategory,
    confidence
  });

  const extractionResult: ExtractionResult = {
    source: "gemini",
    processedAt: admin.firestore.FieldValue.serverTimestamp(),
    currency: { value: currencyValue, confidence: 0.9 },
    aiCategory,
    overallConfidence: confidence,
  };

  if (totalValue !== undefined && totalValue > 0) {
    extractionResult.totalAmount = { value: totalValue, confidence, rawText: typeof parsed.totalEvidence === "string" ? parsed.totalEvidence.slice(0, 500) : String(totalValue) };
  }
  if (dateValue) {
    extractionResult.date = { value: dateValue, confidence, ...(typeof parsed.dateEvidence === "string" ? { rawText: parsed.dateEvidence.slice(0, 500) } : {}) };
  }
  if (merchantValue) {
    extractionResult.supplierName = { value: merchantValue, confidence, rawText: merchantValue };
  }

  return extractionResult;
}

/**
 * Main Cloud Function - Triggered when a receipt document is created
 */
export const processReceipt = onDocumentCreated(
  {
    document: "users/{userId}/receipts/{receiptId}",
    region: "us-central1",
    memory: "1GiB",
    concurrency: 2, // Bound simultaneous image decodes and perspective transforms.
    minInstances: 0,
    timeoutSeconds: 300,
  },
  async (event) => {
    const snapshot = event.data;
    if (!snapshot) {
      logger.error("No data associated with the event");
      return;
    }

    const { userId, receiptId } = event.params;
    await runReceiptProcessing(userId, receiptId, event.id, false, event.time);
  }
);

export const processAdminReceiptRetry = onDocumentCreated(
  { document: "receiptProcessingJobs/{jobId}", region: "us-central1", memory: "1GiB", concurrency: 2, timeoutSeconds: 300 },
  async event => {
    const job = event.data?.data();
    if (!job) return;
    await runReceiptProcessing(job.userId, job.receiptId, event.params.jobId, true, event.time);
    await event.data!.ref.delete();
  }
);

async function runReceiptProcessing(userId: string, receiptId: string, attemptId: string, retry: boolean, eventTime?: string) {
    const workerStart = performance.now();
    const enteredAt = Date.now();
    const timings: Record<string, number> = {};
    let outcome = "failed";
    let inputMode = "inline";
    const eventAt = eventTime ? Date.parse(eventTime) : NaN;
    if (Number.isFinite(eventAt)) timings.eventDeliveryMs = Math.max(0, enteredAt - eventAt);
    const receiptRef = admin.firestore().doc(`users/${userId}/receipts/${receiptId}`);
    const receiptData = await claimReceiptAttempt(receiptRef, attemptId, retry);
    timings.claimMs = Math.round(performance.now() - workerStart);
    if (!receiptData) return;
    let stage = "file";
    let extractedForHistory: ExtractionResult | undefined;
    let scanning: Promise<void> | undefined;
    try {
      const emailSource = emailRetrySource(receiptData, userId);
      if (emailSource) {
        inputMode = "email";
        const { extractArchivedEmail, loadArchivedEmail } = await import("./email-ingest.js");
        const document = await loadArchivedEmail(emailSource);
        stage = "extraction";
        const proposed = await extractArchivedEmail(userId, document);
        await finishReceiptAttempt(receiptRef, attemptId, receiptData, retry, proposed);
        outcome = "completed";
        return;
      }
      // Get the file from Storage
      const storagePath = receiptData.file?.storagePath;
      if (!storagePath) {
        throw new Error("No storage path found in receipt document");
      }
      if (receiptData.userId !== userId) {
        throw new Error("Receipt userId does not match the document owner");
      }
      if (!isOwnedReceiptStoragePath(userId, storagePath)) {
        throw new Error("Receipt storage path does not belong to the document owner");
      }

      const bucket = admin.storage().bucket();
      const file = bucket.file(storagePath);
      const prepareOriginal = async () => {
        const started = performance.now();
        try {
          stage = "file";
          const [fileBuffer] = await file.download();
          let mimeType = receiptData.file?.mimeType || "application/octet-stream";

          logger.info(`Downloaded file: ${storagePath}, size: ${fileBuffer.length} bytes, mimeType: ${mimeType}`);

          stage = "conversion";
          // Convert HEIC/HEIF to JPEG for processing
          let processBuffer = fileBuffer;
          let processMimeType = mimeType;

          // Check if it's a HEIC/HEIF file (by mimeType or file extension)
          const isHeic = mimeType === "image/heic" ||
            mimeType === "image/heif" ||
            storagePath.toLowerCase().endsWith(".heic") ||
            storagePath.toLowerCase().endsWith(".heif");

          if (isHeic) {
            const { default: sharp } = await import("sharp");
            logger.info("Detected HEIC/HEIF image, attempting conversion to JPEG...");

            // Method 1: Try sharp first (might have native HEIC support)
            let converted = false;
            try {
              const jpegBuffer = await sharp(fileBuffer)
                .rotate()
                .jpeg({ quality: 90 })
                .toBuffer();
              processBuffer = jpegBuffer;
              processMimeType = "image/jpeg";
              converted = true;
              logger.info(`HEIC conversion with sharp successful, new size: ${processBuffer.length} bytes`);
            } catch (sharpError: unknown) {
              const errorMessage = sharpError instanceof Error ? sharpError.message : String(sharpError);
              logger.warn(`Sharp HEIC conversion failed: ${errorMessage}. Trying heic-decode...`);
            }

            // Method 2: Fallback to heic-decode (pure JavaScript, works everywhere)
            if (!converted) {
              try {
                const { default: heicDecode } = await import("heic-decode");
                const { width, height, data } = await heicDecode({ buffer: fileBuffer });
                logger.info(`HEIC decoded: ${width}x${height}, data length: ${data.length}`);

                // heic-decode returns RGBA data (4 channels)
                // Use sharp to properly encode as JPEG with correct color handling
                const jpegBuffer = await sharp(Buffer.from(data), {
                  raw: {
                    width,
                    height,
                    channels: 4, // RGBA
                  },
                })
                  .jpeg({ quality: 90 })
                  .toBuffer();

                processBuffer = jpegBuffer;
                processMimeType = "image/jpeg";
                converted = true;
                logger.info(`HEIC conversion with heic-decode + sharp successful, new size: ${processBuffer.length} bytes`);
              } catch (heicDecodeError: unknown) {
                const errorMessage = heicDecodeError instanceof Error ? heicDecodeError.message : String(heicDecodeError);
                logger.error(`heic-decode conversion also failed: ${errorMessage}`);
              }
            }

            // Keep conversion failures visible instead of mislabeling the original as a JPEG.
            if (!converted) {
              throw new Error("Image conversion failed");
            }
          }

          return { processBuffer, processMimeType };
        } finally {
          timings.filePrepareMs = Math.round(performance.now() - started);
        }
      };
      const prepared = await prepareOriginal();
      // Keep extraction on the original. A failed or uncertain crop must never
      // prevent a receipt being processed or alter its financial information.
      const scanPhoto = async () => {
        if (receiptData.file?.scanEnabled === false || receiptData.scan?.storagePath ||
            receiptData.email || receiptData.source === "email" ||
            receiptData.sourceBundle || !/^image\/(jpeg|jpg|png|webp)$/i.test(prepared.processMimeType)) return;
        const started = performance.now();
        try {
          await saveReceiptScan(receiptRef, bucket, attemptId, storagePath, prepared.processBuffer);
        } catch {
          logger.warn("Receipt scan unavailable, keeping original", { attemptId });
        } finally {
          timings.scanMs = Math.round(performance.now() - started);
        }
      };
      scanning = scanPhoto();
      stage = "extraction";
      const modelStarted = performance.now();
      let extraction: ExtractionResult;
      try {
        extraction = await extractWithGemini(prepared.processBuffer, prepared.processMimeType);
      } finally {
        timings.extractionMs = Math.round(performance.now() - modelStarted);
      }
      if (!extraction) throw new Error("The model returned an empty response");
      extractedForHistory = extraction;
      stage = "classification";
      // Step 3: Normalize merchant name
      const merchantStarted = performance.now();
      const merchant = await normalizeMerchant(
        userId,
        extraction.supplierName?.value || "Unknown",
        extraction.supplierName?.confidence || 0
      );

      timings.merchantMs = Math.round(performance.now() - merchantStarted);
      const categoryStarted = performance.now();
      // Step 4: Classify category
      const category = await classifyCategory(
        merchant.canonicalName,
        extraction
      );

      timings.categoryMs = Math.round(performance.now() - categoryStarted);
      const commitStarted = performance.now();
      await finishReceiptAttempt(receiptRef, attemptId, receiptData, retry, {
        extraction, merchant, category,
        totalAmount: extraction.totalAmount?.value,
        currency: extraction.currency?.value,
        date: extraction.date?.value,
      });
      timings.commitMs = Math.round(performance.now() - commitStarted);
      outcome = "completed";
    } catch (error) {
      logger.error("Error processing receipt", { userId, receiptId, attemptId, stage, error });
      await finishReceiptAttempt(receiptRef, attemptId, receiptData, retry, { extraction: extractedForHistory }, { ...processingFailure(error, stage), stage });
    } finally {
      // Publish validated fields as soon as they're ready. The scan transaction
      // checks the source and attempt independently, even after completion.
      // Keep the function alive until any outstanding storage work is done.
      timings.resultMs = Math.round(performance.now() - workerStart);
      if (scanning) await scanning;
      logger.info("Receipt processing timing", {
        attemptId, retry, outcome, inputMode,
        ...timings, workerMs: Math.round(performance.now() - workerStart),
      });
    }
}

/**
 * Background note generation.
 * Runs after receipt updates and only fills notes when empty.
 * This is intentionally lightweight so it does not affect upload latency.
 */
export const generateReceiptNote = onDocumentUpdated(
  {
    document: "users/{userId}/receipts/{receiptId}",
    region: "us-central1",
    memory: "256MiB",
    timeoutSeconds: 60,
  },
  async (event) => {
    const after = event.data?.after.data() as ReceiptDoc | undefined;
    const before = event.data?.before.data() as ReceiptDoc | undefined;
    if (!after) {
      return;
    }

    // Only run once receipt processing is complete.
    if (after.status !== "final") {
      return;
    }

    // Never overwrite user-entered notes.
    if (after.notes && after.notes.trim().length > 0) {
      return;
    }

    // Skip if this update already had final+empty notes before, to reduce duplicate work.
    if (
      before?.status === "final" &&
      (!before.notes || before.notes.trim().length === 0)
    ) {
      return;
    }

    const note = buildAutoReceiptNote(after);
    if (!note) {
      return;
    }

    const { userId, receiptId } = event.params;
    const db = admin.firestore();
    const receiptRef = db.doc(`users/${userId}/receipts/${receiptId}`);

    await receiptRef.update({
      notes: note,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    logger.info(`Generated note for receipt: ${receiptId}`, { note });
  }
);

/**
 * Normalize merchant name and match to existing merchants
 */
async function normalizeMerchant(
  userId: string,
  rawName: string,
  confidence: number
): Promise<ReceiptMerchant> {
  const db = admin.firestore();

  // Clean the merchant name
  const cleanedName = rawName
    .replace(/[#\d]+$/g, "") // Remove trailing numbers (store #1234)
    .replace(/\s+/g, " ") // Normalize whitespace
    .trim()
    .split(" ")
    .slice(0, 3) // Take first 3 words
    .join(" ");

  const canonicalName = cleanedName || rawName;

  // Try to find existing merchant by alias
  const merchantsRef = db.collection(`users/${userId}/merchants`);
  const snapshot = await merchantsRef.get();

  for (const doc of snapshot.docs) {
    const merchant = doc.data();
    const aliases: string[] = merchant.aliases || [];

    // Check for exact match in aliases
    if (aliases.some((a: string) => a.toLowerCase() === rawName.toLowerCase())) {
      return {
        canonicalId: doc.id,
        canonicalName: merchant.canonicalName,
        rawName,
        matchConfidence: 1.0,
        matchedBy: "alias",
      };
    }

    // Check for fuzzy match (simple contains check)
    if (aliases.some((a: string) =>
      a.toLowerCase().includes(canonicalName.toLowerCase()) ||
      canonicalName.toLowerCase().includes(a.toLowerCase())
    )) {
      return {
        canonicalId: doc.id,
        canonicalName: merchant.canonicalName,
        rawName,
        matchConfidence: 0.8,
        matchedBy: "fuzzy",
      };
    }
  }

  // No match found - create new merchant
  const newMerchantRef = await merchantsRef.add({
    userId,
    canonicalName,
    aliases: [rawName],
    receiptCount: 0,
    totalSpend: 0,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  return {
    canonicalId: newMerchantRef.id,
    canonicalName,
    rawName,
    matchConfidence: confidence,
    matchedBy: "ai",
  };
}

/**
 * Classify receipt into a category.
 *
 * Priority:
 *  1. Gemini AI classification (from the extraction prompt)
 *  2. Keyword rules on merchant name
 *  3. Default to "Other"
 */
async function classifyCategory(
  merchantName: string,
  extraction: ExtractionResult
): Promise<ReceiptCategory> {
  // 1. Try AI classification from Gemini
  if (extraction.aiCategory) {
    const aiName = extraction.aiCategory.trim();
    const matched = CATEGORIES.find(
      (c) => c.name.toLowerCase() === aiName.toLowerCase() || c.id === aiName.toLowerCase()
    );
    if (matched) {
      return {
        id: matched.id,
        name: matched.name,
        confidence: 0.85,
        assignedBy: "ai",
      };
    }
    // Fuzzy match: AI might return a slightly different name
    const fuzzy = CATEGORIES.find(
      (c) => aiName.toLowerCase().includes(c.name.toLowerCase()) ||
             c.name.toLowerCase().includes(aiName.toLowerCase())
    );
    if (fuzzy && fuzzy.id !== "other") {
      return {
        id: fuzzy.id,
        name: fuzzy.name,
        confidence: 0.75,
        assignedBy: "ai",
      };
    }
    logger.warn(`AI returned unrecognized category: "${aiName}", falling back to keyword rules`);
  }

  // 2. Fall back to keyword rules on merchant name
  const lowerMerchant = merchantName.toLowerCase();
  for (const cat of CATEGORIES) {
    if (cat.keywords.some((kw) => lowerMerchant.includes(kw))) {
      return {
        id: cat.id,
        name: cat.name,
        confidence: 0.9,
        assignedBy: "rule",
      };
    }
  }

  // 3. Default to "Other"
  return {
    id: "other",
    name: "Other",
    confidence: 0.5,
    assignedBy: "default",
  };
}

/**
 * Parse various date formats to ISO string (YYYY-MM-DD)
 */
function parseDate(dateStr: string): string | null {
  const cleaned = dateStr.trim();

  // Try parsing with Date constructor
  const date = new Date(cleaned);
  if (!isNaN(date.getTime())) {
    return date.toISOString().split("T")[0];
  }

  // Try common formats: MM/DD/YYYY, DD/MM/YYYY, etc.
  const patterns = [
    /(\d{1,2})\/(\d{1,2})\/(\d{4})/, // MM/DD/YYYY or DD/MM/YYYY
    /(\d{1,2})-(\d{1,2})-(\d{4})/, // MM-DD-YYYY
    /(\d{4})\/(\d{1,2})\/(\d{1,2})/, // YYYY/MM/DD
    /(\d{4})-(\d{1,2})-(\d{1,2})/, // YYYY-MM-DD
  ];

  for (const pattern of patterns) {
    const match = cleaned.match(pattern);
    if (match) {
      // Try to construct a valid date
      const parts = match.slice(1).map(Number);
      let year, month, day;

      if (parts[0] > 1000) {
        // YYYY/MM/DD format
        [year, month, day] = parts;
      } else if (parts[2] > 1000) {
        // Assume MM/DD/YYYY for US receipts
        [month, day, year] = parts;
      } else {
        continue;
      }

      const testDate = new Date(year, month - 1, day);
      if (!isNaN(testDate.getTime())) {
        return testDate.toISOString().split("T")[0];
      }
    }
  }

  return null;
}

function parsePositiveNumber(value: unknown): number | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }

  if (typeof value === "number" && isFinite(value) && value > 0) {
    return value;
  }

  if (typeof value === "string") {
    const normalized = value
      .replace(/[$,\s]/g, "")
      .replace(/[^\d.-]/g, "");
    const parsed = parseFloat(normalized);
    if (!isNaN(parsed) && isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }

  return undefined;
}

/**
 * Build a short human-readable note from extracted receipt metadata.
 */
function buildAutoReceiptNote(receipt: ReceiptDoc): string {
  const merchant =
    receipt.merchant?.canonicalName ||
    receipt.merchant?.rawName ||
    "Unknown merchant";
  const category = receipt.category?.name || "general purchase";
  const amountText = formatAmount(receipt.totalAmount, receipt.currency);
  const dateText = formatShortDate(receipt.date);

  const segments = [
    `${category} purchase`,
    `at ${merchant}`,
  ];

  if (amountText) {
    segments.push(`for ${amountText}`);
  }

  if (dateText) {
    segments.push(`on ${dateText}`);
  }

  const note = `${segments.join(" ")}.`;
  return note.length <= 160 ? note : note.slice(0, 157).trimEnd() + "...";
}

function formatAmount(amount?: number, currency?: string): string | null {
  if (amount === undefined || amount === null || amount <= 0) {
    return null;
  }

  const normalizedCurrency = currency || "USD";
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: normalizedCurrency,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${normalizedCurrency} ${amount.toFixed(2)}`;
  }
}

function formatShortDate(isoDate?: string): string | null {
  if (!isoDate) {
    return null;
  }

  const parsed = new Date(isoDate);
  if (isNaN(parsed.getTime())) {
    return null;
  }

  return parsed.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

/**
 * Backfill reclassification for receipts stuck in "Other".
 *
 * Re-downloads the receipt image, re-runs Gemini extraction to get an AI
 * category, then updates the category field. Processes up to `batchSize`
 * receipts per invocation (default 50) to stay within Cloud Function limits.
 *
 * Callable by authenticated admins only.
 */
export const backfillReceiptCategories = onCall(
  {
    region: "us-central1",
    memory: "1GiB",
    timeoutSeconds: 540,
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "User must be authenticated.");
    }

    await assertAdmin(request.auth.uid, request.auth.token as Record<string, unknown>);

    const batchSize = (request.data?.batchSize as number) || 50;
    const targetUserId = request.data?.userId as string | undefined;

    const db = admin.firestore();
    const bucket = admin.storage().bucket();

    let usersToProcess: string[];
    if (targetUserId) {
      usersToProcess = [targetUserId];
    } else {
      const usersSnap = await db.collection("users").get();
      usersToProcess = usersSnap.docs.map((doc) => doc.id);
    }

    let processed = 0;
    let reclassified = 0;
    let errors = 0;

    for (const userId of usersToProcess) {
      if (processed >= batchSize) break;

      const receiptsSnap = await db
        .collection(`users/${userId}/receipts`)
        .where("category.assignedBy", "in", ["default", "rule"])
        .limit(batchSize - processed)
        .get();

      for (const doc of receiptsSnap.docs) {
        if (processed >= batchSize) break;
        processed++;

        const data = doc.data();
        if (data.category?.assignedBy === "user") continue;

        const storagePath = data.file?.storagePath;
        if (!storagePath) {
          logger.warn(`Backfill: No storagePath for receipt ${doc.id}`);
          errors++;
          continue;
        }
        if (data.userId !== userId || !isOwnedReceiptStoragePath(userId, storagePath)) {
          logger.warn("Backfill: Rejected receipt with invalid storage ownership", {
            userId,
            receiptId: doc.id,
            storagePath,
            receiptUserId: data.userId,
          });
          errors++;
          continue;
        }

        try {
          const file = bucket.file(storagePath);
          const [fileBuffer] = await file.download();
          let mimeType = data.file?.mimeType || "image/jpeg";

          let processBuffer = fileBuffer;
          let processMimeType = mimeType;

          const isHeic =
            mimeType === "image/heic" ||
            mimeType === "image/heif" ||
            storagePath.toLowerCase().endsWith(".heic") ||
            storagePath.toLowerCase().endsWith(".heif");

          if (isHeic) {
            const { default: sharp } = await import("sharp");
            try {
              processBuffer = await sharp(fileBuffer).jpeg({ quality: 90 }).toBuffer();
              processMimeType = "image/jpeg";
            } catch {
              try {
                const { default: heicDecode } = await import("heic-decode");
                const { width, height, data: rawData } = await heicDecode({ buffer: fileBuffer });
                processBuffer = await sharp(Buffer.from(rawData), {
                  raw: { width, height, channels: 4 },
                }).jpeg({ quality: 90 }).toBuffer();
                processMimeType = "image/jpeg";
              } catch {
                processMimeType = "image/jpeg";
              }
            }
          }

          const extraction = await extractWithGemini(processBuffer, processMimeType);

          const merchantName =
            data.merchant?.canonicalName ||
            extraction.supplierName?.value ||
            "Unknown";
          const newCategory = await classifyCategory(merchantName, extraction);

          if (newCategory.id !== "other" || newCategory.assignedBy === "ai") {
            await db.doc(`users/${userId}/receipts/${doc.id}`).update({
              category: newCategory,
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
            reclassified++;
            logger.info(`Backfill: Reclassified receipt ${doc.id} -> ${newCategory.name}`, {
              userId,
              oldCategory: data.category?.name,
              newCategory: newCategory.name,
              assignedBy: newCategory.assignedBy,
            });
          }
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          logger.error(`Backfill: Error processing receipt ${doc.id}: ${msg}`);
          errors++;
        }
      }
    }

    logger.info("Backfill complete", { processed, reclassified, errors });
    return { processed, reclassified, errors };
  }
);
