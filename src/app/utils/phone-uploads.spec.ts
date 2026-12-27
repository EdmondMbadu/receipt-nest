import { fitPhoto } from './fit-photo';
import { receiptMimeType } from './receipt-file-type';
import { TaskQueue } from './task-queue';

describe('Photos from a phone', () => {
  it('recognizes files that arrive without a type', () => {
    expect(receiptMimeType({ name: 'IMG_0042.HEIC', type: '' })).toBe('image/heic');
    expect(receiptMimeType({ name: 'image.jpg', type: 'application/octet-stream' })).toBe('image/jpeg');
    expect(receiptMimeType({ name: 'scan.pdf', type: '' })).toBe('application/pdf');
    expect(receiptMimeType({ name: 'photo', type: 'image/png' })).toBe('image/png');
    expect(receiptMimeType({ name: 'notes.txt', type: 'text/plain' })).toBe('text/plain');
  });

  it('leaves a normal photo untouched and brings an oversized one under the limit', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1200;
    canvas.height = 1600;
    const context = canvas.getContext('2d')!;
    const noise = context.createImageData(1200, 1600);
    for (let i = 0; i < noise.data.length; i++) noise.data[i] = i % 4 === 3 ? 255 : 120 + Math.random() * 40;
    context.putImageData(noise, 0, 0);
    const blob = await new Promise<Blob>(resolve => canvas.toBlob(value => resolve(value!), 'image/png'));
    const file = new File([blob], 'IMG_1.png', { type: 'image/png' });
    expect(await fitPhoto(file, blob.size + 1)).toBe(file);
    const smaller = await fitPhoto(file, blob.size);
    expect(smaller.size).toBeLessThan(blob.size);
    expect(smaller.name).toBe('IMG_1.jpg');
    expect(smaller.type).toBe('image/jpeg');
  });

  it('downloads a few previews at a time, in order, and carries on past a failure', async () => {
    const queue = new TaskQueue(2);
    const order: number[] = [];
    let active = 0, most = 0;
    const task = (id: number) => queue.run(async () => {
      most = Math.max(most, ++active);
      order.push(id);
      await new Promise(resolve => setTimeout(resolve, 2));
      active--;
      if (id === 2) throw new Error('unreadable');
    }).catch(() => undefined);
    await Promise.all([1, 2, 3, 4, 5, 6].map(task));
    expect(most).toBe(2);
    expect(order).toEqual([1, 2, 3, 4, 5, 6]);
  });
});
