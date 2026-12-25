import { existsSync } from 'node:fs'
import { defineConfig, devices } from '@playwright/test'

// End-to-end tests drive the real app in Google Chrome. They start their own
// dev server on a separate port, so its saved blueprints never mix with the
// ones in your everyday browser profile.
//
// `E2E_PROD=1` runs the same tests against the production build instead, which
// is what `npm run test:e2e:prod` does.
//
// The two runs have a port each, so neither can pick up a server left running by the other, and both keep
// clear of the everyday dev server on 5183 (vite.config.ts). Storage belongs to an origin, and a port of its
// own is what makes the tests a separate one.
const PROD = !!process.env.E2E_PROD
const PORT = PROD ? 5198 : 5199

// Live collaboration needs the sync server (`server/`, built with `cargo build` there). Where it has been built it is
// started for the run, on a port of its own and keeping nothing, and the app is built to use it. Where it has not, the
// app is built without one, as it is for anybody who does not set `VITE_SYNC_URL`, and the collaboration specs skip
// themselves. The address is by number: the server listens on IPv4, and `localhost` may be tried as IPv6 first.
const SYNC_BINARY = 'server/target/debug/cloudmill-sync'
const SYNC_PORT = PROD ? 5196 : 5197
const SYNC = existsSync(SYNC_BINARY) ? `http://127.0.0.1:${SYNC_PORT}` : ''
// for the specs: this file is read again by every worker
process.env.E2E_SYNC_URL = SYNC

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : [['list'], ['html', { open: 'never' }]],
  timeout: 45_000,
  expect: { timeout: 6_000 },
  use: {
    baseURL: `http://localhost:${PORT}`,
    channel: 'chrome',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    // copying a share link or an export is checked by reading the clipboard back
    permissions: ['clipboard-read', 'clipboard-write'],
  },
  // A spec is given to projects by its file name:
  //   responsive.spec.ts                    -> responsive
  //   performance.spec.ts                   -> performance
  //   mobile.spec.ts and *.mobile.spec.ts   -> every phone project
  //   every other *.spec.ts                 -> desktop
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], channel: 'chrome', viewport: { width: 1440, height: 900 } }, testIgnore: /(responsive|performance|mobile)\.spec/ },
    { name: 'responsive', use: { ...devices['Desktop Chrome'], channel: 'chrome' }, testMatch: /responsive\.spec/ },
    // phones: real device profiles (size, pixel ratio, touch, user agent) driven by Chrome's touch input.
    // The iPhone profiles name Safari's engine as their browser, so they are pointed back at Chrome
    { name: 'android', use: { ...devices['Pixel 7'], channel: 'chrome' }, testMatch: /mobile\.spec/ },
    { name: 'iphone', use: { ...devices['iPhone 15'], defaultBrowserType: 'chromium', channel: 'chrome' }, testMatch: /mobile\.spec/ },
    { name: 'small-phone', use: { ...devices['iPhone SE'], defaultBrowserType: 'chromium', channel: 'chrome' }, testMatch: /mobile\.spec/ },
    { name: 'landscape', use: { ...devices['Pixel 7 landscape'], channel: 'chrome' }, testMatch: /mobile\.spec/ },
    // Safari's engine. It needs system libraries (`npx playwright install --with-deps webkit`), so it is opt-in
    ...(process.env.E2E_WEBKIT ? [{ name: 'safari', use: { ...devices['iPhone 15'] }, testMatch: /mobile\.spec/ }] : []),
    // timing is only meaningful on a quiet machine, so these run one at a time (`fullyParallel: false` keeps the one spec file
    // in a single worker) after everything else has finished.
    // `npm run test:perf` passes --no-deps to run them alone.
    // No trace is recorded: the recorder films the page, and taking each frame of that film costs about as much as drawing
    // the frame does, so a pan that runs at 60 frames a second is timed at 30 with it on
    { name: 'performance', fullyParallel: false, use: { ...devices['Desktop Chrome'], channel: 'chrome', viewport: { width: 1440, height: 900 }, trace: 'off' }, testMatch: /performance\.spec/, dependencies: ['desktop', 'responsive', 'android', 'iphone', 'small-phone', 'landscape'] },
  ],
  webServer: [
    ...(SYNC ? [{
      command: SYNC_BINARY,
      url: SYNC + '/healthz',
      env: {
        CLOUDMILL_SYNC_ADDR: `127.0.0.1:${SYNC_PORT}`,
        CLOUDMILL_SYNC_EPHEMERAL: '1',
        // only the app under test may call it from a page
        CLOUDMILL_SYNC_ORIGINS: `http://localhost:${PORT}`,
        // every test shares a blueprint of its own, far faster than people do
        CLOUDMILL_SYNC_ROOMS_PER_MINUTE: '100000',
      },
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    }] : []),
    {
      // --strictPort: fail if the port is taken, since `baseURL` would point at whatever else is there
      command: PROD ? `npx vite build && npx vite preview --port ${PORT} --strictPort` : `npx vite --port ${PORT} --strictPort`,
      url: `http://localhost:${PORT}`,
      // read by Vite when it builds or serves the app (src/collab/links.ts)
      env: { VITE_SYNC_URL: SYNC },
      // outside CI a server already on the port is used as it is: for a production run, that means it is not rebuilt
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  ],
})
