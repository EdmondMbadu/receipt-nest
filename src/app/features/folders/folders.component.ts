import { Component, OnDestroy, OnInit, computed, effect, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';

import { Category, DEFAULT_CATEGORIES, getCategoryById } from '../../models/category.model';
import { Folder } from '../../models/folder.model';
import { Receipt, receiptPreviewPath } from '../../models/receipt.model';
import { FolderService } from '../../services/folder.service';
import { PdfThumbnailService } from '../../services/pdf-thumbnail.service';
import { ReceiptService } from '../../services/receipt.service';

type CatTimeRange = 'month' | 'year' | 'allTime';

interface PeriodOption {
  key: string;
  label: string;
}

interface MonthGroup {
  key: string;
  year: number;
  month: number;
  label: string;
  receipts: Receipt[];
}

interface FolderListItem {
  folder: Folder;
  receiptCount: number;
  totalAmount: number;
}

@Component({
  selector: 'app-folders',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  templateUrl: './folders.component.html',
  styleUrl: './folders.component.css'
})
export class FoldersComponent implements OnInit, OnDestroy {
  private readonly receiptService = inject(ReceiptService);
  private readonly folderService = inject(FolderService);
  private readonly pdfThumbnailService = inject(PdfThumbnailService);

  readonly folders = this.folderService.folders;
  readonly foldersLoading = this.folderService.isLoading;
  readonly foldersError = this.folderService.error;

  readonly receipts = this.receiptService.receipts;
  readonly receiptsLoading = this.receiptService.isLoading;

  readonly createModalOpen = signal(false);
  readonly mergeModalOpen = signal(false);
  readonly folderName = signal('');
  readonly folderSearchQuery = signal('');
  readonly selectedReceiptIds = signal<Set<string>>(new Set());
  readonly mergeSourceFolderId = signal<string | null>(null);
  readonly mergeTargetFolderId = signal<string | null>(null);

  readonly activeTab = signal<'categories' | 'folders'>('categories');

  readonly catTimeRange = signal<CatTimeRange>('month');
  readonly catSelectedPeriod = signal<string | null>(null);
  readonly catPickerOpen = signal(false);

  readonly mutationLoading = signal(false);
  readonly mutationError = signal<string | null>(null);

  readonly imageUrls = signal<Record<string, string>>({});
  readonly loadingImages = signal<Set<string>>(new Set());

  readonly receiptMap = computed(() => {
    const map = new Map<string, Receipt>();
    for (const receipt of this.receipts()) {
      map.set(receipt.id, receipt);
    }
    return map;
  });

  readonly mergedSourceFolderIds = computed(() => {
    const hiddenIds = new Set<string>();
    for (const folder of this.folders()) {
      for (const entry of folder.mergedSources || []) {
        if (entry.sourceFolderId) {
          hiddenIds.add(entry.sourceFolderId);
        }
      }
    }
    return hiddenIds;
  });

  readonly mergedSourceAutoKeys = computed(() => {
    const hiddenAutoKeys = new Set<string>();
    for (const folder of this.folders()) {
      for (const entry of folder.mergedSources || []) {
        if (entry.sourceAutoType && entry.sourceAutoKey) {
          hiddenAutoKeys.add(`${entry.sourceAutoType}:${entry.sourceAutoKey}`);
        }
      }
    }
    return hiddenAutoKeys;
  });

  readonly folderItems = computed<FolderListItem[]>(() => {
    const map = this.receiptMap();
    const hiddenIds = this.mergedSourceFolderIds();
    const hiddenAutoKeys = this.mergedSourceAutoKeys();

    return this.folders()
      .filter((folder) => {
        if (hiddenIds.has(folder.id)) {
          return false;
        }

        if (folder.isAuto && folder.autoType && folder.autoKey) {
          return !hiddenAutoKeys.has(`${folder.autoType}:${folder.autoKey}`);
        }

        return true;
      })
      .map((folder) => {
      const receipts = folder.receiptIds
        .map((receiptId) => map.get(receiptId))
        .filter((receipt): receipt is Receipt => !!receipt);

      return {
        folder,
        receiptCount: folder.receiptIds.length,
        totalAmount: receipts.reduce((sum, receipt) => sum + (receipt.totalAmount || 0), 0)
      };
    });
  });

  readonly allReceiptsByMonth = computed(() => this.groupReceiptsByMonth(this.receipts()));

  readonly hasFolders = computed(() => this.folders().length > 0);
  readonly normalizedFolderSearchQuery = computed(() => this.folderSearchQuery().trim().toLowerCase());
  readonly filteredFolderItems = computed(() => {
    const query = this.normalizedFolderSearchQuery();
    if (!query) {
      return this.folderItems();
    }

    return this.folderItems().filter((item) => {
      const folderName = item.folder.name.toLowerCase();
      const typeLabel = item.folder.autoType?.toLowerCase() || '';
      return folderName.includes(query) || typeLabel.includes(query);
    });
  });
  readonly hasFilteredFolders = computed(() => this.filteredFolderItems().length > 0);

  readonly catPeriods = computed<PeriodOption[]>(() => {
    const range = this.catTimeRange();
    if (range === 'allTime') return [];

    const seen = new Map<string, PeriodOption>();
    for (const r of this.receipts()) {
      const d = this.extractReceiptDate(r);
      if (!d) continue;
      const key = range === 'month'
        ? `${d.getFullYear()}-${String(d.getMonth()).padStart(2, '0')}`
        : `${d.getFullYear()}`;
      if (!seen.has(key)) {
        const label = range === 'month'
          ? d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' })
          : `${d.getFullYear()}`;
        seen.set(key, { key, label });
      }
    }
    return Array.from(seen.values()).sort((a, b) => b.key.localeCompare(a.key));
  });

  readonly catActivePeriod = computed<string | null>(() => {
    const range = this.catTimeRange();
    if (range === 'allTime') return null;
    const periods = this.catPeriods();
    const selected = this.catSelectedPeriod();
    if (selected && periods.some(p => p.key === selected)) return selected;
    return periods.length > 0 ? periods[0].key : null;
  });

  readonly catActivePeriodLabel = computed(() => {
    const key = this.catActivePeriod();
    if (!key) return '';
    const periods = this.catPeriods();
    return periods.find(p => p.key === key)?.label ?? '';
  });

  readonly catActivePeriodIndex = computed(() => {
    const key = this.catActivePeriod();
    return this.catPeriods().findIndex(p => p.key === key);
  });

  readonly catHasPrevPeriod = computed(() => {
    const idx = this.catActivePeriodIndex();
    return idx < this.catPeriods().length - 1;
  });

  readonly catHasNextPeriod = computed(() => {
    return this.catActivePeriodIndex() > 0;
  });

  readonly filteredCatReceipts = computed(() => {
    const range = this.catTimeRange();
    const receipts = this.receipts();
    if (range === 'allTime') return receipts;

    const period = this.catActivePeriod();
    if (!period) return [];

    return receipts.filter(r => {
      const d = this.extractReceiptDate(r);
      if (!d) return false;
      const key = range === 'month'
        ? `${d.getFullYear()}-${String(d.getMonth()).padStart(2, '0')}`
        : `${d.getFullYear()}`;
      return key === period;
    });
  });

  readonly categoryItems = computed(() => {
    const receipts = this.filteredCatReceipts();
    const byCategory = new Map<string, Receipt[]>();

    for (const receipt of receipts) {
      const catId = receipt.category?.id || 'other';
      if (!byCategory.has(catId)) {
        byCategory.set(catId, []);
      }
      byCategory.get(catId)!.push(receipt);
    }

    return DEFAULT_CATEGORIES
      .map(cat => {
        const list = byCategory.get(cat.id) || [];
        const total = list.reduce((sum, r) => sum + (r.totalAmount || 0), 0);
        return { category: cat, receipts: list, total };
      })
      .filter(entry => entry.receipts.length > 0)
      .sort((a, b) => b.total - a.total);
  });

  readonly categoryGrandTotal = computed(() => {
    return this.categoryItems().reduce((sum, item) => sum + item.total, 0);
  });

  readonly categoryAllTimeTotal = computed(() => {
    return this.receipts().reduce((sum, r) => sum + (r.totalAmount || 0), 0);
  });

  getCategoryPercentage(total: number): number {
    const grand = this.categoryGrandTotal();
    return grand > 0 ? Math.round((total / grand) * 100) : 0;
  }

  setCatTimeRange(range: CatTimeRange): void {
    this.catTimeRange.set(range);
    this.catSelectedPeriod.set(null);
    this.catPickerOpen.set(false);
  }

  catPrevPeriod(): void {
    const periods = this.catPeriods();
    const idx = this.catActivePeriodIndex();
    if (idx < periods.length - 1) {
      this.catSelectedPeriod.set(periods[idx + 1].key);
    }
  }

  catNextPeriod(): void {
    const periods = this.catPeriods();
    const idx = this.catActivePeriodIndex();
    if (idx > 0) {
      this.catSelectedPeriod.set(periods[idx - 1].key);
    }
  }

  catSelectPeriod(key: string): void {
    this.catSelectedPeriod.set(key);
    this.catPickerOpen.set(false);
  }

  toggleCatPicker(): void {
    this.catPickerOpen.update(v => !v);
  }

  readonly selectedCount = computed(() => this.selectedReceiptIds().size);
  readonly mergeSourceFolder = computed(() => {
    const sourceId = this.mergeSourceFolderId();
    if (!sourceId) return null;
    return this.folders().find((folder) => folder.id === sourceId) ?? null;
  });
  readonly mergeTargetCandidates = computed(() => {
    const sourceId = this.mergeSourceFolderId();
    return this.folders().filter((folder) => folder.id !== sourceId);
  });
  readonly canMergeFolders = computed(() => {
    return !!this.mergeSourceFolderId() && !!this.mergeTargetFolderId() && !this.mutationLoading();
  });

  readonly canCreateFolder = computed(() => {
    return this.folderName().trim().length > 0 && this.selectedCount() > 0 && !this.mutationLoading();
  });

  private readonly imageEffect = effect(() => {
    const receipts = this.receipts();
    for (const receipt of receipts) {
      this.loadImageUrl(receipt);
    }
  });

  private readonly autoFolderSyncEffect = effect(() => {
    if (this.receiptsLoading() || this.foldersLoading()) {
      return;
    }

    const receipts = this.receipts();
    void this.folderService.syncAutoFolders(receipts).catch((error) => {
      console.error('Failed to sync automatic folders:', error);
    });
  });

  ngOnInit(): void {
    this.receiptService.subscribeToReceipts();
    this.folderService.subscribeToFolders();
  }

  ngOnDestroy(): void {
    this.folderService.unsubscribeFromFolders();
    this.receiptService.unsubscribeFromReceipts();
  }

  openCreateModal(): void {
    this.folderName.set('');
    this.selectedReceiptIds.set(new Set());
    this.mutationError.set(null);
    this.createModalOpen.set(true);
  }

  closeCreateModal(): void {
    this.createModalOpen.set(false);
    this.mutationLoading.set(false);
    this.mutationError.set(null);
    this.selectedReceiptIds.set(new Set());
  }

  openMergeModal(folderId: string, event?: Event): void {
    event?.preventDefault();
    event?.stopPropagation();
    this.mutationError.set(null);
    this.mergeSourceFolderId.set(folderId);

    const firstTarget = this.folders().find((folder) => folder.id !== folderId) || null;
    this.mergeTargetFolderId.set(firstTarget?.id || null);
    this.mergeModalOpen.set(true);
  }

  closeMergeModal(): void {
    this.mergeModalOpen.set(false);
    this.mergeSourceFolderId.set(null);
    this.mergeTargetFolderId.set(null);
    this.mutationLoading.set(false);
    this.mutationError.set(null);
  }

  toggleReceiptSelection(receiptId: string, disabled = false): void {
    if (disabled || this.mutationLoading()) {
      return;
    }

    this.selectedReceiptIds.update((current) => {
      const next = new Set(current);
      if (next.has(receiptId)) {
        next.delete(receiptId);
      } else {
        next.add(receiptId);
      }
      return next;
    });
  }

  isReceiptSelected(receiptId: string): boolean {
    return this.selectedReceiptIds().has(receiptId);
  }

  async createFolder(): Promise<void> {
    if (!this.canCreateFolder()) {
      return;
    }

    this.mutationLoading.set(true);
    this.mutationError.set(null);

    try {
      await this.folderService.createFolder(
        this.folderName().trim(),
        Array.from(this.selectedReceiptIds())
      );
      this.closeCreateModal();
    } catch (error: any) {
      this.mutationError.set(error?.message || 'Unable to create collection.');
      this.mutationLoading.set(false);
    }
  }

  async mergeFolders(): Promise<void> {
    if (!this.canMergeFolders()) {
      return;
    }

    const sourceId = this.mergeSourceFolderId();
    const targetId = this.mergeTargetFolderId();
    if (!sourceId || !targetId) {
      return;
    }

    this.mutationLoading.set(true);
    this.mutationError.set(null);

    try {
      await this.folderService.mergeFolders(sourceId, targetId);
      this.closeMergeModal();
    } catch (error: any) {
      this.mutationError.set(error?.message || 'Unable to merge collections.');
      this.mutationLoading.set(false);
    }
  }

  getImageUrl(receipt: Receipt): string | null {
    return this.imageUrls()[receiptPreviewPath(receipt)] ?? null;
  }

  isPdf(receipt: Receipt): boolean {
    return receipt.file?.mimeType === 'application/pdf' || receipt.file?.originalName?.toLowerCase().endsWith('.pdf');
  }

  formatCurrency(amount: number): string {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD'
    }).format(amount);
  }

  trackGroup(_: number, group: MonthGroup): string {
    return group.key;
  }

  trackReceipt(_: number, receipt: Receipt): string {
    return receipt.id;
  }

  trackFolder(_: number, item: FolderListItem): string {
    return item.folder.id;
  }

  clearFolderSearch(): void {
    this.folderSearchQuery.set('');
  }

  private groupReceiptsByMonth(receipts: Receipt[]): MonthGroup[] {
    const groups = new Map<string, MonthGroup>();

    for (const receipt of receipts) {
      const date = this.extractReceiptDate(receipt);
      if (!date) {
        continue;
      }

      const year = date.getFullYear();
      const month = date.getMonth();
      const key = `${year}-${month}`;

      if (!groups.has(key)) {
        groups.set(key, {
          key,
          year,
          month,
          label: new Date(year, month, 1).toLocaleDateString('en-US', {
            month: 'long',
            year: 'numeric'
          }),
          receipts: []
        });
      }

      groups.get(key)?.receipts.push(receipt);
    }

    return Array.from(groups.values())
      .sort((a, b) => {
        if (a.year !== b.year) {
          return b.year - a.year;
        }
        return b.month - a.month;
      })
      .map((group) => ({
        ...group,
        receipts: [...group.receipts].sort((a, b) => this.getReceiptDateValue(b) - this.getReceiptDateValue(a))
      }));
  }

  private async loadImageUrl(receipt: Receipt): Promise<void> {
    const storagePath = receiptPreviewPath(receipt);
    if (!storagePath) {
      return;
    }

    if (this.imageUrls()[storagePath] || this.loadingImages().has(storagePath)) {
      return;
    }

    this.loadingImages.update((current) => {
      const next = new Set(current);
      next.add(storagePath);
      return next;
    });

    try {
      const url = await this.receiptService.getReceiptPreviewUrl(receipt);

      if (this.isPdf(receipt)) {
        try {
          const thumbnail = await this.pdfThumbnailService.generateThumbnail(url, 0.7);
          this.imageUrls.update((current) => ({
            ...current,
            [storagePath]: thumbnail
          }));
        } catch {
          this.imageUrls.update((current) => ({
            ...current,
            [storagePath]: url
          }));
        }
      } else {
        this.imageUrls.update((current) => ({
          ...current,
          [storagePath]: url
        }));
      }
    } catch (error) {
      console.error('Failed to load folder preview image:', error);
    } finally {
      this.loadingImages.update((current) => {
        const next = new Set(current);
        next.delete(storagePath);
        return next;
      });
    }
  }

  private extractReceiptDate(receipt: Receipt): Date | null {
    if (receipt.date) {
      const parsed = this.parseLocalDate(receipt.date);
      if (parsed) return parsed;
    }

    if (receipt.createdAt) {
      const value = (receipt.createdAt as { toDate?: () => Date }).toDate
        ? (receipt.createdAt as { toDate: () => Date }).toDate()
        : new Date(receipt.createdAt as unknown as string | number | Date);

      if (!Number.isNaN(value.getTime())) {
        return value;
      }
    }

    return null;
  }

  private parseLocalDate(dateStr: string): Date | null {
    // YYYY-MM-DD must be parsed as local time, not UTC
    const iso = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) {
      return new Date(+iso[1], +iso[2] - 1, +iso[3]);
    }
    const d = new Date(dateStr);
    return isNaN(d.getTime()) ? null : d;
  }

  private getReceiptDateValue(receipt: Receipt): number {
    return this.extractReceiptDate(receipt)?.getTime() ?? 0;
  }
}
