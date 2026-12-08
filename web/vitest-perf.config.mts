import { defineConfig } from 'vitest/config';

// The performance budgets (`bun run web:perf`): one worker, so no other spec file runs beside a measurement.
export default defineConfig({
  test: {
    maxWorkers: 1,
  },
});
