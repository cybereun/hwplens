const test = require('node:test');
const assert = require('node:assert/strict');

const { DEFAULT_INDEX_SETTINGS, isExcludedPath, normalizeIndexSettings } = require('../index-settings');

test('normalizes index settings with bounded concurrency and deduplicated roots', () => {
  const settings = normalizeIndexSettings({
    autoIndexEnabled: false,
    syncIntervalMinutes: 1,
    maxConcurrency: 99,
    excludedRoots: ['L:\\Temp', 'l:\\temp', 'L:\\Private'],
    watchRoots: ['L:\\Docs', 'l:\\docs', 'L:\\Shared']
  });

  assert.equal(settings.autoIndexEnabled, false);
  assert.equal(settings.syncIntervalMinutes, 5);
  assert.equal(settings.maxConcurrency, 4);
  assert.deepEqual(settings.excludedRoots, ['L:\\Temp', 'L:\\Private']);
  assert.deepEqual(settings.watchRoots, ['L:\\Docs', 'L:\\Shared']);
  assert.equal(DEFAULT_INDEX_SETTINGS.autoIndexEnabled, true);
});

test('detects excluded files without confusing sibling paths', () => {
  assert.equal(isExcludedPath('L:\\Private\\report.hwp', ['L:\\Private']), true);
  assert.equal(isExcludedPath('L:\\Private-old\\report.hwp', ['L:\\Private']), false);
});
