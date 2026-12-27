import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import {
  Firestore,
  Timestamp,
  Unsubscribe,
  addDoc,
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  updateDoc,
  writeBatch
} from 'firebase/firestore';
import { getFirestore } from 'firebase/firestore';

import { app } from '../../../environments/environments';
import { AuthService } from './auth.service';
import { Folder, FolderMergeEntry } from '../models/folder.model';
import { Receipt } from '../models/receipt.model';

@Injectable({
  providedIn: 'root'
})
export class FolderService {
  private readonly db: Firestore = getFirestore(app);
  private readonly auth = inject(AuthService);

  readonly folders = signal<Folder[]>([]);
  readonly isLoading = signal(false);
  readonly error = signal<string | null>(null);
  /** True once the server's own list has arrived. Automatic collections wait for it. */
  readonly isLive = signal(false);

  readonly folderCount = computed(() => this.folders().length);

  private foldersUnsubscribe: Unsubscribe | null = null;
  private subscribedUserId: string | null = null;
  private ownerId: string | null = null;
  private failedSync = '';

  private readonly accountChanged = effect(() => {
    const userId = this.auth.user()?.id ?? null;
    untracked(() => {
      if (!this.ownerId || this.ownerId === userId) return;
      this.ownerId = null;
      this.unsubscribeFromFolders();
      this.folders.set([]);
    });
  });
  private autoSyncInFlight = false;
  private autoSyncQueued = false;
  private pendingAutoSyncReceipts: Receipt[] = [];

  private getFoldersPath(): string {
    const userId = this.auth.user()?.id;
    if (!userId) throw new Error('User not authenticated');
    return `users/${userId}/folders`;
  }

  subscribeToFolders(): void {
    const userId = this.auth.user()?.id;
    if (!userId) {
      this.folders.set([]);
      return;
    }

    // Moving between a collection and the list keeps the same subscription.
    if (this.foldersUnsubscribe && this.subscribedUserId === userId) return;
    this.unsubscribeFromFolders();
    this.subscribedUserId = this.ownerId = userId;

    this.isLoading.set(!this.folders().length);
    this.error.set(null);

    try {
      const foldersRef = collection(this.db, this.getFoldersPath());
      const foldersQuery = query(foldersRef, orderBy('createdAt', 'desc'));

      this.foldersUnsubscribe = onSnapshot(
        foldersQuery,
        (snapshot) => {
          const folders = snapshot.docs.map((folderDoc) => ({
            id: folderDoc.id,
            ...folderDoc.data()
          })) as Folder[];

          this.folders.set(folders);
          this.isLoading.set(false);
          if (!snapshot.metadata.fromCache) this.isLive.set(true);
        },
        (error) => {
          console.error('Error subscribing to folders:', error);
          this.unsubscribeFromFolders();
          this.error.set('Failed to load collections');
          this.isLoading.set(false);
        }
      );
    } catch (error) {
      console.error('Error setting up folder subscription:', error);
      this.error.set('Failed to load collections');
      this.isLoading.set(false);
    }
  }

  unsubscribeFromFolders(): void {
    if (this.foldersUnsubscribe) {
      this.foldersUnsubscribe();
      this.foldersUnsubscribe = null;
    }
    this.subscribedUserId = null;
    this.isLive.set(false);
  }

  async createFolder(name: string, receiptIds: string[]): Promise<void> {
    const userId = this.auth.user()?.id;
    if (!userId) throw new Error('User not authenticated');

    const cleanedName = name.trim();
    if (!cleanedName) {
      throw new Error('Collection name is required.');
    }

    const uniqueReceiptIds = Array.from(new Set(receiptIds));

    const foldersRef = collection(this.db, this.getFoldersPath());
    await addDoc(foldersRef, {
      userId,
      name: cleanedName,
      receiptIds: uniqueReceiptIds,
      isAuto: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });
  }

  async syncAutoFolders(receipts: Receipt[]): Promise<void> {
    // Comparing against a partial list would delete or duplicate collections.
    if (!this.isLive()) return;
    this.pendingAutoSyncReceipts = receipts;

    if (this.autoSyncInFlight) {
      this.autoSyncQueued = true;
      return;
    }

    this.autoSyncInFlight = true;
    try {
      await this.runAutoFolderSync(this.pendingAutoSyncReceipts);
    } finally {
      this.autoSyncInFlight = false;
      if (this.autoSyncQueued) {
        this.autoSyncQueued = false;
        void this.syncAutoFolders(this.pendingAutoSyncReceipts);
      }
    }
  }

  async addReceiptsToFolder(folder: Folder, receiptIds: string[]): Promise<void> {
    const uniqueIds = Array.from(new Set([...folder.receiptIds, ...receiptIds]));
    await this.updateFolderReceipts(folder.id, uniqueIds);
  }

  async removeReceiptsFromFolder(folder: Folder, receiptIds: string[]): Promise<void> {
    const removeSet = new Set(receiptIds);
    const nextIds = folder.receiptIds.filter((receiptId) => !removeSet.has(receiptId));
    await this.updateFolderReceipts(folder.id, nextIds);
  }

