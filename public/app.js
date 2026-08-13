import init, { HwpDocument } from './rhwp.js';
import {
  extractDocumentText,
  getMatchPage,
  getMatchText,
  normalizeText,
  parseWasmSearchResult,
  svgToText,
  extractPageText
} from './search-utils.js';

const DOCUMENT_BOOKMARK_STORAGE_KEY = 'hwplens_document_bookmarks_v1';
const DOCUMENT_INDEX_ROOTS_STORAGE_KEY = 'hwplens_document_index_roots_v1';
const PAGE_RENDER_CACHE_RADIUS = 8;

// --- [썸네일 매니저 (지연 로딩)] ---
const thumbnailCache = new Map();
const thumbnailQueue = [];
let isProcessingThumbnail = false;
let thumbnailObserver = null;

function initThumbnailObserver() {
  thumbnailObserver = new IntersectionObserver((entries, observer) => {
    entries.forEach(entry => {
      if (entry.isIntersecting) {
        const path = entry.target.dataset.path;
        if (!path) return;
        
        if (thumbnailCache.has(path)) {
          applyThumbnail(entry.target, thumbnailCache.get(path));
          observer.unobserve(entry.target);
        } else {
          if (!thumbnailQueue.find(item => item.path === path)) {
            thumbnailQueue.push({ el: entry.target, path });
            processThumbnailQueue();
          }
        }
      }
    });
  }, { root: null, rootMargin: '50px', threshold: 0.1 });
}

async function processThumbnailQueue() {
  if (isProcessingThumbnail || thumbnailQueue.length === 0) return;
  isProcessingThumbnail = true;
  
  const item = thumbnailQueue.shift();
  try {
    if (!thumbnailCache.has(item.path)) {
      const wrapper = item.el.querySelector('.hwp-thumbnail-wrapper');
      if (wrapper) wrapper.classList.add('loading');
      
      const res = await fetch(`/api/file?path=${encodeURIComponent(item.path)}`);
      if (res.ok) {
        const arrayBuffer = await res.arrayBuffer();
        const doc = new HwpDocument(new Uint8Array(arrayBuffer));
        try {
          const svg = doc.renderPageSvg(0);
          thumbnailCache.set(item.path, svg);
          applyThumbnail(item.el, svg);
        } finally {
          try { doc.free(); } catch { /* thumbnail parser cleanup is best effort */ }
        }
      }
      
      if (thumbnailObserver) thumbnailObserver.unobserve(item.el);
    }
  } catch (err) {
    console.error('썸네일 생성 실패:', item.path, err);
    const wrapper = item.el.querySelector('.hwp-thumbnail-wrapper');
    if (wrapper) {
      wrapper.classList.remove('loading');
      wrapper.innerHTML = `<div style="padding:10px;text-align:center;color:#999;font-size:12px;">미리보기 실패</div>`;
    }
  }
  
  isProcessingThumbnail = false;
  setTimeout(processThumbnailQueue, 50);
}

function applyThumbnail(el, svg) {
  const wrapper = el.querySelector('.hwp-thumbnail-wrapper');
  if (wrapper) {
    wrapper.classList.remove('loading');
    wrapper.innerHTML = svg;
  }
}
// -----------------------------------

// 1. 전역 상태 정의
const state = {
  currentPath: '',          // 현재 중앙 상세 뷰어 경로
  activeFilePath: '',       // 우측 미리보기 한글 파일 경로
  activeFileName: '',
  activeFile: null,         // 현재 선택/로드 중인 한글 파일 객체
  currentDoc: null,         // HwpDocument WASM 인스턴스
  currentPage: 0,           // 0-indexed
  totalPages: 0,
  pageRatio: 1.414,
  zoom: 100,                // %단위
  zoomMode: 'fitWidth',     // 'fitWidth' (폭맞춤), 'fitPage' (쪽맞춤), 'custom' (배율지정)
  
  // 탐색기 내비게이션 히스토리 스택
  historyBack: [],
  historyForward: [],
  
  // 중앙 목록 원본 데이터 캐시 (검색/정렬용)
  currentFolders: [],
  currentFiles: [],
  selectedPaths: [],
  selectionAnchorPath: null,

  // 사용자 즐겨찾기 및 빠른 접근 원본 데이터
  favorites: [],
  quickAccessHome: '',
  quickAccessFolders: [],
  quickAccessOneDrives: [],
  directoryEventSource: null,

  // 열린 문서 탭과 현재 문서의 검색/색인 상태
  documentTabs: [],
  activeTabId: null,
  documentSearchMatches: [],
  documentSearchIndex: -1,
  documentText: '',
  documentPageTexts: [],
  documentPageTextCache: new Map(),
  documentSearchAbortController: null,
  documentLoadToken: 0,
  documentIndexAbortController: null,
  documentIndexSyncAbortController: null,
  documentIndexRoots: loadDocumentIndexRoots(),
  documentIndexWatchers: [],
  documentIndexChangeQueue: new Map(),
  documentIndexResyncRequested: false,
  documentIndexChangeTimer: null,
  documentIndexSyncRunning: false,
  documentIndexJobId: null,
  documentIndexJobPollTimer: null,
  documentIndexSettings: {
    autoIndexEnabled: true,
    syncIntervalMinutes: 15,
    maxConcurrency: 2,
    excludedRoots: [],
    databasePath: ''
  },
  pageRenderAbortController: null,
  pageObserver: null,
  pageThumbnailObserver: null,
  pageRenderQueue: [],
  pageRenderTimer: null,
  pageRendering: false,
  pageRenderCache: new Map(),
  documentBookmarks: loadDocumentBookmarks(),

  // 현재 실행 중인 대량 파일 작업
  operationJobId: null,
  operationCancelRequested: false,
  conflictResolver: null,

  // [신규] 정렬 상태
  sortField: 'name',        // 'name', 'date', 'type', 'size'
  sortOrder: 'asc',         // 'asc', 'desc'
  viewMode: 'content',

  // [신규] 클립보드 상태 (잘라내기/복사/붙여넣기)
  clipboard: {
    action: null, // 'copy' or 'cut'
    items: []     // 대상 파일/폴더 정보 목록
  },
  // [신규] 우클릭 타겟 정보
  contextTarget: {
    path: null,
    type: null,
    name: null,
    size: 0,
    mtime: null
  }
};

// 2. DOM 요소 매핑
const els = {
  // 상단 도구 모음 단추
  btnToggleSidebar: document.getElementById('btnToggleSidebar'),
  btnNew: document.getElementById('btnNew'),
  btnCut: document.getElementById('btnCut'),
  btnCopy: document.getElementById('btnCopy'),
  btnPaste: document.getElementById('btnPaste'),
  btnRename: document.getElementById('btnRename'),
  btnDelete: document.getElementById('btnDelete'),
  btnSort: document.getElementById('btnSort'),
  sortMenu: document.getElementById('sortMenu'),
  btnViewOption: document.getElementById('btnViewOption'),
  viewMenu: document.getElementById('viewMenu'),
  
  // 상단 네비게이션 단추 및 주소/검색
  btnBack: document.getElementById('btnBack'),
  btnForward: document.getElementById('btnForward'),
  btnUp: document.getElementById('btnUp'),
  btnRefresh: document.getElementById('btnRefresh'),
  breadcrumbList: document.getElementById('breadcrumbList'),
  addressInput: document.getElementById('addressInput'),
  searchInput: document.getElementById('searchInput'),
  btnSearchOptions: document.getElementById('btnSearchOptions'),
  documentSearchOptions: document.getElementById('documentSearchOptions'),
  searchExactPhrase: document.getElementById('searchExactPhrase'),
  searchExtensionFilter: document.getElementById('searchExtensionFilter'),
  searchModifiedAfter: document.getElementById('searchModifiedAfter'),
  searchRootFilter: document.getElementById('searchRootFilter'),
  btnClearSearchOptions: document.getElementById('btnClearSearchOptions'),
  btnDocumentIndexSettings: document.getElementById('btnDocumentIndexSettings'),
  btnIndexDocuments: document.getElementById('btnIndexDocuments'),
  
  // 왼쪽 패널 3단 영역
  quickAccessHeader: document.getElementById('quickAccessHeader'),
  quickAccessToggle: document.getElementById('quickAccessToggle'),
  quickAccessContainer: document.getElementById('quickAccessContainer'),
  recentDocumentsContainer: document.getElementById('recentDocumentsContainer'),
  btnClearRecentDocuments: document.getElementById('btnClearRecentDocuments'),
  treeContainer: document.getElementById('treeContainer'),
  fileListBody: document.getElementById('fileListBody'),
  itemsCountLabel: document.getElementById('itemsCountLabel'),
  welcomeScreen: document.getElementById('welcomeScreen'),
  viewerContent: document.getElementById('viewerContent'),
  viewerResizer: document.getElementById('viewerResizer'),
  sidebarResizer: document.getElementById('sidebarResizer'),
  viewerArea: document.querySelector('.viewer-area'),
  sidebarTree: document.querySelector('.sidebar-tree'),
  
  // 한글 뷰어 요소
  docName: document.getElementById('docName'),
  docTypeBadge: document.getElementById('docTypeBadge'),
  docPagesBadge: document.getElementById('docPagesBadge'),
  docSizeBadge: document.getElementById('docSizeBadge'),
  docModifiedDate: document.getElementById('docModifiedDate'),
  
  btnPrevPage: document.getElementById('btnPrevPage'),
  btnNextPage: document.getElementById('btnNextPage'),
  lblCurrentPage: document.getElementById('lblCurrentPage'),
  lblTotalPages: document.getElementById('lblTotalPages'),
  
  btnZoomOut: document.getElementById('btnZoomOut'),
  btnZoomIn: document.getElementById('btnZoomIn'),
  btnFitWidth: document.getElementById('btnFitWidth'),
  btnReloadDoc: document.getElementById('btnReloadDoc'),
  lblZoom: document.getElementById('lblZoom'),
  documentTabs: document.getElementById('documentTabs'),
  pageThumbnails: document.getElementById('pageThumbnails'),
  docSearchInput: document.getElementById('docSearchInput'),
  docSearchStatus: document.getElementById('docSearchStatus'),
  btnDocSearchPrev: document.getElementById('btnDocSearchPrev'),
  btnDocSearchNext: document.getElementById('btnDocSearchNext'),
  btnCopyDocumentText: document.getElementById('btnCopyDocumentText'),
  btnPrintDoc: document.getElementById('btnPrintDoc'),
  btnExportPdf: document.getElementById('btnExportPdf'),
  btnCancelPageRender: document.getElementById('btnCancelPageRender'),
  btnBookmarkPage: document.getElementById('btnBookmarkPage'),
  btnToggleBookmarks: document.getElementById('btnToggleBookmarks'),
  documentBookmarks: document.getElementById('documentBookmarks'),
  
  viewerViewport: document.getElementById('viewerViewport'),
  svgContainer: document.getElementById('svgContainer'),
  toast: document.getElementById('toast'),
  toastMessage: document.getElementById('toastMessage'),
  toastAction: document.getElementById('toastAction'),

  // [신규] 우클릭 컨텍스트 메뉴 및 툴바 매핑
  contextMenu: document.getElementById('contextMenu'),
  ctxCut: document.getElementById('ctxCut'),
  ctxCopy: document.getElementById('ctxCopy'),
  ctxRename: document.getElementById('ctxRename'),
  ctxDelete: document.getElementById('ctxDelete'),
  ctxOpen: document.getElementById('ctxOpen'),
  ctxPin: document.getElementById('ctxPin'),
  ctxCopyPath: document.getElementById('ctxCopyPath'),
  ctxProperties: document.getElementById('ctxProperties'),
  
  
  
  // [신규] 속성 보기 모달 매핑
  propertiesModal: document.getElementById('propertiesModal'),
  btnCloseProps: document.getElementById('btnCloseProps'),
  btnPropConfirm: document.getElementById('btnPropConfirm'),
  btnPropCancel: document.getElementById('btnPropCancel'),
  propFileName: document.getElementById('propFileName'),
  propFileType: document.getElementById('propFileType'),
  propFilePath: document.getElementById('propFilePath'),
  propFileSize: document.getElementById('propFileSize'),
  propFileMtime: document.getElementById('propFileMtime'),
  propTitleName: document.getElementById('propTitleName'),

  // 파일 작업 UI
  conflictModal: document.getElementById('conflictModal'),
  conflictMessage: document.getElementById('conflictMessage'),
  conflictList: document.getElementById('conflictList'),
  btnCloseConflict: document.getElementById('btnCloseConflict'),
  btnConflictOverwrite: document.getElementById('btnConflictOverwrite'),
  btnConflictSkip: document.getElementById('btnConflictSkip'),
  btnConflictRename: document.getElementById('btnConflictRename'),
  btnConflictCancel: document.getElementById('btnConflictCancel'),
  operationProgress: document.getElementById('operationProgress'),
  operationProgressLabel: document.getElementById('operationProgressLabel'),
  operationProgressPercent: document.getElementById('operationProgressPercent'),
  operationProgressBar: document.getElementById('operationProgressBar'),
  operationProgressCurrent: document.getElementById('operationProgressCurrent'),
  btnCancelOperation: document.getElementById('btnCancelOperation'),
  documentIndexProgress: document.getElementById('documentIndexProgress'),
  documentIndexProgressLabel: document.getElementById('documentIndexProgressLabel'),
  documentIndexProgressPercent: document.getElementById('documentIndexProgressPercent'),
  documentIndexProgressBar: document.getElementById('documentIndexProgressBar'),
  documentIndexProgressCurrent: document.getElementById('documentIndexProgressCurrent'),
  btnCancelDocumentIndex: document.getElementById('btnCancelDocumentIndex'),
  btnPauseDocumentIndex: document.getElementById('btnPauseDocumentIndex'),
  btnResumeDocumentIndex: document.getElementById('btnResumeDocumentIndex'),
  documentIndexSettings: document.getElementById('documentIndexSettings'),
  btnCloseDocumentIndexSettings: document.getElementById('btnCloseDocumentIndexSettings'),
  documentIndexAutoEnabled: document.getElementById('documentIndexAutoEnabled'),
  documentIndexInterval: document.getElementById('documentIndexInterval'),
  documentIndexConcurrency: document.getElementById('documentIndexConcurrency'),
  documentIndexDatabasePath: document.getElementById('documentIndexDatabasePath'),
  documentIndexWatchRoots: document.getElementById('documentIndexWatchRoots'),
  documentIndexExcludedRoots: document.getElementById('documentIndexExcludedRoots'),
  btnSaveDocumentIndexSettings: document.getElementById('btnSaveDocumentIndexSettings'),
  btnClearDocumentIndex: document.getElementById('btnClearDocumentIndex'),
  operationHistoryList: document.getElementById('operationHistoryList')
};

