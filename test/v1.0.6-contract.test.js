const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('v1.0.9 exposes persistent body search and incremental index APIs', () => {
  const server = read('server.js');
  const index = read('document-index.js');
  const packageJson = JSON.parse(read('package.json'));

  assert.equal(packageJson.version, '1.0.9');
  assert.ok(packageJson.dependencies['sql.js']);
  assert.match(index, /sql\.js/);
  assert.match(server, /\/api\/document-index\/files/);
  assert.match(server, /\/api\/document-index/);
  assert.match(server, /\/api\/document-search/);
  assert.match(server, /\/api\/document-index\/batch/);
  assert.match(server, /\/api\/document-index\/changes/);
  assert.match(server, /\/api\/document-index\/watch/);
  assert.match(server, /createDocumentIndex/);
});

test('v1.0.9 renders only visible document pages and supports document actions', () => {
  const html = read('public/index.html');
  const app = read('public/app.js');
  const searchUtils = read('public/search-utils.js');
  const main = read('main.js');

  assert.match(html, /id="documentTabs"/);
  assert.match(html, /id="pageThumbnails"/);
  assert.match(html, /id="docSearchInput"/);
  assert.match(html, /id="btnExportPdf"/);
  assert.match(html, /id="btnCancelPageRender"/);
  assert.match(html, /id="btnBookmarkPage"/);
  assert.match(app, /IntersectionObserver/);
  assert.match(app, /AbortController/);
  assert.match(app, /renderVisiblePages|enqueuePageRender/);
  assert.match(app, /searchAllText/);
  assert.match(searchUtils, /getParagraphCount/);
  assert.match(main, /printToPDF/);
  assert.match(app, /window\.print/);
  assert.match(app, /renderAllPagesForOutput/);
  assert.match(app, /documentBookmarks/);
  assert.match(app, /documentIndexRoots/);
  assert.match(app, /startDocumentIndexWatchers/);
  assert.match(app, /flushDocumentIndexChanges/);
  assert.match(app, /document-index\/jobs/);
  assert.match(app, /pageRenderCache/);
  assert.match(app, /evictFarRenderedPages/);
});

test('v1.0.9 supports Windows file opening, recent documents, tabs and bookmarks', () => {
  const html = read('public/index.html');
  const app = read('public/app.js');
  const main = read('main.js');
  const preload = read('preload.js');
  const packageJson = JSON.parse(read('package.json'));

  assert.match(packageJson.build.fileAssociations.map((item) => item.ext).join(','), /hwp/);
  assert.match(packageJson.build.fileAssociations.map((item) => item.ext).join(','), /hwpx/);
  assert.match(main, /second-instance/);
  assert.match(main, /open-document/);
  assert.match(main, /HwpLens로 열기/);
  assert.match(preload, /contextBridge/);
  assert.match(app, /recent-documents/);
  assert.match(app, /renderDocumentTabs/);
  assert.match(app, /localStorage.*bookmark|documentBookmarks/);
  assert.match(html, /id="recentDocumentsContainer"/);
});
