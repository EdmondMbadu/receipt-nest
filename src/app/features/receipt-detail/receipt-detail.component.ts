import { Component, OnInit, OnDestroy, inject, signal, computed } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';

import { OnboardingComponent } from '../../components/onboarding/onboarding.component';
import { ReceiptPagePreviewComponent } from '../../components/receipt-page-preview/receipt-page-preview.component';
import { ReceiptTourService } from '../../services/receipt-tour.service';
import { trackReceiptDownload } from '../../utils/getting-started';
import { ReceiptService } from '../../services/receipt.service';
import { ThemeService } from '../../services/theme.service';
import { Receipt, ReceiptStatus, receiptScanPath } from '../../models/receipt.model';
import { DEFAULT_CATEGORIES, Category } from '../../models/category.model';
import { readablePhoto } from '../../utils/fit-photo';
import { injectGoBack } from '../../utils/page-motion';

@Component({
  selector: 'app-receipt-detail',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, OnboardingComponent, ReceiptPagePreviewComponent],
  templateUrl: './receipt-detail.component.html',
  styleUrl: './receipt-detail.component.css'
})
export class ReceiptDetailComponent implements OnInit, OnDestroy {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly receiptService = inject(ReceiptService);
  private readonly theme = inject(ThemeService);
  private readonly sanitizer = inject(DomSanitizer);

  readonly tour = inject(ReceiptTourService);
  readonly goBack = injectGoBack('/app');
  readonly isDarkMode = this.theme.isDarkMode;
  readonly categories = DEFAULT_CATEGORIES;

  // State
  readonly receipt = signal<Receipt | null>(null);
  readonly isLoading = signal(true);
  readonly isSaving = signal(false);
  readonly justSaved = signal(false);
  readonly error = signal<string | null>(null);
  readonly imageUrl = signal<string | null>(null);
  readonly scanUrl = signal<string | null>(null);
  readonly showScan = signal(false);
  readonly safeImageUrl = signal<SafeResourceUrl | null>(null);
  readonly htmlPreviewUrl = signal<string | null>(null);
  readonly safeHtmlPreviewUrl = signal<SafeResourceUrl | null>(null);
  readonly showImageModal = signal(false);
  readonly heicPreviewUrl = signal<string | null>(null); // Converted HEIC preview
  readonly sourceBundleUrl = signal<string | null>(null);
  readonly sourceBundleError = signal(false);

  // Edit form values
  readonly editMerchant = signal('');
  readonly editAmount = signal<number | null>(null);
  readonly editDate = signal('');
  readonly editCategory = signal('other');
  readonly editNotes = signal('');

  // Computed
  readonly isEdited = computed(() => {
    const r = this.receipt();
    if (!r) return false;

    return (
      this.editMerchant() !== (r.merchant?.canonicalName || '') ||
      this.editAmount() !== (r.totalAmount || null) ||
      this.editDate() !== (r.date || '') ||
      this.editCategory() !== (r.category?.id || 'other') ||
      this.editNotes() !== (r.notes || '')
    );
  });

  readonly needsReview = computed(() => {
    const r = this.receipt();
    return r?.status === 'needs_review' || r?.status === 'extracted';
  });

  readonly hasHtmlPreview = computed(() => !!this.htmlPreviewUrl() && !(this.receipt()?.email?.pipelineVersion === 2 && this.receipt()?.email?.renderStatus === 'ready' && !!this.imageUrl()));
  readonly emailPdfPreparing = computed(() => ['queued', 'rendering'].includes(this.receipt()?.email?.renderStatus || ''));

  private receiptId: string = '';
  private loadVersion = 0;
  private savedTimer: ReturnType<typeof setTimeout> | undefined;
  private stopWatchingEmail: (() => void) | null = null;
  private stopWatchingPhoto: (() => void) | null = null;

  ngOnInit(): void {
    this.route.params.subscribe(params => {
      this.receiptId = params['id'];
      this.loadReceipt();
    });
  }

