interface Failure { attempts: number; retryAt: number; error: unknown; permanent: boolean; }

const FIRST_RETRY_MS = 5_000;
const LONGEST_RETRY_MS = 5 * 60_000;

/**
 * Remembers download links and, just as importantly, failures. Without this a
 * single deleted file was requested again the moment it failed, several times
 * a second, until the storage service refused every request from the device.
 */
export class FileLinks {
  private readonly links = new Map<string, Promise<string>>();
  private readonly failures = new Map<string, Failure>();

  constructor(
    private readonly fetchLink: (path: string) => Promise<string>,
    private readonly now: () => number = Date.now
  ) {}

  get(path: string): Promise<string> {
    const known = this.links.get(path);
    if (known) return known;
    const failure = this.failures.get(path);
    if (failure && (failure.permanent || this.now() < failure.retryAt)) return Promise.reject(failure.error);

    const request = this.fetchLink(path).then(url => {
      this.failures.delete(path);
      return url;
    }, error => {
      this.links.delete(path);
      const attempts = (failure?.attempts ?? 0) + 1;
      this.failures.set(path, {
        attempts, error,
        permanent: (error as { code?: string })?.code === 'storage/object-not-found',
        retryAt: this.now() + Math.min(LONGEST_RETRY_MS, FIRST_RETRY_MS * 2 ** (attempts - 1))
      });
      throw error;
    });
    this.links.set(path, request);
    return request;
  }

  /** A person pressing "Try again" is allowed one fresh attempt. */
  forget(path: string): void {
    this.links.delete(path);
    this.failures.delete(path);
  }

  clear(): void {
    this.links.clear();
    this.failures.clear();
  }
}
