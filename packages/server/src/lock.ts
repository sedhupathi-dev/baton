/** One operation at a time per key; operations on different keys don't wait for each other. */
export type KeyedLock = <T>(key: string, fn: () => Promise<T>) => Promise<T>;

/** `fn` runs after every earlier operation on the same key has ended, also a failed one. Don't nest one key in itself. */
export function keyedLock(): KeyedLock {
  const last = new Map<string, Promise<unknown>>();
  return (key, fn) => {
    const next = (last.get(key) ?? Promise.resolve()).then(fn);
    const settled = next.catch(() => {});
    last.set(key, settled);
    void settled.then(() => {
      if (last.get(key) === settled) last.delete(key);
    });
    return next;
  };
}