function loadDocumentBookmarks() {
  try {
    const raw = localStorage.getItem(DOCUMENT_BOOKMARK_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveDocumentBookmarks() {
  try {
    localStorage.setItem(DOCUMENT_BOOKMARK_STORAGE_KEY, JSON.stringify(state.documentBookmarks));
  } catch (error) {
    console.warn('문서 북마크 저장 실패:', error);
  }
}

function loadDocumentIndexRoots() {
  try {
    const raw = localStorage.getItem(DOCUMENT_INDEX_ROOTS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? [...new Set(parsed.map((root) => String(root || '').trim()).filter(Boolean))]
      : [];
  } catch {
    return [];
  }
}

function saveDocumentIndexRoots(roots) {
  state.documentIndexRoots = [...new Set((Array.isArray(roots) ? roots : [])
    .map((root) => String(root || '').trim())
    .filter(Boolean))];
  try {
    localStorage.setItem(DOCUMENT_INDEX_ROOTS_STORAGE_KEY, JSON.stringify(state.documentIndexRoots));
  } catch (error) {
    console.warn('臾몄꽌 ?됱씤 寃쎈줈 ????ㅽ뙣:', error);
  }
}

function getDocumentBookmarks(documentPath = state.activeFilePath) {
  return Array.isArray(state.documentBookmarks[documentPath])
    ? state.documentBookmarks[documentPath]
    : [];
}

function tabIdForPath(documentPath) {
  return String(documentPath || '').toLowerCase();
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function highlightSearchText(value, query) {
  const text = escapeHtml(value);
  const term = String(query || '').trim();
  if (!term) return text;
  const escapedTerm = escapeHtml(term).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`(${escapedTerm})`, 'giu'), '<mark>$1</mark>');
}

function getActiveDocumentTab() {
  return state.documentTabs.find((tab) => tab.id === state.activeTabId) || null;
}

function syncActiveDocumentTab() {
  const tab = getActiveDocumentTab();
  if (!tab) return;
  tab.currentPage = state.currentPage;
  tab.zoom = state.zoom;
  tab.zoomMode = state.zoomMode;
  tab.searchQuery = els.docSearchInput?.value || '';
  tab.searchMatches = state.documentSearchMatches;
  tab.documentText = state.documentText;
  tab.pageTexts = state.documentPageTexts;
}

// 3. 텍스트 너비 측정 헬퍼 (rhwp 라이브러리 연동 필수)
globalThis.measureTextWidth = (font, text) => {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  ctx.font = font;
  return ctx.measureText(text).width;
};

// 4. 알림 (Toast) 유틸리티
function showToast(message, isError = false, action = null) {
  if (!els.toast) {
    console.log(`[Toast] ${message} (isError: ${isError})`);
    return;
  }
  if (els.toastMessage) {
    els.toastMessage.textContent = message;
  } else {
    els.toast.textContent = message;
  }
  if (isError) {
    els.toast.classList.add('error');
  } else {
    els.toast.classList.remove('error');
  }

  if (els.toastAction) {
    if (action) {
      els.toastAction.textContent = action.label || '실행 취소';
      els.toastAction.classList.remove('hidden');
      els.toastAction.onclick = async () => {
        els.toastAction.classList.add('hidden');
        try {
          await action.onClick();
        } catch (error) {
          showToast(error.message || '실행 취소에 실패했습니다.', true);
        }
      };
    } else {
      els.toastAction.classList.add('hidden');
      els.toastAction.onclick = null;
    }
  }
  els.toast.classList.remove('hidden');
  
  if (els.toast.timeoutId) clearTimeout(els.toast.timeoutId);
  els.toast.timeoutId = setTimeout(() => {
    els.toast.classList.add('hidden');
  }, action ? 8000 : 2500);
}

// 5. 파일 용량 포맷팅 헬퍼
function formatBytes(bytes) {
  if (bytes === 0 || !bytes) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

// 6. 날짜 포맷팅 헬퍼
function formatDate(dateString) {
  if (!dateString) return '-';
  try {
    const d = new Date(dateString);
    if (isNaN(d.getTime())) return '-';
    return d.toLocaleString('ko-KR', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch (e) {
    return '-';
  }
}

// 6.2 초기 레이아웃 복원 및 기본 비율 세팅 함수
function initLayout() {
  const savedSidebarWidth = localStorage.getItem('hwplens_sidebar_width');
  const savedViewerWidth = localStorage.getItem('hwplens_viewer_width');
  const savedSidebarCollapsed = localStorage.getItem('hwplens_sidebar_collapsed');

  // 1. 좌측 탐색 창 접힘 상태 복원
  if (savedSidebarCollapsed === 'true') {
    els.sidebarTree.classList.add('collapsed-sidebar');
    els.btnToggleSidebar.classList.remove('active');
  } else {
    els.sidebarTree.classList.remove('collapsed-sidebar');
    els.btnToggleSidebar.classList.add('active');
  }

  // 2. 좌측 탐색 창 너비 설정
  let sidebarWidth = savedSidebarWidth ? parseInt(savedSidebarWidth, 10) : 260;
  if (sidebarWidth < 160) sidebarWidth = 160;
  if (sidebarWidth > 500) sidebarWidth = 500;
  els.sidebarTree.style.width = `${sidebarWidth}px`;

  // 3. 우측 미리보기 창 너비 설정
  let viewerWidth;
  const sidebarActualWidth = (savedSidebarCollapsed === 'true') ? 0 : sidebarWidth;
  if (savedViewerWidth) {
    viewerWidth = parseInt(savedViewerWidth, 10);
  } else {
    // 최초 실행 시 기본값: 화면 너비에서 좌측 창과 중앙 목록(450px)을 제외한 나머지 할당 (미리보기가 제일 크게 함)
    viewerWidth = window.innerWidth - sidebarActualWidth - 450;
  }

  // 중앙 영역 최소 80px 보장을 위한 미리보기 최대 너비 제한
  const maxViewerWidth = window.innerWidth - sidebarActualWidth - 80;
  if (viewerWidth < 0) viewerWidth = 0;
  if (viewerWidth > maxViewerWidth) viewerWidth = maxViewerWidth;

  els.viewerArea.style.width = `${viewerWidth}px`;
}

// 6.3 실제 파일 관리 조작(CRUD), 드래그 앤 드롭 및 윈도우 11 우클릭 기능 연동 함수군
function getOperationItemPath(item) {
  return typeof item === 'string' ? item : item && item.path;
}

function getOperationItemName(item) {
  return typeof item === 'string' ? item.split('\\').pop() : item && item.name;
}

function showConflictPolicyModal(conflicts) {
  return new Promise((resolve) => {
    state.conflictResolver = resolve;
    els.conflictMessage.textContent = `${conflicts.length}개 항목의 이름이 겹칩니다. 모든 충돌에 적용할 방법을 선택하십시오.`;
    els.conflictList.innerHTML = conflicts.map((conflict) => `
      <div class="conflict-list-item">
        <strong>${conflict.source.split('\\').pop()}</strong><br>
        대상: ${conflict.destination}
      </div>
    `).join('');
    els.conflictModal.classList.remove('hidden');
    lucide.createIcons();
  });
}

function finishConflictPolicy(policy) {
  if (!state.conflictResolver) return;
  const resolve = state.conflictResolver;
  state.conflictResolver = null;
  els.conflictModal.classList.add('hidden');
  resolve(policy);
}

function updateOperationProgress(progress, label = '파일 작업 중...') {
  if (!els.operationProgress) return;
  const percent = Number.isFinite(progress?.percent) ? progress.percent : 0;
  els.operationProgressLabel.textContent = label;
  els.operationProgressPercent.textContent = `${percent}%`;
  els.operationProgressBar.value = percent;
  els.operationProgressCurrent.textContent = progress?.current ? getOperationItemName(progress.current) : '';
  els.operationProgress.classList.remove('hidden');
}

function hideOperationProgress() {
  if (els.operationProgress) els.operationProgress.classList.add('hidden');
  state.operationJobId = null;
  state.operationCancelRequested = false;
}

async function undoFileOperation(token) {
  const res = await fetch('/api/file-operations/undo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || '실행 취소에 실패했습니다.');
  await explorePath(state.currentPath, true);
  showToast(data.errors?.length ? '일부 항목만 복원되었습니다.' : '휴지통에서 복원했습니다.', Boolean(data.errors?.length));
}

async function pollFileOperation(jobId, label) {
  const res = await fetch(`/api/file-operations/${encodeURIComponent(jobId)}`);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || '파일 작업 상태를 확인하지 못했습니다.');

  updateOperationProgress(data.progress, label);
  if (['queued', 'running'].includes(data.status)) {
    await new Promise((resolve) => setTimeout(resolve, 120));
    return pollFileOperation(jobId, label);
  }

  hideOperationProgress();
  if (data.status === 'cancelled') {
    showToast('파일 작업을 취소했습니다.');
    return data;
  }
  if (data.status === 'failed') {
    throw new Error(data.error || '파일 작업에 실패했습니다.');
  }

  await explorePath(state.currentPath, true);
  if (data.result?.errors?.length) {
    showToast(`${data.result.completed}개 완료, ${data.result.failed}개 실패`, true);
  } else if (data.undoToken) {
    showToast('항목을 휴지통으로 이동했습니다.', false, {
      label: '실행 취소',
      onClick: () => undoFileOperation(data.undoToken)
    });
  } else {
    showToast(label.replace(' 중...', ' 완료되었습니다.'));
  }
  return data;
}

async function startFileOperation(operation, items, destinationDir = null, label = '파일 작업 중...') {
  const itemList = (Array.isArray(items) ? items : [items])
    .map(getOperationItemPath)
    .filter(Boolean);
  if (itemList.length === 0) return null;

  const payload = {
    operation,
    items: itemList,
    destinationDir,
    conflictPolicy: 'prompt'
  };

  try {
    let res = await fetch('/api/file-operations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    let data = await res.json();

    if (res.status === 409 && data.conflicts) {
      const policy = await showConflictPolicyModal(data.conflicts);
      if (!policy) return null;
      payload.conflictPolicy = policy;
      res = await fetch('/api/file-operations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      data = await res.json();
    }

    if (!res.ok) throw new Error(data.error || '파일 작업을 시작하지 못했습니다.');
    state.operationJobId = data.jobId;
    updateOperationProgress({ percent: 0 }, label);
    return await pollFileOperation(data.jobId, label);
  } catch (error) {
    hideOperationProgress();
    showToast(error.message || '파일 작업에 실패했습니다.', true);
    return null;
  }
}

async function deleteFilePhysical(items) {
  const itemList = (Array.isArray(items) ? items : [items]).filter(Boolean);
  if (itemList.length === 0) return;
  const names = itemList.map(getOperationItemName).filter(Boolean);
  const summary = names.length === 1 ? names[0] : `${names[0]} 외 ${names.length - 1}개 항목`;
  if (!confirm(`선택한 항목을 휴지통으로 이동하시겠습니까?\n\n${summary}`)) return;

  const result = await startFileOperation('trash', itemList, null, '휴지통으로 이동 중...');
  const completedTrashPaths = new Set(result?.result?.undoEntries?.map((entry) => entry.originalPath) || []);
  if (result && state.activeFilePath && completedTrashPaths.has(state.activeFilePath)) {
    state.activeFile = null;
    state.activeFilePath = '';
    state.activeFileName = '';
    if (state.currentDoc) {
      try { state.currentDoc.free(); } catch (error) { /* ignore cleanup errors */ }
      state.currentDoc = null;
    }
    els.viewerContent.classList.add('hidden');
    els.welcomeScreen.classList.remove('hidden');
  }
  if (result) {
    itemList.forEach((item) => refreshParentTreeNode(getOperationItemPath(item)));
  }
}

async function openFileInSystem(filePath, appName = null) {
  try {
    const res = await fetch('/api/open-system', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: filePath, app: appName })
    });
    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.error || '실행 실패');
    }
    if (appName) {
      showToast(`${appName === 'code' ? 'VS Code' : '메모장'}을 호출하였습니다.`);
    } else {
      showToast('한글 프로그램을 호출하였습니다.');
    }
  } catch (err) {
    showToast(err.message, true);
  }
}

async function pasteFilePhysical(srcPaths, destDir, action) {
  const items = Array.isArray(srcPaths) ? srcPaths : [srcPaths];
  if (items.length === 0 || !destDir || destDir === 'drives') return;
  const result = await startFileOperation(
    action === 'copy' ? 'copy' : 'move',
    items,
    destDir,
    action === 'copy' ? '복사 중...' : '이동 중...'
  );
  if (result && action !== 'copy') {
    state.clipboard = { action: null, items: [] };
    updateToolbarClipboardButtons();
  }
  if (result) {
    items.forEach((item) => refreshParentTreeNode(getOperationItemPath(item)));
    refreshParentTreeNode(destDir);
  }
}

function refreshParentTreeNode(targetPath) {
  if (!targetPath || targetPath === 'drives') return;
  const parentPath = targetPath.substring(0, targetPath.lastIndexOf('\\')) || 'drives';
  
  const parentNode = document.querySelector(`.tree-node[data-path="${CSS.escape(parentPath)}"]`);
  if (parentNode) {
    parentNode.setAttribute('data-loaded', 'false');
    const childrenContainer = parentNode.nextElementSibling;
    if (childrenContainer && !childrenContainer.classList.contains('hidden')) {
      toggleFolderNode(parentNode, childrenContainer, parentPath);
    }
  }
}

// 클립보드에 복사/잘라내기 적용 헬퍼
function setClipboard(action, items, type) {
  const normalizedItems = (Array.isArray(items) ? items : [{ path: items, type }])
    .filter((item) => getOperationItemPath(item));
  state.clipboard = { action, items: normalizedItems };
  updateToolbarClipboardButtons();
  showToast(`${normalizedItems.length}개 항목을 ${action === 'copy' ? '복사' : '잘라내기'}했습니다.`);
}

function updateToolbarClipboardButtons() {
  const hasItem = state.clipboard.items.length > 0;
  if (hasItem) {
    els.btnPaste.classList.remove('disabled');
  } else {
    els.btnPaste.classList.add('disabled');
  }
}

function showPropertiesModal(targetInfo) {
  if (!targetInfo || targetInfo.type === 'none') return;
  
  const isFile = targetInfo.type === 'file';
  els.propTitleName.textContent = isFile ? '파일' : '폴더';
  els.propFileName.value = targetInfo.name || '';
  
  let extension = '';
  if (isFile) {
    extension = targetInfo.name.split('.').pop().toUpperCase();
    els.propFileType.textContent = `한글 문서 (.${extension.toLowerCase()})`;
    els.propFileApp.innerHTML = `<i data-lucide="external-link" class="inline-icon"></i> 한글 (${extension}) 프로그램`;
  } else {
    els.propFileType.textContent = '파일 폴더';
    els.propFileApp.innerHTML = `<i data-lucide="external-link" class="inline-icon"></i> Windows 탐색기`;
  }
  
  els.propFilePath.textContent = targetInfo.path || '';
  els.propFileSize.textContent = formatBytes(targetInfo.size || 0) + ` (${targetInfo.size || 0} Bytes)`;
  els.propFileMtime.textContent = formatDate(targetInfo.mtime) || '-';
  
  els.propertiesModal.classList.remove('hidden');
  lucide.createIcons();
}

function startInlineRename(rowEl, oldPath, oldName) {
  const nameCell = rowEl.querySelector('.file-name-txt');
  if (!nameCell) return;
  
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'inline-rename-input';
  input.value = oldName;
  
  nameCell.style.display = 'none';
  nameCell.parentNode.appendChild(input);
  input.focus();
  
  const dotIndex = oldName.lastIndexOf('.');
  if (dotIndex > 0) {
    input.setSelectionRange(0, dotIndex);
  } else {
    input.select();
  }
  
  let isSubmitted = false;
  const submitRename = async () => {
    if (isSubmitted) return;
    isSubmitted = true;
    
    const newName = input.value.trim();
    input.remove();
    nameCell.style.display = '';
    
    if (!newName || newName === oldName) return;
    
    const parentDir = oldPath.substring(0, oldPath.lastIndexOf('\\'));
    const newPath = parentDir + (parentDir.endsWith('\\') ? '' : '\\') + newName;
    
    try {
      const res = await fetch('/api/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ src: oldPath, dest: newPath })
      });
      
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || '이름 변경 실패');
      }
      
      showToast('이름이 변경되었습니다.');
      explorePath(state.currentPath);
      refreshParentTreeNode(oldPath);
    } catch (err) {
      showToast(err.message, true);
    }
  };
  
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitRename();
    } else if (e.key === 'Escape') {
      isSubmitted = true;
      input.remove();
      nameCell.style.display = '';
    }
  });
  
  input.addEventListener('blur', submitRename);
}

function isFavorite(itemPath) {
  return Boolean(itemPath && state.favorites.some((item) => item.path?.toLowerCase() === itemPath.toLowerCase()));
}

async function handlePinToggle() {
  const target = state.contextTarget;
  if (!target || target.type !== 'folder') return;

  try {
    const favorite = isFavorite(target.path);
    const res = await fetch(favorite
      ? `/api/favorites?path=${encodeURIComponent(target.path)}`
      : '/api/favorites', {
      method: favorite ? 'DELETE' : 'POST',
      headers: favorite ? undefined : { 'Content-Type': 'application/json' },
      body: favorite ? undefined : JSON.stringify({ path: target.path, name: target.name })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '즐겨찾기 처리에 실패했습니다.');
    state.favorites = data.favorites || [];
    buildQuickAccess(state.quickAccessHome, state.quickAccessFolders, state.quickAccessOneDrives, state.favorites);
    showToast(favorite ? '즐겨찾기에서 제거했습니다.' : '즐겨찾기에 추가했습니다.');
  } catch (error) {
    showToast(error.message || '즐겨찾기 처리에 실패했습니다.', true);
  } finally {
    els.contextMenu.classList.add('hidden');
  }
}

function showContextMenu(e, targetInfo) {
  e.preventDefault();
  const targetIsCurrentItem = Boolean(getCurrentItemByPath(targetInfo.path));
  if (!targetIsCurrentItem && !state.selectedPaths.includes(targetInfo.path)) {
    state.selectedPaths = [];
    state.selectionAnchorPath = null;
    applySelectionState();
  }
  state.contextTarget = targetInfo;
  
  const isFile = targetInfo.type === 'file';
  const isFolder = targetInfo.type === 'folder';
  const isNone = targetInfo.type === 'none';
  
  // 가로 버튼 제어
  document.getElementById('ctxCut').classList.toggle('disabled', isNone);
  document.getElementById('ctxCopy').classList.toggle('disabled', isNone);
  document.getElementById('ctxRename').classList.toggle('disabled', isNone);
  document.getElementById('ctxDelete').classList.toggle('disabled', isNone);
  
  // 세로 목록 메뉴 제어
  els.ctxOpen.classList.toggle('disabled', isNone);
  els.ctxPin.classList.toggle('disabled', !isFolder);
  const pinText = els.ctxPin.querySelector('.ctx-text');
  if (pinText) {
    pinText.textContent = isFavorite(targetInfo.path) ? '즐겨찾기에서 제거' : '즐겨찾기에 추가';
  }
  els.ctxCopyPath.classList.toggle('disabled', isNone);
  els.ctxProperties.classList.toggle('disabled', isNone);
  
  
  
  
  const menuWidth = 260;
  const menuHeight = 390;
  let posX = e.clientX;
  let posY = e.clientY;
  
  if (posX + menuWidth > window.innerWidth) posX = window.innerWidth - menuWidth - 10;
  if (posY + menuHeight > window.innerHeight) posY = window.innerHeight - menuHeight - 10;
  
  els.contextMenu.style.left = `${posX}px`;
  els.contextMenu.style.top = `${posY}px`;
  els.contextMenu.classList.remove('hidden');
  
  lucide.createIcons();
}

// 6.5 즐겨찾기 (Quick Access) 및 기본 폴더 바로가기 동적 생성 함수
function buildQuickAccess(homePath, homeFolders = [], onedrives = [], favorites = []) {
  const container = els.quickAccessContainer;
  if (!container) return;
  state.quickAccessHome = homePath;
  state.quickAccessFolders = homeFolders;
  state.quickAccessOneDrives = onedrives;
  state.favorites = Array.isArray(favorites) ? favorites : [];
  container.innerHTML = '';
  
  // 사용자 홈 폴더를 조상으로 삼는 표준 윈도우 절대 경로 조립
  const paths = {
    home: homePath,
    gallery: `${homePath}\\Pictures`,
    desktop: `${homePath}\\Desktop`,
    downloads: `${homePath}\\Downloads`,
    documents: `${homePath}\\Documents`,
    pictures: `${homePath}\\Pictures`,
    music: `${homePath}\\Music`,
    videos: `${homePath}\\Videos`
  };

  // [1구역] 홈, 갤러리
  createQuickAccessNode(container, { name: '홈', path: paths.home, icon: 'home', iconClass: 'home-icon' });
  createQuickAccessNode(container, { name: '갤러리', path: paths.gallery, icon: 'image', iconClass: 'gallery-icon' });
  
  const addedPaths = new Set();
  
  // 1순위: OS 환경 변수에서 감지된 실제 원드라이브 경로 바인딩 (다른 드라이브에 있더라도 매칭 가능)
  if (Array.isArray(onedrives) && onedrives.length > 0) {
    onedrives.forEach(od => {
      addedPaths.add(od.path.toLowerCase());
      createQuickAccessTreeLink(container, od.name, od.path, 'cloud', 'cloud-icon');
    });
  }
  
  // 2순위: 홈 디렉토리 내에 실제로 존재하는 OneDrive 폴더들 감지하여 백업 연동
  const onedriveFolders = homeFolders.filter(f => f.name.toLowerCase().startsWith('onedrive') || f.name.includes('OneDrive'));
  onedriveFolders.forEach(od => {
    if (!addedPaths.has(od.path.toLowerCase())) {
      addedPaths.add(od.path.toLowerCase());
      let displayName = od.name;
      if (od.name === 'OneDrive') {
        displayName = 'OneDrive - 개인';
      }
      createQuickAccessTreeLink(container, displayName, od.path, 'cloud', 'cloud-icon');
    }
  });

  // 구분선
  const divider = document.createElement('div');
  divider.className = 'sidebar-divider-h';
  container.appendChild(divider);

  // [2구역] 고정 즐겨찾기 폴더 리스트
  const pinItems = [
    { name: '바탕 화면', path: paths.desktop, icon: 'monitor', iconClass: 'desktop-icon' },
    { name: '다운로드', path: paths.downloads, icon: 'download', iconClass: 'downloads-icon' },
    { name: '문서', path: paths.documents, icon: 'file-text', iconClass: 'documents-icon' },
    { name: '사진', path: paths.pictures, icon: 'image', iconClass: 'pictures-icon' },
    { name: '음악', path: paths.music, icon: 'music', iconClass: 'music-icon' },
    { name: '동영상', path: paths.videos, icon: 'film', iconClass: 'videos-icon' }
  ];

  pinItems.forEach(item => {
    createQuickAccessNode(container, item);
  });

  const userFavorites = state.favorites.filter((item) => item && item.path);
  if (userFavorites.length > 0) {
    const favoriteDivider = document.createElement('div');
    favoriteDivider.className = 'sidebar-divider-h';
    container.appendChild(favoriteDivider);
    userFavorites.forEach((item) => {
      createQuickAccessNode(container, {
        name: item.name || item.path,
        path: item.path,
        icon: 'star',
        iconClass: 'favorite-icon',
        isUserFavorite: true
      });
    });
  }
}

function createQuickAccessNode(parent, item) {
  const nodeEl = document.createElement('div');
  nodeEl.className = 'tree-node';
  nodeEl.setAttribute('data-path', item.path);
  
  // 화살표 대신 윈도우 스타일 줄맞춤을 위한 보이지 않는 영역 스페이서
  const dummyArrow = document.createElement('span');
  dummyArrow.className = 'tree-toggle-arrow hidden-arrow';
  dummyArrow.innerHTML = '<i data-lucide="chevron-right"></i>';
  
  const iconEl = document.createElement('span');
  iconEl.className = `node-icon ${item.iconClass || ''}`;
  iconEl.innerHTML = `<i data-lucide="${item.icon}"></i>`;
  
  const textEl = document.createElement('span');
  textEl.className = 'node-text';
  textEl.textContent = item.name;
  
  nodeEl.appendChild(dummyArrow);
  nodeEl.appendChild(iconEl);
  nodeEl.appendChild(textEl);
  
  nodeEl.addEventListener('click', () => {
    document.querySelectorAll('.tree-node').forEach(el => el.classList.remove('active-path'));
    nodeEl.classList.add('active-path');
    explorePath(item.path);
  });

  // [신규] 우클릭 컨텍스트 메뉴
  nodeEl.addEventListener('contextmenu', (e) => {
    e.stopPropagation();
    showContextMenu(e, {
      type: 'folder',
      path: item.path,
      name: item.name,
      size: 0,
      mtime: null
    });
  });

  // [신규] 드래그 앤 드롭 수신
  nodeEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    nodeEl.classList.add('drag-over');
    e.dataTransfer.dropEffect = e.ctrlKey ? 'copy' : 'move';
  });

  nodeEl.addEventListener('dragleave', () => {
    nodeEl.classList.remove('drag-over');
  });

  nodeEl.addEventListener('drop', (e) => {
    e.preventDefault();
    nodeEl.classList.remove('drag-over');
    const srcPath = e.dataTransfer.getData('text/plain');
    const action = e.ctrlKey ? 'copy' : 'move';
    pasteFilePhysical(srcPath, item.path, action);
  });
  
  parent.appendChild(nodeEl);
}

