import { Timestamp } from 'firebase/firestore';
import { UserProfile } from '../models/user.model';
import { packTimestamps, unpackTimestamps } from './local-store';
import { clearCachedSession, readCachedSession, writeCachedSession } from './session-cache';

describe('Instant start', () => {
  const previous = localStorage.getItem('rn_session_v1');
  afterEach(() => {
    if (previous === null) localStorage.removeItem('rn_session_v1');
    else localStorage.setItem('rn_session_v1', previous);
  });

  it('restores the profile without billing identifiers, and forgets it on request', () => {
    const profile = {
      id: 'owner', firstName: 'Ada', email: 'ada@example.com', subscriptionPlan: 'pro',
      subscriptionCurrentPeriodEnd: Timestamp.fromMillis(1_800_000_000_000), stripeCustomerId: 'cus_private'
    } as unknown as UserProfile;
    writeCachedSession(profile);
    expect(localStorage.getItem('rn_session_v1')).not.toContain('cus_private');
    const saved = readCachedSession()!;
    expect(saved.id).toBe('owner');
    expect((saved.subscriptionCurrentPeriodEnd as unknown as Timestamp).toMillis()).toBe(1_800_000_000_000);
    clearCachedSession();
    expect(readCachedSession()).toBeNull();
  });

  it('treats a damaged entry as a signed-out visitor', () => {
    for (const value of ['{', 'null', '{"id":5}', '[]']) {
      localStorage.setItem('rn_session_v1', value);
      expect(readCachedSession()).toBeNull();
    }
  });

  it('keeps timestamps, nested values and lists intact on the device', () => {
    const receipt = { id: 'r', createdAt: Timestamp.fromMillis(5), extraction: { items: [{ price: 2 }], date: null }, note: undefined };
    const back = unpackTimestamps(JSON.parse(JSON.stringify(packTimestamps(receipt)))) as typeof receipt;
    expect(back.createdAt.toMillis()).toBe(5);
    expect(back.extraction).toEqual({ items: [{ price: 2 }], date: null });
  });
});
