import { defineConfig, devices } from '@playwright/test';

const isVerify = Boolean(process.env['MR_VERIFY']);

export default defineConfig({
  testDir: './e2e',
  snapshotPathTemplate: '{testDir}/visual/__screenshots__/{projectName}/{arg}{ext}',
  expect: {
    toHaveScreenshot: {
      maxDiffPixelRatio: 0.001,
      animations: 'disabled',
    },
  },
  fullyParallel: false,
  forbidOnly: Boolean(process.env['CI']),
  retries: isVerify ? 1 : 0,
  reporter: [
    ['list'],
    ['json', { outputFile: 'test-results/results.json' }],
  ],
  use: {
    locale: 'en-US',
    timezoneId: 'UTC',
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium-desktop',
      testMatch: /specs\/.*\.spec\.ts/,
      grepInvert: /@i18n-only/,
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
        locale: 'en-US',
        timezoneId: 'UTC',
      },
    },
    {
      name: 'chromium-mobile',
      testMatch: /specs\/.*\.spec\.ts/,
      grep: /@mobile/,
      grepInvert: /@i18n-only/,
      use: {
        ...devices['Pixel 7'],
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        deviceScaleFactor: 3,
        locale: 'en-US',
        timezoneId: 'UTC',
      },
    },
    {
      name: 'webkit-desktop',
      testMatch: /specs\/.*\.spec\.ts/,
      grep: /@cross/,
      grepInvert: /@i18n-only/,
      use: {
        ...devices['Desktop Safari'],
        viewport: { width: 1440, height: 900 },
        locale: 'en-US',
        timezoneId: 'UTC',
      },
    },
    {
      name: 'webkit-mobile',
      testMatch: /specs\/.*\.spec\.ts/,
      grep: /@mobile/,
      grepInvert: /@i18n-only/,
      use: {
        ...devices['iPhone 14'],
        viewport: { width: 390, height: 844 },
        locale: 'en-US',
        timezoneId: 'UTC',
      },
    },
    {
      name: 'firefox-desktop',
      testMatch: /specs\/.*\.spec\.ts/,
      grep: /@cross/,
      grepInvert: /@i18n-only/,
      use: {
        ...devices['Desktop Firefox'],
        viewport: { width: 1440, height: 900 },
        locale: 'en-US',
        timezoneId: 'UTC',
        launchOptions: {
          firefoxUserPrefs: {
            'media.peerconnection.ice.loopback': true,
            'media.peerconnection.ice.obfuscate_host_addresses': false,
            'gfx.webrender.all': false,
          },
        },
      },
    },
    {
      name: 'chromium-sizes',
      testMatch: /specs\/.*\.spec\.ts/,
      grep: /@sizes/,
      grepInvert: /@i18n-only/,
      use: {
        ...devices['Desktop Chrome'],
        locale: 'en-US',
        timezoneId: 'UTC',
      },
    },
    {
      name: 'chromium-ptbr',
      testMatch: /specs\/.*\.spec\.ts/,
      grep: /@i18n/,
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
        locale: 'pt-BR',
        timezoneId: 'UTC',
      },
    },
    {
      name: 'visual',
      testMatch: /visual\/.*\.visual\.spec\.ts/,
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
        locale: 'en-US',
        timezoneId: 'UTC',
      },
    },
    {
      name: 'visual-pseudo',
      testMatch: /visual\/.*\.visual\.spec\.ts/,
      grep: /@pseudo/,
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
        locale: 'en-US',
        timezoneId: 'UTC',
      },
    },
    {
      name: 'perf',
      testMatch: /perf\/.*\.perf\.spec\.ts/,
      workers: 1,
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
        locale: 'en-US',
        timezoneId: 'UTC',
      },
    },
  ],
});
