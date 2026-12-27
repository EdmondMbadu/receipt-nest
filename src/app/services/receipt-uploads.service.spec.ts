import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Receipt } from '../models/receipt.model';
import { AppConfigService } from './app-config.service';
import { AuthService } from './auth.service';
import { ReceiptUploadsService } from './receipt-uploads.service';
import { ReceiptService } from './receipt.service';

describe('Background uploads', () => {
  const user = signal<{ id: string } | null>({ id: 'owner' });
  const receipts = signal<Receipt[]>([]);
  let uploadReceipt: jasmine.Spy;
  let uploads: ReceiptUploadsService;
  const photo = (name = 'photo.jpg') => new File(['photo'], name, { type: 'image/jpeg' });
  const settle = async () => { await new Promise(resolve => setTimeout(resolve)); TestBed.tick(); };

  beforeEach(() => {
    user.set({ id: 'owner' });
    receipts.set([]);
    uploadReceipt = jasmine.createSpy();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthService, useValue: { user } },
        { provide: AppConfigService, useValue: { freePlanReceiptLimit: () => 5 } },
        { provide: ReceiptService, useValue: { receipts, uploadReceipt, getEffectiveAmount: (r: Receipt) => r.totalAmount ?? null } }
      ]
    });
    uploads = TestBed.inject(ReceiptUploadsService);
  });

  it('follows a photo from sending, through reading, to ready', async () => {
    let report: (progress: { progress: number }) => void = () => {};
    let finish: (receipt: Receipt) => void = () => {};
    uploadReceipt.and.callFake((_: File, progress: typeof report) => {
      report = progress;
      return new Promise<Receipt>(resolve => finish = resolve);
    });
    uploads.start(photo(), true);
    await settle();
    report({ progress: 40 });
    expect(uploads.activity()).toEqual(jasmine.objectContaining({ kind: 'sending', progress: 40 }));
    const saved = { id: 'r1', status: 'uploaded' } as Receipt;
    finish(saved);
    await settle();
    expect(uploads.activity()).toEqual(jasmine.objectContaining({ kind: 'reading', receiptId: 'r1' }));
    receipts.set([{ ...saved, status: 'final', totalAmount: 93.69, merchant: { canonicalName: 'Cedar Market' } } as Receipt]);
    expect(uploads.activity()).toEqual(jasmine.objectContaining({ kind: 'ready', detail: 'Cedar Market · $93.69' }));
  });

  it('sends one photo at a time', async () => {
    let active = 0, most = 0;
    uploadReceipt.and.callFake(async (file: File) => {
      most = Math.max(most, ++active);
      await new Promise(resolve => setTimeout(resolve, 2));
      active--;
      return { id: file.name, status: 'uploaded' } as Receipt;
    });
    ['a', 'b', 'c'].forEach(name => uploads.start(photo(name), true));
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(most).toBe(1);
    expect(uploadReceipt).toHaveBeenCalledTimes(3);
  });

  it('keeps the photo after a lost connection and sends the same one again', async () => {
    const file = photo();
    uploadReceipt.and.returnValues(Promise.reject(new Error('offline')), Promise.resolve({ id: 'r', status: 'uploaded' }));
    uploads.start(file, false);
    await settle();
    expect(uploads.activity()?.kind).toBe('failed');
    uploads.retry();
    await settle();
    expect(uploads.activity()?.kind).toBe('reading');
    expect(uploadReceipt.calls.mostRecent().args[0]).toBe(file);
    expect(uploadReceipt.calls.mostRecent().args[2]).toBeFalse();
  });

  it('explains a full free plan instead of offering a retry that cannot work', async () => {
    uploadReceipt.and.rejectWith(new Error('FREE_PLAN_LIMIT_REACHED'));
    uploads.start(photo(), true);
    await settle();
    expect(uploads.activity()).toEqual(jasmine.objectContaining({ kind: 'limit' }));
    expect(uploads.activity()?.detail).toContain('5 receipts');
  });

  it('shows nothing from the previous person after an account change', async () => {
    uploadReceipt.and.rejectWith(new Error('offline'));
    TestBed.tick();
    uploads.start(photo(), true);
    await settle();
    expect(uploads.activity()?.kind).toBe('failed');
    user.set({ id: 'someone-else' });
    TestBed.tick();
    expect(uploads.activity()).toBeNull();
  });
});
