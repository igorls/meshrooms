/**
 * Pure, worker-safe timer helpers. Keeps raw `setInterval`/`setTimeout` inside `platform/`.
 */

/** Runs `fn` every `ms` milliseconds and returns a cancel function. */
export function scheduleInterval(fn: () => void, ms: number): () => void {
  const id = setInterval(fn, ms);
  return () => {
    clearInterval(id);
  };
}

/** Resolves after `ms` milliseconds. */
export function delay(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}
