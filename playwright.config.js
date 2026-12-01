import { defineConfig } from '@playwright/test';

// Browser tests run against the built bundle in dist/ loaded over file://, with all
// network traffic mocked (see test/helpers.js). Run `npm run build` first.
export default defineConfig({
    testDir: 'test',
    testMatch: '**/*.spec.js',
    timeout: 30000,
    fullyParallel: true,
    reporter: 'list',
    use: {
        // The service worker would answer requests before the route mocks see them.
        serviceWorkers: 'block',
        timezoneId: 'Europe/Zagreb',
        locale: 'hr-HR',
    },
});