  ngOnDestroy(): void {
    this.loadVersion++;
    clearTimeout(this.savedTimer);
    const heic = this.heicPreviewUrl();
    if (heic?.startsWith('blob:')) URL.revokeObjectURL(heic);
    this.stopWatchingEmail?.();
    this.stopWatchingPhoto?.();
  }

  async loadReceipt(): Promise<void> {
    const version = ++this.loadVersion;
    this.stopWatchingEmail?.();
    this.stopWatchingEmail = null;
    this.stopWatchingPhoto?.();
    this.stopWatchingPhoto = null;
    this.scanUrl.set(null);
    this.showScan.set(false);
    // The list already holds this receipt, so its details can be on screen at once.
    const known = this.receipt()?.id === this.receiptId ? this.receipt() : this.receiptService.findReceipt?.(this.receiptId) ?? null;
    if (known) {
      this.receipt.set(known);
      this.initEditForm(known);
    }
    this.isLoading.set(!known);
    this.error.set(null);

    try {
      const latest = this.receiptService.getReceipt(this.receiptId);
      const previewReady = known ? this.loadPreview(known, version) : null;
      const receipt = await latest;
      if (version !== this.loadVersion) return;
      if (!receipt) {
        this.error.set('Receipt not found');
        return;
      }

      this.receipt.set(receipt);
      this.sourceBundleUrl.set(null);
      this.sourceBundleError.set(false);
      void this.loadSourceBundle(receipt);
      this.tour.receiptLoaded(receipt.id, receipt.status);
      this.initEditForm(receipt, known ?? undefined);
      this.isLoading.set(false);
      await previewReady;
      if (version !== this.loadVersion) return;
      if (!known || known.file?.storagePath !== receipt.file?.storagePath || receiptScanPath(known) !== receiptScanPath(receipt)) {
        await this.loadPreview(receipt, version);
      }

      if (version !== this.loadVersion) return;
      if (receipt.email?.htmlStoragePath && !(receipt.email.pipelineVersion === 2 && receipt.email.ingestMode === 'attachment')) {
        try {
          const htmlUrl = await this.receiptService.getReceiptFileUrl(receipt.email.htmlStoragePath);
          if (version !== this.loadVersion) return;
          this.htmlPreviewUrl.set(htmlUrl);
          this.safeHtmlPreviewUrl.set(this.sanitizer.bypassSecurityTrustResourceUrl(htmlUrl));
        } catch (e) {
          console.warn('Could not load HTML receipt preview:', e);
        }
      }
      if (version !== this.loadVersion) return;
      if (['queued', 'rendering'].includes(receipt.email?.renderStatus || '')) {
        this.watchEmailPdf(receipt.id);
      } else if (!receipt.email && receipt.file?.mimeType?.startsWith('image/') &&
                 ['uploaded', 'processing'].includes(receipt.status)) {
        this.watchPhoto(receipt);
      }
    } catch (e: any) {
      // Without a connection, the copy from the list is still worth showing.
      if (version === this.loadVersion && !known) this.error.set(e.message || 'Failed to load receipt');
    } finally {
      if (version === this.loadVersion) this.isLoading.set(false);
    }
  }

  /** The scan and the original load side by side; whichever is needed appears first. */
  private async loadPreview(receipt: Receipt, version: number): Promise<void> {
    this.imageUrl.set(null);
    this.safeImageUrl.set(null);
    this.htmlPreviewUrl.set(null);
    this.safeHtmlPreviewUrl.set(null);
    this.heicPreviewUrl.set(null);
    const scan = this.loadScan(receipt);
    if (!receipt.file?.storagePath) return scan;
    try {
      const url = await this.receiptService.getReceiptFileUrl(receipt.file.storagePath);
      if (receiptScanPath(receipt)) await scan;
      if (version !== this.loadVersion) return;
      this.imageUrl.set(url);
      // Create sanitized URL for iframe (PDF viewing)
      this.safeImageUrl.set(this.sanitizer.bypassSecurityTrustResourceUrl(url));

      // If it's a HEIC file, convert it for preview
      if (this.isHeic() && !this.showScan()) await this.convertHeicForPreview(url);
    } catch (e) {
      console.warn('Could not load receipt image:', e);
    }
  }