function createQuickAccessTreeLink(parent, name, path, icon, iconClass) {
  const nodeFrame = document.createElement('div');
  nodeFrame.className = 'tree-node-frame';

  const nodeEl = document.createElement('div');
  nodeEl.className = 'tree-node';
  nodeEl.setAttribute('data-path', path);
  nodeEl.setAttribute('data-loaded', 'false');
  nodeEl.setAttribute('data-open', 'false');

  const arrowSpan = document.createElement('span');
  arrowSpan.className = 'tree-toggle-arrow';
  arrowSpan.innerHTML = '<i data-lucide="chevron-right"></i>';

  const iconEl = document.createElement('span');
  iconEl.className = `node-icon ${iconClass || ''}`;
  iconEl.innerHTML = `<i data-lucide="${icon}"></i>`;

  const textSpan = document.createElement('span');
  textSpan.className = 'node-text';
  textSpan.textContent = name;

  nodeEl.appendChild(arrowSpan);
  nodeEl.appendChild(iconEl);
  nodeEl.appendChild(textSpan);
  nodeFrame.appendChild(nodeEl);

  const childrenContainer = document.createElement('div');
  childrenContainer.className = 'tree-children-container hidden';
  nodeFrame.appendChild(childrenContainer);

  arrowSpan.addEventListener('click', async (e) => {
    e.stopPropagation();
    await toggleFolderNode(nodeEl, childrenContainer, path);
  });

  nodeEl.addEventListener('click', async () => {
    document.querySelectorAll('.tree-node').forEach(el => el.classList.remove('active-path'));
    nodeEl.classList.add('active-path');
    explorePath(path);
    await toggleFolderNode(nodeEl, childrenContainer, path);
  });

  // [신규] 우클릭 컨텍스트 메뉴
  nodeEl.addEventListener('contextmenu', (e) => {
    e.stopPropagation();
    showContextMenu(e, {
      type: 'folder',
      path: path,
      name: name,
      size: 0,
      mtime: null
    });
  });

  // [신규] 드래그 앤 드롭 수신
  nodeEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    nodeEl.classList.add('drag-over');
    e.dataTransfer.dropEffect = e.ctrlKey ? 'copy' : 'move';
  });

  nodeEl.addEventListener('dragleave', () => {
    nodeEl.classList.remove('drag-over');
  });

  nodeEl.addEventListener('drop', (e) => {
    e.preventDefault();
    nodeEl.classList.remove('drag-over');
    const srcPath = e.dataTransfer.getData('text/plain');
    const action = e.ctrlKey ? 'copy' : 'move';
    pasteFilePhysical(srcPath, path, action);
  });

  parent.appendChild(nodeFrame);
}

// 7. 계층 트리 생성 및 제어 로직
async function initDriveTree() {
  els.treeContainer.innerHTML = '';
  try {
    // 윈도우 드라이브 리스트 API 호출
    const res = await fetch('/api/explore?path=drives');
    if (!res.ok) throw new Error('드라이브를 조회하지 못했습니다.');
    
    const data = await res.json();
    
    data.folders.forEach(drive => {
      createTreeNode(els.treeContainer, drive.name, drive.path, true);
    });
  } catch (err) {
    console.error(err);
    els.treeContainer.innerHTML = `<div class="tree-loading" style="color:#ef4444;">드라이브 목록 로딩 오류</div>`;
  }
}

/**
 * 트리 노드 엘리먼트 동적 생성 함수
 */
function createTreeNode(parentContainer, name, path, isDrive = false) {
  // 노드 프레임 컨테이너
  const nodeFrame = document.createElement('div');
  nodeFrame.className = 'tree-node-frame';
  
  // 노드 헤더 (화살표, 아이콘, 텍스트)
  const nodeEl = document.createElement('div');
  nodeEl.className = 'tree-node';
  nodeEl.setAttribute('data-path', path);
  nodeEl.setAttribute('data-loaded', 'false');
  nodeEl.setAttribute('data-open', 'false');
  
  // 화살표 (초기 닫힘 상태: chevron-right)
  const arrowSpan = document.createElement('span');
  arrowSpan.className = 'tree-toggle-arrow';
  arrowSpan.innerHTML = '<i data-lucide="chevron-right"></i>';
  
  // 아이콘
  const iconName = isDrive ? 'hard-drive' : 'folder';
  const iconClass = isDrive ? 'node-icon drive-icon' : 'node-icon';
  const iconEl = document.createElement('span');
  iconEl.className = iconClass;
  iconEl.innerHTML = `<i data-lucide="${iconName}"></i>`;
  
  // 텍스트 (아이콘과 더 띄우기 위해 마진 적용 가능)
  const textSpan = document.createElement('span');
  textSpan.className = 'node-text';
  textSpan.textContent = name;
  textSpan.title = name;
  
  nodeEl.appendChild(arrowSpan);
  nodeEl.appendChild(iconEl);
  nodeEl.appendChild(textSpan);
  nodeFrame.appendChild(nodeEl);
  
  // 하위 자식 노드들을 담을 컨테이너
  const childrenContainer = document.createElement('div');
  childrenContainer.className = 'tree-children-container hidden';
  nodeFrame.appendChild(childrenContainer);
  
  // [이벤트 1] 화살표 클릭 시: 폴더 트리 열고 닫기 (동적 자식 렌더링 포함)
  arrowSpan.addEventListener('click', async (e) => {
    e.stopPropagation(); // 노드 클릭 이벤트 전파 차단
    await toggleFolderNode(nodeEl, childrenContainer, path);
  });
  
  // [이벤트 2] 노드 자체 클릭 시: 중앙 목록 뷰 갱신 및 내비게이션 + 열고 닫기 토글 연동
  nodeEl.addEventListener('click', async () => {
    // 트리 포커스 이동
    document.querySelectorAll('.tree-node').forEach(el => el.classList.remove('active-path'));
    nodeEl.classList.add('active-path');
    
    // 중앙 리스트 갱신
    explorePath(path);
    
    // 트리 계층 토글
    await toggleFolderNode(nodeEl, childrenContainer, path);
  });

  // [신규 이벤트] 우클릭 컨텍스트 메뉴
  nodeEl.addEventListener('contextmenu', (e) => {
    e.stopPropagation();
    document.querySelectorAll('.tree-node').forEach(el => el.classList.remove('active-path'));
    nodeEl.classList.add('active-path');
    showContextMenu(e, {
      type: isDrive ? 'drive' : 'folder',
      path: path,
      name: name,
      size: 0,
      mtime: null
    });
  });

  // [신규 이벤트] 드래그 앤 드롭 수신
  nodeEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    nodeEl.classList.add('drag-over');
    e.dataTransfer.dropEffect = e.ctrlKey ? 'copy' : 'move';
  });

  nodeEl.addEventListener('dragleave', () => {
    nodeEl.classList.remove('drag-over');
  });

  nodeEl.addEventListener('drop', (e) => {
    e.preventDefault();
    nodeEl.classList.remove('drag-over');
    const srcPath = e.dataTransfer.getData('text/plain');
    const action = e.ctrlKey ? 'copy' : 'move';
    pasteFilePhysical(srcPath, path, action);
  });
  
  parentContainer.appendChild(nodeFrame);
  lucide.createIcons({ attrs: { 'data-lucide': true } });
}

/**
 * 특정 트리 노드 확장/축소 토글
 */
async function toggleFolderNode(nodeEl, childrenContainer, path) {
  const isLoaded = nodeEl.getAttribute('data-loaded') === 'true';
  const isOpen = nodeEl.getAttribute('data-open') === 'true';
  const arrow = nodeEl.querySelector('.tree-toggle-arrow');
  
  if (isOpen) {
    // 닫기
    childrenContainer.classList.add('hidden');
    nodeEl.setAttribute('data-open', 'false');
    arrow.innerHTML = '<i data-lucide="chevron-right"></i>';
    lucide.createIcons({ attrs: { 'data-lucide': true } });
  } else {
    // 열기
    if (!isLoaded) {
      childrenContainer.innerHTML = `
        <div class="tree-loading">
          <div class="small-spinner"></div>
          <span>불러오는 중...</span>
        </div>
      `;
      childrenContainer.classList.remove('hidden');
      nodeEl.setAttribute('data-open', 'true');
      arrow.innerHTML = '<i data-lucide="chevron-down"></i>';
      lucide.createIcons({ attrs: { 'data-lucide': true } });
      
      try {
        const url = `/api/explore?path=${encodeURIComponent(path)}`;
        const res = await fetch(url);
        if (!res.ok) throw new Error();
        
        const data = await res.json();
        childrenContainer.innerHTML = '';
        
        if (data.folders.length === 0) {
          // 하위 폴더가 없으면 화살표 숨김 처리
          arrow.classList.add('hidden-arrow');
        } else {
          data.folders.forEach(subFolder => {
            createTreeNode(childrenContainer, subFolder.name, subFolder.path, false);
          });
        }
        nodeEl.setAttribute('data-loaded', 'true');
      } catch (err) {
        childrenContainer.innerHTML = `<div class="tree-loading" style="color:#ef4444;">조회 실패</div>`;
        nodeEl.setAttribute('data-open', 'false');
        arrow.innerHTML = '<i data-lucide="chevron-right"></i>';
        lucide.createIcons({ attrs: { 'data-lucide': true } });
      }
    } else {
      childrenContainer.classList.remove('hidden');
      nodeEl.setAttribute('data-open', 'true');
      arrow.innerHTML = '<i data-lucide="chevron-down"></i>';
      lucide.createIcons({ attrs: { 'data-lucide': true } });
    }
  }
}

// 8. 중앙 리스트 탐색 및 상태 동기화 함수
function startDirectoryWatcher(targetPath) {
  if (state.directoryEventSource) {
    state.directoryEventSource.close();
    state.directoryEventSource = null;
  }
  if (!targetPath || targetPath === 'drives') return;

  const source = new EventSource(`/api/watch?path=${encodeURIComponent(targetPath)}`);
  let refreshTimer = null;
  source.addEventListener('change', () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      if (state.currentPath === targetPath) {
        explorePath(targetPath, true);
      }
    }, 250);
  });
  source.addEventListener('resync', () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      if (state.currentPath === targetPath) explorePath(targetPath, true);
    }, 250);
  });
  source.addEventListener('error', () => {
    // EventSource automatically reconnects; keep the current list usable meanwhile.
  });
  state.directoryEventSource = source;
}

async function explorePath(targetPath = '', isHistoryAction = false) {
  const previousPath = state.currentPath;
  // 히스토리 트래킹
  if (!isHistoryAction && state.currentPath) {
    state.historyBack.push(state.currentPath);
    state.historyForward = []; // 새 탐색 발생 시 포워드 히스토리 초기화
  }
  
  els.fileListBody.innerHTML = `
    <tr>
      <td colspan="1" class="table-empty-message">
        <div class="small-spinner" style="display:inline-block; margin-right:8px; vertical-align:middle;"></div>
        파일 및 폴더 읽는 중...
      </td>
    </tr>
  `;
  
  try {
    const url = `/api/explore?path=${encodeURIComponent(targetPath)}`;
    const res = await fetch(url);
    if (!res.ok) {
      const errData = await res.json();
      throw new Error(errData.error || '폴더 정보를 불러오지 못했습니다.');
    }
    
    const data = await res.json();
    state.currentPath = data.currentPath;
    
    // 캐시 저장
    state.currentFolders = data.folders;
    state.currentFiles = data.files;
    if (previousPath !== data.currentPath) {
      state.selectedPaths = [];
      state.selectionAnchorPath = null;
    } else {
      const availablePaths = new Set([...data.folders, ...data.files].map((item) => item.path));
      state.selectedPaths = state.selectedPaths.filter((itemPath) => availablePaths.has(itemPath));
      if (state.selectionAnchorPath && !availablePaths.has(state.selectionAnchorPath)) {
        state.selectionAnchorPath = state.selectedPaths[0] || null;
      }
    }
    startDirectoryWatcher(data.currentPath);
    
    // 네비게이션 버튼 활성화 체크
    updateNavigationButtons();
    
    // 브레드크럼 주소 업데이트
    renderBreadcrumb(data.currentPath);
    
    // 상세 테이블 데이터 출력
    renderFileListTable(sortItems(state.currentFolders), sortItems(state.currentFiles));
    
    // 좌측 트리 뷰 활성화 상태 동기화 (트리에 노드가 있다면)
    syncTreeActiveState(data.currentPath);
    
  } catch (err) {
    console.error(err);
    showToast(err.message, true);
    els.fileListBody.innerHTML = `
      <tr>
        <td colspan="1" class="table-empty-message" style="color:#ef4444;">
          <i data-lucide="alert-circle" style="vertical-align:middle; margin-right:6px;"></i>
          오류: ${err.message}
        </td>
      </tr>
    `;
    lucide.createIcons();
  }
}

/**
 * 네비게이션 버튼들의 활성 상태 갱신
 */
function updateNavigationButtons() {
  // 뒤로가기
  if (state.historyBack.length > 0) {
    els.btnBack.classList.remove('disabled');
  } else {
    els.btnBack.classList.add('disabled');
  }
  
  // 앞으로가기
  if (state.historyForward.length > 0) {
    els.btnForward.classList.remove('disabled');
  } else {
    els.btnForward.classList.add('disabled');
  }
  
  // 상위 폴더 단추
  if (!state.currentPath || state.currentPath === 'drives') {
    els.btnUp.classList.add('disabled');
  } else {
    els.btnUp.classList.remove('disabled');
  }
}

/**
 * 윈도우 11 스타일 브레드크럼(주소창) 렌더링
 */
function renderBreadcrumb(pathString) {
  els.breadcrumbList.innerHTML = '';
  
  // 루트 (내 PC)
  const rootItem = document.createElement('span');
  rootItem.className = 'breadcrumb-item';
  rootItem.textContent = '내 PC';
  rootItem.addEventListener('click', () => explorePath('drives'));
  els.breadcrumbList.appendChild(rootItem);
  
  if (!pathString || pathString === 'drives') {
    els.addressInput.value = '내 PC';
    return;
  }
  
  els.addressInput.value = pathString;
  
  // 경로 슬라이싱 (윈도우 기준 백슬래시 분리)
  const parts = pathString.split('\\').filter(p => p !== '');
  
  parts.forEach((part, index) => {
    // 구분선 삽입
    const separator = document.createElement('span');
    separator.className = 'breadcrumb-separator';
    separator.innerHTML = '<i data-lucide="chevron-right"></i>';
    els.breadcrumbList.appendChild(separator);
    
    // 경로 조각 이름 파싱 (드라이브 명칭 보완)
    let displayName = part;
    if (index === 0 && part.endsWith(':')) {
      displayName = `로컬 디스크 (${part})`;
    }
    
    const item = document.createElement('span');
    item.className = 'breadcrumb-item';
    item.textContent = displayName;
    
    // 해당 시점까지의 조각 경로 조립
    const targetPath = parts.slice(0, index + 1).join('\\') + (index === 0 ? '\\' : '');
    item.addEventListener('click', () => explorePath(targetPath));
    
    els.breadcrumbList.appendChild(item);
  });
  
  lucide.createIcons({ attrs: { 'data-lucide': true } });
}

/**
 * 좌측 트리의 활성 액티브 상태 및 경로 매칭 동기화
 */
function syncTreeActiveState(pathString) {
  document.querySelectorAll('.tree-node').forEach(node => {
    if (node.getAttribute('data-path') === pathString) {
      node.classList.add('active-path');
      
      // 조상 트리 노드들을 전부 보이도록 펼침
      let parentFrame = node.closest('.tree-node-frame')?.parentElement?.closest('.tree-node-frame');
      while (parentFrame) {
        const parentNode = parentFrame.querySelector('.tree-node');
        const parentChildren = parentFrame.querySelector('.tree-children-container');
        if (parentNode && parentChildren && parentChildren.classList.contains('hidden')) {
          parentChildren.classList.remove('hidden');
          parentNode.setAttribute('data-open', 'true');
          const parentArrow = parentNode.querySelector('.tree-toggle-arrow');
          if (parentArrow) {
            parentArrow.innerHTML = '<i data-lucide="chevron-down"></i>';
          }
        }
        parentFrame = parentFrame.parentElement?.closest('.tree-node-frame');
      }
      lucide.createIcons({ attrs: { 'data-lucide': true } });
    } else {
      node.classList.remove('active-path');
    }
  });
}

