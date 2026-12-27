import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AppConfigService } from '../../services/app-config.service';
import { ReceiptService } from '../../services/receipt.service';
import { ReceiptUploadsService } from '../../services/receipt-uploads.service';
import { UploadComponent } from './upload.component';
import { detectCameraFrame, scanPreview } from './receipt-scan-preview';

function page() {
  const canvas = document.createElement('canvas');
  canvas.width = 800;
  canvas.height = 1080;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#413020';
  ctx.fillRect(0, 0, 800, 1080);
  ctx.fillStyle = '#f4f4f0';
  ctx.fillRect(225, 80, 350, 920);
  ctx.fillStyle = '#333';
  for (let y = 125; y < 980; y += 43) {
    for (let x = 250; x < 544; x += 13) ctx.fillRect(x, y, 4, 17);
  }
  return canvas;
}

describe('Receipt photo uploads', () => {
  async function setup() {
    const uploadReceipt = jasmine.createSpy().and.resolveTo({ id: 'receipt' });
    await TestBed.configureTestingModule({
      imports: [UploadComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AppConfigService, useValue: {} },
        { provide: ReceiptService, useValue: { validateFile: () => ({ valid: true }), uploadReceipt } }
      ]
    }).compileComponents();
    const fixture = TestBed.createComponent(UploadComponent);
    const component = fixture.componentInstance;
    fixture.detectChanges();
    return { component, uploadReceipt };
  }

  it('detects the paper at camera resolution and sends the full photo, never the preview', async () => {
    const { component, uploadReceipt } = await setup();
    const canvas = page();
    const frame = document.createElement('canvas');
    frame.width = 311;
    frame.height = 420;
    const ctx = frame.getContext('2d')!;
    ctx.drawImage(canvas, 0, 0, frame.width, frame.height);
    expect(detectCameraFrame(ctx.getImageData(0, 0, frame.width, frame.height))?.length).toBe(4);
    const blob = await new Promise<Blob>(resolve => canvas.toBlob(value => resolve(value!), 'image/jpeg'));
    const file = new File([blob], 'camera.jpg', { type: 'image/jpeg' });
    await component['handleFile'](file);
    expect(component.isScannedFile()).toBeTrue();
    const preview = new Image();
    preview.src = component.previewUrl()!;
    await preview.decode();
    // Print is enlarged for reading, and the page keeps the shape of the paper.
    expect(preview.width).toBeGreaterThan(800);
    expect(preview.height / preview.width).toBeCloseTo((860 + 32) / (290 + 32), 0);
    const scan = component.previewUrl();
    component.showOriginal.set(true);
    expect(component.previewUrl()).not.toBe(scan);
    component.showOriginal.set(false);
    expect(component.previewUrl()).toBe(scan);
    await component.upload();
    expect(uploadReceipt.calls.first().args[0]).toBe(file);
    expect(uploadReceipt.calls.first().args[2]).toBeTrue();
  });

  it('carries the opt-out through to the worker and leaves PDFs alone', async () => {
    const { component, uploadReceipt } = await setup();
    component.scanMode.set(false);
    const file = new File(['original'], 'photo.jpg', { type: 'image/jpeg' });
    await component['handleFile'](file);
    expect(component.isScannedFile()).toBeFalse();
    await component.upload();
    expect(uploadReceipt.calls.first().args[2]).toBeFalse();
    component.scanMode.set(true);
    const pdf = new File(['pdf'], 'receipt.pdf', { type: 'application/pdf' });
    await component['handleFile'](pdf);
    expect(component.selectedFile()).toBe(pdf);
    expect(component.previewUrl()).toBeNull();
  });

  it('shows the photo and permits immediate upload, then ignores a late scan', async () => {
    const { component, uploadReceipt } = await setup();
    const blob = await new Promise<Blob>(resolve => page().toBlob(value => resolve(value!), 'image/jpeg'));
    const file = new File([blob], 'camera.jpg', { type: 'image/jpeg' });
    const scanning = component['handleFile'](file);
    expect(component.selectedFile()).toBe(file);
    expect(component.previewUrl()).toMatch(/^blob:/);
    expect(component.isProcessingScan()).toBeTrue();
    const upload = component.upload();
    component.onClose();
    expect(component.minimized()).toBeTrue();
    expect(component.selectedFile()).toBe(file);
    await component.upload();
    await Promise.all([scanning, upload]);
    expect(uploadReceipt).toHaveBeenCalledTimes(1);
    expect(uploadReceipt.calls.first().args[0]).toBe(file);
    expect(component.previewUrl()).toBeNull();
    expect(component.isProcessingScan()).toBeFalse();
    expect(component.minimized()).toBeFalse();
  });

  it('restores a minimized upload with the original still selected if it fails', async () => {
    const { component, uploadReceipt } = await setup();
    uploadReceipt.and.rejectWith(new Error('Connection lost'));
    const file = new File(['pdf'], 'receipt.pdf', { type: 'application/pdf' });
    await component['handleFile'](file);
    const transfer = component.upload();
    component.onClose();
    await transfer;
    expect(component.minimized()).toBeFalse();
    expect(component.errorMessage()).toBe('Connection lost');
    expect(component.selectedFile()).toBe(file);
  });

  it('hands the photo to the background when the page that opened it wants to move on', async () => {
    const { component, uploadReceipt } = await setup();
    component.inBackground = true;
    const file = new File(['pdf'], 'receipt.pdf', { type: 'application/pdf' });
    await component['handleFile'](file);
    const uploads = TestBed.inject(ReceiptUploadsService);
    const start = spyOn(uploads, 'start');
    await component.upload();
    expect(start).toHaveBeenCalledOnceWith(file, true);
    expect(uploadReceipt).not.toHaveBeenCalled();
  });

  it('declines an empty frame without claiming it was scanned', async () => {
    const canvas = document.createElement('canvas');
    const blob = await new Promise<Blob>(resolve => canvas.toBlob(value => resolve(value!)));
    expect(await scanPreview(new File([blob], 'empty.png', { type: 'image/png' }))).toBeNull();
  });
});
