import { FileLinks } from './file-links';

describe('FileLinks', () => {
  it('asks once for each file, however many tiles show it', async () => {
    const fetchLink = jasmine.createSpy().and.callFake(async (path: string) => `https://files/${path}`);
    const links = new FileLinks(fetchLink);
    const urls = await Promise.all([links.get('a'), links.get('a'), links.get('b')]);
    expect(urls).toEqual(['https://files/a', 'https://files/a', 'https://files/b']);
    await links.get('a');
    expect(fetchLink).toHaveBeenCalledTimes(2);
  });

  it('never repeats a request for a file that is gone', async () => {
    const fetchLink = jasmine.createSpy().and.rejectWith({ code: 'storage/object-not-found' });
    let now = 0;
    const links = new FileLinks(fetchLink, () => now);
    for (let i = 0; i < 50; i++) {
      await expectAsync(links.get('missing')).toBeRejected();
      now += 60_000;
    }
    expect(fetchLink).toHaveBeenCalledTimes(1);
  });

  it('waits longer after each failure and recovers when the service does', async () => {
    let now = 0, working = false;
    const fetchLink = jasmine.createSpy().and.callFake(async () => {
      if (!working) throw { code: 'storage/retry-limit-exceeded' };
      return 'https://files/ok';
    });
    const links = new FileLinks(fetchLink, () => now);
    // One attempt every 100 ms for a minute, as an eager page would make.
    for (; now < 60_000; now += 100) await links.get('photo').catch(() => null);
    expect(fetchLink.calls.count()).toBeLessThan(6);
    working = true;
    now += 5 * 60_000;
    expect(await links.get('photo')).toBe('https://files/ok');
  });

  it('gives a person who presses Try again a fresh attempt', async () => {
    const fetchLink = jasmine.createSpy().and.returnValues(Promise.reject({ code: 'storage/object-not-found' }), Promise.resolve('ok'));
    const links = new FileLinks(fetchLink);
    await expectAsync(links.get('photo')).toBeRejected();
    links.forget('photo');
    expect(await links.get('photo')).toBe('ok');
  });
});
