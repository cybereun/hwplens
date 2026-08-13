const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const initSqlJs = require('sql.js');
const {
  buildFtsQuery,
  createSnippet,
  findPageNumbers,
  normalizeIndexRecord,
  normalizeSearchQuery,
  parseSearchTerms,
  scoreSearchResult
} = require('./document-search');

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS documents (
    doc_path TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    mtime TEXT NOT NULL,
    mtime_ms REAL NOT NULL DEFAULT 0,
    body_text TEXT NOT NULL DEFAULT '',
    pages_json TEXT NOT NULL DEFAULT '[]',
    indexed_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_documents_name ON documents(name COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS idx_documents_mtime ON documents(mtime_ms);
`;

const FTS_SCHEMA = `
  CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts4(
    doc_path,
    name,
    body_text,
    tokenize=unicode61
  );
`;

const ENCRYPTED_MAGIC = Buffer.from('HWPLENSIDX1', 'ascii');

function deriveIndexKey(value, dbPath) {
  if (Buffer.isBuffer(value) && value.length >= 32) return value.subarray(0, 32);
  if (value instanceof Uint8Array && value.length >= 32) return Buffer.from(value).subarray(0, 32);
  const configured = String(value || process.env.HWPLENS_INDEX_KEY || '').trim();
  const fallback = configured || [
    os.userInfo().username,
    os.hostname(),
    path.basename(dbPath),
    'HwpLens-index-v1'
  ].join('|');
  return crypto.createHash('sha256').update(fallback).digest();
}

function encryptDatabase(data, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([ENCRYPTED_MAGIC, iv, authTag, ciphertext]);
}

function decryptDatabase(data, key) {
  if (!data.subarray(0, ENCRYPTED_MAGIC.length).equals(ENCRYPTED_MAGIC)) return data;
  const ivStart = ENCRYPTED_MAGIC.length;
  const tagStart = ivStart + 12;
  const ciphertextStart = tagStart + 16;
  if (data.length <= ciphertextStart) throw new Error('문서 색인 파일이 손상되었습니다.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(ivStart, tagStart));
  decipher.setAuthTag(data.subarray(tagStart, ciphertextStart));
  return Buffer.concat([decipher.update(data.subarray(ciphertextStart)), decipher.final()]);
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (match) => `\\${match}`);
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[character]));
}

function highlightText(text, query, { exactPhrase = false } = {}) {
  const source = String(text || '');
  const normalizedQuery = normalizeSearchQuery(query);
  const terms = exactPhrase
    ? [normalizedQuery]
    : normalizedQuery.split(/\s+/).filter(Boolean).sort((a, b) => b.length - a.length);
  if (!source || terms.length === 0) return escapeHtml(source);
  const pattern = terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return escapeHtml(source).replace(new RegExp(pattern, 'giu'), '<mark>$&</mark>');
}

class DocumentIndex {
  constructor({ db, dbPath, encryptionKey }) {
    this.db = db;
    this.dbPath = dbPath;
    this.encryptionKey = deriveIndexKey(encryptionKey, dbPath);
    this.closed = false;
    this.db.run(SCHEMA);
    this.db.run(FTS_SCHEMA);
    this._rebuildFts();
  }

  _assertOpen() {
    if (this.closed) throw new Error('문서 색인이 닫혀 있습니다.');
  }

  _rows(sql, params = []) {
    this._assertOpen();
    const statement = this.db.prepare(sql);
    try {
      statement.bind(params);
      const rows = [];
      while (statement.step()) rows.push(statement.getAsObject());
      return rows;
    } finally {
      statement.free();
    }
  }

  _rebuildFts() {
    this.db.run('DELETE FROM documents_fts');
    this.db.run(`
      INSERT INTO documents_fts (doc_path, name, body_text)
      SELECT doc_path, name, body_text FROM documents
    `);
    this.ftsDirty = true;
  }

  async upsert(input) {
    const records = await this.upsertMany([input]);
    return records[0];
  }

  async upsertMany(inputs = []) {
    this._assertOpen();
    const records = inputs.map((input) => normalizeIndexRecord(input));
    if (records.some((record) => !record.path)) {
      throw new Error('색인할 문서 경로가 필요합니다.');
    }
    if (records.length === 0) return [];

    this.db.run('BEGIN TRANSACTION');
    try {
      records.forEach((record) => {
        this.db.run(`
          INSERT INTO documents
            (doc_path, name, size, mtime, mtime_ms, body_text, pages_json, indexed_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(doc_path) DO UPDATE SET
            name = excluded.name,
            size = excluded.size,
            mtime = excluded.mtime,
            mtime_ms = excluded.mtime_ms,
            body_text = excluded.body_text,
            pages_json = excluded.pages_json,
            indexed_at = excluded.indexed_at
        `, [
          record.path,
          record.name,
          record.size,
          record.mtime,
          record.mtimeMs,
          record.text,
          JSON.stringify(record.pages),
          new Date().toISOString()
        ]);
        this.db.run('DELETE FROM documents_fts WHERE doc_path = ?', [record.path]);
        this.db.run(
          'INSERT INTO documents_fts (doc_path, name, body_text) VALUES (?, ?, ?)',
          [record.path, record.name, record.text]
        );
      });
      this.db.run('COMMIT');
    } catch (error) {
      try { this.db.run('ROLLBACK'); } catch { /* keep the original error */ }
      throw error;
    }
    await this.persist();
    return records;
  }

  async search(query, options = 100) {
    const term = normalizeSearchQuery(query);
    if (!term) return [];
    const opts = typeof options === 'number' ? { limit: options } : (options || {});
    const safeLimit = Math.min(Math.max(Number(opts.limit) || 100, 1), 500);
    const exactPhrase = opts.exactPhrase === true;
    const ftsQuery = buildFtsQuery(term, { exactPhrase });
    if (!ftsQuery) return [];
    const fallbackTerms = exactPhrase ? [term] : parseSearchTerms(term);
    const filterClauses = [];
    const filterParams = [];
    if (opts.root) {
      const root = String(opts.root).replace(/[\\/]+$/, '');
      filterClauses.push('(LOWER(d.doc_path) = LOWER(?) OR LOWER(d.doc_path) LIKE LOWER(?))');
      filterParams.push(root, root + path.sep + '%');
    }
    if (Array.isArray(opts.extensions) && opts.extensions.length > 0) {
      const extensions = opts.extensions.map((extension) => String(extension).toLowerCase().replace(/^\.?/, '.'));
      filterClauses.push('(' + extensions.map(() => 'LOWER(d.doc_path) LIKE ?').join(' OR ') + ')');
      filterParams.push(...extensions.map((extension) => '%' + extension));
    }
    if (opts.modifiedAfter) {
      filterClauses.push('d.mtime_ms >= ?');
      filterParams.push(Date.parse(opts.modifiedAfter) || 0);
    }
    if (opts.modifiedBefore) {
      filterClauses.push('d.mtime_ms <= ?');
      filterParams.push(Date.parse(opts.modifiedBefore) || Number.MAX_SAFE_INTEGER);
    }
    const filterSql = filterClauses.length ? ' AND ' + filterClauses.join(' AND ') : '';
    let rows = [];
    try {
      rows = this._rows(`
      SELECT d.doc_path AS path, d.name, d.size, d.mtime, d.mtime_ms AS mtimeMs,
        d.body_text, d.pages_json
      FROM documents_fts
      INNER JOIN documents d ON d.doc_path = documents_fts.doc_path
      WHERE documents_fts MATCH ?${filterSql}
      LIMIT ?
      `, [ftsQuery, ...filterParams, safeLimit]);
    } catch {
      // FTS4는 일부 한국어 토큰에서 MATCH 오류를 낼 수 있어 안전한 본문 fallback을 사용한다.
      rows = [];
    }
    const fallbackRows = this._rows(`
      SELECT d.doc_path AS path, d.name, d.size, d.mtime, d.mtime_ms AS mtimeMs,
        d.body_text, d.pages_json
      FROM documents d
      WHERE ${fallbackTerms.map(() => 'INSTR(LOWER(d.body_text), LOWER(?)) > 0').join(' AND ')}${filterSql}
      LIMIT ?
    `, [...fallbackTerms, ...filterParams, safeLimit]);
    const rowsByPath = new Map(rows.map((row) => [row.path, row]));
    fallbackRows.forEach((row) => rowsByPath.set(row.path, row));
    rows = [...rowsByPath.values()];

    return rows.map((row) => {
      let pages = [];
      try {
        pages = JSON.parse(row.pages_json || '[]');
      } catch {
        pages = [];
      }
      const snippet = createSnippet(row.body_text, term);
      return {
        path: row.path,
        name: row.name,
        size: Number(row.size) || 0,
        mtime: row.mtime,
        mtimeMs: Number(row.mtimeMs) || 0,
        pages: findPageNumbers(pages, term),
        snippet,
        highlight: highlightText(snippet.text, term, { exactPhrase }),
        score: scoreSearchResult(row.body_text, term, { exactPhrase }),
        indexed: true
      };
    }).sort((a, b) => b.score - a.score || b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name, 'ko'));
  }

  async count() {
    const rows = this._rows('SELECT COUNT(*) AS count FROM documents');
    return Number(rows[0]?.count) || 0;
  }

  async list() {
    return this._rows(`
      SELECT doc_path AS path, name, size, mtime, mtime_ms AS mtimeMs, indexed_at AS indexedAt
      FROM documents
      ORDER BY doc_path COLLATE NOCASE ASC
    `).map((row) => ({
      path: row.path,
      name: row.name,
      size: Number(row.size) || 0,
      mtime: row.mtime,
      mtimeMs: Number(row.mtimeMs) || 0,
      indexedAt: row.indexedAt
    }));
  }

  async remove(documentPath) {
    this._assertOpen();
    this.db.run('DELETE FROM documents WHERE doc_path = ?', [documentPath]);
    this.db.run('DELETE FROM documents_fts WHERE doc_path = ?', [documentPath]);
    await this.persist();
  }

  async clear() {
    this._assertOpen();
    this.db.run('DELETE FROM documents');
    this.db.run('DELETE FROM documents_fts');
    await this.persist();
  }

  async persist() {
    this._assertOpen();
    await fs.mkdir(path.dirname(this.dbPath), { recursive: true });
    await fs.writeFile(this.dbPath, encryptDatabase(Buffer.from(this.db.export()), this.encryptionKey));
    this.ftsDirty = false;
  }

  async close() {
    if (this.closed) return;
    await this.persist();
    this.db.close();
    this.closed = true;
  }
}

async function createDocumentIndex({ dbPath, encryptionKey } = {}) {
  if (!dbPath) throw new Error('문서 색인 데이터베이스 경로가 필요합니다.');
  const resolvedKey = deriveIndexKey(encryptionKey, dbPath);
  const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');
  const SQL = await initSqlJs({ locateFile: () => wasmPath });
  let db;
  try {
    const encryptedData = await fs.readFile(dbPath);
    const data = decryptDatabase(encryptedData, resolvedKey);
    db = new SQL.Database(new Uint8Array(data));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    db = new SQL.Database();
  }
  const index = new DocumentIndex({ db, dbPath, encryptionKey: resolvedKey });
  if (index.ftsDirty) await index.persist();
  return index;
}

module.exports = { DocumentIndex, createDocumentIndex, buildFtsQuery, deriveIndexKey };
