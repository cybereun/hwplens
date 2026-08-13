export function normalizeText(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

export function parseTextResult(raw) {
  if (typeof raw !== 'string') return normalizeText(raw);
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return normalizeText(parsed);
      if (parsed && typeof parsed === 'object') {
        return normalizeText(parsed.text ?? parsed.value ?? parsed.content ?? '');
      }
    } catch {
      // HWP 본문에 JSON처럼 보이는 일반 텍스트가 있을 수 있다.
    }
  }
  return normalizeText(raw);
}

export function parseWasmSearchResult(raw) {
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
    if (Array.isArray(value[key])) return value[key].filter((item) => item && typeof item === 'object');
  }
  return value.found === false ? [] : [value];
}

export function getMatchPage(match) {
  if (!match || typeof match !== 'object') return null;
  const candidates = [
    match.page,
    match.pageNum,
    match.pageIndex,
    match.page_number,
    match.pageNumber,
    match.location?.page,
    match.position?.page,
    match.bbox?.page
  ];
  for (const candidate of candidates) {
    if (Number.isFinite(Number(candidate))) {
      const value = Number(candidate);
      return value < 1 ? value + 1 : value;
    }
  }
  return null;
}

export function getMatchText(match) {
  if (!match || typeof match !== 'object') return '';
  return normalizeText(match.text ?? match.context ?? match.snippet ?? match.preview ?? '');
}

export function svgToText(svg) {
  if (!svg) return '';
  try {
    const parsed = new DOMParser().parseFromString(svg, 'image/svg+xml');
    const text = parsed.documentElement?.textContent || '';
    if (text.trim()) return normalizeText(text);
  } catch {
    // DOMParser가 손상된 SVG를 거부하면 아래의 보수적 fallback을 사용한다.
  }
  return normalizeText(String(svg).replace(/<[^>]+>/g, ' '));
}

export function extractPageText(layout) {
  let value = layout;
  if (typeof layout === 'string') {
    try { value = JSON.parse(layout); } catch { value = layout; }
  }
  const chunks = [];
  const visit = (node, key = '') => {
    if (typeof node === 'string') {
      if (key.toLowerCase() === 'text' && node.trim()) chunks.push(node);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item) => visit(item, key));
      return;
    }
    if (!node || typeof node !== 'object') return;
    Object.entries(node).forEach(([childKey, child]) => {
      const normalizedKey = childKey.toLowerCase();
      if (normalizedKey === 'bbox' || normalizedKey === 'bounds') return;
      visit(child, childKey);
    });
  };
  visit(value);
  return normalizeText(chunks.join(''));
}

export function extractDocumentText(doc, { includePageText = true } = {}) {
  const paragraphs = [];
  const sectionCount = Math.max(1, Number(doc.getSectionCount?.()) || 1);
  for (let section = 0; section < sectionCount; section += 1) {
    let paragraphCount = 0;
    try {
      paragraphCount = Math.max(0, Number(doc.getParagraphCount?.(section)) || 0);
    } catch {
      paragraphCount = 0;
    }
    for (let paragraph = 0; paragraph < paragraphCount; paragraph += 1) {
      try {
        const length = Math.max(0, Number(doc.getParagraphLength?.(section, paragraph)) || 0);
        const text = parseTextResult(doc.getTextRange?.(section, paragraph, 0, length));
        if (text) paragraphs.push(text);
      } catch {
        // 특수 개체가 들어간 문단 하나가 전체 색인을 막지 않게 한다.
      }
    }
  }

  const pages = [];
  const pageCount = Math.max(0, Number(doc.pageCount?.()) || 0);
  if (includePageText && (typeof doc.getPageTextLayout === 'function' || typeof doc.renderPageSvg === 'function')) {
    for (let page = 0; page < pageCount; page += 1) {
      try {
        let pageText = '';
        if (typeof doc.getPageTextLayout === 'function') {
          pageText = extractPageText(doc.getPageTextLayout(page));
        }
        pages.push(pageText || (typeof doc.renderPageSvg === 'function' ? svgToText(doc.renderPageSvg(page)) : ''));
      } catch {
        pages.push('');
      }
    }
  }

  return {
    // Paragraph extraction does not include every text-bearing object in all
    // HWP/HWPX variants. Keep the rendered page text as a reliable fallback
    // for indexing and copy/search actions when the paragraph API is sparse.
    text: normalizeText(paragraphs.join('\n') || pages.join('\n')),
    pages
  };
}
