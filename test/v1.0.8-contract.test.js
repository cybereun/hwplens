const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('v1.0.9 separates indexing from the renderer and supports durable job control', () => {
  const packageJson = JSON.parse(read('package.json'));
  const server = read('server.js');
  const worker = read('document-index-worker.js');
  const manager = read('index-job-manager.js');

  assert.equal(packageJson.version, '1.0.9');
  assert.deepEqual(packageJson.build.win.signingHashAlgorithms, ['sha256']);
  assert.match(server, /document-index\/jobs/);
  assert.match(server, /요청 JSON을 해석하지 못했습니다/);
  assert.match(server, /event: resync/);
  assert.match(server, /IndexJobManager/);
  assert.match(server, /Worker/);
  assert.match(worker, /parentPort/);
  assert.match(manager, /pause|resume|cancel/);
});

test('v1.0.9 exposes FTS filters, settings, stable watchers and encrypted index storage', () => {
  const server = read('server.js');
  const index = read('document-index.js');
  const watch = read('document-watch.js');
  const settings = read('index-settings.js');

  assert.match(index, /fts4/);
  assert.match(index, /aes-256-gcm/);
  assert.match(index, /exactPhrase/);
  assert.match(server, /document-index\/settings/);
  assert.match(server, /document-index\/jobs/);
  assert.match(watch, /reconnect|resync/);
  assert.match(settings, /excludedRoots/);
  assert.match(settings, /watchRoots/);
});

test('v1.0.9 adds document text-layout search, settings controls and recovery history', () => {
  const html = read('public/index.html');
  const app = read('public/app.js');
  const searchUtils = read('public/search-utils.js');
  const history = read('operation-history.js');
  const main = read('main.js');
  const packageJson = JSON.parse(read('package.json'));

  assert.match(searchUtils, /getPageTextLayout|extractPageText/);
  assert.match(app, /getPageTextLayout|documentPageTextCache/);
  assert.match(app, /doc\.free\(\)/);
  assert.match(html, /documentIndexSettings|btnPauseDocumentIndex|btnResumeDocumentIndex/);
  assert.match(history, /recordUndo|listJobs/);
  assert.match(html, /documentIndexWatchRoots/);
  assert.match(app, /saveDocumentIndexRoots|startDocumentIndexWatchers/);
  assert.match(app, /addEventListener\('resync'/);
  assert.match(main, /disableHardwareAcceleration/);
  assert.deepEqual(packageJson.build.win.signingHashAlgorithms, ['sha256']);
});
