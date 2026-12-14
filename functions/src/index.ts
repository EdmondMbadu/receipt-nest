/**
 * ReceiptNest Cloud Functions
 *
 * Main entry point for all Firebase Cloud Functions.
 * Handles receipt processing with Document AI and Gemini.
 */

// Load environment variables from .env file (for local development)
import * as dotenv from "dotenv";
dotenv.config();

import { setGlobalOptions } from "firebase-functions";
import * as admin from "firebase-admin";

// Initialize Firebase Admin
admin.initializeApp();
admin.firestore().settings({ ignoreUndefinedProperties: true });

// Set global options for cost control
setGlobalOptions({ maxInstances: 10 });

// Export all functions
export {
  processReceipt,
  processAdminReceiptRetry,
  cleanupReceiptScan,
  generateReceiptNote,
  backfillReceiptCategories,
  onReceiptCreatedUpdateUserCount,
  onReceiptDeletedUpdateUserCount
} from "./receipt-processor";
export { createCheckoutSession, createPortalSession, stripeWebhook } from "./billing";
export { generateAiInsights } from "./ai-insights";
export {
  sendTestEmail,
  sendCustomAdminEmail,
  backfillUserReceiptCounts,
  syncUserDirectoryFromAuth,
  getReceiptProcessingStats,
  setUserProAccess,
  getBillingModeStatus,
  setUserBillingMode,
} from "./admin";
export {
  sendSpendSummaryEmail,
  sendSpendSummaryNotification,
  getSpendSummaryEmailSchedule,
  updateSpendSummaryEmailSchedule,
  dispatchScheduledSpendSummaryEmails,
  dispatchDeferredSpendSummaryEmails,
  dispatchScheduledSpendSummaryNotifications,
} from "./spend-summary-email";
export { sendPasswordResetEmail, sendVerificationEmail, sendWelcomeEmail } from "./email";
export { generateReceiptForwardingAddress, inboundEmailWebhook } from "./email-ingest";
export { telegramWebhook, generateTelegramLinkToken, setupTelegramWebhook, onTelegramReceiptProcessed } from "./telegram";
export { deleteUserAccount } from "./account";
export { gameEvent, getGameStats } from "./game-stats";
export { joinStatementWaitlist, getStatementWaitlist } from "./statement-waitlist";
export {
  getEmailUnsubscribeContext,
  submitEmailUnsubscribe,
  requestEmailUnsubscribeLink,
  oneClickEmailUnsubscribe,
  restoreSuppressedEmail,
} from "./unsubscribe";

export { getGettingStartedState, saveGettingStartedProgress } from './getting-started';

export { dispatchOnboardingEmails, recordReceiptEmailActivation } from "./onboarding-emails";
export { sendOnboardingTestEmail } from "./onboarding-email-preview";

export { getAdminReceiptIssues, getAdminReceiptIssue, getAdminReceiptPreview, actOnAdminReceiptIssue, cleanupReceiptIssue, onReceiptHealthChanged, onReceiptIssueHealthChanged } from "./receipt-issues";
export { notifyAdminReceiptNeedsReview } from "./receipt-review-alerts";

export { renderForwardedEmailPdf, retryForwardedEmailPdf, cleanupForwardedEmailFiles } from "./email-pdf-worker";

export { getNativeOnboardingState, saveNativeOnboardingProgress, recordNativeReceiptActivation } from "./native-onboarding";
