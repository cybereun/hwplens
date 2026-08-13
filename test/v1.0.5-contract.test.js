const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('v1.0.5 exposes safe batch file operations', () => {
  const server = read('server.js');
  assert.match(server, /trashItem/);
  assert.match(server, /\/api\/file-operations/);
  assert.match(server, /\/api\/file-operations\/[^']+\/cancel/);
  assert.match(server, /restoreFromRecycleBin/);
});

test('v1.0.8 keeps the v1.0.5 explorer actions working', () => {
  const html = read('public/index.html');
  const app = read('public/app.js');
  const packageJson = JSON.parse(read('package.json'));

  assert.equal(packageJson.version, '1.0.8');
  assert.doesNotMatch(html, /id="btnNew" class="toolbar-btn disabled"/);
  assert.match(html, /id="operationProgress"/);
  assert.match(html, /id="conflictModal"/);
  assert.match(app, /selectedPaths/);
  assert.match(app, /toggleItemSelection/);
  assert.match(app, /handlePinToggle/);
  assert.match(app, /IntersectionObserver|fs\.watch|file-change/);
});