  async deleteFolder(folderId: string): Promise<void> {
    const folderRef = doc(this.db, this.getFoldersPath(), folderId);
    await deleteDoc(folderRef);
  }

  async renameFolder(folderId: string, name: string): Promise<void> {
    const cleanedName = name.trim();
    if (!cleanedName) {
      throw new Error('Collection name is required.');
    }

    const folderRef = doc(this.db, this.getFoldersPath(), folderId);
    await updateDoc(folderRef, {
      name: cleanedName,
      updatedAt: serverTimestamp()
    });
  }

  async mergeFolders(sourceFolderId: string, targetFolderId: string): Promise<void> {
    if (sourceFolderId === targetFolderId) {
      throw new Error('Choose two different collections to merge.');
    }

    const sourceFolder = this.folders().find((folder) => folder.id === sourceFolderId);
    const targetFolder = this.folders().find((folder) => folder.id === targetFolderId);

    if (!sourceFolder || !targetFolder) {
      throw new Error('One or both collections no longer exist.');
    }

    const targetReceiptSet = new Set(targetFolder.receiptIds || []);
    const sourceReceiptIds = Array.from(new Set(sourceFolder.receiptIds || []));
    const sourceOnlyReceiptIds = sourceReceiptIds.filter((receiptId) => !targetReceiptSet.has(receiptId));
    const mergedReceiptIds = Array.from(new Set([...(targetFolder.receiptIds || []), ...sourceReceiptIds]));
    const mergeEntry: FolderMergeEntry = {
      mergeId: `${sourceFolder.id}-${Date.now()}`,
      sourceFolderId: sourceFolder.id,
      sourceFolderName: sourceFolder.name,
      sourceFolderReceiptIds: sourceReceiptIds,
      sourceOnlyReceiptIds,
      mergedAt: Timestamp.now()
    };
    if (typeof sourceFolder.isAuto === 'boolean') {
      mergeEntry.sourceIsAuto = sourceFolder.isAuto;
    }
    if (sourceFolder.autoType) {
      mergeEntry.sourceAutoType = sourceFolder.autoType;
    }
    if (sourceFolder.autoKey) {
      mergeEntry.sourceAutoKey = sourceFolder.autoKey;
    }
    const mergedSources = [...(targetFolder.mergedSources || []), mergeEntry];
    const batch = writeBatch(this.db);

    const targetFolderRef = doc(this.db, this.getFoldersPath(), targetFolderId);
    batch.update(targetFolderRef, {
      receiptIds: mergedReceiptIds,
      mergedSources,
      updatedAt: serverTimestamp()
    });

    const sourceFolderRef = doc(this.db, this.getFoldersPath(), sourceFolderId);
    batch.delete(sourceFolderRef);

    await batch.commit();
  }

  async unmergeFolder(targetFolderId: string, mergeId: string): Promise<void> {
    const targetFolder = this.folders().find((folder) => folder.id === targetFolderId);
    if (!targetFolder) {
      throw new Error('Destination collection no longer exists.');
    }

    const mergedSources = targetFolder.mergedSources || [];
    const mergeEntry = mergedSources.find((entry) => entry.mergeId === mergeId);
    if (!mergeEntry) {
      throw new Error('Merge record not found.');
    }

    const sourceOnlySet = new Set(mergeEntry.sourceOnlyReceiptIds || []);
    const nextTargetReceiptIds = (targetFolder.receiptIds || []).filter((receiptId) => !sourceOnlySet.has(receiptId));
    const nextMergedSources = mergedSources.filter((entry) => entry.mergeId !== mergeId);

    const batch = writeBatch(this.db);
    const targetFolderRef = doc(this.db, this.getFoldersPath(), targetFolder.id);
    batch.update(targetFolderRef, {
      receiptIds: Array.from(new Set(nextTargetReceiptIds)),
      mergedSources: nextMergedSources,
      updatedAt: serverTimestamp()
    });

    const restoredFolderRef = doc(this.db, this.getFoldersPath(), mergeEntry.sourceFolderId);
    batch.set(restoredFolderRef, {
      userId: targetFolder.userId,
      name: mergeEntry.sourceFolderName,
      receiptIds: Array.from(new Set(mergeEntry.sourceFolderReceiptIds || [])),
      isAuto: !!mergeEntry.sourceIsAuto,
      autoType: mergeEntry.sourceAutoType || null,
      autoKey: mergeEntry.sourceAutoKey || null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });

    await batch.commit();
  }

  private async updateFolderReceipts(folderId: string, receiptIds: string[]): Promise<void> {
    const folderRef = doc(this.db, this.getFoldersPath(), folderId);
    await updateDoc(folderRef, {
      receiptIds: Array.from(new Set(receiptIds)),
      updatedAt: serverTimestamp()
    });
  }

