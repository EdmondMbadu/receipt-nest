import { UserProfile } from '../models/user.model';
import { packTimestamps, unpackTimestamps } from './local-store';

const KEY = 'rn_session_v1';

// Only what the first screen needs. Billing and messaging identifiers stay on the server.
const FIELDS = [
  'id', 'firstName', 'lastName', 'email', 'role', 'receiptCount',
  'subscriptionPlan', 'subscriptionStatus', 'subscriptionInterval',
  'subscriptionCurrentPeriodEnd', 'subscriptionCancelAtPeriodEnd', 'adminSubscriptionPlanOverride',
  'gettingStarted', 'welcomeEmailSent', 'notificationSettings',
  'receiptForwardingAddress', 'receiptForwardingFallbackAddresses'
] as const satisfies readonly (keyof UserProfile)[];

/**
 * The last signed-in profile. It lets the app draw immediately while Firebase
 * confirms the session; it grants no access, because every read and write is
 * still authorized by the server.
 */
export function readCachedSession(): UserProfile | null {
  try {
    const raw = localStorage.getItem(KEY);
    const profile = raw ? unpackTimestamps(JSON.parse(raw)) as UserProfile : null;
    return profile && typeof profile.id === 'string' && profile.id ? profile : null;
  } catch {
    return null;
  }
}

export function writeCachedSession(profile: UserProfile): void {
  try {
    const kept = Object.fromEntries(FIELDS.map(field => [field, profile[field]]));
    const next = JSON.stringify(packTimestamps(kept));
    if (localStorage.getItem(KEY) !== next) localStorage.setItem(KEY, next);
  } catch { /* Faster starts are optional. */ }
}

export function clearCachedSession(): void {
  try { localStorage.removeItem(KEY); } catch { /* Nothing was stored. */ }
}