// [신규] 정렬 헬퍼 함수
function sortItems(items) {
  return items.slice().sort((a, b) => {
    let valA, valB;
    if (state.sortField === 'name') {
      valA = (a.name || '').toLowerCase();
      valB = (b.name || '').toLowerCase();
    } else if (state.sortField === 'date') {
      valA = new Date(a.mtime || 0).getTime();
      valB = new Date(b.mtime || 0).getTime();
    } else if (state.sortField === 'size') {
      valA = a.size || 0;
      valB = b.size || 0;
    } else if (state.sortField === 'type') {
      valA = a.type === 'folder' ? 0 : 1;
      valB = b.type === 'folder' ? 0 : 1;
      if (valA === valB) {
        valA = (a.name || '').toLowerCase();
        valB = (b.name || '').toLowerCase();
      }
    }
    
    if (valA < valB) return state.sortOrder === 'asc' ? -1 : 1;
    if (valA > valB) return state.sortOrder === 'asc' ? 1 : -1;
    return 0;
  });
}

// 9. 중앙 상세 정보 테이블 데이터 렌더링
function renderFileListTable(folders, files) {
  // 기존 동적 그리드 컨테이너 정리
  const tableEl = document.querySelector('.explorer-table');
  const wrapperEl = document.querySelector('.list-table-wrapper');
  let gridEl = document.getElementById('fileListGrid');
  
  if (state.viewMode === 'details') {
    // 테이블 뷰 활성화
    if (gridEl) gridEl.remove();
    tableEl.classList.remove('hidden');
    els.fileListBody.innerHTML = '';
  } else {
    // 그리드 뷰 활성화
    tableEl.classList.add('hidden');
    if (!gridEl) {
      gridEl = document.createElement('div');
      gridEl.id = 'fileListGrid';
      wrapperEl.appendChild(gridEl);
    }
    gridEl.className = `explorer-grid view-${state.viewMode}`;
    gridEl.innerHTML = '';
  }

  const totalCount = folders.length + files.length;
  els.itemsCountLabel.textContent = `${totalCount}개 항목`;
  
  if (totalCount === 0) {
    if (state.viewMode === 'details') {
      els.fileListBody.innerHTML = `
        <tr>
          <td colspan="1" class="table-empty-message">
            폴더가 비어 있습니다.
          </td>
        </tr>
      `;
    } else {
      gridEl.innerHTML = `
        <div class="table-empty-message" style="width: 100%;">
          폴더가 비어 있습니다.
        </div>
      `;
    }
    return;
  }
  
  // [1] 폴더 렌더링
  folders.forEach(folder => {
    let el;
    if (state.viewMode === 'details') {
      el = document.createElement('tr');
      el.setAttribute('data-type', 'folder');
      el.setAttribute('data-path', folder.path);
      el.draggable = true;
      el.innerHTML = `
        <td class="col-name">
          <div class="name-cell-content">
            <span class="folder-icon"><i data-lucide="folder"></i></span>
            <span class="file-name-txt">${folder.name}</span>
          </div>
        </td>
      `;
    } else {
      el = document.createElement('div');
      el.className = 'grid-item';
      el.setAttribute('data-type', 'folder');
      el.setAttribute('data-path', folder.path);
      el.draggable = true;
      
      if (state.viewMode === 'tile') {
        el.innerHTML = `
          <span class="folder-icon" style="color: #ffb020;"><i data-lucide="folder"></i></span>
          <div class="tile-info-block">
            <span class="file-name-txt" title="${folder.name}">${folder.name}</span>
            <span class="tile-sub-txt">파일 폴더</span>
          </div>
        `;
      } else if (state.viewMode === 'content') {
        el.innerHTML = `
          <span class="folder-icon" style="color: #ffb020;"><i data-lucide="folder"></i></span>
          <div class="content-info-block">
            <span class="file-name-txt" title="${folder.name}">${folder.name}</span>
            <div class="content-sub-row">
              <span>유형: 파일 폴더</span>
            </div>
          </div>
        `;
      } else {
        el.innerHTML = `
          <span class="folder-icon" style="color: #ffb020;"><i data-lucide="folder"></i></span>
          <span class="file-name-txt" title="${folder.name}">${folder.name}</span>
        `;
      }
    }
    
    // 폴더 이벤트 바인딩
    el.addEventListener('click', (e) => {
      toggleItemSelection(el, e);
    });
    
    el.addEventListener('dblclick', () => {
      explorePath(folder.path);
    });
    
    el.addEventListener('contextmenu', (e) => {
      e.stopPropagation();
      if (!state.selectedPaths.includes(folder.path)) {
        setSelectedRow(el);
      }
      showContextMenu(e, {
        type: 'folder',
        path: folder.path,
        name: folder.name,
        size: 0,
        mtime: null
      });
    });

    el.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', folder.path);
      e.dataTransfer.setData('item-type', 'folder');
      e.dataTransfer.effectAllowed = 'copyMove';
    });

    el.addEventListener('dragover', (e) => {
      e.preventDefault();
      el.classList.add('drag-over');
      e.dataTransfer.dropEffect = e.ctrlKey ? 'copy' : 'move';
    });

    el.addEventListener('dragleave', () => {
      el.classList.remove('drag-over');
    });

    el.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      el.classList.remove('drag-over');
      const srcPath = e.dataTransfer.getData('text/plain');
      const action = e.ctrlKey ? 'copy' : 'move';
      pasteFilePhysical(srcPath, folder.path, action);
    });
    
    if (state.viewMode === 'details') {
      els.fileListBody.appendChild(el);
    } else {
      gridEl.appendChild(el);
    }
  });
  
  // [2] 파일 렌더링
  files.forEach(file => {
    let el;
    const extension = file.name.split('.').pop().toUpperCase();
    
    if (state.viewMode === 'details') {
      el = document.createElement('tr');
      el.setAttribute('data-type', 'file');
      el.setAttribute('data-path', file.path);
      el.draggable = true;
      el.innerHTML = `
        <td class="col-name">
          <div class="name-cell-content">
            <span class="hwp-icon" style="display:flex; align-items:center;">
              <svg viewBox="0 0 24 24" style="width: 22px; height: 22px; flex-shrink: 0;" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M4 2C4 1.44772 4.44772 1 5 1H15L20 6V22C20 22.5523 19.5523 23 19 23H5C4.44772 23 4 22.5523 4 22V2Z" fill="#00A8FF"/>
                <path d="M15 1L20 6H16C15.4477 6 15 5.55228 15 5V1Z" fill="#B3E5FC"/>
                <text x="11.5" y="16.5" fill="white" font-size="11" font-family="'Malgun Gothic', 'Apple SD Gothic Neo', sans-serif" font-weight="bold" text-anchor="middle">한</text>
              </svg>
            </span>
            <span class="file-name-txt">${file.name}</span>
          </div>
        </td>
      `;
    } else {
      el = document.createElement('div');
      el.className = 'grid-item';
      el.setAttribute('data-type', 'file');
      el.setAttribute('data-path', file.path);
      el.draggable = true;
      
      const hwpSvg = `
        <span class="hwp-icon" style="display:flex; align-items:center; flex-shrink:0;">
          <svg viewBox="0 0 24 24" style="width:100%; height:100%;" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path d="M4 2C4 1.44772 4.44772 1 5 1H15L20 6V22C20 22.5523 19.5523 23 19 23H5C4.44772 23 4 22.5523 4 22V2Z" fill="#00A8FF"/>
            <path d="M15 1L20 6H16C15.4477 6 15 5.55228 15 5V1Z" fill="#B3E5FC"/>
            <text x="11.5" y="16.5" fill="white" font-size="11" font-family="'Malgun Gothic', 'Apple SD Gothic Neo', sans-serif" font-weight="bold" text-anchor="middle">한</text>
          </svg>
        </span>
      `;
      
      if (state.viewMode === 'tile') {
        el.innerHTML = `
          ${hwpSvg}
          <div class="tile-info-block">
            <span class="file-name-txt" title="${file.name}">${file.name}</span>
            <span class="tile-sub-txt">${extension} 문서 - ${formatBytes(file.size)}</span>
          </div>
        `;
      } else if (state.viewMode === 'content') {
        el.innerHTML = `
          ${hwpSvg}
          <div class="content-info-block">
            <span class="file-name-txt" title="${file.name}">${file.name}</span>
            <div class="content-sub-row">
              <span>유형: ${extension} 문서</span>
              <span>수정일: ${formatDate(file.mtime)}</span>
              <span>크기: ${formatBytes(file.size)}</span>
            </div>
          </div>
        `;
      } else {
        let iconHtml = hwpSvg;
        let isThumbnailMode = (state.viewMode === 'extra-large' || state.viewMode === 'large');
        
        if (isThumbnailMode && (extension === 'HWP' || extension === 'HWPX')) {
          iconHtml = `<div class="hwp-thumbnail-wrapper loading"></div>`;
        }
        
        el.innerHTML = `
          ${iconHtml}
          <span class="file-name-txt" title="${file.name}">${file.name}</span>
        `;
        
        if (thumbnailObserver && isThumbnailMode && (extension === 'HWP' || extension === 'HWPX')) {
          thumbnailObserver.observe(el);
        }
      }
    }
    
    // 파일 이벤트 바인딩
    el.addEventListener('click', (e) => {
      toggleItemSelection(el, e);
      if (!e.ctrlKey && !e.metaKey && !e.shiftKey) {
        openHwpFile(file);
      }
    });
    
    el.addEventListener('dblclick', () => {
      openFileInSystem(file.path);
    });
    
    el.addEventListener('contextmenu', (e) => {
      e.stopPropagation();
      if (!state.selectedPaths.includes(file.path)) {
        setSelectedRow(el);
      }
      showContextMenu(e, {
        type: 'file',
        path: file.path,
        name: file.name,
        size: file.size,
        mtime: file.mtime
      });
    });

    el.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', file.path);
      e.dataTransfer.setData('item-type', 'file');
      e.dataTransfer.effectAllowed = 'copyMove';
    });
    
    if (state.viewMode === 'details') {
      els.fileListBody.appendChild(el);
    } else {
      gridEl.appendChild(el);
    }
  });
  
  lucide.createIcons({ attrs: { 'data-lucide': true } });
  applySelectionState();
}

function getListElements() {
  return Array.from(document.querySelectorAll('.explorer-table tbody tr[data-path], .grid-item[data-path]'));
}

function getCurrentItemByPath(itemPath) {
  const folder = state.currentFolders.find((item) => item.path === itemPath);
  if (folder) return { ...folder, type: 'folder' };
  const file = state.currentFiles.find((item) => item.path === itemPath);
  if (file) return { ...file, type: 'file' };
  return null;
}

function getSelectedItems() {
  return state.selectedPaths.map(getCurrentItemByPath).filter(Boolean);
}

function applySelectionState() {
  const selected = new Set(state.selectedPaths);
  getListElements().forEach((element) => {
    element.classList.toggle('active-row', selected.has(element.dataset.path));
  });

  const hasSelection = state.selectedPaths.length > 0;
  [els.btnCut, els.btnCopy, els.btnRename, els.btnDelete].forEach((button) => {
    if (button) button.classList.toggle('disabled', !hasSelection);
  });
  if (els.btnRename) {
    els.btnRename.classList.toggle('disabled', state.selectedPaths.length !== 1);
  }
}

function toggleItemSelection(rowEl, event = {}) {
  const itemPath = rowEl?.dataset?.path;
  if (!itemPath) return;

  const visiblePaths = getListElements().map((element) => element.dataset.path);
  const isRangeSelection = event.shiftKey && state.selectionAnchorPath && visiblePaths.includes(state.selectionAnchorPath);
  const isToggleSelection = event.ctrlKey || event.metaKey;

  if (isRangeSelection) {
    const anchorIndex = visiblePaths.indexOf(state.selectionAnchorPath);
    const targetIndex = visiblePaths.indexOf(itemPath);
    const start = Math.min(anchorIndex, targetIndex);
    const end = Math.max(anchorIndex, targetIndex);
    state.selectedPaths = visiblePaths.slice(start, end + 1);
  } else if (isToggleSelection) {
    if (state.selectedPaths.includes(itemPath)) {
      state.selectedPaths = state.selectedPaths.filter((path) => path !== itemPath);
    } else {
      state.selectedPaths = [...state.selectedPaths, itemPath];
    }
    state.selectionAnchorPath = itemPath;
  } else {
    state.selectedPaths = [itemPath];
    state.selectionAnchorPath = itemPath;
  }

  applySelectionState();
}

function setSelectedRow(rowEl) {
  const itemPath = rowEl?.dataset?.path;
  if (!itemPath) return;
  state.selectedPaths = [itemPath];
  state.selectionAnchorPath = itemPath;
  applySelectionState();
  document.querySelectorAll('.explorer-table tbody tr, .grid-item').forEach(r => r.classList.remove('active-row'));
  rowEl.classList.add('active-row');
  
  // 툴바 명령어 단추 가상 활성화 (기능 설명 토스트를 띄우기 위함)
  const isSelected = true;
  if (isSelected) {
    els.btnCut.classList.remove('disabled');
    els.btnCopy.classList.remove('disabled');
    els.btnRename.classList.remove('disabled');
    els.btnDelete.classList.remove('disabled');
  }
}

// 10. 우측 한글 문서 미리보기 렌더링
function renderErrorState(errorMessage) {
  els.svgContainer.innerHTML = `
    <div style="padding: 40px 24px; text-align: center; color: #dc2626; background: #fff5f5; border: 1px solid #ffc9c9; border-radius: 6px; box-shadow: 0 4px 12px rgba(0,0,0,0.08); max-width: 340px; margin: 30px auto; display: flex; flex-direction: column; align-items: center; gap: 12px;">
      <i data-lucide="alert-triangle" style="width: 36px; height: 36px; color: #fa5252;"></i>
      <h4 style="margin: 0; font-size: 15px; font-weight: 600; color: #c92a2a;">문서 로드 실패</h4>
      <p style="margin: 0; font-size: 12px; color: #495057; line-height: 1.5; word-break: break-all;">${errorMessage}</p>
      <p style="margin: 0; font-size: 11px; color: #868e96; line-height: 1.4;">파일이 손상되었거나 일시적인 파싱 오류가 발생했을 수 있습니다.</p>
    </div>
  `;
  lucide.createIcons();
}

function abortPageRendering() {
  if (state.pageRenderAbortController) {
    state.pageRenderAbortController.abort();
    state.pageRenderAbortController = null;
  }
  if (state.pageObserver) {
    state.pageObserver.disconnect();
    state.pageObserver = null;
  }
  if (state.pageThumbnailObserver) {
    state.pageThumbnailObserver.disconnect();
    state.pageThumbnailObserver = null;
  }
  state.pageRenderQueue = [];
  state.pageRendering = false;
  state.pageRenderCache.clear();
  if (state.pageRenderTimer) {
    clearTimeout(state.pageRenderTimer);
    state.pageRenderTimer = null;
  }
}

function getSvgRatio(svg) {
  if (!svg) return state.pageRatio || 1.414;
  let width = 0;
  let height = 0;
  if (svg.viewBox && svg.viewBox.baseVal) {
    width = Number(svg.viewBox.baseVal.width) || 0;
    height = Number(svg.viewBox.baseVal.height) || 0;
  }
  if (!width || !height) {
    width = parseFloat(svg.getAttribute('width')) || 0;
    height = parseFloat(svg.getAttribute('height')) || 0;
  }
  return width > 0 && height > 0 ? height / width : (state.pageRatio || 1.414);
}

function getPageCard(index) {
  return els.svgContainer?.querySelector('.hwp-page-card[data-page-index="' + index + '"]') || null;
}

function getPageThumbnail(index) {
  return els.pageThumbnails?.querySelector('.page-thumbnail[data-page-index="' + index + '"]') || null;
}

function createPageCard(index) {
  const card = document.createElement('div');
  card.className = 'hwp-page-card page-placeholder';
  card.setAttribute('data-page-index', index);
  card.setAttribute('data-rendered', 'false');
  card.innerHTML = '<span class="page-placeholder-label">쪽 ' + (index + 1) + ' 불러오는 중...</span>';
  return card;
}

function evictFarRenderedPages() {
  if (!state.currentDoc || !els.svgContainer) return 0;
  let evictedCount = 0;
  const currentPage = Number(state.currentPage) || 0;

  els.svgContainer.querySelectorAll('.hwp-page-card[data-rendered="true"]').forEach((card) => {
    const pageIndex = Number(card.dataset.pageIndex);
    if (!Number.isInteger(pageIndex)) return;
    if (Math.abs(pageIndex - currentPage) <= PAGE_RENDER_CACHE_RADIUS) return;

    card.className = 'hwp-page-card page-placeholder';
    card.dataset.rendered = 'false';
    card.innerHTML = '<span class="page-placeholder-label">쪽 ' + (pageIndex + 1) + ' 불러오는 중...</span>';
    state.pageRenderCache.delete(pageIndex);
    evictedCount += 1;
  });

  return evictedCount;
}

function renderPageCard(index, signal = state.pageRenderAbortController?.signal) {
  if (!state.currentDoc || signal?.aborted) return false;
  const card = getPageCard(index);
  if (!card) return false;
  if (card.dataset.rendered === 'true') {
    state.pageRenderCache.set(Number(index), Date.now());
    return true;
  }
  try {
    const svgContent = state.currentDoc.renderPageSvg(index);
    if (signal?.aborted) return false;
    card.className = 'hwp-page-card';
    card.innerHTML = svgContent;
    card.dataset.rendered = 'true';
    state.pageRenderCache.set(Number(index), Date.now());
    const svg = card.querySelector('svg');
    if (svg && index === 0) state.pageRatio = getSvgRatio(svg);
    applyZoom();
    highlightDocumentSearchPages();
    return true;
  } catch (error) {
    card.className = 'hwp-page-card page-render-error';
    card.dataset.rendered = 'error';
    card.textContent = '쪽 ' + (index + 1) + '을 렌더링하지 못했습니다.';
    console.warn('페이지 렌더링 실패:', index, error);
    return false;
  }
}

function processPageRenderQueue() {
  if (state.pageRendering || state.pageRenderQueue.length === 0) return;
  if (!state.pageRenderAbortController || state.pageRenderAbortController.signal.aborted) return;
  const index = state.pageRenderQueue.shift();
  state.pageRendering = true;
  const signal = state.pageRenderAbortController.signal;
  Promise.resolve().then(() => renderPageCard(index, signal)).finally(() => {
    state.pageRendering = false;
    if (!signal.aborted) {
      state.pageRenderTimer = setTimeout(() => {
        state.pageRenderTimer = null;
        processPageRenderQueue();
      }, 0);
    }
  });
}

function enqueuePageRender(index) {
  const pageIndex = Number(index);
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= state.totalPages) return;
  const card = getPageCard(pageIndex);
  if (!card || card.dataset.rendered === 'true' || card.dataset.rendered === 'error') return;
  if (!state.pageRenderAbortController || state.pageRenderAbortController.signal.aborted) {
    state.pageRenderAbortController = new AbortController();
    initPageObserver();
  }
  if (!state.pageRenderQueue.includes(pageIndex)) state.pageRenderQueue.push(pageIndex);
  processPageRenderQueue();
}

