import {
  Component,
  EventEmitter,
  Injector,
  Input,
  Output,
  inject,
  signal,
  computed,
  ViewChild,
  ElementRef,
  effect,
  OnDestroy
} from '@angular/core';
import { detectCameraFrame, scanPreview } from './receipt-scan-preview';
import { CommonModule } from '@angular/common';

import { AppConfigService } from '../../services/app-config.service';
import { ReceiptService, UploadProgress, MAX_FILE_SIZE } from '../../services/receipt.service';
import { UploadGuideStage } from '../../services/receipt-tour.service';
import { Receipt } from '../../models/receipt.model';
import { ReceiptUploadsService } from '../../services/receipt-uploads.service';
import { ViewportService } from '../../services/viewport.service';
import { fitPhoto, readablePhoto } from '../../utils/fit-photo';
import { receiptMimeType } from '../../utils/receipt-file-type';
import { SwipeDismissDirective } from '../../utils/swipe-dismiss.directive';

@Component({
  selector: 'app-upload',
  standalone: true,
  imports: [CommonModule, SwipeDismissDirective],
  templateUrl: './upload.component.html',
  styleUrl: './upload.component.css'
})
export class UploadComponent implements OnDestroy {
  private readonly appConfig = inject(AppConfigService);
  private readonly receiptService = inject(ReceiptService);
  private readonly injector = inject(Injector);
  readonly phone = inject(ViewportService).phone;
  /**
   * Phones and tablets use their own camera, like the native app: full
   * resolution, autofocus and flash, with no permission prompt and no live video
   * held in memory. Computers keep the webcam scanner.
   */
  readonly nativeCamera = typeof window !== 'undefined' &&
    !!window.matchMedia?.('(hover: none) and (pointer: coarse)').matches;

  /** Close straight away and let the bar above the tabs follow the upload. */
  @Input() inBackground = false;
  @Input() guiding = false;
  @Output() guideStageChange = new EventEmitter<UploadGuideStage>();
  @Output() uploadComplete = new EventEmitter<Receipt>();
  @Output() uploadError = new EventEmitter<string>();
  @Output() close = new EventEmitter<void>();

  @ViewChild('videoElement') videoElement?: ElementRef<HTMLVideoElement>;
  @ViewChild('fileInput') fileInput?: ElementRef<HTMLInputElement>;

  // State
  readonly isUploading = signal(false);
  readonly uploadProgress = signal<UploadProgress | null>(null);
  readonly selectedFile = signal<File | null>(null);
  private readonly originalUrl = signal<string | null>(null);
  private readonly scanUrl = signal<string | null>(null);
  readonly showOriginal = signal(false);
  readonly fitPage = signal(false);
  readonly previewUrl = computed(() =>
    this.showOriginal() ? this.originalUrl() : this.scanUrl() ?? this.originalUrl()
  );
  readonly errorMessage = signal<string | null>(null);
  readonly showCamera = signal(false);
  readonly scanMode = signal(true);
  readonly isProcessingScan = signal(false);
  readonly isPreparing = signal(false);
  readonly isScannedFile = computed(() => !!this.scanUrl());
  readonly autoCaptureStatus = signal<'searching' | 'detected' | 'capturing' | 'unavailable'>('searching');
  readonly autoCaptureProgress = signal(0);
  readonly minimized = signal(false);
  private previewJob?: AbortController;
  private selection = 0;
  private videoStream: MediaStream | null = null;
  private autoCaptureTimer: ReturnType<typeof setInterval> | null = null;
  private autoCaptureTriggered = false;
  private stableDetections = 0;
  private lastDetection: { centerX: number; centerY: number; area: number } | null = null;
  private noDetectionTicks = 0;
  private frameProbeCanvas: HTMLCanvasElement | null = null;
  private frameProbeCtx: CanvasRenderingContext2D | null = null;

