const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  createSnippet,
  findPageNumbers,
  normalizeIndexRecord,
  parseWasmSearchResult
} = require('../document-search');

test('creates a bounded snippet with match metadata for document search', () => {
  const result = createSnippet('앞 문장 '.repeat(20) + '중요한 계약 조건이 있습니다. 뒤 문장', '계약', { radius: 12 });

  assert.match(result.text, /계약/);
  assert.equal(result.matchCount, 1);
  assert.ok(result.start >= 0);
  assert.ok(result.end > result.start);
  assert.ok(result.text.length <= 12 * 2 + 2 + 2);
});

test('finds one-based page numbers from indexed page text', () => {
  const pages = ['첫 쪽 내용', '계약 조건은 둘째 쪽에 있습니다.', '마지막 쪽'];
  assert.deepEqual(findPageNumbers(pages, '계약'), [2]);
  assert.deepEqual(findPageNumbers(pages, '쪽'), [1, 2, 3]);
});

test('normalizes an index record without losing page text', () => {
  const record = normalizeIndexRecord({
    path: 'L:\\docs\\보고서.hwp',
    name: '보고서.hwp',
    size: '12',
    mtime: '2026-08-12T01:02:03.000Z',
    text: '본문',
    pages: ['첫 쪽', { text: '둘째 쪽' }]
  });

  assert.equal(record.size, 12);
  assert.equal(record.pages.length, 2);
  assert.deepEqual(record.pages, ['첫 쪽', '둘째 쪽']);
  assert.equal(record.text, '본문');
});

test('parses common WASM search result envelopes and ignores malformed input', () => {
  assert.deepEqual(
    parseWasmSearchResult(JSON.stringify({ matches: [{ page: 2, text: '계약' }] })),
    [{ page: 2, text: '계약' }]
  );
  assert.deepEqual(parseWasmSearchResult(JSON.stringify([{ pageIndex: 0 }])), [{ pageIndex: 0 }]);
  assert.deepEqual(parseWasmSearchResult('not-json'), []);
});

test('persists and searches a SQLite document index', async () => {
  const { createDocumentIndex } = require('../document-index');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hwplens-index-'));
  const dbPath = path.join(root, 'documents.sqlite');

  try {
    const index = await createDocumentIndex({ dbPath });
    await index.upsert(normalizeIndexRecord({
      path: 'L:\\docs\\계약서.hwp',
      name: '계약서.hwp',
      size: 100,
      mtime: '2026-08-12T01:02:03.000Z',
      text: '임대차 계약 조건',
      pages: ['표지', '임대차 계약 조건']
    }));

    const matches = await index.search('계약');
    assert.equal(matches.length, 1);
    assert.equal(matches[0].name, '계약서.hwp');
    assert.deepEqual(matches[0].pages, [2]);
    await index.close();

    const reopened = await createDocumentIndex({ dbPath });
    assert.equal((await reopened.search('임대차'))[0].path, 'L:\\docs\\계약서.hwp');
    await reopened.close();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('persists a batch of document records in one index operation', async () => {
  const { createDocumentIndex } = require('../document-index');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hwplens-index-batch-'));
  const dbPath = path.join(root, 'documents.sqlite');

  try {
    const index = await createDocumentIndex({ dbPath });
    const records = [
      normalizeIndexRecord({
        path: 'L:\\docs\\alpha.hwp',
        name: 'alpha.hwp',
        mtime: '2026-08-12T01:02:03.000Z',
        text: '첫 번째 계약 문서',
        pages: ['첫 번째 계약 문서']
      }),
      normalizeIndexRecord({
        path: 'L:\\docs\\beta.hwpx',
        name: 'beta.hwpx',
        mtime: '2026-08-12T02:02:03.000Z',
        text: '두 번째 계약 문서',
        pages: ['두 번째 계약 문서']
      })
    ];

    await index.upsertMany(records);
    assert.equal(await index.count(), 2);
    assert.deepEqual((await index.search('계약')).map((item) => item.name), ['beta.hwpx', 'alpha.hwp']);
    await index.close();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('lists indexed file metadata for incremental synchronization', async () => {
  const { createDocumentIndex } = require('../document-index');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hwplens-index-list-'));
  const dbPath = path.join(root, 'documents.sqlite');

  try {
    const index = await createDocumentIndex({ dbPath });
    await index.upsert({
      path: 'L:\\docs\\tracked.hwp',
      name: 'tracked.hwp',
      size: 42,
      mtime: '2026-08-12T03:02:03.000Z',
      mtimeMs: 1786503723000,
      text: '추적 문서'
    });

    const entries = await index.list();
    assert.equal(entries.length, 1);
    const { indexedAt, ...metadata } = entries[0];
    assert.deepEqual(metadata, {
      path: 'L:\\docs\\tracked.hwp',
      name: 'tracked.hwp',
      size: 42,
      mtime: '2026-08-12T03:02:03.000Z',
      mtimeMs: 1786503723000
    });
    assert.equal(typeof indexedAt, 'string');
    await index.close();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('supports phrase-aware ranked FTS results with filters and safe encrypted persistence', async () => {
  const { createDocumentIndex } = require('../document-index');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hwplens-index-fts-'));
  const dbPath = path.join(root, 'documents.sqlite');

  try {
    const index = await createDocumentIndex({ dbPath, encryptionKey: 'test-index-key' });
    await index.upsertMany([
      {
        path: 'L:\\docs\\contracts\\strong.hwp',
        name: 'strong.hwp',
        size: 100,
        mtime: '2026-08-12T01:02:03.000Z',
        text: '중요한 계약 조건 계약 조건',
        pages: ['중요한 계약 조건']
      },
      {
        path: 'L:\\docs\\contracts\\weak.hwpx',
        name: 'weak.hwpx',
        size: 100,
        mtime: '2026-08-12T02:02:03.000Z',
        text: '계약에 관한 설명과 다른 조건',
        pages: ['계약에 관한 설명과 다른 조건']
      },
      {
        path: 'L:\\docs\\archive\\old.hwp',
        name: 'old.hwp',
        size: 100,
        mtime: '2025-08-12T02:02:03.000Z',
        text: '계약 조건 보관 문서',
        pages: ['계약 조건 보관 문서']
      }
    ]);

    const results = await index.search('계약 조건', {
      exactPhrase: true,
      root: 'L:\\docs\\contracts',
      extensions: ['.hwp'],
      modifiedAfter: '2026-01-01T00:00:00.000Z'
    });
    assert.deepEqual(results.map((item) => item.name), ['strong.hwp']);
    assert.ok(results[0].score > 0);
    assert.match(results[0].highlight, /<mark>계약 조건<\/mark>/);

    await index.close();
    const encryptedBytes = await fs.readFile(dbPath);
    assert.doesNotMatch(encryptedBytes.toString('utf8'), /중요한 계약 조건/);

    const reopened = await createDocumentIndex({ dbPath, encryptionKey: 'test-index-key' });
    assert.equal((await reopened.search('계약'))[0].name, 'strong.hwp');
    await reopened.close();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
