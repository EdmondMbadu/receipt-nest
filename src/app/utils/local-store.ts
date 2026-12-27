import { Timestamp } from 'firebase/firestore';

/**
 * Small on-device cache so a returning visitor sees their receipts at once,
 * before the network answers. Everything here is optional: private windows,
 * full disks and interrupted databases simply fall back to the live data.
 */
const DB_NAME = 'receiptnest';
const DB_VERSION = 1;
const STORES = ['receipts', 'thumbs'] as const;
type StoreName = (typeof STORES)[number];
const SLOW_MS = 1500;

let database: Promise<IDBDatabase | null> | null = null;

function openDatabase(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return database ??= new Promise<IDBDatabase | null>(resolve => {
    const giveUp = () => { database = null; resolve(null); };
    // Safari can leave an open request unanswered after returning from the camera.
    const timer = setTimeout(giveUp, SLOW_MS);
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        for (const name of STORES) {
          if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name);
        }
      };
      request.onsuccess = () => {
        clearTimeout(timer);
        const db = request.result;
        db.onversionchange = () => { db.close(); database = null; };
        db.onclose = () => { database = null; };
        resolve(db);
      };
      request.onerror = request.onblocked = () => { clearTimeout(timer); giveUp(); };
    } catch {
      clearTimeout(timer);
      giveUp();
    }
  });
}

async function run<T>(
  store: StoreName, mode: IDBTransactionMode, action: (target: IDBObjectStore) => IDBRequest<T>
): Promise<T | undefined> {
  const db = await openDatabase();
  if (!db) return undefined;
  return new Promise<T | undefined>(resolve => {
    const timer = setTimeout(() => resolve(undefined), SLOW_MS);
    const finish = (value?: T) => { clearTimeout(timer); resolve(value); };
    try {
      const request = action(db.transaction(store, mode).objectStore(store));
      request.onsuccess = () => finish(request.result);
      request.onerror = () => finish();
    } catch {
      // The connection was lost. The next call opens a new one.
      database = null;
      finish();
    }
  });
}

export const readLocal = <T>(store: StoreName, key: string): Promise<T | undefined> =>
  run<T>(store, 'readonly', target => target.get(key) as IDBRequest<T>);

export const writeLocal = async (store: StoreName, key: string, value: unknown): Promise<void> => {
  await run(store, 'readwrite', target => target.put(value, key));
};

/** Signing out removes every cached receipt and preview from the device. */
export const clearLocal = async (): Promise<void> => {
  await Promise.all(STORES.map(store => run(store, 'readwrite', target => target.clear())));
};

/** Firestore timestamps lose their class when stored. Keep them as plain, marked values. */
export function packTimestamps(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Timestamp) return { $ts: [value.seconds, value.nanoseconds] };
  if (Array.isArray(value)) return value.map(packTimestamps);
  if (Object.getPrototypeOf(value) !== Object.prototype) return null;
  return Object.fromEntries(Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => [key, packTimestamps(item)]));
}

export function unpackTimestamps(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(unpackTimestamps);
  const packed = (value as { $ts?: unknown }).$ts;
  if (Array.isArray(packed)) return new Timestamp(Number(packed[0]), Number(packed[1]));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, unpackTimestamps(item)]));
}
