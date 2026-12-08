import { defineConfig } from 'vitest/config';

// Cap parallel JSDOM workers so environment startup across the spec files does not starve the machine. Timing budgets
// are not part of this run: they run alone with `bun run web:perf` (vitest-perf.config.mts).
export default defineConfig({
  test: {
    maxWorkers: 4,
  },
});