  private async loadScan(receipt: Receipt): Promise<void> {
    const version = this.loadVersion;
    const path = receiptScanPath(receipt);
    if (!path) return;
    try {
      const url = await this.receiptService.getReceiptFileUrl(path);
      if (version !== this.loadVersion || this.receipt()?.scan?.storagePath !== path) return;
      this.scanUrl.set(url);
      this.showScan.set(true);
    } catch {
      // The scan is optional, including when a previous scan has been deleted.
    }
  }

  private watchPhoto(receipt: Receipt): void {
    this.stopWatchingPhoto = this.receiptService.watchReceipt(receipt.id, updated => {
      const current = this.receipt();
      if (!updated || current?.id !== updated.id || this.receiptId !== updated.id) return;
      this.receipt.set(updated);
      this.initEditForm(updated, current);
      if (receiptScanPath(updated) !== receiptScanPath(current)) void this.loadScan(updated);
      if (!['uploaded', 'processing'].includes(updated.status)) this.stopWatchingPhoto?.();
    });
  }

  viewOriginal(scanFailed = false): void {
    if (scanFailed) this.scanUrl.set(null);
    this.showScan.set(false);
    const url = this.imageUrl();
    if (url && this.isHeic() && !this.heicPreviewUrl()) void this.convertHeicForPreview(url);
  }

  private watchEmailPdf(receiptId: string): void {
    this.stopWatchingEmail?.();
    this.stopWatchingEmail = this.receiptService.watchReceipt(receiptId, updated => {
      if (!updated || this.receipt()?.id !== updated.id) return;
      const current = this.receipt()!;
      // Keep unsaved form edits while the background worker replaces the preview with the PDF.
      this.receipt.set({ ...current, file: updated.file, email: updated.email });
      if (updated.file.storagePath !== current.file.storagePath) {
        this.imageUrl.set(null);
        this.safeImageUrl.set(null);
        void this.receiptService.getReceiptFileUrl(updated.file.storagePath).then(url => {
          if (this.receipt()?.id !== updated.id || this.receipt()?.file.storagePath !== updated.file.storagePath) return;
          this.imageUrl.set(url);
          this.safeImageUrl.set(this.sanitizer.bypassSecurityTrustResourceUrl(url));
        }).catch(error => console.warn('Could not load full email PDF:', error));
      }
      if (['ready', 'failed'].includes(updated.email?.renderStatus || '')) this.stopWatchingEmail?.();
    });
  }

  async retryEmailPdf(): Promise<void> {
    const receipt = this.receipt();
    if (!receipt) return;
    try {
      await this.receiptService.retryEmailPdf(receipt.id);
      this.watchEmailPdf(receipt.id);
    } catch (error: any) {
      this.error.set(error.message || 'Could not retry the email PDF.');
    }
  }

  async downloadEmailDocument(kind: 'source' | 'pdf'): Promise<void> {
    const receipt = this.receipt();
    const path = kind === 'pdf' ? receipt?.email?.pdfStoragePath : receipt?.email?.rawStoragePath || receipt?.email?.sourceStoragePath;
    if (!receipt || !path) return;
    try {
      const url = await this.receiptService.getReceiptFileUrl(path);
      const response = await fetch(url);
      if (!response.ok) throw new Error('Could not download the saved email.');
      const objectUrl = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = kind === 'pdf' ? 'full-email.pdf' : receipt.email?.rawStoragePath ? 'original-email.eml' : 'original-email-source.json';
      document.body.appendChild(link); link.click(); link.remove();
      URL.revokeObjectURL(objectUrl);
    } catch (error: any) { this.error.set(error.message || 'Could not download the saved email.'); }
  }

  async loadSourceBundle(receipt = this.receipt()): Promise<void> {
    if (!receipt?.sourceBundle) return;
    this.sourceBundleError.set(false);
    try {
      const url = await this.receiptService.getReceiptFileUrl(receipt.sourceBundle.storagePath);
      if (this.receipt()?.id === receipt.id) this.sourceBundleUrl.set(url);
    } catch {
      if (this.receipt()?.id === receipt.id) this.sourceBundleError.set(true);
    }
  }

