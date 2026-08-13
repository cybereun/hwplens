const path = require('node:path');

const SUPPORTED_EXTENSIONS = new Set(['.hwp', '.hwpx']);

function normalizeSearchQuery(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function parseSearchTerms(query) {
  const source = normalizeSearchQuery(query);
  const terms = [];
  const matcher = /"([^"\\]*(?:\\.[^"\\]*)*)"|(\S+)/g;
  let match;
  while ((match = matcher.exec(source))) {
    const phrase = (match[1] ?? match[2] ?? '').replace(/\\"/g, '"').trim();
    if (phrase) terms.push(phrase);
  }
  return terms;
}

function escapeFtsTerm(value) {
  return '"' + String(value).replace(/"/g, '""') + '"';
}

function buildFtsQuery(query, { exactPhrase = false } = {}) {
  const term = normalizeSearchQuery(query);
  if (!term) return '';
  if (exactPhrase) return escapeFtsTerm(term.replace(/^"|"$/g, ''));
  return parseSearchTerms(term).map(escapeFtsTerm).join(' AND ');
}

function normalizeText(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

function normalizePages(pages) {
  if (!Array.isArray(pages)) return [];
  return pages.map((page) => {
    if (page && typeof page === 'object' && 'text' in page) {
      return normalizeText(page.text);
    }
    return normalizeText(page);
  });
}

function normalizeIndexRecord(input = {}) {
  const documentPath = normalizeText(input.path);
  const pages = normalizePages(input.pages);
  const text = normalizeText(input.text || pages.join('\n\n'));
  const mtime = input.mtime instanceof Date
    ? input.mtime.toISOString()
    : normalizeText(input.mtime) || new Date(0).toISOString();

  return {
    path: documentPath,
    name: normalizeText(input.name) || path.win32.basename(documentPath),
    size: Math.max(0, Number(input.size) || 0),
    mtime,
    mtimeMs: Number.isFinite(Number(input.mtimeMs)) ? Number(input.mtimeMs) : Date.parse(mtime) || 0,
    text,
    pages
  };
}

function getSearchMatches(text, query, caseSensitive = false) {
  const source = normalizeText(text);
  const term = normalizeSearchQuery(query);
  if (!source || !term) return [];

  const haystack = caseSensitive ? source : source.toLocaleLowerCase('ko-KR');
  const needle = caseSensitive ? term : term.toLocaleLowerCase('ko-KR');
  const matches = [];
  let offset = 0;
  while (offset <= haystack.length) {
    const index = haystack.indexOf(needle, offset);
    if (index < 0) break;
    matches.push({ start: index, end: index + needle.length });
    offset = index + Math.max(needle.length, 1);
  }
  return matches;
}

function createSnippet(text, query, options = {}) {
  const source = normalizeText(text);
  const term = normalizeSearchQuery(query);
  const radius = Math.max(1, Number(options.radius) || 90);
  const matches = getSearchMatches(source, term);
  if (!source) {
    return { text: '', start: 0, end: 0, matchCount: 0 };
  }
  if (!term || matches.length === 0) {
    return {
      text: source.slice(0, radius * 2),
      start: 0,
      end: Math.min(source.length, radius * 2),
      matchCount: 0
    };
  }

  const first = matches[0];
  const start = Math.max(0, first.start - radius);
  const end = Math.min(source.length, first.end + radius);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < source.length ? '…' : '';
  return {
    text: `${prefix}${source.slice(start, end)}${suffix}`,
    start,
    end,
    matchCount: matches.length
  };
}

function scoreSearchResult(text, query, { exactPhrase = false } = {}) {
  const matches = getSearchMatches(text, query);
  if (matches.length === 0) return 0;
  const phraseBonus = exactPhrase && matches.length > 0 ? 100 : 0;
  return phraseBonus + matches.length * 10;
}

function findPageNumbers(pages, query) {
  const normalizedPages = normalizePages(pages);
  const term = normalizeSearchQuery(query);
  if (!term) return [];
  return normalizedPages.reduce((result, page, index) => {
    if (getSearchMatches(page, term).length > 0) result.push(index + 1);
    return result;
  }, []);
}

function parseWasmSearchResult(raw) {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (Array.isArray(value)) return value.filter((item) => item && typeof item === 'object');
  if (!value || typeof value !== 'object') return [];
  for (const key of ['matches', 'results', 'hits', 'items']) {
    if (Array.isArray(value[key])) {
      return value[key].filter((item) => item && typeof item === 'object');
    }
  }
  return value.found === false ? [] : [value];
}

function isSupportedDocument(documentPath) {
  return SUPPORTED_EXTENSIONS.has(path.extname(String(documentPath)).toLowerCase());
}

module.exports = {
  SUPPORTED_EXTENSIONS,
  createSnippet,
  buildFtsQuery,
  findPageNumbers,
  getSearchMatches,
  isSupportedDocument,
  normalizeIndexRecord,
  normalizePages,
  normalizeSearchQuery,
  normalizeText,
  parseWasmSearchResult,
  parseSearchTerms,
  scoreSearchResult
};
