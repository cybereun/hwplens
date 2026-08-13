const path = require('node:path');

const DEFAULT_INDEX_SETTINGS = Object.freeze({
  autoIndexEnabled: true,
  syncIntervalMinutes: 15,
  maxConcurrency: 2,
  excludedRoots: [],
  watchRoots: [],
  databasePath: ''
});

function normalizeRoot(value) {
  const source = String(value || '').trim();
  if (!source) return '';
  return path.normalize(source).replace(/[\\/]+$/, '') || path.parse(path.normalize(source)).root;
}

function normalizeIndexSettings(input = {}, base = DEFAULT_INDEX_SETTINGS) {
  const source = { ...base, ...(input || {}) };
  const normalizeRoots = (values) => {
    const roots = [];
    for (const value of Array.isArray(values) ? values : []) {
      const root = normalizeRoot(value);
      if (!root || roots.some((item) => item.toLowerCase() === root.toLowerCase())) continue;
      roots.push(root);
    }
    return roots;
  };
  return {
    autoIndexEnabled: source.autoIndexEnabled !== false,
    syncIntervalMinutes: Math.min(24 * 60, Math.max(5, Number(source.syncIntervalMinutes) || DEFAULT_INDEX_SETTINGS.syncIntervalMinutes)),
    maxConcurrency: Math.min(4, Math.max(1, Number(source.maxConcurrency) || DEFAULT_INDEX_SETTINGS.maxConcurrency)),
    excludedRoots: normalizeRoots(source.excludedRoots),
    watchRoots: normalizeRoots(source.watchRoots),
    databasePath: typeof source.databasePath === 'string' ? source.databasePath.trim() : ''
  };
}

function isExcludedPath(candidate, excludedRoots = []) {
  const target = path.resolve(String(candidate || '')).toLowerCase();
  return (Array.isArray(excludedRoots) ? excludedRoots : []).some((rootValue) => {
    const root = path.resolve(String(rootValue || '')).toLowerCase();
    return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
  });
}

module.exports = { DEFAULT_INDEX_SETTINGS, isExcludedPath, normalizeIndexSettings, normalizeRoot };