function cancelPageRendering() {
  if (!state.pageRenderAbortController) return;
  state.pageRenderAbortController.abort();
  state.pageRenderAbortController = null;
  state.pageRenderQueue = [];
  state.pageRendering = false;
  if (state.pageRenderTimer) {
    clearTimeout(state.pageRenderTimer);
    state.pageRenderTimer = null;
  }
  if (state.pageObserver) {
    state.pageObserver.disconnect();
    state.pageObserver = null;
  }
  showToast('페이지 렌더링을 중지했습니다. 다시 스크롤하면 이어서 렌더링합니다.');
}

function initPageObserver() {
  if (!els.viewerViewport || !els.svgContainer || !('IntersectionObserver' in window)) {
    document.querySelectorAll('.hwp-page-card').forEach((card) => enqueuePageRender(card.dataset.pageIndex));
    return;
  }
  if (state.pageObserver) state.pageObserver.disconnect();
  state.pageObserver = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (entry.isIntersecting) enqueuePageRender(entry.target.dataset.pageIndex);
    });
  }, { root: els.viewerViewport, rootMargin: '420px 0px', threshold: 0.01 });
  document.querySelectorAll('.hwp-page-card').forEach((card) => state.pageObserver.observe(card));
}

function renderPageThumbnail(index) {
  if (!state.currentDoc) return;
  const thumbnail = getPageThumbnail(index);
  if (!thumbnail || thumbnail.dataset.rendered === 'true') return;
  try {
    const svg = state.currentDoc.renderPageSvg(index);
    thumbnail.innerHTML = svg + '<span class="page-thumbnail-number">' + (index + 1) + '</span>';
    thumbnail.dataset.rendered = 'true';
  } catch (error) {
    thumbnail.textContent = '실패';
    thumbnail.dataset.rendered = 'error';
    console.warn('페이지 썸네일 실패:', index, error);
  }
}

function initPageThumbnailObserver() {
  if (!els.pageThumbnails || !('IntersectionObserver' in window)) {
    document.querySelectorAll('.page-thumbnail').forEach((thumbnail) => renderPageThumbnail(thumbnail.dataset.pageIndex));
    return;
  }
  if (state.pageThumbnailObserver) state.pageThumbnailObserver.disconnect();
  state.pageThumbnailObserver = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (entry.isIntersecting) renderPageThumbnail(entry.target.dataset.pageIndex);
    });
  }, { root: els.pageThumbnails, rootMargin: '80px', threshold: 0.01 });
  document.querySelectorAll('.page-thumbnail').forEach((thumbnail) => state.pageThumbnailObserver.observe(thumbnail));
}

function renderPageThumbnails() {
  if (!els.pageThumbnails) return;
  if (state.pageThumbnailObserver) state.pageThumbnailObserver.disconnect();
  els.pageThumbnails.innerHTML = '';
  for (let index = 0; index < state.totalPages; index += 1) {
    const thumbnail = document.createElement('button');
    thumbnail.type = 'button';
    thumbnail.className = 'page-thumbnail';
    thumbnail.dataset.pageIndex = index;
    thumbnail.dataset.rendered = 'false';
    thumbnail.title = '쪽 ' + (index + 1) + '로 이동';
    thumbnail.textContent = String(index + 1);
    thumbnail.addEventListener('click', () => scrollToDocumentPage(index));
    els.pageThumbnails.appendChild(thumbnail);
  }
  initPageThumbnailObserver();
  updatePageThumbnails();
}

function updatePageThumbnails() {
  document.querySelectorAll('.page-thumbnail').forEach((thumbnail) => {
    thumbnail.classList.toggle('active', Number(thumbnail.dataset.pageIndex) === state.currentPage);
  });
}

function scrollToDocumentPage(index) {
  const pageIndex = Math.max(0, Math.min(Number(index) || 0, state.totalPages - 1));
  const card = getPageCard(pageIndex);
  if (!card) return;
  card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  state.currentPage = pageIndex;
  evictFarRenderedPages();
  enqueuePageRender(pageIndex);
  updatePageIndicatorAndButtons();
}

function renderDocumentTabs() {
  if (!els.documentTabs) return;
  els.documentTabs.innerHTML = '';
  if (state.documentTabs.length === 0) {
    els.documentTabs.classList.add('hidden');
    return;
  }
  els.documentTabs.classList.remove('hidden');
  state.documentTabs.forEach((tab) => {
    const tabButton = document.createElement('button');
    tabButton.type = 'button';
    tabButton.className = 'document-tab' + (tab.id === state.activeTabId ? ' active' : '');
    tabButton.setAttribute('role', 'tab');
    tabButton.setAttribute('aria-selected', tab.id === state.activeTabId ? 'true' : 'false');
    tabButton.title = tab.path;
    tabButton.innerHTML = '<span class="document-tab-label"></span><span class="document-tab-close" role="button" title="탭 닫기"><i data-lucide="x"></i></span>';
    tabButton.querySelector('.document-tab-label').textContent = tab.name;
    tabButton.addEventListener('click', (event) => {
      if (event.target.closest('.document-tab-close')) return;
      openHwpFile(tab, { recordRecent: false });
    });
    tabButton.querySelector('.document-tab-close').addEventListener('click', (event) => {
      event.stopPropagation();
      closeDocumentTab(tab.id);
    });
    els.documentTabs.appendChild(tabButton);
  });
  lucide.createIcons({ attrs: { 'data-lucide': true } });
}

function closeDocumentTab(tabId) {
  const index = state.documentTabs.findIndex((tab) => tab.id === tabId);
  if (index < 0) return;
  const closingActive = state.activeTabId === tabId;
  if (closingActive) syncActiveDocumentTab();
  state.documentTabs.splice(index, 1);
  if (!closingActive) {
    renderDocumentTabs();
    return;
  }
  const nextTab = state.documentTabs[index] || state.documentTabs[index - 1];
  if (nextTab) {
    openHwpFile(nextTab, { recordRecent: false });
  } else {
    abortPageRendering();
    if (state.currentDoc) {
      try { state.currentDoc.free(); } catch (error) { console.warn('문서 해제 실패:', error); }
    }
    state.currentDoc = null;
    state.activeTabId = null;
    state.activeFile = null;
    state.activeFilePath = '';
    state.documentText = '';
    state.documentPageTexts = [];
    state.documentPageTextCache.clear();
    els.viewerContent.classList.add('hidden');
    els.welcomeScreen.classList.remove('hidden');
    renderDocumentTabs();
  }
}

async function ensureFileInfo(fileInfo) {
  if (fileInfo && fileInfo.path && fileInfo.name && fileInfo.size !== undefined) return fileInfo;
  const documentPath = typeof fileInfo === 'string' ? fileInfo : fileInfo?.path;
  if (!documentPath) throw new Error('열 문서 경로가 없습니다.');
  const response = await fetch('/api/file-info?path=' + encodeURIComponent(documentPath));
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '파일 정보를 읽지 못했습니다.');
  return data;
}

function updateDocumentMetadata(fileInfo) {
  const extension = String(fileInfo.name || '').split('.').pop().toUpperCase();
  els.docName.textContent = fileInfo.name;
  els.docName.title = fileInfo.path || fileInfo.name;
  els.docTypeBadge.textContent = extension + ' 문서';
  els.docPagesBadge.textContent = state.totalPages + ' 쪽';
  els.docSizeBadge.textContent = formatBytes(fileInfo.size || 0);
  els.docModifiedDate.textContent = formatDate(fileInfo.mtime);
  els.lblTotalPages.textContent = state.totalPages;
}

function freeCurrentDocument() {
  abortPageRendering();
  if (state.currentDoc) {
    try { state.currentDoc.free(); } catch (error) { console.warn('이전 문서 인스턴스 해제 실패:', error); }
    state.currentDoc = null;
  }
}

function getPageTextMatches(query) {
  const term = String(query || '').trim().toLocaleLowerCase('ko-KR');
  if (!term) return [];
  return state.documentPageTexts.reduce((pages, pageText, index) => {
    if (String(pageText || '').toLocaleLowerCase('ko-KR').includes(term)) pages.push(index + 1);
    return pages;
  }, []);
}

async function loadDocumentPageTextsForSearch(query, signal) {
  if (!state.currentDoc || signal?.aborted) return [];
  const pages = [];
  const pageCount = state.totalPages;
  for (let index = 0; index < pageCount; index += 1) {
    if (signal?.aborted) return pages;
    if (state.documentPageTextCache.has(index)) {
      pages.push(state.documentPageTextCache.get(index));
    } else {
      let pageText = '';
      try {
        if (typeof state.currentDoc.getPageTextLayout === 'function') {
          pageText = extractPageText(state.currentDoc.getPageTextLayout(index));
        }
        if (!pageText && typeof state.currentDoc.renderPageSvg === 'function') {
          pageText = svgToText(state.currentDoc.renderPageSvg(index));
        }
      } catch {
        pageText = '';
      }
      state.documentPageTextCache.set(index, pageText);
      pages.push(pageText);
    }
    if (index % 3 === 2) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  state.documentPageTexts = pages;
  const tab = getActiveDocumentTab();
  if (tab) tab.pageTexts = pages;
  return getPageTextMatches(query);
}

function updateDocumentSearchStatus() {
  if (!els.docSearchStatus) return;
  if (!state.documentSearchMatches.length) {
    els.docSearchStatus.textContent = els.docSearchInput?.value ? '결과 없음' : '';
    return;
  }
  els.docSearchStatus.textContent = (state.documentSearchIndex + 1) + ' / ' + state.documentSearchMatches.length;
}

function highlightDocumentSearchPages() {
  const pages = new Set(state.documentSearchMatches.map((match) => Number(match.page)).filter((page) => page > 0));
  document.querySelectorAll('.hwp-page-card').forEach((card) => {
    card.classList.toggle('search-hit-page', pages.has(Number(card.dataset.pageIndex) + 1));
  });
}

async function runDocumentSearch(query) {
  const term = String(query || '').trim();
  if (state.documentSearchAbortController) state.documentSearchAbortController.abort();
  state.documentSearchAbortController = new AbortController();
  const signal = state.documentSearchAbortController.signal;
  state.documentSearchMatches = [];
  state.documentSearchIndex = -1;
  updateDocumentSearchStatus();
  if (!term || !state.currentDoc) {
    highlightDocumentSearchPages();
    return;
  }

  try {
    const rawMatches = state.currentDoc.searchAllText
      ? parseWasmSearchResult(state.currentDoc.searchAllText(term, false, true))
      : [];
    state.documentSearchMatches = rawMatches.map((match) => ({
      ...match,
      page: getMatchPage(match),
      text: getMatchText(match)
    }));
    if (!state.documentSearchMatches.some((match) => match.page)) {
      const pageNumbers = state.documentPageTexts.length
        ? getPageTextMatches(term)
        : await loadDocumentPageTextsForSearch(term, signal);
      pageNumbers.forEach((page) => {
        if (!state.documentSearchMatches.some((match) => match.page === page)) {
          state.documentSearchMatches.push({ page, text: '검색어가 포함된 쪽' });
        }
      });
    }
    if (state.documentSearchMatches.length > 0) {
      state.documentSearchIndex = 0;
      jumpToDocumentSearchMatch();
    }
  } catch (error) {
    if (!signal.aborted) showToast('문서 검색에 실패했습니다: ' + (error.message || error), true);
  } finally {
    if (!signal.aborted) {
      updateDocumentSearchStatus();
      highlightDocumentSearchPages();
    }
  }
}

function jumpToDocumentSearchMatch() {
  const match = state.documentSearchMatches[state.documentSearchIndex];
  if (!match) {
    updateDocumentSearchStatus();
    return;
  }
  const page = Number(match.page);
  if (Number.isFinite(page) && page > 0) scrollToDocumentPage(page - 1);
  updateDocumentSearchStatus();
  highlightDocumentSearchPages();
}

function moveDocumentSearchCursor(delta) {
  if (!state.documentSearchMatches.length) return;
  state.documentSearchIndex = (state.documentSearchIndex + delta + state.documentSearchMatches.length) % state.documentSearchMatches.length;
  jumpToDocumentSearchMatch();
}

function updatePageIndicatorAndButtons() {
  els.lblCurrentPage.textContent = state.currentPage + 1;
  els.btnPrevPage.disabled = state.currentPage === 0;
  els.btnNextPage.disabled = state.currentPage >= state.totalPages - 1;
  updatePageThumbnails();
}

function applyZoom() {
  if (!state.currentDoc) return;

  const pageCards = els.svgContainer.querySelectorAll('.hwp-page-card');
  if (pageCards.length === 0) return;

  // 뷰포트 크기
  const viewportWidth = els.viewerViewport.clientWidth - 32; // 패딩 여유
  const viewportHeight = els.viewerViewport.clientHeight - 32;

  // 첫 번째로 렌더된 SVG의 비율을 사용하고, 아직 렌더되지 않은 대용량 문서는 A4 비율로 예약한다.
  const firstSvg = Array.from(pageCards)
    .map((card) => card.querySelector('svg'))
    .find(Boolean);
  const ratio = firstSvg ? getSvgRatio(firstSvg) : (state.pageRatio || 1.414);
  state.pageRatio = ratio;

  let targetWidth = 380; // 기본값

  if (state.zoomMode === 'fitWidth') {
    targetWidth = Math.max(240, viewportWidth);
    state.zoom = Math.round((targetWidth / 794) * 100); // 기준 A4 너비 794px 대비 비율 계산
    els.lblZoom.textContent = '폭 맞춤';
    els.btnFitWidth.classList.add('active');
  } else if (state.zoomMode === 'fitPage') {
    // 쪽맞춤: 페이지 한 장의 높이가 뷰포트에 맞게 계산
    const targetHeight = Math.max(240, viewportHeight);
    targetWidth = targetHeight / ratio;

    // 단, 가로가 뷰포트 너비를 넘어가면 안 되므로 제한
    if (targetWidth > Math.max(240, viewportWidth)) {
      targetWidth = Math.max(240, viewportWidth);
    }
    
    state.zoom = Math.round((targetWidth / 794) * 100);
    els.lblZoom.textContent = '쪽 맞춤';
    els.btnFitWidth.classList.remove('active'); // active 표시 토글
  } else {
    // 커스텀 배율 (30% ~ 200%)
    const baseWidth = 650; // 기준폭
    targetWidth = (baseWidth * state.zoom) / 100;
    els.lblZoom.textContent = `${state.zoom}%`;
    els.btnFitWidth.classList.remove('active');
  }
  
  // 모든 페이지 카드에 동일한 가로/세로 픽셀 크기 강제 설정
  pageCards.forEach(card => {
    card.style.width = `${targetWidth}px`;
    card.style.height = `${targetWidth * ratio}px`;
  });
}

async function recordRecentDocumentInSidebar(fileInfo) {
  try {
    const response = await fetch('/api/recent-documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: fileInfo.path })
    });
    if (!response.ok) return;
    const data = await response.json();
    renderRecentDocuments(data.recent || []);
  } catch (error) {
    console.warn('최근 문서 기록 실패:', error);
  }
}

function renderRecentDocuments(recent) {
  if (!els.recentDocumentsContainer) return;
  els.recentDocumentsContainer.innerHTML = '';
  if (!Array.isArray(recent) || recent.length === 0) {
    els.recentDocumentsContainer.innerHTML = '<div class="tree-loading">최근 문서가 없습니다.</div>';
    return;
  }
  recent.slice(0, 12).forEach((item) => {
    const node = document.createElement('div');
    node.className = 'tree-node recent-document-node';
    node.title = item.path || item.name;
    node.innerHTML = '<i data-lucide="file-text" class="node-icon"></i><span class="node-text"></span>';
    node.querySelector('.node-text').textContent = item.name || item.path;
    node.addEventListener('click', () => openHwpFile(item, { recordRecent: false }));
    node.addEventListener('contextmenu', (event) => {
      event.stopPropagation();
      showContextMenu(event, {
        type: 'file',
        path: item.path,
        name: item.name,
        size: item.size || 0,
        mtime: item.mtime || null
      });
    });
    els.recentDocumentsContainer.appendChild(node);
  });
  lucide.createIcons({ attrs: { 'data-lucide': true } });
}

async function loadRecentDocumentsSidebar() {
  try {
    const response = await fetch('/api/recent-documents');
    if (!response.ok) return;
    const data = await response.json();
    renderRecentDocuments(data.recent || []);
  } catch (error) {
    console.warn('최근 문서 조회 실패:', error);
  }
}

function renderDocumentBookmarks() {
  if (!els.documentBookmarks) return;
  const bookmarks = getDocumentBookmarks();
  els.documentBookmarks.innerHTML = '';
  if (bookmarks.length === 0) {
    els.documentBookmarks.innerHTML = '<div class="bookmark-empty">저장된 문서 북마크가 없습니다.</div>';
    return;
  }
  bookmarks.forEach((bookmark) => {
    const row = document.createElement('div');
    row.className = 'bookmark-row';
    const jump = document.createElement('button');
    jump.type = 'button';
    jump.className = 'bookmark-jump';
    jump.textContent = '쪽 ' + (Number(bookmark.page) + 1) + (bookmark.title ? ' · ' + bookmark.title : '');
    jump.addEventListener('click', () => scrollToDocumentPage(bookmark.page));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'bookmark-remove';
    remove.title = '북마크 삭제';
    remove.innerHTML = '<i data-lucide="x"></i>';
    remove.addEventListener('click', () => {
      state.documentBookmarks[state.activeFilePath] = getDocumentBookmarks().filter((item) => item.id !== bookmark.id);
      saveDocumentBookmarks();
      renderDocumentBookmarks();
    });
    row.append(jump, remove);
    els.documentBookmarks.appendChild(row);
  });
  lucide.createIcons({ attrs: { 'data-lucide': true } });
}

function addCurrentPageBookmark() {
  if (!state.activeFilePath || !state.currentDoc) return;
  const bookmarks = getDocumentBookmarks();
  if (bookmarks.some((bookmark) => Number(bookmark.page) === state.currentPage)) {
    showToast('현재 쪽은 이미 북마크되어 있습니다.');
    renderDocumentBookmarks();
    return;
  }
  bookmarks.push({
    id: Date.now().toString(36) + '-' + state.currentPage,
    page: state.currentPage,
    title: 'HwpLens 북마크',
    createdAt: new Date().toISOString()
  });
  bookmarks.sort((a, b) => Number(a.page) - Number(b.page));
  state.documentBookmarks[state.activeFilePath] = bookmarks;
  saveDocumentBookmarks();
  renderDocumentBookmarks();
  els.documentBookmarks?.classList.remove('hidden');
  showToast('현재 쪽을 북마크했습니다.');
}

function renderPage() {
  if (!state.currentDoc || !els.svgContainer) return;
  abortPageRendering();
  state.pageRenderAbortController = new AbortController();
  state.pageRatio = 1.414;
  els.svgContainer.innerHTML = '';
  for (let index = 0; index < state.totalPages; index += 1) {
    els.svgContainer.appendChild(createPageCard(index));
  }
  if (state.totalPages > 0) renderPageCard(state.currentPage, state.pageRenderAbortController.signal);
  updatePageIndicatorAndButtons();
  applyZoom();
  initPageObserver();
}

