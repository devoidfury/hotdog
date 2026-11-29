// Exempt: not a write-queue user at all -- the rule binds only files that
// call the queue.
declare function mirror(what: string): Promise<void>;

export async function untouched(path: string): Promise<number> {
  await mirror(path);
  return 1;
}