  private async runAutoFolderSync(receipts: Receipt[]): Promise<void> {
    const userId = this.auth.user()?.id;
    if (!userId) {
      return;
    }

    const groups = this.buildAutoGroups(receipts);
    const desiredByCompositeKey = new Map(groups.map((group) => [this.getAutoCompositeKey(group.type, group.key), group]));

    const currentAutoFolders = this.folders().filter((folder) => folder.isAuto && folder.autoType && folder.autoKey);
    const currentByCompositeKey = new Map(
      currentAutoFolders.map((folder) => [this.getAutoCompositeKey(folder.autoType!, folder.autoKey!), folder])
    );

    const tasks: (() => Promise<void>)[] = [];
    const attempt = JSON.stringify([
      groups.map(group => [group.type, group.key, group.name, group.receiptIds]),
      currentAutoFolders.map(folder => [folder.id, folder.name, folder.receiptIds])
    ]);
    if (attempt === this.failedSync) return;

    for (const group of groups) {
      const compositeKey = this.getAutoCompositeKey(group.type, group.key);
      const existing = currentByCompositeKey.get(compositeKey);

      if (!existing) {
        const foldersRef = collection(this.db, this.getFoldersPath());
        tasks.push(() =>
          addDoc(foldersRef, {
            userId,
            name: group.name,
            receiptIds: group.receiptIds,
            isAuto: true,
            autoType: group.type,
            autoKey: group.key,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp()
          }).then(() => undefined)
        );
        continue;
      }

      const needsNameUpdate = existing.name !== group.name;
      const needsReceiptUpdate = !this.areIdsEqual(existing.receiptIds, group.receiptIds);
      if (!needsNameUpdate && !needsReceiptUpdate) {
        continue;
      }

      const folderRef = doc(this.db, this.getFoldersPath(), existing.id);
      tasks.push(() =>
        updateDoc(folderRef, {
          name: group.name,
          receiptIds: group.receiptIds,
          updatedAt: serverTimestamp()
        }).then(() => undefined)
      );
    }

    for (const folder of currentAutoFolders) {
      const compositeKey = this.getAutoCompositeKey(folder.autoType!, folder.autoKey!);
      if (desiredByCompositeKey.has(compositeKey)) {
        continue;
      }

      const folderRef = doc(this.db, this.getFoldersPath(), folder.id);
      tasks.push(() => deleteDoc(folderRef));
    }

    if (tasks.length > 0) {
      try {
        await Promise.all(tasks.map(task => task()));
        this.failedSync = '';
      } catch (error) {
        // A refused write puts the old list back, which asks for the same change
        // again. Remember it so one refusal cannot become an endless retry.
        this.failedSync = attempt;
        throw error;
      }
    }
  }

  private buildAutoGroups(receipts: Receipt[]): Array<{
    type: 'merchant';
    key: string;
    name: string;
    receiptIds: string[];
  }> {
    const buckets = new Map<
      string,
      {
        type: 'merchant';
        key: string;
        label: string;
        receiptIds: Set<string>;
      }
    >();

    for (const receipt of receipts) {
      this.addBucket(buckets, 'merchant', this.getMerchantLabel(receipt), receipt.id);
    }

    return Array.from(buckets.values())
      .filter((group) => group.receiptIds.size >= 2)
      .map((group) => ({
        type: group.type,
        key: group.key,
        name: group.label,
        receiptIds: Array.from(group.receiptIds).sort()
      }))
      .sort((a, b) => b.receiptIds.length - a.receiptIds.length || a.name.localeCompare(b.name));
  }

  private addBucket(
    buckets: Map<string, { type: 'merchant'; key: string; label: string; receiptIds: Set<string> }>,
    type: 'merchant',
    label: string | null,
    receiptId: string
  ): void {
    if (!label) {
      return;
    }

    const normalizedKey = this.normalizeGroupKey(label);
    if (!normalizedKey) {
      return;
    }

    const compositeKey = this.getAutoCompositeKey(type, normalizedKey);
    if (!buckets.has(compositeKey)) {
      buckets.set(compositeKey, {
        type,
        key: normalizedKey,
        label,
        receiptIds: new Set()
      });
    }

    buckets.get(compositeKey)?.receiptIds.add(receiptId);
  }

  private getMerchantLabel(receipt: Receipt): string | null {
    const label = receipt.merchant?.canonicalName || receipt.merchant?.rawName || receipt.extraction?.supplierName?.value;
    return this.cleanLabel(label);
  }

  private cleanLabel(value?: string): string | null {
    if (!value) {
      return null;
    }

    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }

    return trimmed.length > 60 ? trimmed.slice(0, 60).trim() : trimmed;
  }

  private normalizeGroupKey(value: string): string {
    return value
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private getAutoCompositeKey(type: 'merchant', key: string): string {
    return `${type}:${key}`;
  }

  private areIdsEqual(currentIds: string[], nextIds: string[]): boolean {
    if (currentIds.length !== nextIds.length) {
      return false;
    }

    const currentSorted = [...currentIds].sort();
    const nextSorted = [...nextIds].sort();
    return currentSorted.every((id, index) => id === nextSorted[index]);
  }
}
