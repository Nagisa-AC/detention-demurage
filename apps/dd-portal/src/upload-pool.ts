/** Runs `work` over items, `size` at a time. Every item settles; a thrown error ends only that item. */
export async function inPool<T>(size: number, items: T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      if (item === undefined) continue;
      try {
        await work(item);
      } catch {
        // The row already shows its own state; the other files keep going.
      }
    }
  });
  await Promise.allSettled(runners);
}