async function openHwpFile(fileInfo, options = {}) {
  const requestedInfo = typeof fileInfo === 'string' ? { path: fileInfo } : fileInfo;
  const resolvedInfo = await ensureFileInfo(requestedInfo);
  const tabId = tabIdForPath(resolvedInfo.path);
  const existingTab = state.documentTabs.find((tab) => tab.id === tabId);
  const previousActivePath = state.activeFilePath;

  if (state.activeTabId && state.activeTabId !== tabId) syncActiveDocumentTab();
  if (existingTab) Object.assign(existingTab, resolvedInfo);
  else {
    state.documentTabs.push({
      ...resolvedInfo,
      id: tabId,
      currentPage: 0,
      zoom: state.zoom,
      zoomMode: state.zoomMode,
      searchQuery: '',
      searchMatches: [],
      documentText: '',
      pageTexts: []
    });
  }
  state.activeTabId = tabId;
  state.activeFile = resolvedInfo;
  state.activeFilePath = resolvedInfo.path;
  state.activeFileName = resolvedInfo.name;
  renderDocumentTabs();

  if (state.currentDoc && previousActivePath === resolvedInfo.path && !options.forceReload) return;

  const loadToken = ++state.documentLoadToken;
  freeCurrentDocument();
  state.documentText = existingTab?.documentText || '';
  state.documentPageTexts = existingTab?.pageTexts || [];
  state.documentPageTextCache = new Map(state.documentPageTexts.map((text, index) => [index, text]));
  state.documentSearchMatches = [];
  state.documentSearchIndex = -1;
  state.pageRatio = 1.414;
  if (els.docSearchInput) els.docSearchInput.value = existingTab?.searchQuery || '';
  showToast('문서 파싱 중...');

  try {
    const response = await fetch('/api/file?path=' + encodeURIComponent(resolvedInfo.path));
    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(errorData.error || '파일 스트림 읽기에 실패했습니다.');
    }
    const arrayBuffer = await response.arrayBuffer();
    if (loadToken !== state.documentLoadToken) return;
    try {
      state.currentDoc = new HwpDocument(new Uint8Array(arrayBuffer));
    } catch (createError) {
      state.currentDoc = null;
      const errorMessage = createError.message || String(createError);
      const lowerMessage = errorMessage.toLowerCase();
      if (lowerMessage.includes('password') || lowerMessage.includes('encrypt') || errorMessage.includes('암호') || lowerMessage.includes('decrypt') || lowerMessage.includes('cipher')) {
        throw new Error('비밀번호가 설정된 암호화 문서입니다. 웹 미리보기를 지원하지 않으므로, 문서를 더블클릭하여 데스크톱 한글 프로그램에서 직접 확인해 주십시오.');
      }
      throw createError instanceof Error ? createError : new Error(errorMessage);
    }
    state.totalPages = Math.max(1, Number(state.currentDoc.pageCount?.() || state.currentDoc.getPageCount?.() || 1));
    const tab = getActiveDocumentTab();
    state.currentPage = Math.min(Number(tab?.currentPage) || 0, state.totalPages - 1);
    state.zoom = Number(tab?.zoom) || 100;
    state.zoomMode = tab?.zoomMode || 'fitWidth';
    els.welcomeScreen.classList.add('hidden');
    els.viewerContent.classList.remove('hidden');
    updateDocumentMetadata(resolvedInfo);
    renderPage();
    renderPageThumbnails();
    renderDocumentBookmarks();
    if (options.recordRecent !== false) await recordRecentDocumentInSidebar(resolvedInfo);
    if (els.docSearchInput?.value) await runDocumentSearch(els.docSearchInput.value);
    showToast('미리보기가 갱신되었습니다.');
  } catch (error) {
    if (loadToken !== state.documentLoadToken) return;
    console.error(error);
    const displayMessage = error.message || String(error) || '알 수 없는 오류가 발생했습니다.';
    showToast('로딩 실패: ' + displayMessage, true);
    els.welcomeScreen.classList.add('hidden');
    els.viewerContent.classList.remove('hidden');
    state.totalPages = 0;
    updateDocumentMetadata(resolvedInfo);
    els.docPagesBadge.textContent = '0 쪽';
    els.lblTotalPages.textContent = '0';
    els.lblCurrentPage.textContent = '0';
    renderErrorState(displayMessage);
    renderPageThumbnails();
    renderDocumentBookmarks();
  }
}

