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

/** Runs `fn` once after `ms` milliseconds and returns a cancel function. */
export function scheduleTimeout(fn: () => void, ms: number): () => void {
  const id = setTimeout(fn, ms);
  return () => {
    clearTimeout(id);
  };
}

/** Resolves after `ms` milliseconds. */
export function delay(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}
