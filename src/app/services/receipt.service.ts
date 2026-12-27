import { Injectable, inject, signal, computed, effect, untracked } from '@angular/core';
import {
  Firestore,
  collection,
  doc,
  addDoc,
  updateDoc,
  deleteDoc,
  getDoc,
  getDocs,
  getCountFromServer,
  query,
  where,
  orderBy,
  limit,
  documentId,
  onSnapshot,
  serverTimestamp,
  getFirestore,
  Unsubscribe
} from 'firebase/firestore';
import {
  FirebaseStorage,
  getStorage,
  ref,
  uploadBytesResumable,
  getDownloadURL,
  deleteObject,
  UploadTaskSnapshot
} from 'firebase/storage';

import { app } from '../../../environments/environments';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { AppConfigService } from './app-config.service';
import { AuthService } from './auth.service';
import { getEffectiveSubscriptionPlan } from '../utils/subscription.utils';
import {
  Receipt,
  ReceiptStatus,
  ReceiptFile,
  receiptScanPath,
  createReceiptDocument
} from '../models/receipt.model';
import { trackFirstReceiptProcessed } from '../utils/receipt-activation-analytics';
import { MonthlySummary, getMonthlySummaryId } from '../models/monthly-summary.model';
import { FileLinks } from '../utils/file-links';
import { packTimestamps, readLocal, unpackTimestamps, writeLocal } from '../utils/local-store';
import { receiptMimeType } from '../utils/receipt-file-type';

/**
 * Allowed file types for receipt upload
 */
export const ALLOWED_FILE_TYPES = [
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
  'application/pdf'
];

const ALLOWED_FILE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'pdf'];

/**
 * Maximum file size (10MB)
 */
export const MAX_FILE_SIZE = 10 * 1024 * 1024;

/**
 * Upload progress callback
 */
export interface UploadProgress {
  bytesTransferred: number;
  totalBytes: number;
  progress: number; // 0-100
  state: 'running' | 'paused' | 'success' | 'error';
}

@Injectable({
  providedIn: 'root'
})
export class ReceiptService {
  private readonly db: Firestore = getFirestore(app);
  private readonly storage: FirebaseStorage = getStorage(app);
  private readonly appConfig = inject(AppConfigService);
  private readonly auth = inject(AuthService);

  // Receipts state
  readonly receipts = signal<Receipt[]>([]);
  readonly isLoading = signal<boolean>(false);
  readonly error = signal<string | null>(null);

  /** True once the server has answered. Cached receipts are shown before that, but never acted on. */
  readonly isLive = signal(false);

  // One subscription is shared by every page and lasts as long as the session.
  private receiptsUnsubscribe: Unsubscribe | null = null;
  private subscribedUserId: string | null = null;
  private ownerId: string | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly links = new FileLinks(path => getDownloadURL(ref(this.storage, path)));

  private readonly accountChanged = effect(() => {
    const userId = this.auth.user()?.id ?? null;
    untracked(() => {
      if (!this.ownerId || this.ownerId === userId) return;
      this.ownerId = null;
      this.unsubscribeFromReceipts();
      this.receipts.set([]);
      this.links.clear();
    });
  });

  // Computed values
  readonly receiptCount = computed(() => this.receipts().length);
  readonly needsReviewCount = computed(() =>
    this.receipts().filter(r => r.status === 'needs_review').length
  );

  /**
   * Get the receipts collection path for current user
   */
  private getReceiptsPath(): string {
    const userId = this.auth.user()?.id;
    if (!userId) throw new Error('User not authenticated');
    return `users/${userId}/receipts`;
  }

  /**
   * Get storage path for a receipt file
   */
  private getStoragePath(fileName: string): string {
    const userId = this.auth.user()?.id;
    if (!userId) throw new Error('User not authenticated');
    const timestamp = Date.now();
    const safeName = fileName.replace(/[^a-zA-Z0-9.-]/g, '_');
    return `users/${userId}/receipts/${timestamp}_${safeName}`;
  }