// 11. 이벤트 리스너 바인딩
async function createNewFolder() {
  if (!state.currentPath || state.currentPath === 'drives') {
    showToast('먼저 폴더를 선택해 주세요.', true);
    return;
  }

  const name = prompt('새 폴더 이름을 입력하세요:');
  if (!name || !name.trim()) return;

  try {
    const res = await fetch('/api/folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ destinationDir: state.currentPath, name: name.trim() })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '폴더를 만들지 못했습니다.');
    showToast(`'${data.name}' 폴더를 만들었습니다.`);
    await explorePath(state.currentPath, true);
    refreshParentTreeNode(state.currentPath);
  } catch (error) {
    showToast(error.message || '폴더를 만들지 못했습니다.', true);
  }
}

async function ensureDocumentText(includePageTexts = false) {
  if (!state.currentDoc) return { text: '', pages: [] };
  if (state.documentText && (!includePageTexts || state.documentPageTexts.length > 0)) {
    return { text: state.documentText, pages: state.documentPageTexts };
  }
  const extracted = extractDocumentText(state.currentDoc, { includePageText: includePageTexts });
  state.documentText = normalizeText(extracted.text);
  if (includePageTexts && extracted.pages.length > 0) {
    state.documentPageTexts = extracted.pages;
    state.documentPageTextCache = new Map(extracted.pages.map((text, index) => [index, text]));
  }
  const tab = getActiveDocumentTab();
  if (tab) {
    tab.documentText = state.documentText;
    tab.pageTexts = state.documentPageTexts;
  }
  return { text: state.documentText, pages: state.documentPageTexts };
}

async function copyDocumentText() {
  if (!state.currentDoc) return;
  try {
    const extracted = await ensureDocumentText(true);
    const text = extracted.text || extracted.pages.join('\n') || Array.from(document.querySelectorAll('.hwp-page-card svg'))
      .map((svg) => svgToText(svg.outerHTML))
      .join('\n');
    if (!text) throw new Error('복사할 텍스트가 없습니다.');
    await navigator.clipboard.writeText(text);
    showToast('문서 텍스트를 클립보드에 복사했습니다.');
  } catch (error) {
    showToast(error.message || '문서 텍스트 복사에 실패했습니다.', true);
  }
}

async function renderAllPagesForOutput() {
  if (!state.currentDoc || !els.svgContainer) return false;
  if (!state.pageRenderAbortController || state.pageRenderAbortController.signal.aborted) {
    state.pageRenderAbortController = new AbortController();
  }
  const signal = state.pageRenderAbortController.signal;
  state.pageRenderQueue = [];
  if (state.pageObserver) {
    state.pageObserver.disconnect();
    state.pageObserver = null;
  }
  for (let index = 0; index < state.totalPages; index += 1) {
    if (signal.aborted) throw new DOMException('페이지 출력이 취소되었습니다.', 'AbortError');
    renderPageCard(index, signal);
    if (index % 4 === 3) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  applyZoom();
  return true;
}

function restorePageVirtualization() {
  if (!state.currentDoc || !els.svgContainer) return;
  evictFarRenderedPages();
  if (state.pageRenderAbortController && !state.pageRenderAbortController.signal.aborted) {
    initPageObserver();
  }
}

async function printDocument() {
  if (!state.currentDoc) return;
  try {
    showToast('인쇄할 모든 페이지를 준비 중...');
    await renderAllPagesForOutput();
    window.print();
  } catch (error) {
    showToast(error.message || '문서를 인쇄하지 못했습니다.', true);
  } finally {
    restorePageVirtualization();
  }
}

async function exportDocumentPdf() {
  if (!state.currentDoc) return;
  try {
    showToast('PDF로 내보낼 모든 페이지를 준비 중...');
    await renderAllPagesForOutput();
    if (globalThis.electronAPI?.exportPdf) {
      const result = await globalThis.electronAPI.exportPdf(state.activeFileName || 'HwpLens-document');
      if (!result?.canceled) showToast('PDF로 내보냈습니다.');
      return;
    }
    showToast('브라우저 인쇄 대화상자에서 PDF로 저장하십시오.');
    window.print();
  } catch (error) {
    showToast(error.message || 'PDF 내보내기에 실패했습니다.', true);
  } finally {
    restorePageVirtualization();
  }
}

function updateDocumentIndexProgress(processed, total, current = '') {
  const percent = total > 0 ? Math.round((processed / total) * 100) : 0;
  els.documentIndexProgress?.classList.remove('hidden');
  if (els.documentIndexProgressPercent) els.documentIndexProgressPercent.textContent = percent + '%';
  if (els.documentIndexProgressBar) els.documentIndexProgressBar.value = percent;
  if (els.documentIndexProgressCurrent) els.documentIndexProgressCurrent.textContent = current;
}

function hideDocumentIndexProgress() {
  els.documentIndexProgress?.classList.add('hidden');
}

function formatIndexEta(etaMs) {
  const seconds = Math.max(0, Math.round(Number(etaMs) / 1000));
  if (!seconds) return '';
  if (seconds < 60) return '약 ' + seconds + '초 남음';
  const minutes = Math.floor(seconds / 60);
  return '약 ' + minutes + '분 ' + (seconds % 60) + '초 남음';
}

function updateDocumentIndexJob(job) {
  const progress = job?.progress || {};
  const percent = Math.max(0, Math.min(100, Number(progress.percent) || 0));
  els.documentIndexProgress?.classList.remove('hidden');
  if (els.documentIndexProgressPercent) els.documentIndexProgressPercent.textContent = percent + '%';
  if (els.documentIndexProgressBar) els.documentIndexProgressBar.value = percent;
  if (els.documentIndexProgressCurrent) {
    const current = progress.current || '준비 중';
    const eta = formatIndexEta(progress.etaMs);
    els.documentIndexProgressCurrent.textContent = eta ? current + ' · ' + eta : current;
  }
  const paused = job?.status === 'paused';
  els.btnPauseDocumentIndex?.classList.toggle('hidden', paused || ['completed', 'completed-with-errors', 'cancelled'].includes(job?.status));
  els.btnResumeDocumentIndex?.classList.toggle('hidden', !paused);
  if (els.documentIndexProgressLabel) {
    els.documentIndexProgressLabel.textContent = paused ? '문서 색인이 일시정지되었습니다.' : '문서 본문 색인 중...';
  }
}

function stopDocumentIndexJobPolling() {
  if (state.documentIndexJobPollTimer) clearTimeout(state.documentIndexJobPollTimer);
  state.documentIndexJobPollTimer = null;
  state.documentIndexJobId = null;
}

async function pollDocumentIndexJob(jobId, { silent = false } = {}) {
  try {
    const response = await fetch('/api/document-index/jobs/' + encodeURIComponent(jobId));
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '문서 색인 작업 상태를 읽지 못했습니다.');
    const job = data.job;
    updateDocumentIndexJob(job);
    if (!['completed', 'completed-with-errors', 'cancelled', 'failed'].includes(job.status)) {
      state.documentIndexJobPollTimer = setTimeout(() => pollDocumentIndexJob(jobId, { silent }), 500);
      return;
    }
    stopDocumentIndexJobPolling();
    if (!silent) {
      const failed = Number(job.progress?.failed) || 0;
      showToast(job.status === 'cancelled'
        ? '문서 색인을 취소했습니다.'
        : '문서 색인 완료' + (failed ? ' · 실패 ' + failed + '개' : '') + '.');
    }
    state.documentIndexRoots = state.documentIndexRoots.length ? state.documentIndexRoots : [];
    setTimeout(hideDocumentIndexProgress, 1200);
  } catch (error) {
    stopDocumentIndexJobPolling();
    if (!silent) showToast(error.message || '문서 색인 상태를 읽지 못했습니다.', true);
  }
}

async function startDocumentIndexing({ roots: requestedRoots = null, silent = false } = {}) {
  if (state.documentIndexJobId) {
    if (!silent) showToast('이미 문서 색인이 진행 중입니다.');
    return;
  }
  if (state.documentIndexAbortController) {
    if (!silent) showToast('이미 문서 색인이 진행 중입니다.');
    return;
  }
  let roots = Array.isArray(requestedRoots) ? requestedRoots : [];
  if (roots.length === 0 && state.currentPath === 'drives') {
    roots = state.currentFolders.filter((item) => item.isDrive).map((item) => item.path);
  } else if (roots.length === 0 && state.currentPath) {
    roots = [state.currentPath];
  }
  if (roots.length === 0) {
    if (!silent) showToast('색인할 폴더를 먼저 선택하십시오.', true);
    return;
  }
  try {
    const response = await fetch('/api/document-index/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roots, silent })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '문서 색인 작업을 시작하지 못했습니다.');
    const job = data.job;
    state.documentIndexJobId = job.id;
    saveDocumentIndexRoots(roots);
    startDocumentIndexWatchers(roots);
    updateDocumentIndexJob(job);
    pollDocumentIndexJob(job.id, { silent });
  } catch (error) {
    if (!silent) showToast(error.message || '문서 색인에 실패했습니다.', true);
  } finally {
    state.documentIndexAbortController = null;
  }
}

async function controlDocumentIndexJob(action) {
  if (!state.documentIndexJobId) return;
  try {
    const response = await fetch('/api/document-index/jobs/' + encodeURIComponent(state.documentIndexJobId) + '/' + action, { method: 'POST' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '문서 색인 작업을 제어하지 못했습니다.');
    updateDocumentIndexJob(data.job);
  } catch (error) {
    showToast(error.message || '문서 색인 작업을 제어하지 못했습니다.', true);
  }
}

function closeDocumentIndexWatchers() {
  state.documentIndexWatchers.forEach((source) => source.close());
  state.documentIndexWatchers = [];
}

function startDocumentIndexWatchers(roots = state.documentIndexRoots) {
  closeDocumentIndexWatchers();
  if (typeof EventSource === 'undefined') return;
  const watchRoots = [...new Set((Array.isArray(roots) ? roots : [])
    .map((root) => String(root || '').trim())
    .filter(Boolean))];
  watchRoots.forEach((root) => {
    const source = new EventSource('/api/document-index/watch?roots=' + encodeURIComponent(JSON.stringify([root])));
    source.addEventListener('document-change', (event) => {
      try {
        queueDocumentIndexChange(JSON.parse(event.data));
      } catch (error) {
        console.warn('문서 변경 이벤트를 해석하지 못했습니다.', error);
      }
    });
    source.addEventListener('resync', () => {
      state.documentIndexResyncRequested = true;
      scheduleDocumentIndexChangeFlush(250);
    });
    source.addEventListener('error', () => {
      // EventSource가 자동 재연결하므로 현재 색인 상태는 유지한다.
    });
    state.documentIndexWatchers.push(source);
  });
}

function queueDocumentIndexChange(change = {}) {
  const documentPath = String(change.path || '').trim();
  if (!/\.(hwp|hwpx)$/i.test(documentPath)) return;
  const key = documentPath.toLowerCase();
  state.documentIndexChangeQueue.set(key, {
    path: documentPath,
    exists: change.exists !== false,
    eventType: change.eventType || 'change'
  });
  if (state.documentIndexChangeTimer) clearTimeout(state.documentIndexChangeTimer);
  state.documentIndexChangeTimer = setTimeout(() => {
    state.documentIndexChangeTimer = null;
    flushDocumentIndexChanges();
  }, 900);
}

function scheduleDocumentIndexChangeFlush(delay = 1200) {
  if (state.documentIndexChangeTimer) clearTimeout(state.documentIndexChangeTimer);
  state.documentIndexChangeTimer = setTimeout(() => {
    state.documentIndexChangeTimer = null;
    flushDocumentIndexChanges();
  }, delay);
}

async function flushDocumentIndexChanges() {
  if (state.documentIndexChangeQueue.size === 0 && !state.documentIndexResyncRequested) return;
  if (state.documentIndexSyncRunning || state.documentIndexJobId) {
    scheduleDocumentIndexChangeFlush();
    return;
  }
  state.documentIndexChangeQueue.clear();
  state.documentIndexResyncRequested = false;
  await startDocumentIndexing({ roots: state.documentIndexRoots, silent: true });
}

function renderDocumentSearchResults(results, query) {
  const table = document.querySelector('.explorer-table');
  const grid = document.getElementById('fileListGrid');
  if (grid) grid.remove();
  table?.classList.remove('hidden');
  els.fileListBody.innerHTML = '';
  if (!results.length) {
    els.fileListBody.innerHTML = '<tr><td class="table-empty-message">본문 색인 결과가 없습니다. 색인 버튼으로 문서 본문을 먼저 색인하십시오.</td></tr>';
    els.itemsCountLabel.textContent = '검색 결과 0개';
    return;
  }
  results.forEach((result) => {
    const row = document.createElement('tr');
    row.className = 'document-search-result-row';
    row.dataset.path = result.path;
    row.dataset.type = 'file';
    row.innerHTML = '<td class="col-name"><div class="document-result-card">' +
      '<div class="document-result-title"><i data-lucide="file-search-2"></i><span></span></div>' +
      '<div class="document-result-meta"><span class="document-result-path"></span><span class="document-result-pages"></span><span class="document-result-date"></span></div>' +
      '<div class="document-result-snippet"></div></div></td>';
    row.querySelector('.document-result-title span').textContent = result.name;
    row.querySelector('.document-result-path').textContent = result.path;
    row.querySelector('.document-result-pages').textContent = result.pages?.length ? '쪽 ' + result.pages.join(', ') : '본문 일치';
    row.querySelector('.document-result-date').textContent = formatDate(result.mtime) + (result.stale ? ' · 색인 오래됨' : '');
    row.querySelector('.document-result-snippet').innerHTML = result.highlight || highlightSearchText(result.snippet?.text || '', query);
    row.addEventListener('click', () => openHwpFile(result));
    row.addEventListener('dblclick', () => openFileInSystem(result.path));
    els.fileListBody.appendChild(row);
  });
  els.itemsCountLabel.textContent = '검색 결과 ' + results.length + '개';
  lucide.createIcons({ attrs: { 'data-lucide': true } });
}

let globalSearchController = null;

function getDocumentSearchOptions() {
  const root = String(els.searchRootFilter?.value || '').trim();
  const extensions = String(els.searchExtensionFilter?.value || '').trim();
  return {
    exactPhrase: els.searchExactPhrase?.checked === true,
    root,
    extensions,
    modifiedAfter: String(els.searchModifiedAfter?.value || '')
  };
}

async function searchDocumentIndex(query) {
  if (globalSearchController) globalSearchController.abort();
  const term = String(query || '').trim();
  if (!term) {
    renderFileListTable(sortItems(state.currentFolders), sortItems(state.currentFiles));
    return;
  }
  globalSearchController = new AbortController();
  try {
    const options = getDocumentSearchOptions();
    const params = new URLSearchParams({ q: term });
    if (options.exactPhrase) params.set('exactPhrase', 'true');
    if (options.root) params.set('root', options.root);
    if (options.extensions) params.set('extensions', options.extensions);
    if (options.modifiedAfter) params.set('modifiedAfter', options.modifiedAfter);
    const response = await fetch('/api/document-search?' + params.toString(), {
      signal: globalSearchController.signal
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '문서 본문 검색에 실패했습니다.');
    renderDocumentSearchResults(data.results || [], term);
  } catch (error) {
    if (error.name !== 'AbortError') showToast(error.message || '문서 본문 검색에 실패했습니다.', true);
  }
}

function renderOperationHistory(jobs = []) {
  if (!els.operationHistoryList) return;
  els.operationHistoryList.innerHTML = '';
  if (!jobs.length) {
    els.operationHistoryList.textContent = '기록된 작업이 없습니다.';
    return;
  }
  jobs.slice(0, 8).forEach((job) => {
    const row = document.createElement('div');
    row.className = 'settings-history-row';
    row.textContent = (job.status || '작업') + ' · ' + (job.progress?.percent ?? 0) + '% · ' + formatDate(job.finishedAt || job.createdAt);
    els.operationHistoryList.appendChild(row);
  });
}

async function loadDocumentIndexSettings() {
  try {
    const [settingsResponse, historyResponse] = await Promise.all([
      fetch('/api/document-index/settings'),
      fetch('/api/file-operations/history')
    ]);
    const settings = await settingsResponse.json();
    if (!settingsResponse.ok) throw new Error(settings.error || '색인 설정을 읽지 못했습니다.');
    state.documentIndexSettings = settings;
    if (els.documentIndexAutoEnabled) els.documentIndexAutoEnabled.checked = settings.autoIndexEnabled !== false;
    if (els.documentIndexInterval) els.documentIndexInterval.value = settings.syncIntervalMinutes || 15;
    if (els.documentIndexConcurrency) els.documentIndexConcurrency.value = settings.maxConcurrency || 2;
    if (els.documentIndexDatabasePath) els.documentIndexDatabasePath.value = settings.databasePath || '';
    const watchRoots = Array.isArray(settings.watchRoots) && settings.watchRoots.length
      ? settings.watchRoots
      : state.documentIndexRoots;
    saveDocumentIndexRoots(watchRoots);
    if (els.documentIndexWatchRoots) els.documentIndexWatchRoots.value = watchRoots.join('\n');
    if (els.documentIndexExcludedRoots) els.documentIndexExcludedRoots.value = (settings.excludedRoots || []).join('\n');
    if (historyResponse.ok) renderOperationHistory((await historyResponse.json()).jobs || []);
  } catch (error) {
    showToast(error.message || '색인 설정을 읽지 못했습니다.', true);
  }
}

function openDocumentIndexSettings() {
  els.documentIndexSettings?.classList.remove('hidden');
  loadDocumentIndexSettings();
  lucide.createIcons({ attrs: { 'data-lucide': true } });
}

async function saveDocumentIndexSettings() {
  const watchRoots = String(els.documentIndexWatchRoots?.value || '')
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean);
  const excludedRoots = String(els.documentIndexExcludedRoots?.value || '')
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean);
  const payload = {
    autoIndexEnabled: els.documentIndexAutoEnabled?.checked !== false,
    syncIntervalMinutes: Number(els.documentIndexInterval?.value) || 15,
    maxConcurrency: Number(els.documentIndexConcurrency?.value) || 2,
    databasePath: String(els.documentIndexDatabasePath?.value || '').trim(),
    watchRoots,
    excludedRoots
  };
  try {
    const response = await fetch('/api/document-index/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '색인 설정을 저장하지 못했습니다.');
    state.documentIndexSettings = data;
    saveDocumentIndexRoots(watchRoots);
    startDocumentIndexWatchers(watchRoots);
    els.documentIndexSettings?.classList.add('hidden');
    showToast('색인 설정을 저장했습니다.');
  } catch (error) {
    showToast(error.message || '색인 설정을 저장하지 못했습니다.', true);
  }
}

async function clearDocumentIndex() {
  if (!confirm('저장된 문서 본문 색인을 모두 삭제하시겠습니까? 원본 파일은 삭제되지 않습니다.')) return;
  try {
    const response = await fetch('/api/document-index', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clear: true })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '문서 색인을 삭제하지 못했습니다.');
    showToast('문서 본문 색인을 모두 삭제했습니다.');
  } catch (error) {
    showToast(error.message || '문서 색인을 삭제하지 못했습니다.', true);
  }
}

function initEvents() {
  // [신규] 즐겨찾기 그룹 아코디언 토글
  if (els.quickAccessHeader && els.quickAccessToggle && els.quickAccessContainer) {
    els.quickAccessHeader.addEventListener('click', () => {
      const isHidden = els.quickAccessContainer.classList.contains('hidden');
      if (isHidden) {
        els.quickAccessContainer.classList.remove('hidden');
        els.quickAccessToggle.classList.add('open');
        els.quickAccessToggle.innerHTML = '<i data-lucide="chevron-down" style="width: 14px; height: 14px; color: #6b7280;"></i>';
      } else {
        els.quickAccessContainer.classList.add('hidden');
        els.quickAccessToggle.classList.remove('open');
        els.quickAccessToggle.innerHTML = '<i data-lucide="chevron-right" style="width: 14px; height: 14px; color: #6b7280;"></i>';
      }
      lucide.createIcons({ attrs: { 'data-lucide': true } });
    });
  }

  const goBack = () => {
    if (state.historyBack.length > 0) {
      const prev = state.historyBack.pop();
      state.historyForward.push(state.currentPath);
      explorePath(prev, true);
    }
  };
  
  const goForward = () => {
    if (state.historyForward.length > 0) {
      const next = state.historyForward.pop();
      state.historyBack.push(state.currentPath);
      explorePath(next, true);
    }
  };

  // 뒤로 가기
  els.btnBack.addEventListener('click', goBack);
  
  // 앞으로 가기
  els.btnForward.addEventListener('click', goForward);

  // 마우스 뒤로 가기 / 앞으로 가기 측면 버튼 연동 (Mouse 4 & Mouse 5)
  window.addEventListener('mousedown', (e) => {
    if (e.button === 3) { // 마우스 4번 버튼 (뒤로 가기)
      e.preventDefault();
      goBack();
    } else if (e.button === 4) { // 마우스 5번 버튼 (앞으로 가기)
      e.preventDefault();
      goForward();
    }
  });

  // 키보드 내비게이션 단축키 (Alt + 좌/우 화살표, Backspace) 연동
  window.addEventListener('keydown', (e) => {
    const isInputActive = document.activeElement && 
      (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'TEXTAREA');
      
    if (e.altKey && e.key === 'ArrowLeft') {
      e.preventDefault();
      goBack();
    } else if (e.altKey && e.key === 'ArrowRight') {
      e.preventDefault();
      goForward();
    } else if (e.key === 'Backspace' && !isInputActive) {
      e.preventDefault();
      goBack();
    }
  });
  
  // 상위 폴더로 이동
  els.btnUp.addEventListener('click', () => {
    if (!state.currentPath || state.currentPath === 'drives') return;
    const parent = state.currentPath.substring(0, state.currentPath.lastIndexOf('\\'));
    explorePath(parent || 'drives');
  });
  
  // 새로고침
  els.btnRefresh.addEventListener('click', () => {
    explorePath(state.currentPath, true);
  });
  
  // 주소창 클릭 시 텍스트 입력창 모드로 전환
  els.breadcrumbList.addEventListener('click', (e) => {
    // 브레드크럼 아이템 자체가 아닐 때만 텍스트 모드 전환
    if (e.target.classList.contains('breadcrumb-item') || e.target.closest('.breadcrumb-item')) return;
    
    els.breadcrumbList.classList.add('hidden');
    els.addressInput.classList.remove('hidden');
    els.addressInput.focus();
    els.addressInput.select();
  });
  
  // 주소 입력 완료 시 이동
  els.addressInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const target = els.addressInput.value.trim();
      els.addressInput.classList.add('hidden');
      els.breadcrumbList.classList.remove('hidden');
      if (target.toLowerCase() === '내 pc' || target === 'drives') {
        explorePath('drives');
      } else {
        explorePath(target);
      }
    }
  });
  
  els.addressInput.addEventListener('blur', () => {
    setTimeout(() => {
      els.addressInput.classList.add('hidden');
      els.breadcrumbList.classList.remove('hidden');
    }, 150);
  });
  
  // 파일명 필터와 SQLite 본문 검색을 함께 제공한다.
  let fileSearchTimer = null;
  els.searchInput.addEventListener('input', () => {
    const query = els.searchInput.value.toLowerCase().trim();
    if (fileSearchTimer) clearTimeout(fileSearchTimer);
    if (!query) {
      renderFileListTable(state.currentFolders, state.currentFiles);
      return;
    }
    const filteredFolders = state.currentFolders.filter((folder) => folder.name.toLowerCase().includes(query));
    const filteredFiles = state.currentFiles.filter((file) => file.name.toLowerCase().includes(query));
    renderFileListTable(filteredFolders, filteredFiles);
    if (query.length >= 2) {
      fileSearchTimer = setTimeout(() => searchDocumentIndex(query), 260);
    }
  });

  els.btnSearchOptions?.addEventListener('click', () => {
    if (els.searchRootFilter && !els.searchRootFilter.value && state.currentPath && state.currentPath !== 'drives') {
      els.searchRootFilter.value = state.currentPath;
    }
    els.documentSearchOptions?.classList.toggle('hidden');
  });
  els.btnClearSearchOptions?.addEventListener('click', () => {
    if (els.searchExactPhrase) els.searchExactPhrase.checked = false;
    if (els.searchExtensionFilter) els.searchExtensionFilter.value = '';
    if (els.searchModifiedAfter) els.searchModifiedAfter.value = '';
    if (els.searchRootFilter) els.searchRootFilter.value = '';
    if (els.searchInput?.value.trim()) searchDocumentIndex(els.searchInput.value);
  });
  [els.searchExactPhrase, els.searchExtensionFilter, els.searchModifiedAfter, els.searchRootFilter].forEach((control) => {
    control?.addEventListener('change', () => {
      if (els.searchInput?.value.trim()) searchDocumentIndex(els.searchInput.value);
    });
  });

  els.btnIndexDocuments?.addEventListener('click', startDocumentIndexing);
  els.btnCancelDocumentIndex?.addEventListener('click', () => controlDocumentIndexJob('cancel'));
  els.btnPauseDocumentIndex?.addEventListener('click', () => controlDocumentIndexJob('pause'));
  els.btnResumeDocumentIndex?.addEventListener('click', () => controlDocumentIndexJob('resume'));
  els.btnDocumentIndexSettings?.addEventListener('click', openDocumentIndexSettings);
  els.btnCloseDocumentIndexSettings?.addEventListener('click', () => els.documentIndexSettings?.classList.add('hidden'));
  els.btnSaveDocumentIndexSettings?.addEventListener('click', saveDocumentIndexSettings);
  els.btnClearDocumentIndex?.addEventListener('click', clearDocumentIndex);
  els.btnClearRecentDocuments?.addEventListener('click', async () => {
    try {
      await fetch('/api/recent-documents', { method: 'DELETE' });
      renderRecentDocuments([]);
      showToast('최근 문서를 지웠습니다.');
    } catch (error) {
      showToast('최근 문서를 지우지 못했습니다.', true);
    }
  });
  
  // [신규] 선택된 행의 정보 획득 헬퍼
  function getSelectedRowInfo() {
    return getSelectedItems()[0] || null;
  }

  // [신규] 클립보드 및 파일 액션 연동
  const onCut = () => {
    const selectedItems = getSelectedItems();
    const fallback = state.contextTarget.type && state.contextTarget.type !== 'none' ? [state.contextTarget] : [];
    const items = selectedItems.length > 0 ? selectedItems : fallback;
    if (items.length > 0 && items.every((item) => item.type !== 'drive')) {
      setClipboard('cut', items);
    }
    els.contextMenu.classList.add('hidden');
  };

  const onCopy = () => {
    const selectedItems = getSelectedItems();
    const fallback = state.contextTarget.type && state.contextTarget.type !== 'none' ? [state.contextTarget] : [];
    const items = selectedItems.length > 0 ? selectedItems : fallback;
    if (items.length > 0) {
      setClipboard('copy', items);
    }
    els.contextMenu.classList.add('hidden');
  };

  const onPaste = () => {
    if (!state.clipboard.items.length) return;
    pasteFilePhysical(state.clipboard.items, state.currentPath, state.clipboard.action);
    els.contextMenu.classList.add('hidden');
  };

  const onRename = () => {
    const selectedItems = getSelectedItems();
    if (selectedItems.length > 1) {
      showToast('이름 변경은 한 번에 하나만 할 수 있습니다.', true);
      els.contextMenu.classList.add('hidden');
      return;
    }
    const info = getSelectedRowInfo() || (state.contextTarget.type && state.contextTarget.type !== 'none' ? state.contextTarget : null);
    if (info && info.type !== 'drive') {
      const rowEl = document.querySelector(`.explorer-table tbody tr[data-path="${CSS.escape(info.path)}"]`);
      if (rowEl) {
        startInlineRename(rowEl, info.path, info.name);
      } else {
        const newName = prompt('새 이름을 입력하십시오:', info.name);
        if (newName && newName !== info.name) {
          const parentDir = info.path.substring(0, info.path.lastIndexOf('\\'));
          const newPath = parentDir + (parentDir.endsWith('\\') ? '' : '\\') + newName;
          fetch('/api/move', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ src: info.path, dest: newPath })
          }).then(res => {
            if (res.ok) {
              showToast('이름이 변경되었습니다.');
              explorePath(state.currentPath);
              refreshParentTreeNode(info.path);
            } else {
              res.json().then(err => showToast(err.error || '이름 변경 실패', true));
            }
          });
        }
      }
    }
    els.contextMenu.classList.add('hidden');
  };

  const onDelete = () => {
    const selectedItems = getSelectedItems();
    const fallback = state.contextTarget.type && state.contextTarget.type !== 'none' ? [state.contextTarget] : [];
    const items = selectedItems.length > 0 ? selectedItems : fallback;
    if (items.length > 0 && items.every((item) => item.type !== 'drive')) {
      deleteFilePhysical(items);
    }
    els.contextMenu.classList.add('hidden');
  };

  const onOpen = () => {
    const info = getSelectedRowInfo() || (state.contextTarget.type && state.contextTarget.type !== 'none' ? state.contextTarget : null);
    if (info) {
      if (info.type === 'folder' || info.type === 'drive') {
        explorePath(info.path);
      } else {
        openFileInSystem(info.path);
      }
    }
    els.contextMenu.classList.add('hidden');
  };

  const onCopyPath = () => {
    const info = getSelectedRowInfo() || (state.contextTarget.type && state.contextTarget.type !== 'none' ? state.contextTarget : null);
    if (info) {
      navigator.clipboard.writeText(info.path).then(() => {
        showToast('경로가 클립보드에 복사되었습니다.');
      }).catch(() => {
        showToast('경로 복사 실패', true);
      });
    }
    els.contextMenu.classList.add('hidden');
  };

  const onShowProperties = () => {
    const info = getSelectedRowInfo() || (state.contextTarget.type && state.contextTarget.type !== 'none' ? state.contextTarget : null);
    if (info) {
      if (info.size === undefined || info.size === 0) {
        const fileObj = state.currentFiles.find(f => f.path === info.path) || 
                        state.currentFolders.find(f => f.path === info.path);
        if (fileObj) {
          info.size = fileObj.size || 0;
          info.mtime = fileObj.mtime || null;
        }
      }
      showPropertiesModal(info);
    }
    els.contextMenu.classList.add('hidden');
  };

  // 상단 툴바 버튼 이벤트 바인딩
  els.btnCut.addEventListener('click', onCut);
  els.btnCopy.addEventListener('click', onCopy);
  els.btnPaste.addEventListener('click', onPaste);
  els.btnRename.addEventListener('click', onRename);
  els.btnDelete.addEventListener('click', onDelete);
  
  els.btnNew.addEventListener('click', createNewFolder);

  // 우클릭 컨텍스트 메뉴 항목 클릭 이벤트 바인딩
  els.ctxCut.addEventListener('click', onCut);
  els.ctxCopy.addEventListener('click', onCopy);
  els.ctxRename.addEventListener('click', onRename);
  els.ctxDelete.addEventListener('click', onDelete);
  els.ctxOpen.addEventListener('click', onOpen);
  els.ctxPin.addEventListener('click', handlePinToggle);
  els.ctxCopyPath.addEventListener('click', onCopyPath);
  els.ctxProperties.addEventListener('click', onShowProperties);

  els.btnCloseConflict.addEventListener('click', () => finishConflictPolicy(null));
  els.btnConflictCancel.addEventListener('click', () => finishConflictPolicy(null));
  els.btnConflictOverwrite.addEventListener('click', () => finishConflictPolicy('overwrite'));
  els.btnConflictSkip.addEventListener('click', () => finishConflictPolicy('skip'));
  els.btnConflictRename.addEventListener('click', () => finishConflictPolicy('rename'));
  els.btnCancelOperation.addEventListener('click', async () => {
    if (!state.operationJobId) return;
    state.operationCancelRequested = true;
    try {
      await fetch(`/api/file-operations/${encodeURIComponent(state.operationJobId)}/cancel`, { method: 'POST' });
    } catch (error) {
      showToast('작업 취소 요청에 실패했습니다.', true);
    }
  });
  
  

  

  // 우클릭 컨텍스트 외부 클릭 시 닫기
  document.addEventListener('click', (e) => {
    if (els.contextMenu && !els.contextMenu.contains(e.target)) {
      els.contextMenu.classList.add('hidden');
    }
    // 정렬 메뉴 외부 클릭 시 닫기
    if (els.sortMenu && !els.sortMenu.contains(e.target) && e.target !== els.btnSort && !els.btnSort.contains(e.target)) {
      els.sortMenu.classList.add('hidden');
    }
    // 보기 메뉴 외부 클릭 시 닫기
    if (els.viewMenu && !els.viewMenu.contains(e.target) && e.target !== els.btnViewOption && !els.btnViewOption.contains(e.target)) {
      els.viewMenu.classList.add('hidden');
    }
  });

  // [신규] 정렬 메뉴 열기/닫기
  if (els.btnSort) {
    els.btnSort.addEventListener('click', (e) => {
      e.stopPropagation();
      els.sortMenu.classList.toggle('hidden');
      if (!els.sortMenu.classList.contains('hidden')) {
        const rect = els.btnSort.getBoundingClientRect();
        els.sortMenu.style.left = `${rect.left}px`;
        els.sortMenu.style.top = `${rect.bottom + 5}px`;
        
        // 정렬 상태 업데이트
        document.querySelectorAll('.sort-field-item').forEach(el => {
          el.querySelector('.sort-check').innerHTML = (el.dataset.field === state.sortField) ? '&bull;' : '';
        });
        document.querySelectorAll('.sort-order-item').forEach(el => {
          el.querySelector('.sort-check').innerHTML = (el.dataset.order === state.sortOrder) ? '&bull;' : '';
        });
      }
    });
  }

  // [신규] 정렬 메뉴 항목 클릭
  document.querySelectorAll('.sort-field-item').forEach(item => {
    item.addEventListener('click', () => {
      state.sortField = item.dataset.field;
      els.sortMenu.classList.add('hidden');
      renderFileListTable(sortItems(state.currentFolders), sortItems(state.currentFiles));
    });
  });

  document.querySelectorAll('.sort-order-item').forEach(item => {
    item.addEventListener('click', () => {
      state.sortOrder = item.dataset.order;
      els.sortMenu.classList.add('hidden');
      renderFileListTable(sortItems(state.currentFolders), sortItems(state.currentFiles));
    });
  });

  // 속성 모달 버튼 이벤트 바인딩
  els.btnCloseProps.addEventListener('click', () => els.propertiesModal.classList.add('hidden'));
  els.btnPropCancel.addEventListener('click', () => els.propertiesModal.classList.add('hidden'));
  
  // 속성 창 이름 바꾸기 확인 단추 클릭 시
  els.btnPropConfirm.addEventListener('click', async () => {
    const oldPath = els.propFilePath.textContent;
    const oldName = oldPath.split('\\').pop();
    const newName = els.propFileName.value.trim();
    
    els.propertiesModal.classList.add('hidden');
    
    if (!newName || newName === oldName) return;
    
    const parentDir = oldPath.substring(0, oldPath.lastIndexOf('\\'));
    const newPath = parentDir + (parentDir.endsWith('\\') ? '' : '\\') + newName;
    
    try {
      const res = await fetch('/api/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ src: oldPath, dest: newPath })
      });
      
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || '이름 변경 실패');
      }
      
      showToast('이름이 변경되었습니다.');
      explorePath(state.currentPath);
      refreshParentTreeNode(oldPath);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // 키보드 단축키 추가 연동
  window.addEventListener('keydown', (e) => {
    const isInputActive = document.activeElement && 
      (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'TEXTAREA');
      
    if (isInputActive) return; // 포커스가 입력창에 있으면 단축키 차단
    
    if (e.ctrlKey && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      state.selectedPaths = [...state.currentFolders, ...state.currentFiles].map((item) => item.path);
      state.selectionAnchorPath = state.selectedPaths[0] || null;
      applySelectionState();
      return;
    }

    // F2: 이름 바꾸기
    if (e.key === 'F2') {
      e.preventDefault();
      onRename();
    }
    // Delete: 삭제
    else if (e.key === 'Delete') {
      e.preventDefault();
      onDelete();
    }
    // Enter: 열기
    else if (e.key === 'Enter') {
      e.preventDefault();
      onOpen();
    }
    // Alt + Enter: 속성 보기
    else if (e.altKey && e.key === 'Enter') {
      e.preventDefault();
      onShowProperties();
    }
    // Ctrl + C: 복사
    else if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      onCopy();
    }
    // Ctrl + X: 잘라내기
    else if (e.ctrlKey && e.key.toLowerCase() === 'x') {
      e.preventDefault();
      onCut();
    }
    // Ctrl + V: 붙여넣기
    else if (e.ctrlKey && e.key.toLowerCase() === 'v') {
      e.preventDefault();
      onPaste();
    }
    // Ctrl + Shift + C: 경로 복사
    else if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      onCopyPath();
    }
  });
  

  
  // [신규] 보기 메뉴 열기/닫기
  if (els.btnViewOption) {
    els.btnViewOption.addEventListener('click', (e) => {
      e.stopPropagation();
      els.viewMenu.classList.toggle('hidden');
      if (!els.viewMenu.classList.contains('hidden')) {
        const rect = els.btnViewOption.getBoundingClientRect();
        els.viewMenu.style.left = `${rect.left}px`;
        els.viewMenu.style.top = `${rect.bottom + 5}px`;
        
        // 보기 상태 업데이트
        document.querySelectorAll('.view-option-item').forEach(el => {
          el.querySelector('.sort-check').innerHTML = (el.dataset.view === state.viewMode) ? '&bull;' : '';
        });
      }
    });
  }

  // [신규] 보기 메뉴 항목 클릭
  document.querySelectorAll('.view-option-item').forEach(item => {
    item.addEventListener('click', () => {
      state.viewMode = item.dataset.view;
      els.viewMenu.classList.add('hidden');
      renderFileListTable(sortItems(state.currentFolders), sortItems(state.currentFiles));
      showToast(`현재 "${item.querySelector('.ctx-text').textContent}" 보기 모드입니다.`);
    });
  });
  
  // 뷰어 페이지 스위칭 (지정된 페이지로 부드럽게 스크롤)
  const scrollToPage = (index) => {
    const pageCards = els.svgContainer.querySelectorAll('.hwp-page-card');
    if (pageCards[index]) {
      pageCards[index].scrollIntoView({ behavior: 'smooth', block: 'center' });
      state.currentPage = index;
      evictFarRenderedPages();
      enqueuePageRender(index);
      updatePageIndicatorAndButtons();
    }
  };

  els.btnPrevPage.addEventListener('click', () => {
    if (state.currentPage > 0) {
      scrollToPage(state.currentPage - 1);
    }
  });
  
  els.btnNextPage.addEventListener('click', () => {
    if (state.currentPage < state.totalPages - 1) {
      scrollToPage(state.currentPage + 1);
    }
  });
  
  // 뷰어 배율 조절
  els.btnZoomOut.addEventListener('click', () => {
    state.zoomMode = 'custom';
    if (state.zoom > 30) {
      state.zoom = Math.max(30, state.zoom - 10);
      applyZoom();
    }
  });
  
  els.btnZoomIn.addEventListener('click', () => {
    state.zoomMode = 'custom';
    if (state.zoom < 200) {
      state.zoom = Math.min(200, state.zoom + 10);
      applyZoom();
    }
  });
  
  els.btnFitWidth.addEventListener('click', () => {
    if (state.zoomMode === 'fitWidth') {
      state.zoomMode = 'fitPage';
    } else {
      state.zoomMode = 'fitWidth';
    }
    applyZoom();
  });

  let documentSearchTimer = null;
  els.docSearchInput?.addEventListener('input', () => {
    if (documentSearchTimer) clearTimeout(documentSearchTimer);
    const tab = getActiveDocumentTab();
    if (tab) tab.searchQuery = els.docSearchInput.value;
    documentSearchTimer = setTimeout(() => runDocumentSearch(els.docSearchInput.value), 180);
  });
  els.docSearchInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      moveDocumentSearchCursor(event.shiftKey ? -1 : 1);
    }
  });
  els.btnDocSearchPrev?.addEventListener('click', () => moveDocumentSearchCursor(-1));
  els.btnDocSearchNext?.addEventListener('click', () => moveDocumentSearchCursor(1));
  els.btnCopyDocumentText?.addEventListener('click', copyDocumentText);
  els.btnPrintDoc?.addEventListener('click', printDocument);
  els.btnExportPdf?.addEventListener('click', exportDocumentPdf);
  els.btnCancelPageRender?.addEventListener('click', cancelPageRendering);
  els.btnBookmarkPage?.addEventListener('click', addCurrentPageBookmark);
  els.btnToggleBookmarks?.addEventListener('click', () => {
    els.documentBookmarks?.classList.toggle('hidden');
  });

  // 문서 새로고침
  els.btnReloadDoc.addEventListener('click', () => {
    if (state.activeFile) {
      openHwpFile(state.activeFile, { forceReload: true });
    } else {
      showToast('새로고침할 문서가 선택되지 않았습니다.');
    }
  });

  // 뷰포트 스크롤 이벤트를 감지하여 현재 화면 중앙에 들어온 페이지 트래킹
  els.viewerViewport.addEventListener('scroll', () => {
    if (!state.currentDoc) return;
    
    const pageCards = els.svgContainer.querySelectorAll('.hwp-page-card');
    if (pageCards.length === 0) return;
    
    const viewportRect = els.viewerViewport.getBoundingClientRect();
    const viewportCenter = viewportRect.top + viewportRect.height / 2;
    
    let closestPageIndex = Number(pageCards[0].dataset.pageIndex) || 0;
    let minDistance = Infinity;
    
    pageCards.forEach((card) => {
      const rect = card.getBoundingClientRect();
      const cardCenter = rect.top + rect.height / 2;
      const distance = Math.abs(cardCenter - viewportCenter);
      
      if (distance < minDistance) {
        minDistance = distance;
        closestPageIndex = Number(card.dataset.pageIndex) || 0;
      }
    });
    
    if (state.currentPage !== closestPageIndex) {
      state.currentPage = closestPageIndex;
      evictFarRenderedPages();
      enqueuePageRender(closestPageIndex);
      updatePageIndicatorAndButtons();
    }
  });

  // 윈도우 창 크기 변경 시에도 쪽맞춤/폭맞춤 배율 갱신 및 중앙 최소 80px 영역 확보
  window.addEventListener('resize', () => {
    const sidebarActualWidth = els.sidebarTree.classList.contains('collapsed-sidebar') ? 0 : els.sidebarTree.offsetWidth;
    const maxViewerWidth = window.innerWidth - sidebarActualWidth - 80;
    
    if (els.viewerArea.offsetWidth > maxViewerWidth) {
      let newViewerWidth = Math.max(0, maxViewerWidth);
      els.viewerArea.style.width = `${newViewerWidth}px`;
    }
    
    if (state.currentDoc) {
      applyZoom();
    }
  });
  
  // 우측 미리보기 창 폭 드래그 조절 (스플리터 로직)
  let isResizing = false;
  let isSidebarResizing = false;
  
  els.viewerResizer.addEventListener('mousedown', (e) => {
    isResizing = true;
    els.viewerResizer.classList.add('resizing');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  });
  
  els.sidebarResizer.addEventListener('mousedown', (e) => {
    isSidebarResizing = true;
    els.sidebarResizer.classList.add('resizing');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  });
  
  document.addEventListener('mousemove', (e) => {
    if (isResizing) {
      // 뷰포트 우측 끝 기준 너비 계산
      let newWidth = window.innerWidth - e.clientX;
      
      // 좌측 탐색기 실제 너비 계산 (탐색 창이 닫혀 있으면 0px)
      const sidebarWidth = els.sidebarTree.classList.contains('collapsed-sidebar') ? 0 : els.sidebarTree.offsetWidth;
      
      // 중앙 폴더 목록이 최소 80px은 확보할 수 있는 상한선 설정
      const maxViewerWidth = window.innerWidth - sidebarWidth - 80;
      
      // 최소/최대값 제약 (0px ~ maxViewerWidth)
      if (newWidth < 0) newWidth = 0;
      if (newWidth > maxViewerWidth) newWidth = maxViewerWidth;
      
      els.viewerArea.style.width = `${newWidth}px`;
      
      // 미리보기 배율 실시간 갱신 (쪽 맞춤 리플로우)
      if (state.currentDoc) {
        applyZoom();
      }
    } else if (isSidebarResizing) {
      // 마우스 X 위치를 기준으로 좌측 탐색 창 너비 계산
      let newWidth = e.clientX;
      
      // 최소/최대값 제약 (160px ~ 500px)
      if (newWidth < 160) newWidth = 160;
      if (newWidth > 500) newWidth = 500;
      
      els.sidebarTree.style.width = `${newWidth}px`;
    }
  });
  
  document.addEventListener('mouseup', () => {
    if (isResizing) {
      isResizing = false;
      els.viewerResizer.classList.remove('resizing');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      
      // 조정한 너비 로컬 스토리지에 저장
      localStorage.setItem('hwplens_viewer_width', els.viewerArea.offsetWidth);
    }
    if (isSidebarResizing) {
      isSidebarResizing = false;
      els.sidebarResizer.classList.remove('resizing');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      
      // 조정한 너비 로컬 스토리지에 저장
      localStorage.setItem('hwplens_sidebar_width', els.sidebarTree.offsetWidth);
      
      // 좌측 창이 조절되었을 때도 중앙 영역 최소 80px 보장을 만족하도록 우측 창 제약 다시 계산 및 강제 조정
      const currentSidebarWidth = els.sidebarTree.offsetWidth;
      const currentViewerWidth = els.viewerArea.offsetWidth;
      const maxViewerWidth = window.innerWidth - currentSidebarWidth - 80;
      if (currentViewerWidth > maxViewerWidth) {
        let newViewerWidth = Math.max(0, maxViewerWidth);
        els.viewerArea.style.width = `${newViewerWidth}px`;
        localStorage.setItem('hwplens_viewer_width', newViewerWidth);
        if (state.currentDoc) applyZoom();
      }
    }
  });

  // 탐색 창 열고 닫기 토글
  els.btnToggleSidebar.addEventListener('click', () => {
    const isCollapsed = els.sidebarTree.classList.toggle('collapsed-sidebar');
    localStorage.setItem('hwplens_sidebar_collapsed', isCollapsed ? 'true' : 'false');
    
    if (isCollapsed) {
      els.btnToggleSidebar.classList.remove('active');
      showToast('탐색 창을 닫았습니다.');
    } else {
      els.btnToggleSidebar.classList.add('active');
      showToast('탐색 창을 열었습니다.');
    }
    
    // 접힘 상태 전환 시 중앙 영역 최소 80px 보장을 만족하도록 미리보기 너비 상한 강제 조정
    const sidebarActualWidth = isCollapsed ? 0 : els.sidebarTree.offsetWidth;
    const maxViewerWidth = window.innerWidth - sidebarActualWidth - 80;
    if (els.viewerArea.offsetWidth > maxViewerWidth) {
      let newViewerWidth = Math.max(0, maxViewerWidth);
      els.viewerArea.style.width = `${newViewerWidth}px`;
      localStorage.setItem('hwplens_viewer_width', newViewerWidth);
    }
    
    if (state.currentDoc) {
      applyZoom();
    }
  });

  // 중앙 목록 테이블 컬럼 폭 드래그 조절 (컬럼 리사이저)
  const table = document.querySelector('.explorer-table');
  const thElements = document.querySelectorAll('.explorer-table th');
  
  thElements.forEach(th => {
    const resizer = th.querySelector('.col-resizer');
    if (!resizer) return;
    
    let startX, startWidth, tableStartWidth, siblingWidths = [];
    
    resizer.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation(); // 부모 헤더 요소의 정렬 클릭 등의 전파 방지
      
      startX = e.clientX;
      startWidth = th.offsetWidth;
      tableStartWidth = table.offsetWidth;
      
      // 드래그 시작 시점의 모든 th 너비를 기록하여 픽셀로 고정
      const allThs = table.querySelectorAll('thead th');
      siblingWidths = Array.from(allThs).map(header => header.offsetWidth);
      
      // 테이블과 모든 th의 너비를 명시적 px로 강제 설정 (100% 해제)
      allThs.forEach((header, i) => {
        header.style.width = `${siblingWidths[i]}px`;
      });
      table.style.width = `${tableStartWidth}px`;
      
      const onMouseMove = (moveEvent) => {
        const dx = moveEvent.clientX - startX;
        let newWidth = startWidth + dx;
        if (newWidth < 60) newWidth = 60; // 최소 가로폭 60px 제한
        
        // 현재 컬럼의 신규 너비 적용
        th.style.width = `${newWidth}px`;
        
        // 테이블 전체의 신규 너비 적용 (현재 컬럼의 변화량만큼 테이블 너비 증감)
        const widthDiff = newWidth - startWidth;
        table.style.width = `${tableStartWidth + widthDiff}px`;
      };
      
      const onMouseUp = () => {
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
      };
      
      document.addEventListener('mousemove', onMouseMove);
      document.addEventListener('mouseup', onMouseUp);
    });
  });

  // [신규] 중앙 목록 빈 영역 드래그 앤 드롭 수신
  const middleList = document.querySelector('.middle-list');
  middleList.addEventListener('click', (e) => {
    if (!e.target.closest('[data-path].active-row') && !e.target.closest('tr[data-path], .grid-item[data-path]')) {
      state.selectedPaths = [];
      state.selectionAnchorPath = null;
      applySelectionState();
    }
  });
  middleList.addEventListener('dragover', (e) => {
    e.preventDefault();
    middleList.classList.add('drag-over');
    e.dataTransfer.dropEffect = e.ctrlKey ? 'copy' : 'move';
  });
  middleList.addEventListener('dragleave', () => {
    middleList.classList.remove('drag-over');
  });
  middleList.addEventListener('drop', (e) => {
    e.preventDefault();
    middleList.classList.remove('drag-over');
    const srcPath = e.dataTransfer.getData('text/plain');
    if (srcPath && srcPath !== state.currentPath) {
      const action = e.ctrlKey ? 'copy' : 'move';
      pasteFilePhysical(srcPath, state.currentPath, action);
    }
  });
}

