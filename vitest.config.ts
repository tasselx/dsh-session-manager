import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // `tests/engine-threshold.test.mjs` uses node:test and runs via `node --test`
    // after build; vitest covers the TypeScript suites here.
    include: ['tests/**/*.test.ts'],
  },
})