  /**
   * Validate file before upload
   */
  validateFile(file: File): { valid: boolean; error?: string } {
    const extension = file.name.split('.').pop()?.toLowerCase();
    const hasAllowedMime = ALLOWED_FILE_TYPES.includes(file.type);
    const hasAllowedExtension = !!extension && ALLOWED_FILE_EXTENSIONS.includes(extension);

    if (!hasAllowedMime && !hasAllowedExtension) {
      return {
        valid: false,
        error: 'Invalid file type. Allowed: JPEG, PNG, WebP, HEIC, HEIF, PDF'
      };
    }

    if (file.size > MAX_FILE_SIZE) {
      return {
        valid: false,
        error: `File too large. Maximum size: ${MAX_FILE_SIZE / 1024 / 1024}MB`
      };
    }

    return { valid: true };
  }

  /**
   * Upload a receipt file and create Firestore document
   */
  async uploadReceipt(
    file: File,
    onProgress?: (progress: UploadProgress) => void,
    scanEnabled = true
  ): Promise<Receipt> {
    const userId = this.auth.user()?.id;
    if (!userId) throw new Error('User not authenticated');

    const plan = getEffectiveSubscriptionPlan(this.auth.user());
    if (plan !== 'pro') {
      // The live list already holds every receipt, so it answers without a round trip.
      const count = this.isLive() && this.subscribedUserId === userId
        ? this.receipts().length
        : (await getCountFromServer(collection(this.db, this.getReceiptsPath()))).data().count;
      if (count >= this.appConfig.freePlanReceiptLimit()) {
        throw new Error('FREE_PLAN_LIMIT_REACHED');
      }
    }

    // Validate file
    const validation = this.validateFile(file);
    if (!validation.valid) {
      throw new Error(validation.error);
    }

    if (this.auth.user()?.id !== userId) throw new Error('Account changed');
    // Create storage reference
    const storagePath = this.getStoragePath(file.name);
    const storageRef = ref(this.storage, storagePath);
    // Some phones report no type for HEIC and shared files. Without one, the
    // storage and database rules refuse a perfectly good receipt.
    const mimeType = receiptMimeType(file);

    // Upload file with progress tracking
    return new Promise((resolve, reject) => {
      const uploadTask = uploadBytesResumable(storageRef, file, { contentType: mimeType });

      uploadTask.on(
        'state_changed',
        (snapshot: UploadTaskSnapshot) => {
          const progress = (snapshot.bytesTransferred / snapshot.totalBytes) * 100;
          onProgress?.({
            bytesTransferred: snapshot.bytesTransferred,
            totalBytes: snapshot.totalBytes,
            progress,
            state: snapshot.state as 'running' | 'paused'
          });
        },
        (error) => {
          onProgress?.({
            bytesTransferred: 0,
            totalBytes: file.size,
            progress: 0,
            state: 'error'
          });
          reject(new Error(`Upload failed: ${error.message}`));
        },
        async () => {
          try {
            // Upload complete, create Firestore document
            const receiptFile: ReceiptFile = {
              storagePath,
              originalName: file.name,
              mimeType,
              sizeBytes: file.size,
              ...(!scanEnabled && mimeType.startsWith('image/') ? { scanEnabled: false } : {}),
              uploadedAt: serverTimestamp()
            };

            // Create receipt document
            if (this.auth.user()?.id !== userId) throw new Error('Account changed');
            const receiptsRef = collection(this.db, this.getReceiptsPath());
            const docRef = await addDoc(receiptsRef, {
              userId,
              status: 'uploaded' as ReceiptStatus,
              file: receiptFile,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp()
            });

            // Readers use the snapshot ID, just like native uploads. Avoid a second write.
            const receipt = createReceiptDocument(userId, docRef.id, receiptFile);

            onProgress?.({
              bytesTransferred: file.size,
              totalBytes: file.size,
              progress: 100,
              state: 'success'
            });

            resolve(receipt);
          } catch (error: any) {
            reject(new Error(`Failed to save receipt: ${error.message}`));
          }
        }
      );
    });
  }