  constructor() {
    effect(() => {
      this.guideStageChange.emit(this.showCamera() ? 'camera' : this.isUploading() ? 'uploading' : this.selectedFile() ? 'process' : 'choose');
    });
    // Watch for camera state changes and initialize camera
    effect(() => {
      if (this.showCamera()) {
        // Small delay to ensure video element is available
        setTimeout(() => this.initializeCamera(), 100);
      }
    });
  }

  ngOnDestroy(): void {
    this.releasePreview();
    this.stopCamera();
  }

  // Computed
  readonly progressPercent = computed(() => {
    const progress = this.uploadProgress();
    return progress ? Math.floor(progress.progress) : 0;
  });
  readonly autoCaptureMessage = computed(() => {
    const status = this.autoCaptureStatus();
    if (status === 'capturing') return 'Document locked. Capturing...';
    if (status === 'detected') return 'Document detected. Hold steady for auto-capture.';
    if (status === 'unavailable') return 'Could not auto-detect. Use manual capture below.';
    return 'Fit the whole receipt in the frame. Hold steady to capture it.';
  });

  readonly maxSizeDisplay = `${MAX_FILE_SIZE / 1024 / 1024}MB`;

  onFileSelect(event: Event): void {
    const input = event.target as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      this.handleFile(input.files[0]);
    }
    input.value = '';
  }

  private releasePreview(): void {
    this.previewJob?.abort();
    this.previewJob = undefined;
    this.selection++;
    for (const url of [this.originalUrl(), this.scanUrl()]) {
      if (url) URL.revokeObjectURL(url);
    }
    this.scanUrl.set(null);
    this.originalUrl.set(null);
    this.fitPage.set(false);
    this.showOriginal.set(false);
    this.isProcessingScan.set(false);
    this.isPreparing.set(false);
  }

  private async handleFile(file: File): Promise<void> {
    if (this.isUploading()) return;
    this.releasePreview();
    this.errorMessage.set(null);
    if (file.size >= MAX_FILE_SIZE && file.type.startsWith('image/')) {
      const picked = this.selection;
      this.isPreparing.set(true);
      file = await fitPhoto(file, MAX_FILE_SIZE);
      if (picked !== this.selection) return;
      this.isPreparing.set(false);
    }
    const validation = this.receiptService.validateFile(file);
    if (!validation.valid) {
      this.errorMessage.set(validation.error || 'Invalid file');
      return;
    }

    // The original can be submitted as soon as it's selected, even while
    // decoding HEIC or waiting for the local preview worker.
    this.selectedFile.set(file);
    const selection = this.selection;
    const heic = this.isHeicFile();
    if (!heic && !receiptMimeType(file).startsWith('image/')) return;
    const job = this.previewJob = new AbortController();
    this.isProcessingScan.set(this.scanMode());
    try {
      let photo: Blob = file;
      if (heic) {
        const readable = await readablePhoto(file, () => job.signal.aborted);
        if (!readable) return;
        photo = readable;
      }
      if (job.signal.aborted) return;
      this.originalUrl.set(URL.createObjectURL(photo));
      if (!this.scanMode()) return;
      const preview = await scanPreview(photo, job.signal);
      if (preview && !job.signal.aborted) {
        this.scanUrl.set(URL.createObjectURL(preview));
      }
    } catch {
      // Keep the original selected even when a preview is unavailable.
    } finally {
      if (selection === this.selection) this.isProcessingScan.set(false);
    }
  }

  // Check if selected file is HEIC
  isHeicFile(): boolean {
    const file = this.selectedFile();
    if (!file) return false;
    return file.type === 'image/heic' || file.type === 'image/heif' ||
      file.name.toLowerCase().endsWith('.heic') || file.name.toLowerCase().endsWith('.heif');
  }

  // Check if selected file is PDF
  isPdfFile(): boolean {
    const file = this.selectedFile();
    if (!file) return false;
    return file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
  }

  // Upload the file
  async upload(): Promise<void> {
    const file = this.selectedFile();
    if (!file || this.isUploading()) return;

    if (this.inBackground) {
      this.injector.get(ReceiptUploadsService).start(file, this.scanMode());
      this.reset();
      this.close.emit();
      return;
    }

    this.uploadProgress.set(null);
    this.isUploading.set(true);
    this.errorMessage.set(null);

    try {
      const receipt = await this.receiptService.uploadReceipt(
        file,
        (progress) => this.uploadProgress.set(progress),
        this.scanMode()
      );

      this.uploadComplete.emit(receipt);
      this.reset();
    } catch (error: any) {
      if (error?.message === 'FREE_PLAN_LIMIT_REACHED') {
        this.errorMessage.set(
          `Free plan includes up to ${this.appConfig.freePlanReceiptLimit()} receipts total. Upgrade to add more.`
        );
        this.uploadError.emit('FREE_PLAN_LIMIT_REACHED');
      } else {
        this.errorMessage.set(error.message || 'Upload failed');
        this.uploadError.emit(error.message);
      }
    } finally {
      this.minimized.set(false);
      this.isUploading.set(false);
    }
  }

  // Cancel/reset
  reset(): void {
    this.releasePreview();
    this.minimized.set(false);
    this.selectedFile.set(null);
    this.uploadProgress.set(null);
    this.errorMessage.set(null);
    this.isUploading.set(false);
  }

  // Remove selected file
  removeFile(): void {
    this.reset();
  }

  // Format file size
  formatFileSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  // Close modal
  onClose(): void {
    if (this.isUploading()) {
      if (!this.guiding) this.minimized.set(true);
      return;
    }
    this.stopCamera();
    this.reset();
    this.close.emit();
  }

  // Open camera to take a picture
  openCamera(): void {
    this.showCamera.set(true);
    this.errorMessage.set(null);
    this.autoCaptureStatus.set('searching');
    this.autoCaptureProgress.set(0);
  }

  openScanner(): void {
    this.errorMessage.set(null);
    this.openCamera();
  }

  openFilePicker(): void {
    this.errorMessage.set(null);
    this.fileInput?.nativeElement.click();
  }

  // Initialize camera stream
  async initializeCamera(): Promise<void> {
    if (!this.videoElement) {
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: 'environment', // Use back camera on mobile devices
          width: { ideal: 1920 },
          height: { ideal: 1080 }
        }
      });

      this.videoStream = stream;
      const video = this.videoElement.nativeElement;
      video.srcObject = stream;
      await video.play().catch(() => undefined);
      this.startAutoCaptureDetection();
    } catch (error: any) {
      console.error('Failed to access camera:', error);
      this.errorMessage.set('Failed to access camera. Please check permissions.');
      this.showCamera.set(false);
    }
  }

  // Stop camera stream
  stopCamera(): void {
    this.stopAutoCaptureDetection();
    if (this.videoStream) {
      this.videoStream.getTracks().forEach(track => track.stop());
      this.videoStream = null;
    }
    if (this.videoElement?.nativeElement) {
      this.videoElement.nativeElement.srcObject = null;
    }
  }

  // Capture photo from camera
  capturePhoto(videoElement: HTMLVideoElement): void {
    if (this.isUploading() || this.isProcessingScan()) {
      return;
    }

    if (!videoElement.videoWidth || !videoElement.videoHeight) {
      this.errorMessage.set('Camera not ready. Please wait a moment.');
      return;
    }

    const canvas = document.createElement('canvas');
    canvas.width = videoElement.videoWidth;
    canvas.height = videoElement.videoHeight;

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      this.errorMessage.set('Failed to capture photo');
      return;
    }

    ctx.drawImage(videoElement, 0, 0);

    canvas.toBlob((blob) => {
      if (!blob) {
        this.errorMessage.set('Failed to create image from capture');
        return;
      }

      // Create a File object from the blob
      const timestamp = Date.now();
      const file = new File([blob], `receipt-${timestamp}.jpg`, {
        type: 'image/jpeg',
        lastModified: timestamp
      });

      this.stopCamera();
      this.showCamera.set(false);
      this.handleFile(file);
    }, 'image/jpeg', 0.95);
  }

  // Cancel camera
  cancelCamera(): void {
    this.stopCamera();
    this.showCamera.set(false);
  }

  private startAutoCaptureDetection(): void {
    this.stopAutoCaptureDetection();
    this.autoCaptureTriggered = false;
    this.stableDetections = 0;
    this.lastDetection = null;
    this.noDetectionTicks = 0;
    this.autoCaptureStatus.set('searching');
    this.autoCaptureProgress.set(0);

    this.autoCaptureTimer = setInterval(() => {
      this.processAutoCaptureFrame();
    }, 300);
  }

  private stopAutoCaptureDetection(): void {
    if (this.autoCaptureTimer) {
      clearInterval(this.autoCaptureTimer);
      this.autoCaptureTimer = null;
    }
    this.frameProbeCanvas = null;
    this.frameProbeCtx = null;
  }

  private processAutoCaptureFrame(): void {
    if (this.autoCaptureTriggered || !this.showCamera()) {
      return;
    }

    const video = this.videoElement?.nativeElement;
    if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
      return;
    }

    const maxFrame = 420;
    const frameScale = Math.min(1, maxFrame / Math.max(video.videoWidth, video.videoHeight));
    const frameW = Math.max(1, Math.round(video.videoWidth * frameScale));
    const frameH = Math.max(1, Math.round(video.videoHeight * frameScale));

    if (!this.frameProbeCanvas || this.frameProbeCanvas.width !== frameW || this.frameProbeCanvas.height !== frameH) {
      this.frameProbeCanvas = document.createElement('canvas');
      this.frameProbeCanvas.width = frameW;
      this.frameProbeCanvas.height = frameH;
      this.frameProbeCtx = this.frameProbeCanvas.getContext('2d');
    }

    if (!this.frameProbeCtx || !this.frameProbeCanvas) {
      return;
    }

    this.frameProbeCtx.drawImage(video, 0, 0, frameW, frameH);
    const corners = detectCameraFrame(this.frameProbeCtx.getImageData(0, 0, frameW, frameH));

    if (!corners) {
      this.noDetectionTicks += 1;
      this.stableDetections = Math.max(0, this.stableDetections - 1);
      this.autoCaptureProgress.set(Math.max(0, this.stableDetections * 25));
      this.autoCaptureStatus.set(this.noDetectionTicks > 25 ? 'unavailable' : 'searching');
      this.lastDetection = null;
      return;
    }

    this.noDetectionTicks = 0;
    const centerX = corners.reduce((sum, p) => sum + p.x, 0) / 4;
    const centerY = corners.reduce((sum, p) => sum + p.y, 0) / 4;
    const area = Math.abs(corners.reduce((sum, p, i) => {
      const next = corners[(i + 1) % 4];
      return sum + p.x * next.y - next.x * p.y;
    }, 0)) / 2;

    let isStable = false;
    if (this.lastDetection) {
      const dx = centerX - this.lastDetection.centerX;
      const dy = centerY - this.lastDetection.centerY;
      const centerDistance = Math.sqrt(dx * dx + dy * dy);
      const diag = Math.sqrt(frameW * frameW + frameH * frameH);
      const areaDrift = Math.abs(area - this.lastDetection.area) / Math.max(1, this.lastDetection.area);
      isStable = centerDistance < diag * 0.025 && areaDrift < 0.16;
    } else {
      isStable = true;
    }

    this.lastDetection = { centerX, centerY, area };
    this.stableDetections = isStable ? this.stableDetections + 1 : 1;
    this.autoCaptureStatus.set('detected');
    const progress = Math.min(100, this.stableDetections * 25);
    this.autoCaptureProgress.set(progress);

    if (this.stableDetections >= 4) {
      this.autoCaptureTriggered = true;
      this.autoCaptureStatus.set('capturing');
      this.autoCaptureProgress.set(100);
      this.stopAutoCaptureDetection();
      this.capturePhoto(video);
    }
  }
}