  private initEditForm(receipt: Receipt, previous?: Receipt): void {
    // A user can start typing notes while the first extraction is still running.
    const merchant = (r: Receipt) => r.merchant?.canonicalName || r.extraction?.supplierName?.value || '';
    const amount = (r: Receipt) => r.totalAmount ?? r.extraction?.totalAmount?.value ?? null;
    const date = (r: Receipt) => r.date || r.extraction?.date?.value || '';
    if (!previous || this.editMerchant() === merchant(previous)) this.editMerchant.set(merchant(receipt));
    if (!previous || this.editAmount() === amount(previous)) this.editAmount.set(amount(receipt));
    if (!previous || this.editDate() === date(previous)) this.editDate.set(date(receipt));
    if (!previous || this.editCategory() === (previous.category?.id || 'other')) this.editCategory.set(receipt.category?.id || 'other');
    if (!previous || this.editNotes() === (previous.notes || '')) this.editNotes.set(receipt.notes || '');
  }

  async saveChanges(): Promise<void> {
    if (!this.receipt()) return;

    this.isSaving.set(true);
    this.error.set(null);

    try {
      const category = this.categories.find(c => c.id === this.editCategory());

      // Build update object, avoiding undefined values that Firestore rejects
      const updateData: Partial<Receipt> = {
        merchant: {
          canonicalName: this.editMerchant() || '',
          rawName: this.receipt()!.merchant?.rawName || this.editMerchant() || '',
          matchConfidence: 1.0,
          matchedBy: 'manual'
        },
        notes: this.editNotes() || '', // Use empty string, not undefined
        status: 'final' as ReceiptStatus
      };

      // Only set optional fields if they have values
      if (this.editAmount() !== null && this.editAmount() !== undefined) {
        updateData.totalAmount = this.editAmount()!;
      }
      if (this.editDate()) {
        updateData.date = this.editDate();
      }
      if (category) {
        updateData.category = {
          id: category.id,
          name: category.name,
          confidence: 1.0,
          assignedBy: 'user'
        };
      }

      await this.receiptService.updateReceipt(this.receiptId, updateData);

      // The form already shows these values, so there is nothing to reload.
      const saved = { ...this.receipt()!, ...updateData };
      this.receipt.set(saved);
      this.initEditForm(saved);
      this.justSaved.set(true);
      clearTimeout(this.savedTimer);
      this.savedTimer = setTimeout(() => this.justSaved.set(false), 2500);
    } catch (e: any) {
      this.error.set(e.message || 'Failed to save changes');
    } finally {
      this.isSaving.set(false);
    }
  }

  async confirmReceipt(): Promise<void> {
    await this.saveChanges();
  }

  async deleteReceipt(): Promise<void> {
    if (!confirm('Are you sure you want to delete this receipt? This cannot be undone.')) {
      return;
    }

    try {
      await this.receiptService.deleteReceipt(this.receiptId);
      await this.router.navigateByUrl('/app');
    } catch (e: any) {
      this.error.set(e.message || 'Failed to delete receipt');
    }
  }

  openImageModal(): void {
    if (this.showScan() || this.imageUrl() || this.htmlPreviewUrl()) {
      this.showImageModal.set(true);
    }
  }

  closeImageModal(): void {
    this.showImageModal.set(false);
  }