  /**
   * Subscribe to real-time receipt updates for current user
   */
  subscribeToReceipts(): void {
    const userId = this.auth.user()?.id;
    if (!userId) {
      this.receipts.set([]);
      return;
    }

    // Moving between pages keeps the same live list instead of downloading it again.
    if (this.receiptsUnsubscribe && this.subscribedUserId === userId) return;
    this.unsubscribeFromReceipts();
    this.subscribedUserId = this.ownerId = userId;

    // Keep a list that is already on screen, for example after a failed connection.
    this.isLoading.set(!this.receipts().length);
    this.error.set(null);
    void this.showSavedReceipts(userId);

    try {
      const receiptsRef = collection(this.db, `users/${userId}/receipts`);
      const q = query(receiptsRef, orderBy('createdAt', 'desc'));
      const known = new Map<string, Receipt>();

      this.receiptsUnsubscribe = onSnapshot(
        q,
        (snapshot) => {
          // Rebuild only what changed, so one new receipt does not redraw the rest.
          for (const { doc: changed, type } of snapshot.docChanges()) {
            if (type === 'removed') known.delete(changed.id);
            else known.set(changed.id, { id: changed.id, ...changed.data() } as Receipt);
          }
          const receipts = snapshot.docs.map(item =>
            known.get(item.id) ?? { id: item.id, ...item.data() } as Receipt
          );
          trackFirstReceiptProcessed(userId, receipts);
          this.receipts.set(receipts);
          this.isLoading.set(false);
          // An offline SDK can report an empty list before it reaches the server.
          if (!snapshot.metadata.fromCache) this.isLive.set(true);
          this.saveReceipts(userId);
        },
        (error) => {
          console.error('Error subscribing to receipts:', error);
          this.unsubscribeFromReceipts();
          this.error.set('Failed to load receipts');
          this.isLoading.set(false);
        }
      );
    } catch (error: any) {
      console.error('Error setting up receipts subscription:', error);
      this.error.set('Failed to load receipts');
      this.isLoading.set(false);
    }
  }

  /**
   * Unsubscribe from receipt updates
   */
  unsubscribeFromReceipts(): void {
    this.receiptsUnsubscribe?.();
    this.receiptsUnsubscribe = null;
    this.subscribedUserId = null;
    this.isLive.set(false);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
  }

  /** Show the last visit's receipts while the live list is on its way. */
  private async showSavedReceipts(userId: string): Promise<void> {
    const saved = await readLocal<unknown[]>('receipts', userId);
    if (!Array.isArray(saved) || !saved.length) return;
    if (this.subscribedUserId !== userId || !this.isLoading() || this.isLive()) return;
    this.receipts.set(unpackTimestamps(saved) as Receipt[]);
    this.isLoading.set(false);
  }

