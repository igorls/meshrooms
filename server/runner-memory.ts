// A burst of history or peer synchronization can leave a quiet runner with tens of MiB
// of collectible objects. Only check in the runner's normal pause between passes.
const MiB = 1024 * 1024;
const SAMPLE_MS = 15_000, COOLDOWN_MS = 120_000;
const runtime = {
  now: () => performance.now(),
  cpuMs: () => {
    const { user, system } = process.cpuUsage();
    return (user + system) / 1000;
  },
  bytes: () => {
    const { heapUsed, external } = process.memoryUsage();
    return Math.max(heapUsed, external);
  },
  collect: () => { Bun.gc(true); },
};

/** Each runner learns its live floor so a large, still-needed workspace doesn't trigger repeated collections. */
export function runnerMemoryCheck(probe = runtime) {
  let sampled = probe.now(), cpu = probe.cpuMs(), nextCollection = 0, floor = 0;
  return () => {
    const now = probe.now(), elapsed = now - sampled;
    if (elapsed < SAMPLE_MS) return;
    const current = probe.cpuMs(), busy = current - cpu > elapsed * 0.25;
    sampled = now;
    cpu = current;
    if (busy || now < nextCollection) return;
    const bytes = probe.bytes();
    floor = Math.min(floor, bytes);
    if (bytes < Math.max(20 * MiB, floor + 12 * MiB)) return;
    nextCollection = now + COOLDOWN_MS;
    probe.collect();
    floor = probe.bytes();
  };
}

export function runnerPause() {
  const check = runnerMemoryCheck();
  return (ms: number) => {
    const sleeping = Bun.sleep(ms);
    check();
    return sleeping;
  };
}
