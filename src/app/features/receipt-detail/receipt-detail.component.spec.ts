import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { Timestamp } from 'firebase/firestore';
import { of } from 'rxjs';
import { ReceiptDetailComponent } from './receipt-detail.component';
import { OnboardingComponent } from '../../components/onboarding/onboarding.component';
import { Receipt } from '../../models/receipt.model';
import { ReceiptService } from '../../services/receipt.service';
import { ReceiptTourService } from '../../services/receipt-tour.service';
import { ThemeService } from '../../services/theme.service';
import { PdfThumbnailService } from '../../services/pdf-thumbnail.service';

describe('Recovered receipt details', () => {
  const scan = { storagePath: 'users/owner/receipts/scan_abcd.jpg', width: 500, height: 1000, version: 1, sizeBytes: 100 };
  const scanUrl = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';

  async function setup(failSource = false, forwardedEmail = false, photo?: 'pending' | 'scanned' | 'missing') {
    const at = Timestamp.fromMillis(1000);
    const receipt: Receipt = { id:'page-03', userId:'owner', status:'final', totalAmount:46.91, currency:'AUD', date:'2026-06-29', createdAt:at, updatedAt:at,
      file:{ storagePath:'users/owner/receipts/page-03.pdf', originalName:'Woolworths.pdf', mimeType:'application/pdf', sizeBytes:5000, uploadedAt:at },
      merchant:{ canonicalName:'Woolworths', rawName:'Woolworths', matchedBy:'manual', matchConfidence:1 },
      category:{ id:'groceries', name:'Groceries', assignedBy:'user', confidence:1 },
      sourceBundle:{ recoveryId:'recovery', sourceReceiptId:'source', storagePath:'users/owner/receipts/original.pdf', originalName:'Original.pdf', page:3, pageCount:17, sha256:'source-hash', receiptSha256:'page-hash' },
    };
    if (forwardedEmail) {
      receipt.sourceBundle = undefined;
      receipt.file = { ...receipt.file, storagePath: 'users/owner/receipts/preview.png', mimeType: 'image/png' };
      receipt.email = { pipelineVersion: 2, ingestMode: 'text_fallback', renderStatus: 'queued', htmlStoragePath: 'users/owner/receipts/email.html', sourceStoragePath: 'users/owner/receipts/source.json' };
    }
    if (photo) {
      receipt.sourceBundle = undefined;
      receipt.file = { ...receipt.file, mimeType: 'image/jpeg', originalName: 'photo.jpg', storagePath: 'users/owner/receipts/photo.jpg' };
      if (photo === 'pending') receipt.status = 'processing';
      else receipt.scan = scan;
    }
    let listener: ((receipt: Receipt | null) => void) | undefined;
    const unsubscribe = jasmine.createSpy('unsubscribe');
    const watchReceipt = jasmine.createSpy('watchReceipt').and.callFake((_id: string, next: (receipt: Receipt | null) => void) => { listener = next; return unsubscribe; });
    const retryEmailPdf = jasmine.createSpy('retryEmailPdf').and.resolveTo();
    const getReceiptFileUrl = jasmine.createSpy('getReceiptFileUrl').and.callFake(async (path: string) => {
      if (path === scan.storagePath) {
        if (photo === 'missing') throw new Error('Unavailable');
        return scanUrl;
      }
      if (path === receipt.sourceBundle?.storagePath) {
        if (failSource) throw new Error('Unavailable');
        return 'about:blank#original-bundle';
      }
      return 'about:blank#single-receipt';
    });
    await TestBed.configureTestingModule({ imports:[ReceiptDetailComponent], providers:[provideZonelessChangeDetection(), provideRouter([]),
      {provide:ActivatedRoute,useValue:{params:of({id:receipt.id})}},
      {provide:ReceiptService,useValue:{getReceipt:jasmine.createSpy().and.resolveTo(receipt),getReceiptFileUrl,watchReceipt,retryEmailPdf}},
      {provide:ThemeService,useValue:{isDarkMode:signal(false)}},
      {provide:PdfThumbnailService,useValue:{generateThumbnail:jasmine.createSpy().and.resolveTo('data:image/png;base64,receipt-preview')}},
      {provide:ReceiptTourService,useValue:{active:signal(false),preview:signal(false),receiptLoaded:jasmine.createSpy()}},
    ] }).overrideComponent(ReceiptDetailComponent, { remove:{imports:[OnboardingComponent]}, add:{schemas:[CUSTOM_ELEMENTS_SCHEMA]} }).compileComponents();
    const fixture = TestBed.createComponent(ReceiptDetailComponent);
    const load = spyOn(fixture.componentInstance, 'loadReceipt').and.callThrough();
    fixture.detectChanges(); await load.calls.mostRecent().returnValue;
    await fixture.whenStable(); fixture.detectChanges();
    return { fixture, component:fixture.componentInstance, getReceiptFileUrl, receipt, emit: (value: Receipt) => listener?.(value), unsubscribe, retryEmailPdf };
  }
  it('shows the scan at reading width, expands it, and keeps both downloads available', async () => {
    const { fixture, component } = await setup(false, false, 'scanned');
    expect(component.showScan()).toBeTrue();
    const view = fixture.nativeElement;
    expect(view.querySelector('img[alt="Receipt scan"]').getAttribute('src')).toBe(scanUrl);
    expect(view.textContent).toContain('Download original');
    expect(view.textContent).toContain('Download scan');
    view.querySelector('button[aria-label="Enlarge receipt scan"]').click();
    fixture.detectChanges();
    expect(view.querySelectorAll('img[alt="Receipt scan"]').length).toBe(2);
    component.closeImageModal();
    view.querySelector('[aria-label="Receipt view"] button:last-child').click();
    fixture.detectChanges();
    expect(component.showScan()).toBeFalse();
    expect(view.querySelector('img[alt="Receipt"]').getAttribute('src')).toBe('about:blank#single-receipt');
    expect(view.querySelector('img[alt="Receipt scan"]')).toBeNull();
  });
  it('falls back to the original if the scan is unavailable', async () => {
    const { component, fixture } = await setup(false, false, 'missing');
    expect(component.showScan()).toBeFalse();
    expect(component.error()).toBeNull();
    expect(fixture.nativeElement.querySelector('img[alt="Receipt"]')).not.toBeNull();
  });
  it('receives a newly prepared scan without overwriting edits', async () => {
    const { component, fixture, receipt, emit, unsubscribe } = await setup(false, false, 'pending');
    component.editNotes.set('Keep this correction');
    emit({ ...receipt, status: 'final', scan, totalAmount: 123 });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(component.showScan()).toBeTrue();
    expect(component.editNotes()).toBe('Keep this correction');
    expect(component.editAmount()).toBe(123);
    expect(unsubscribe).toHaveBeenCalled();
  });
  it('opens the individual PDF by default and offers the full original as a separate link', async () => {
    const { fixture, component } = await setup();
    expect(component.imageUrl()).toBe('about:blank#single-receipt');
    expect(fixture.nativeElement.querySelector('app-receipt-page-preview img')?.getAttribute('src')).toBe('data:image/png;base64,receipt-preview');
    expect(fixture.nativeElement.querySelector('iframe')).toBeNull();
    expect(fixture.nativeElement.textContent).toContain('page 3 of 17');
    const link = [...fixture.nativeElement.querySelectorAll('a') as NodeListOf<HTMLAnchorElement>].find(a=>a.textContent?.includes('Open original 17-page PDF'));
    expect(link?.getAttribute('href')).toBe('about:blank#original-bundle');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
  });
  it('keeps the individual receipt available if loading the bundle link fails', async () => {
    const { fixture, component } = await setup(true);
    expect(component.isLoading()).toBeFalse(); expect(component.error()).toBeNull();
    expect(component.imageUrl()).toBe('about:blank#single-receipt');
    expect(fixture.nativeElement.textContent).toContain('Reload original upload link');
  });
  it('shows the full saved email while its PDF is being prepared, without offering the temporary summary download', async () => {
    const {fixture,component} = await setup(false,true);
    expect(component.emailPdfPreparing()).toBeTrue();
    expect(fixture.nativeElement.textContent).toContain('Preparing full email PDF');
    expect(fixture.nativeElement.querySelector('iframe[title="HTML Email Preview"]')?.getAttribute('sandbox')).toBe('');
    expect(fixture.nativeElement.querySelector('[data-onboarding="original-download"]')).toBeNull();
    expect(fixture.nativeElement.textContent).toContain('Download email source');
  });
  it('switches to the finished email PDF live and keeps unsaved corrections', async () => {
    const {fixture,component,receipt,emit,unsubscribe} = await setup(false,true);
    component.editAmount.set(123); component.editNotes.set('My unsaved correction');
    emit({...receipt,file:{...receipt.file,storagePath:'users/owner/receipts/full.pdf',mimeType:'application/pdf'},email:{...receipt.email,renderStatus:'ready'}});
    await fixture.whenStable(); fixture.detectChanges();
    expect(component.hasHtmlPreview()).toBeFalse(); expect(component.emailPdfPreparing()).toBeFalse();
    expect(fixture.nativeElement.querySelector('iframe[title="PDF Preview"]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('iframe[title="HTML Email Preview"]')).toBeNull();
    expect(component.editAmount()).toBe(123); expect(component.editNotes()).toBe('My unsaved correction');
    expect(unsubscribe).toHaveBeenCalled();
  });
  it('offers a retry after PDF failure and keeps the saved email visible', async () => {
    const {fixture,component,receipt,emit,retryEmailPdf} = await setup(false,true);
    emit({...receipt,email:{...receipt.email,renderStatus:'failed'}});
    await fixture.whenStable(); fixture.detectChanges();
    expect(component.hasHtmlPreview()).toBeTrue();
    expect(fixture.nativeElement.textContent).toContain('Retry email PDF');
    await component.retryEmailPdf(); expect(retryEmailPdf).toHaveBeenCalledWith(receipt.id);
  });

});
