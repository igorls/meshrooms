import { defineConfig } from 'vitest/config';

// Cap parallel JSDOM workers so environment startup across 53 spec files does not starve micro-benchmarks.
export default defineConfig({
  test: {
    maxWorkers: 4,
  },
});
