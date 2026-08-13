const fs = require('node:fs/promises');
const path = require('node:path');
const { parentPort } = require('node:worker_threads');
const { normalizeIndexRecord, normalizeText } = require('./document-search');

let parserPromise = null;
let cancelled = new Set();

function extractTextFromLayout(value, output = []) {
  if (typeof value === 'string') return output;
  if (Array.isArray(value)) {
    value.forEach((item) => extractTextFromLayout(item, output));
    return output;
  }
  if (!value || typeof value !== 'object') return output;
  for (const [key, child] of Object.entries(value)) {
    if (key.toLowerCase() === 'text' && typeof child === 'string' && child.trim()) {
      output.push(child);
    } else if (key.toLowerCase() !== 'bbox' && key.toLowerCase() !== 'bounds') {
      extractTextFromLayout(child, output);
    }
  }
  return output;
}

async function loadParser() {
  if (!parserPromise) {
    parserPromise = (async () => {
      const core = await import('@rhwp/core');
      const wasmPath = require.resolve('@rhwp/core/rhwp_bg.wasm');
      const wasm = new WebAssembly.Module(await fs.readFile(wasmPath));
      core.initSync({ module: wasm });
      return core.HwpDocument;
    })();
  }
  return parserPromise;
}

function ensureActive(id) {
  if (cancelled.has(id)) {
    const error = new Error('색인 작업이 취소되었습니다.');
    error.name = 'AbortError';
    throw error;
  }
}

async function extractDocument(file, id) {
  ensureActive(id);
  const HwpDocument = await loadParser();
  const documentPath = path.resolve(String(file.path));
  const bytes = new Uint8Array(await fs.readFile(documentPath));
  ensureActive(id);
  const stat = await fs.stat(documentPath);
  const document = new HwpDocument(bytes);
  try {
    const paragraphs = [];
    const sectionCount = Math.max(1, Number(document.getSectionCount?.()) || 1);
    for (let section = 0; section < sectionCount; section += 1) {
      ensureActive(id);
      const paragraphCount = Math.max(0, Number(document.getParagraphCount?.(section)) || 0);
      for (let paragraph = 0; paragraph < paragraphCount; paragraph += 1) {
        try {
          const length = Math.max(0, Number(document.getParagraphLength?.(section, paragraph)) || 0);
          const text = normalizeText(document.getTextRange?.(section, paragraph, 0, length));
          if (text) paragraphs.push(text);
        } catch {
          // 하나의 특수 개체가 전체 색인을 중단하지 않게 한다.
        }
      }
    }

    const pages = [];
    const pageCount = Math.max(0, Number(document.pageCount?.()) || 0);
    for (let page = 0; page < pageCount; page += 1) {
      ensureActive(id);
      try {
        const rawLayout = document.getPageTextLayout?.(page);
        let parsed = rawLayout;
        if (typeof rawLayout === 'string') {
          try { parsed = JSON.parse(rawLayout); } catch { parsed = null; }
        }
        pages.push(normalizeText(extractTextFromLayout(parsed, []).join('')));
      } catch {
        pages.push('');
      }
    }

    return normalizeIndexRecord({
      path: documentPath,
      name: path.basename(documentPath),
      size: stat.size,
      mtime: stat.mtime.toISOString(),
      mtimeMs: stat.mtimeMs,
      text: normalizeText(paragraphs.join('\n') || pages.join('\n')),
      pages
    });
  } finally {
    try { document.free(); } catch { /* parser cleanup is best effort */ }
  }
}

parentPort?.on('message', async (message = {}) => {
  const id = message.id;
  if (!id) return;
  if (message.type === 'cancel') {
    cancelled.add(id);
    return;
  }
  if (message.type !== 'index') return;
  try {
    const record = await extractDocument(message.file, id);
    parentPort.postMessage({ type: 'result', id, record });
  } catch (error) {
    parentPort.postMessage({
      type: 'error',
      id,
      error: { name: error.name, message: error.message || String(error) }
    });
  } finally {
    cancelled.delete(id);
  }
});

module.exports = { extractTextFromLayout };
