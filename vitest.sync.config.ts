import { defineConfig } from 'vitest/config'

// The editor's sync code against the real sync server: `npm run test:sync`.
//
// These are apart from the unit tests because they need the server's binary (built from `server/` with cargo, and
// through it the Conflux checkout beside this repository) and talk to it over real sockets with real clocks. The
// unit tests (`npm test`) cover the same code against a server of their own in memory, and need neither.
export default defineConfig({
  test: {
    include: ['src/**/*.itest.ts'],
    setupFiles: ['src/test/setup.ts'],
    restoreMocks: true,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // each file starts servers of its own on ports of their own, so files may run side by side
    fileParallelism: true,
  },
})