  private saveReceipts(userId: string): void {
    if (!this.isLive()) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      if (this.subscribedUserId !== userId) return;
      // The raw model response is only for debugging and would dominate the size.
      const slim = this.receipts().map(receipt => receipt.extraction?.rawResponse
        ? { ...receipt, extraction: { ...receipt.extraction, rawResponse: undefined } } : receipt);
      void writeLocal('receipts', userId, packTimestamps(slim));
    }, 1000);
  }

  /** The copy already on screen, so opening a receipt never starts with a blank page. */
  findReceipt(receiptId: string): Receipt | null {
    return this.receipts().find(receipt => receipt.id === receiptId) ?? null;
  }

  /**
   * Get a single receipt by ID
   */
  async getReceipt(receiptId: string): Promise<Receipt | null> {
    const userId = this.auth.user()?.id;
    if (!userId) throw new Error('User not authenticated');

    const docRef = doc(this.db, `users/${userId}/receipts`, receiptId);
    const snapshot = await getDoc(docRef);

    if (!snapshot.exists()) {
      return null;
    }

    return { id: snapshot.id, ...snapshot.data() } as Receipt;
  }

  watchReceipt(receiptId: string, next: (receipt: Receipt | null) => void): Unsubscribe {
    const userId = this.auth.user()?.id;
    if (!userId) throw new Error('User not authenticated');
    return onSnapshot(doc(this.db, `users/${userId}/receipts`, receiptId), snapshot => {
      next(snapshot.exists() ? { id: snapshot.id, ...snapshot.data() } as Receipt : null);
    }, error => console.warn('Could not watch receipt document:', error));
  }

  async retryEmailPdf(receiptId: string): Promise<void> {
    await httpsCallable(getFunctions(app, 'us-central1'), 'retryForwardedEmailPdf')({ receiptId });
  }

  /**
   * Update a receipt
   */
  async updateReceipt(receiptId: string, updates: Partial<Receipt>): Promise<void> {
    const userId = this.auth.user()?.id;
    if (!userId) throw new Error('User not authenticated');

    const docRef = doc(this.db, `users/${userId}/receipts`, receiptId);
    await updateDoc(docRef, {
      ...updates,
      updatedAt: serverTimestamp()
    });
  }

  /**
   * Delete a receipt and its associated file
   */
  async deleteReceipt(receiptId: string): Promise<void> {
    const userId = this.auth.user()?.id;
    if (!userId) throw new Error('User not authenticated');

    // Get receipt to find storage path
    const receipt = await this.getReceipt(receiptId);
    if (!receipt) throw new Error('Receipt not found');

    // Delete from Storage
    const storagePaths = Array.from(new Set([
      receipt.file?.storagePath,
      receipt.email?.textStoragePath || undefined,
      receipt.email?.htmlStoragePath || undefined,
      receipt.email?.pdfStoragePath || undefined,
      receipt.email?.previewStoragePath || undefined,
      receipt.email?.sourceStoragePath || undefined,
      receipt.email?.rawStoragePath || undefined,
      receipt.email?.documentStoragePath || undefined
    ].filter((path): path is string => !!path)));

    // The server cleans up v2 email files after deletion, retaining archives used by sibling attachments.
    for (const storagePath of receipt.email?.pipelineVersion === 2 ? [] : storagePaths) {
      try {
        const storageRef = ref(this.storage, storagePath);
        await deleteObject(storageRef);
      } catch (error) {
        console.warn('Failed to delete file from storage:', { storagePath, error });
        // Continue with Firestore deletion even if storage fails
      }
    }

    // Delete from Firestore
    const docRef = doc(this.db, `users/${userId}/receipts`, receiptId);
    await deleteDoc(docRef);
  }

  /**
   * Get download URL for a receipt file
   */
  async getReceiptFileUrl(storagePath: string): Promise<string> {
    return this.links.get(storagePath);
  }

  /** Allow a fresh attempt when someone asks to try again. */
  retryFile(storagePath: string): void {
    this.links.forget(storagePath);
  }

  async getReceiptPreviewUrl(receipt: Receipt): Promise<string> {
    const scan = receiptScanPath(receipt);
    if (scan) {
      try {
        return await this.getReceiptFileUrl(scan);
      } catch {
        // The original remains available if the optional scan cannot be read.
      }
    }
    return this.getReceiptFileUrl(receipt.file.storagePath);
  }

  /**
   * Get receipts for a specific month
   */
  async getReceiptsForMonth(year: number, month: number): Promise<Receipt[]> {
    const userId = this.auth.user()?.id;
    if (!userId) throw new Error('User not authenticated');

    const startDate = new Date(year, month - 1, 1).toISOString().split('T')[0];
    const endDate = new Date(year, month, 0).toISOString().split('T')[0];

    const receiptsRef = collection(this.db, `users/${userId}/receipts`);
    const q = query(
      receiptsRef,
      where('date', '>=', startDate),
      where('date', '<=', endDate),
      orderBy('date', 'desc')
    );

    const snapshot = await getDocs(q);
    return snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data()
    })) as Receipt[];
  }

  /**
   * Get monthly summary
   */
  async getMonthlySummary(year: number, month: number): Promise<MonthlySummary | null> {
    const userId = this.auth.user()?.id;
    if (!userId) throw new Error('User not authenticated');

    const monthId = `${year}-${String(month).padStart(2, '0')}`;
    const docRef = doc(this.db, `users/${userId}/monthlySummaries`, monthId);
    const snapshot = await getDoc(docRef);

    if (!snapshot.exists()) {
      return null;
    }

    return { id: snapshot.id, ...snapshot.data() } as MonthlySummary;
  }

  /**
   * Get all monthly summaries for the current user
   */
  async getMonthlySummaries(limitCount?: number): Promise<MonthlySummary[]> {
    const userId = this.auth.user()?.id;
    if (!userId) throw new Error('User not authenticated');

    const summariesRef = collection(this.db, `users/${userId}/monthlySummaries`);
    let q = query(summariesRef, orderBy(documentId(), 'asc'));
    if (limitCount && limitCount > 0) {
      q = query(summariesRef, orderBy(documentId(), 'asc'), limit(limitCount));
    }

    const snapshot = await getDocs(q);
    return snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data()
    })) as MonthlySummary[];
  }

  private parseAmount(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : null;
    }

    if (typeof value === 'string') {
      const normalized = value.trim().replace(/[^0-9,.\-]/g, '');
      if (!normalized || normalized === '-') return null;

      const hasComma = normalized.includes(',');
      const hasDot = normalized.includes('.');
      let formatted = normalized;

      if (hasComma && hasDot) {
        formatted = normalized.lastIndexOf(',') > normalized.lastIndexOf('.')
          ? normalized.replaceAll('.', '').replaceAll(',', '.')
          : normalized.replaceAll(',', '');
      } else if (hasComma) {
        formatted = normalized.replaceAll(',', '.');
      }

      const parsed = Number.parseFloat(formatted);
      return Number.isFinite(parsed) ? parsed : null;
    }

    if (typeof value === 'object') {
      const candidate = value as Record<string, unknown>;
      return this.parseAmount(candidate['value'] ?? candidate['amount']);
    }

    return null;
  }

  private parseDateValue(value: unknown): Date | null {
    if (value === null || value === undefined) return null;

    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : value;
    }

    if (typeof value === 'number') {
      const parsed = new Date(value);
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    }

    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) return null;

      const buildLocalDate = (year: number, month: number, day: number): Date | null => {
        const parsed = new Date(year, month - 1, day, 12, 0, 0, 0);
        if (
          parsed.getFullYear() === year &&
          parsed.getMonth() === month - 1 &&
          parsed.getDate() === day
        ) {
          return parsed;
        }
        return null;
      };

      const isoDateOnlyMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (isoDateOnlyMatch) {
        const year = Number(isoDateOnlyMatch[1]);
        const month = Number(isoDateOnlyMatch[2]);
        const day = Number(isoDateOnlyMatch[3]);
        return buildLocalDate(year, month, day);
      }

      const slashOrDashDateMatch = trimmed.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
      if (slashOrDashDateMatch) {
        const first = Number(slashOrDashDateMatch[1]);
        const second = Number(slashOrDashDateMatch[2]);
        const rawYear = Number(slashOrDashDateMatch[3]);
        const year = rawYear < 100 ? (2000 + rawYear) : rawYear;

        const monthFirst = buildLocalDate(year, first, second);
        const dayFirst = buildLocalDate(year, second, first);

        if (first > 12 && dayFirst) return dayFirst;
        if (second > 12 && monthFirst) return monthFirst;
        if (monthFirst) return monthFirst;
        if (dayFirst) return dayFirst;
      }

      const parsed = new Date(trimmed);
      if (!Number.isNaN(parsed.getTime())) {
        return parsed;
      }
    }

    if (typeof value === 'object') {
      const candidate = value as Record<string, unknown>;

      if (typeof (candidate as any).toDate === 'function') {
        const parsed = (candidate as any).toDate();
        return parsed instanceof Date && !Number.isNaN(parsed.getTime())
          ? parsed
          : null;
      }

      if (typeof candidate['seconds'] === 'number') {
        const nanos = typeof candidate['nanoseconds'] === 'number'
          ? candidate['nanoseconds']
          : 0;
        const parsed = new Date((candidate['seconds'] * 1000) + Math.floor(nanos / 1_000_000));
        return Number.isNaN(parsed.getTime()) ? null : parsed;
      }

      return this.parseDateValue(
        candidate['value'] ?? candidate['date'] ?? candidate['rawText']
      );
    }

    return null;
  }

  // Totals, charts and lists all ask for these. Work each out once per receipt.
  private readonly amounts = new WeakMap<Receipt, { value: number | null }>();
  private readonly dates = new WeakMap<Receipt, { value: Date | null }>();

  getEffectiveAmount(receipt: Receipt): number | null {
    let known = this.amounts.get(receipt);
    if (!known) this.amounts.set(receipt, known = { value: this.readAmount(receipt) });
    return known.value;
  }

  getEffectiveDate(receipt: Receipt): Date | null {
    let known = this.dates.get(receipt);
    if (!known) this.dates.set(receipt, known = { value: this.readDate(receipt) });
    return known.value;
  }

  private readAmount(receipt: Receipt): number | null {
    const normalizedTopLevel = this.parseAmount(receipt.totalAmount);
    if (normalizedTopLevel !== null) return normalizedTopLevel;
    return this.parseAmount(receipt.extraction?.totalAmount?.value);
  }

  private readDate(receipt: Receipt): Date | null {
    const explicitDate = this.parseDateValue(receipt.date);
    if (explicitDate) return explicitDate;

    const extractedDate = this.parseDateValue(receipt.extraction?.date?.value);
    if (extractedDate) return extractedDate;

    return this.parseDateValue(receipt.createdAt);
  }

  getEffectiveDateTime(receipt: Receipt): Date | null {
    const explicitDate = this.parseDateValue(receipt.date);
    const extractedDate = this.parseDateValue(receipt.extraction?.date?.value);
    const timestamp = this.parseDateValue(receipt.createdAt)
      ?? this.parseDateValue(receipt.file?.uploadedAt);
    const baseDate = explicitDate ?? extractedDate ?? timestamp;

    if (!baseDate) {
      return null;
    }

    if (!timestamp || (!explicitDate && !extractedDate)) {
      return baseDate;
    }

    if (!this.isSameCalendarDay(baseDate, timestamp)) {
      return baseDate;
    }

    return new Date(
      baseDate.getFullYear(),
      baseDate.getMonth(),
      baseDate.getDate(),
      timestamp.getHours(),
      timestamp.getMinutes(),
      timestamp.getSeconds(),
      timestamp.getMilliseconds()
    );
  }

  // Selected month for filtering (default: current month)
  readonly selectedMonth = signal(new Date().getMonth());
  readonly selectedYear = signal(new Date().getFullYear());

  /**
   * Calculate spending for the selected month
   * Uses the extracted receipt date for filtering
   */
  readonly selectedMonthSpend = computed(() => {
    const targetMonth = this.selectedMonth();
    const targetYear = this.selectedYear();

    return this.receipts()
      .filter(r => {
        const amount = this.getEffectiveAmount(r);
        if (amount === null) return false;
        const date = this.getEffectiveDate(r);
        if (!date) return false;
        return date.getMonth() === targetMonth && date.getFullYear() === targetYear;
      })
      .reduce((sum, r) => sum + (this.getEffectiveAmount(r) ?? 0), 0);
  });

  private isSameCalendarDay(a: Date, b: Date): boolean {
    return a.getFullYear() === b.getFullYear() &&
      a.getMonth() === b.getMonth() &&
      a.getDate() === b.getDate();
  }

  /**
   * Get receipts for the selected month
   */
  readonly selectedMonthReceipts = computed(() => {
    const targetMonth = this.selectedMonth();
    const targetYear = this.selectedYear();

    return this.receipts().filter(r => {
      const date = this.getEffectiveDate(r);
      if (!date) return false;
      return date.getMonth() === targetMonth && date.getFullYear() === targetYear;
    });
  });

  /**
   * Get the selected month label (e.g., "December 2024")
   */
  readonly selectedMonthLabel = computed(() => {
    const date = new Date(this.selectedYear(), this.selectedMonth(), 1);
    return date.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  });

  /**
   * Check if viewing current month
   */
  readonly isCurrentMonth = computed(() => {
    const now = new Date();
    return this.selectedMonth() === now.getMonth() &&
      this.selectedYear() === now.getFullYear();
  });

  /**
   * Navigate to previous month
   */
  goToPreviousMonth(): void {
    let month = this.selectedMonth();
    let year = this.selectedYear();

    if (month === 0) {
      month = 11;
      year--;
    } else {
      month--;
    }

    this.selectedMonth.set(month);
    this.selectedYear.set(year);
  }

  /**
   * Navigate to next month
   */
  goToNextMonth(): void {
    let month = this.selectedMonth();
    let year = this.selectedYear();

    if (month === 11) {
      month = 0;
      year++;
    } else {
      month++;
    }

    this.selectedMonth.set(month);
    this.selectedYear.set(year);
  }

  /**
   * Reset to current month
   */
  goToCurrentMonth(): void {
    const now = new Date();
    this.selectedMonth.set(now.getMonth());
    this.selectedYear.set(now.getFullYear());
  }

  // Keep for backward compatibility
  readonly currentMonthSpend = this.selectedMonthSpend;

  /**
   * Calculate spending for the previous month (relative to selected month)
   */
  readonly previousMonthSpend = computed(() => {
    let prevMonth = this.selectedMonth() - 1;
    let prevYear = this.selectedYear();

    if (prevMonth < 0) {
      prevMonth = 11;
      prevYear--;
    }

    return this.receipts()
      .filter(r => {
        const amount = this.getEffectiveAmount(r);
        if (amount === null) return false;
        const date = this.getEffectiveDate(r);
        if (!date) return false;
        return date.getMonth() === prevMonth && date.getFullYear() === prevYear;
      })
      .reduce((sum, r) => sum + (this.getEffectiveAmount(r) ?? 0), 0);
  });

  /**
   * Calculate the percentage change from previous month to selected month
   * Returns { percent: number, isIncrease: boolean } or null if no previous data
   */
  readonly monthOverMonthChange = computed(() => {
    const current = this.selectedMonthSpend();
    const previous = this.previousMonthSpend();

    // If no previous month data, return null
    if (previous === 0) {
      return null;
    }

    const change = ((current - previous) / previous) * 100;
    return {
      percent: Math.abs(Math.round(change)),
      isIncrease: change > 0
    };
  });

  /**
   * Get daily cumulative spending data for the selected month
   * Returns an array of { day, amount, cumulative } for chart rendering
   */
  readonly dailySpendingData = computed(() => {
    const targetMonth = this.selectedMonth();
    const targetYear = this.selectedYear();

    // Get number of days in the selected month
    const daysInMonth = new Date(targetYear, targetMonth + 1, 0).getDate();

    // Initialize daily totals
    const dailyTotals: number[] = new Array(daysInMonth).fill(0);

    // Sum up spending per day
    for (const receipt of this.selectedMonthReceipts()) {
      const amount = this.getEffectiveAmount(receipt);
      const date = this.getEffectiveDate(receipt);
      if (amount === null || !date) continue;
      const day = date.getDate();

      if (day >= 1 && day <= daysInMonth) {
        dailyTotals[day - 1] += amount;
      }
    }

    // Build cumulative data
    let cumulative = 0;
    const data: { day: number; amount: number; cumulative: number }[] = [];

    for (let i = 0; i < daysInMonth; i++) {
      cumulative += dailyTotals[i];
      data.push({
        day: i + 1,
        amount: dailyTotals[i],
        cumulative
      });
    }

    return data;
  });

  /**
   * Generate SVG path for the spending chart (daily amounts, not cumulative)
   * Returns the path data for the line and area fill
   */
  readonly chartPathData = computed(() => {
    const data = this.dailySpendingData();
    const total = this.selectedMonthSpend();

    if (data.length === 0 || total === 0) {
      // Return flat line at bottom if no data
      return {
        linePath: 'M 0,95 L 200,95',
        areaPath: 'M 0,95 L 200,95 L 200,100 L 0,100 Z',
        hasData: false,
        maxDailySpend: 0
      };
    }

    // Use daily amount instead of cumulative for oscillating graph
    const maxValue = Math.max(...data.map(d => d.amount), 1);
    const width = 200;
    const height = 100;
    const padding = 5;
    const chartHeight = height - padding * 2;

    // Generate points based on daily spending
    const points: { x: number; y: number }[] = data.map((d, i) => ({
      x: (i / (data.length - 1)) * width,
      y: padding + chartHeight - (d.amount / maxValue) * chartHeight
    }));

    // Create smooth bezier curve path
    let linePath = `M ${points[0].x},${points[0].y}`;

    for (let i = 1; i < points.length; i++) {
      const prev = points[i - 1];
      const curr = points[i];
      const cpx = (prev.x + curr.x) / 2;
      linePath += ` C ${cpx},${prev.y} ${cpx},${curr.y} ${curr.x},${curr.y}`;
    }

    // Area path (same as line, but closes to bottom)
    const areaPath = linePath + ` L ${width},${height} L 0,${height} Z`;

    return {
      linePath,
      areaPath,
      hasData: true,
      lastPoint: points[points.length - 1],
      maxDailySpend: maxValue
    };
  });

  /**
   * Get receipts grouped by status
   */
  readonly receiptsByStatus = computed(() => {
    const grouped: Record<ReceiptStatus, Receipt[]> = {
      uploaded: [],
      processing: [],
      extracted: [],
      needs_review: [],
      final: []
    };

    for (const receipt of this.receipts()) {
      grouped[receipt.status].push(receipt);
    }

    return grouped;
  });
}