  /**
   * Download the receipt image/file
   */
  async downloadReceipt(scan = false): Promise<void> {
    const receipt = this.receipt();
    const url = scan ? this.scanUrl() : this.imageUrl();

    if (!receipt || !url) return;

    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error('Download unavailable');
      const blob = await response.blob();
      const name = receipt.file?.originalName || 'receipt';
      const fileName = scan ? name.replace(/\.[^.]+$/, '') + '-scan.jpg' : name;

      // Create download link
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      if (!scan) {
        trackReceiptDownload(receipt.userId, 'original');
        this.tour.downloaded('original');
      }
      document.body.removeChild(link);

      // Cleanup
      URL.revokeObjectURL(link.href);
    } catch (error) {
      console.error('Failed to download receipt:', error);
      // Fallback: open in new tab
      window.open(url, '_blank');
    }
  }

  /** A person asked again, so a remembered failure gets one fresh attempt. */
  tryAgain(): void {
    const receipt = this.receipt();
    for (const path of [receipt?.file?.storagePath, receipt && receiptScanPath(receipt)]) {
      if (path) this.receiptService.retryFile(path);
    }
    void this.loadReceipt();
  }

  toggleTheme(): void {
    this.theme.toggleTheme();
  }

  // Status badge styling
  getStatusBadgeClass(status: ReceiptStatus): string {
    switch (status) {
      case 'uploaded':
        return 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400';
      case 'processing':
        return 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400';
      case 'extracted':
        return 'bg-teal-100 text-teal-700 dark:bg-teal-900/30 dark:text-teal-400';
      case 'needs_review':
        return 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400';
      case 'final':
        return 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400';
      default:
        return 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-400';
    }
  }

  getStatusLabel(status: ReceiptStatus): string {
    switch (status) {
      case 'uploaded': return 'Uploaded';
      case 'processing': return 'Processing';
      case 'extracted': return 'Extracted';
      case 'needs_review': return 'Needs Review';
      case 'final': return 'Confirmed';
      default: return status;
    }
  }

  formatCurrency(amount?: number | null): string {
    if (amount === undefined || amount === null) return '-';
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD'
    }).format(amount);
  }

  formatConfidence(confidence?: number): string {
    if (confidence === undefined) return '-';
    return `${Math.round(confidence * 100)}%`;
  }

  isPdf(): boolean {
    const receipt = this.receipt();
    if (!receipt) return false;
    return receipt.file?.mimeType === 'application/pdf' ||
      receipt.file?.originalName?.toLowerCase().endsWith('.pdf');
  }

  isHeic(): boolean {
    const receipt = this.receipt();
    if (!receipt) return false;
    const mimeType = receipt.file?.mimeType;
    const fileName = receipt.file?.originalName?.toLowerCase() || '';
    return mimeType === 'image/heic' || mimeType === 'image/heif' ||
      fileName.endsWith('.heic') || fileName.endsWith('.heif');
  }

  isDoc(): boolean {
    const receipt = this.receipt();
    if (!receipt) return false;
    const mimeType = receipt.file?.mimeType;
    const fileName = receipt.file?.originalName?.toLowerCase() || '';
    return mimeType === 'application/msword' ||
      mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
      fileName.endsWith('.doc') || fileName.endsWith('.docx');
  }

  // Convert HEIC to JPEG for preview using heic2any
  private async convertHeicForPreview(url: string): Promise<void> {
    try {
      // Use XMLHttpRequest with CORS mode to fetch the file
      // This works better with Firebase Storage signed URLs than fetch()
      const heicBlob = await this.fetchBlobWithXHR(url);

      // Check if the blob is actually a HEIC file
      // Sometimes the backend might have already converted it
      if (heicBlob.type === 'image/jpeg' || heicBlob.type === 'image/jpg') {
        const jpegUrl = URL.createObjectURL(heicBlob);
        this.heicPreviewUrl.set(jpegUrl);
        return;
      }

      const readable = await readablePhoto(new File([heicBlob], 'receipt.heic', { type: 'image/heic' }), () => false);
      if (readable) this.heicPreviewUrl.set(URL.createObjectURL(readable));
    } catch (error) {
      console.error('Failed to convert HEIC for preview:', error);
      // If conversion fails, just use the original URL as a fallback
      // The browser may still be able to display it
      this.heicPreviewUrl.set(url);
    }
  }

  // Fetch blob using XMLHttpRequest to avoid CORS issues with Firebase Storage
  private fetchBlobWithXHR(url: string): Promise<Blob> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', url, true);
      xhr.responseType = 'blob';

      xhr.onload = () => {
        if (xhr.status === 200) {
          resolve(xhr.response);
        } else {
          reject(new Error(`Failed to fetch: ${xhr.status} ${xhr.statusText}`));
        }
      };

      xhr.onerror = () => reject(new Error('Network error'));
      xhr.send();
    });
  }
}