// 12. 어플리케이션 초기화 부트스트랩
async function bootstrap() {
  initThumbnailObserver();
  initLayout();
  initEvents();
  
  try {
    showToast('WASM 코어 라이브러리 준비 중...');
    await init({ module_or_path: '/rhwp_bg.wasm' });
    showToast('HwpLens 파일 탐색기 연동 완료.');
    await loadDocumentIndexSettings();
    startDocumentIndexWatchers();
    if (state.documentIndexSettings.autoIndexEnabled !== false && state.documentIndexRoots.length > 0) {
      startDocumentIndexing({ roots: state.documentIndexRoots, silent: true });
    }
    globalThis.electronAPI?.onOpenDocument((paths) => {
      (Array.isArray(paths) ? paths : []).reduce(
        (promise, documentPath) => promise.then(() => openHwpFile(documentPath)),
        Promise.resolve()
      );
    });
    
    // 사용자 홈 경로 조회하여 즐겨찾기(Quick Access) 구성
    try {
      const res = await fetch('/api/explore');
      if (res.ok) {
        const homeData = await res.json();
        buildQuickAccess(homeData.currentPath, homeData.folders, homeData.onedrives, homeData.favorites || []);
      }
    } catch (e) {
      console.error('바로가기 경로 생성 실패:', e);
    }
    await loadRecentDocumentsSidebar();
    
    // 좌측 트리 및 중앙 탐색 초기화
    await initDriveTree();
    explorePath('drives');
  } catch (err) {
    console.error('Bootstrap failed:', err);
    showToast('코어 모듈 구동 실패. 새로고침 후 다시 실행해 주십시오.', true);
  }
}

document.addEventListener('DOMContentLoaded', bootstrap);

window.addEventListener('beforeunload', () => {
  if (state.directoryEventSource) {
    state.directoryEventSource.close();
    state.directoryEventSource = null;
  }
  closeDocumentIndexWatchers();
  if (state.documentIndexChangeTimer) clearTimeout(state.documentIndexChangeTimer);
  stopDocumentIndexJobPolling();
  state.documentIndexSyncAbortController?.abort();
});
