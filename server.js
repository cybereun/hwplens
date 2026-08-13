const express = require('express');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { Worker } = require('node:worker_threads');
const { randomUUID } = require('crypto');
const { createOperationPlan, executeOperationPlan } = require('./file-operations');
const { createDocumentIndex } = require('./document-index');
const { isSupportedDocument, normalizeIndexRecord } = require('./document-search');
const { DEFAULT_INDEX_SETTINGS, isExcludedPath, normalizeIndexSettings } = require('./index-settings');
const { IndexJobManager } = require('./index-job-manager');
const { DocumentWatchManager } = require('./document-watch');
const { OperationHistory } = require('./operation-history');

const app = express();
const PORT = process.env.PORT || 8800;

// 정적 파일 서빙 (public 폴더 - 브라우저 캐시 금지 적용)
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filepath) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
}));
app.use(express.json({ limit: '64mb' }));

// 기본 시작 디렉토리 (사용자 홈 디렉토리)

const DEFAULT_START_DIR = os.homedir();

const { execSync, exec, execFile, spawn } = require('child_process');

let electronShell = null;
try {
  ({ shell: electronShell } = require('electron'));
} catch (error) {
  // The standalone development server uses the PowerShell fallback below.
}

const operationJobs = new Map();
const appDataDir = path.join(process.env.APPDATA || os.homedir(), 'HwpLens');
const favoritesFile = path.join(appDataDir, 'favorites.json');
const recentDocumentsFile = path.join(appDataDir, 'recent-documents.json');
const indexSettingsFile = path.join(appDataDir, 'index-settings.json');
const operationHistoryFile = path.join(appDataDir, 'operation-history.json');
const defaultDocumentIndexFile = path.join(appDataDir, 'documents.sqlite');
const operationHistory = new OperationHistory(operationHistoryFile);
const indexJobManager = new IndexJobManager({ defaultConcurrency: 2, maxConcurrency: 4 });
let indexSettingsPromise = null;
let documentIndexPromise = null;
let documentIndexPath = null;

async function loadIndexSettings() {
  if (!indexSettingsPromise) {
    indexSettingsPromise = fsp.readFile(indexSettingsFile, 'utf8')
      .then((raw) => normalizeIndexSettings(JSON.parse(raw)))
      .catch(() => normalizeIndexSettings(DEFAULT_INDEX_SETTINGS));
  }
  return indexSettingsPromise;
}

async function saveIndexSettings(input) {
  const settings = normalizeIndexSettings(input);
  await fsp.mkdir(path.dirname(indexSettingsFile), { recursive: true });
  const tempPath = indexSettingsFile + '.tmp-' + process.pid;
  await fsp.writeFile(tempPath, JSON.stringify(settings, null, 2), 'utf8');
  await fsp.rename(tempPath, indexSettingsFile);
  indexSettingsPromise = Promise.resolve(settings);
  return settings;
}

function resolveDocumentIndexPath(settings) {
  if (!settings.databasePath) return defaultDocumentIndexFile;
  const normalized = path.resolve(settings.databasePath);
  if (!path.isAbsolute(normalized)) throw new Error('색인 데이터베이스 경로는 절대 경로여야 합니다.');
  return normalized;
}

async function getDocumentIndex() {
  const settings = await loadIndexSettings();
  const nextPath = resolveDocumentIndexPath(settings);
  if (!documentIndexPromise || documentIndexPath !== nextPath) {
    if (documentIndexPromise && documentIndexPath !== nextPath) {
      const previous = await documentIndexPromise.catch(() => null);
      await previous?.close().catch(() => {});
    }
    documentIndexPath = nextPath;
    documentIndexPromise = createDocumentIndex({ dbPath: nextPath }).catch((error) => {
      console.error('[document-index] SQLite 초기화 실패:', error);
      throw error;
    });
  }
  return documentIndexPromise;
}

function normalizeUserPath(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('유효한 경로가 필요합니다.');
  }

  const normalized = path.normalize(value.trim());
  if (!path.isAbsolute(normalized)) {
    throw new Error('절대 경로만 사용할 수 있습니다.');
  }
  return normalized;
}

function encodePowerShellValue(value) {
  return Buffer.from(value, 'utf16le').toString('base64');
}

function runPowerShell(script) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 1024 * 1024
    }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error((stderr || error.message).trim()));
        return;
      }
      resolve(stdout);
    });
  });
}

async function moveToRecycleBin(targetPath) {
  const normalized = normalizeUserPath(targetPath);
  const restorePath = await fsp.realpath(normalized).catch(() => normalized);
  if (electronShell && typeof electronShell.trashItem === 'function') {
    await electronShell.trashItem(normalized);
    return { originalPath: normalized, restorePath };
  }

  const encodedPath = encodePowerShellValue(normalized);
  const script = `
    Add-Type -AssemblyName Microsoft.VisualBasic
    $bytes = [Convert]::FromBase64String('${encodedPath}')
    $target = [Text.Encoding]::Unicode.GetString($bytes)
    if ([IO.File]::Exists($target)) {
      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($target, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)
    } elseif ([IO.Directory]::Exists($target)) {
      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($target, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)
    } else {
      throw '대상을 찾을 수 없습니다.'
    }
  `;
  await runPowerShell(script);
  return { originalPath: normalized, restorePath };
}

async function restoreFromRecycleBin(originalPath) {
  const normalized = normalizeUserPath(originalPath);
  const encodedPath = encodePowerShellValue(normalized);
  const pathApiSource = Buffer.from(`
    using System;
    using System.Text;
    using System.Runtime.InteropServices;
    public static class HwpLensPathApi {
      [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
      public static extern uint GetLongPathName(string shortPath, StringBuilder longPath, int bufferLength);
    }
  `, 'utf8').toString('base64');
  const script = `
    $apiBytes = [Convert]::FromBase64String('${pathApiSource}')
    Add-Type -TypeDefinition ([Text.Encoding]::UTF8.GetString($apiBytes))
    function Get-ComparablePath([string]$value) {
      $buffer = New-Object System.Text.StringBuilder 32768
      $length = [HwpLensPathApi]::GetLongPathName($value, $buffer, $buffer.Capacity)
      if ($length -gt 0) { return $buffer.ToString().TrimEnd('\\').ToLowerInvariant() }
      return $value.TrimEnd('\\').ToLowerInvariant()
    }
    $bytes = [Convert]::FromBase64String('${encodedPath}')
    $target = [Text.Encoding]::Unicode.GetString($bytes)
    $targetParent = Split-Path -Parent $target
    $targetName = Split-Path -Leaf $target
    $targetParentComparable = Get-ComparablePath $targetParent
    $shell = New-Object -ComObject Shell.Application
    $recycleBin = $shell.Namespace(10)
    $match = $null
    foreach ($item in $recycleBin.Items()) {
      $deletedFrom = [string]$item.ExtendedProperty('System.Recycle.DeletedFrom')
      if ($deletedFrom) {
        $deletedFromComparable = Get-ComparablePath $deletedFrom
        if (($deletedFromComparable -eq $targetParentComparable) -and ($item.Name -ieq $targetName)) {
          $match = $item
          break
        }
      }
    }
    if ($null -eq $match) { throw '휴지통에서 원본 항목을 찾지 못했습니다.' }
    $match.InvokeVerb('undelete')
  `;
  await runPowerShell(script);
}

async function undoOperationEntry(entry) {
  if (!entry?.operation) {
    await restoreFromRecycleBin(entry?.restorePath || entry?.originalPath);
    return;
  }
  const destinationPath = normalizeUserPath(entry.destinationPath);
  if (entry.operation === 'copy') {
    await fsp.rm(destinationPath, { recursive: true, force: true });
    return;
  }
  if (entry.operation !== 'move') throw new Error('지원하지 않는 실행 취소 작업입니다.');
  const originalPath = normalizeUserPath(entry.originalPath);
  const originalExists = await fsp.stat(originalPath).then(() => true).catch(() => false);
  if (originalExists) throw new Error('원본 경로에 다른 항목이 있어 이동을 되돌릴 수 없습니다.');
  try {
    await fsp.rename(destinationPath, originalPath);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    await fsp.cp(destinationPath, originalPath, { recursive: true, force: false });
    await fsp.rm(destinationPath, { recursive: true, force: true });
  }
}

async function loadFavorites() {
  try {
    const raw = await fsp.readFile(favoritesFile, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function saveFavorites(favorites) {
  await fsp.mkdir(path.dirname(favoritesFile), { recursive: true });
  await fsp.writeFile(favoritesFile, JSON.stringify(favorites, null, 2), 'utf8');
}

async function loadRecentDocuments() {
  try {
    const raw = await fsp.readFile(recentDocumentsFile, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function saveRecentDocuments(documents) {
  await fsp.mkdir(path.dirname(recentDocumentsFile), { recursive: true });
  await fsp.writeFile(recentDocumentsFile, JSON.stringify(documents.slice(0, 30), null, 2), 'utf8');
}

async function recordRecentDocument(documentPath) {
  const normalized = normalizeUserPath(documentPath);
  if (!isSupportedDocument(normalized)) {
    throw new Error('한글 문서(.hwp, .hwpx)만 최근 문서로 저장할 수 있습니다.');
  }
  const stat = await fsp.stat(normalized);
  if (!stat.isFile()) throw new Error('최근 문서로 저장할 파일이 아닙니다.');

  const recent = await loadRecentDocuments();
  const next = [
    {
      path: normalized,
      name: path.basename(normalized),
      size: stat.size,
      mtime: stat.mtime.toISOString(),
      openedAt: new Date().toISOString()
    },
    ...recent.filter((item) => String(item?.path || '').toLowerCase() !== normalized.toLowerCase())
  ];
  await saveRecentDocuments(next);
  return next.slice(0, 30);
}

function parseIndexRoots(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // 쉼표/줄바꿈으로 전달된 개발용 호출도 허용한다.
  }
  return value.split(/[\r\n,]+/).map((item) => item.trim()).filter(Boolean);
}

function resolveIndexRoots(value) {
  const requested = parseIndexRoots(value);
  const roots = [];
  for (const item of requested) {
    if (String(item).toLowerCase() === 'drives') {
      roots.push(...getWindowsDrives().map((drive) => drive.path));
      continue;
    }
    roots.push(normalizeUserPath(item));
  }
  return [...new Set(roots.map((item) => item.toLowerCase()))]
    .map((key) => roots.find((item) => item.toLowerCase() === key));
}

async function collectIndexedDocuments(roots, options = {}) {
  const maxFiles = Math.min(Math.max(Number(options.maxFiles) || 20000, 1), 50000);
  const maxDepth = Math.min(Math.max(Number(options.maxDepth) || 64, 1), 128);
  const excludedRoots = Array.isArray(options.excludedRoots) ? options.excludedRoots : [];
  const files = [];
  const stack = roots.map((root) => ({ root, depth: 0 }));
  const visitedDirectories = new Set();

  while (stack.length > 0 && files.length < maxFiles) {
    const { root, depth } = stack.pop();
    let realRoot;
    try {
      realRoot = await fsp.realpath(root);
      const stat = await fsp.stat(realRoot);
      if (!stat.isDirectory()) continue;
    } catch {
      continue;
    }
    if (isExcludedPath(realRoot, excludedRoots)) continue;
    const directoryKey = realRoot.toLowerCase();
    if (visitedDirectories.has(directoryKey)) continue;
    visitedDirectories.add(directoryKey);

    let entries;
    try {
      entries = await fsp.readdir(realRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const entryPath = path.join(realRoot, entry.name);
      if (entry.isDirectory() && depth < maxDepth) {
        if (isExcludedPath(entryPath, excludedRoots)) continue;
        stack.push({ root: entryPath, depth: depth + 1 });
        continue;
      }
      if (!entry.isFile() || !isSupportedDocument(entryPath) || isExcludedPath(entryPath, excludedRoots)) continue;
      try {
        const stat = await fsp.stat(entryPath);
        files.push({
          path: entryPath,
          name: entry.name,
          size: stat.size,
          mtime: stat.mtime.toISOString(),
          mtimeMs: stat.mtimeMs
        });
      } catch {
        // 파일이 검색 중 삭제되거나 권한이 없으면 다음 파일로 진행한다.
      }
      if (files.length >= maxFiles) break;
    }
  }

  files.sort((a, b) => a.path.localeCompare(b.path, 'ko'));
  return { files, truncated: files.length >= maxFiles };
}

async function getDocumentIndexChanges(roots, options = {}) {
  const settings = await loadIndexSettings();
  const scanned = await collectIndexedDocuments(roots, {
    ...options,
    excludedRoots: settings.excludedRoots
  });
  const index = await getDocumentIndex();
  const indexed = await index.list();
  const indexedByPath = new Map(indexed.map((item) => [item.path.toLowerCase(), item]));
  const files = scanned.files.filter((file) => {
    const previous = indexedByPath.get(file.path.toLowerCase());
    return !previous || previous.size !== file.size || previous.mtimeMs !== file.mtimeMs;
  });
  const scannedPaths = new Set(scanned.files.map((file) => file.path.toLowerCase()));
  const removed = scanned.truncated
    ? []
    : indexed
      .filter((item) => roots.some((root) => isPathWithinRoot(item.path, root)))
      .filter((item) => !scannedPaths.has(item.path.toLowerCase()))
      .map((item) => item.path);
  return {
    roots,
    files,
    removed,
    truncated: scanned.truncated,
    indexedDocuments: indexed.length
  };
}

function processDocumentInWorker(file, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'document-index-worker.js'));
    const requestId = randomUUID();
    let settled = false;
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      worker.removeAllListeners();
    };
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      worker.terminate().catch(() => {});
      callback(value);
    };
    const onAbort = () => {
      worker.postMessage({ type: 'cancel', id: requestId });
      const error = new Error('색인 작업이 취소되었습니다.');
      error.name = 'AbortError';
      finish(reject, error);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.on('message', (message) => {
      if (message?.id !== requestId) return;
      if (message.type === 'result') finish(resolve, message.record);
      else if (message.type === 'error') {
        const error = new Error(message.error?.message || '문서 파싱에 실패했습니다.');
        error.name = message.error?.name || 'Error';
        finish(reject, error);
      }
    });
    worker.on('error', (error) => finish(reject, error));
    worker.on('exit', (code) => {
      if (!settled && code !== 0) finish(reject, new Error('색인 Worker가 비정상 종료되었습니다.'));
    });
    worker.postMessage({ type: 'index', id: requestId, file });
  });
}

async function startDocumentIndexJob({ roots, maxFiles, maxDepth, concurrency, silent = false } = {}) {
  const changeSet = await getDocumentIndexChanges(roots, { maxFiles, maxDepth });
  const items = [
    ...changeSet.files.map((file) => ({ kind: 'file', ...file })),
    ...changeSet.removed.map((documentPath) => ({ kind: 'remove', path: documentPath, name: path.basename(documentPath) }))
  ];
  const index = await getDocumentIndex();
  let persistQueue = Promise.resolve();
  let pendingRecords = [];
  const flushRecords = async () => {
    if (pendingRecords.length === 0) return;
    const records = pendingRecords;
    pendingRecords = [];
    await index.upsertMany(records);
  };
  const job = indexJobManager.start({
    items,
    concurrency,
    processItem: async (item, context) => {
      if (item.kind === 'remove') return item;
      return processDocumentInWorker(item, context);
    },
    onItem: async (result, item) => {
      persistQueue = persistQueue.then(async () => {
        if (item.kind === 'remove') {
          await flushRecords();
          await index.remove(item.path);
          return;
        }
        pendingRecords.push(normalizeIndexRecord(result));
        if (pendingRecords.length >= 4) await flushRecords();
      });
      return persistQueue;
    },
    onComplete: async () => {
      await persistQueue;
      await flushRecords();
    }
  });
  job.changeSet = changeSet;
  job.silent = silent;
  return { job, changeSet };
}

function serializeJob(job) {
  return {
    id: job.id,
    status: job.status,
    progress: job.progress,
    result: job.result,
    undoToken: job.undoToken,
    error: job.error
  };
}

async function startOperationJob(plan) {
  const job = {
    id: randomUUID(),
    status: 'queued',
    progress: {
      total: plan.entries.length,
      processed: 0,
      completed: 0,
      skipped: 0,
      failed: 0,
      percent: 0,
      current: null
    },
    result: null,
    undoToken: null,
    error: null,
    createdAt: new Date().toISOString(),
    controller: new AbortController()
  };
  operationJobs.set(job.id, job);

  (async () => {
    job.status = 'running';
    try {
      const result = await executeOperationPlan(plan, {
        signal: job.controller.signal,
        trashItem: moveToRecycleBin,
        onProgress: (progress) => {
          job.progress = progress;
        }
      });
      job.result = result;
      job.progress = {
        ...job.progress,
        percent: result.status === 'cancelled' ? job.progress.percent : 100
      };
      job.status = result.status;

      if (result.undoEntries.length > 0) {
        job.undoToken = randomUUID();
        await operationHistory.recordUndo(job.undoToken, result.undoEntries, {
          operation: plan.operation,
          jobId: job.id
        });
      }
      await operationHistory.recordJob(job);
    } catch (error) {
      job.status = 'failed';
      job.error = error.message;
      await operationHistory.recordJob(job);
    }
  })();

  return job;
}

// 윈도우 드라이브 볼륨 라벨 및 유형 획득 헬퍼 (메모리 캐싱 및 타임아웃 세팅 보강)
let driveLabelsCache = null;
let lastCacheTime = 0;
const CACHE_TTL = 30000; // 30초 캐시 유효

function getWindowsDriveLabels() {
  const now = Date.now();
  if (driveLabelsCache && (now - lastCacheTime < CACHE_TTL)) {
    return driveLabelsCache;
  }
  
  const labels = {};
  try {
    // powershell 조회 지연을 방지하기 위해 2초 타임아웃을 강제함
    const output = execSync('powershell -NoProfile -Command "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID, VolumeName, DriveType | ConvertTo-Json"', { encoding: 'utf8', timeout: 2000 });
    if (output.trim()) {
      const list = JSON.parse(output);
      const items = Array.isArray(list) ? list : [list];
      items.forEach(item => {
        if (item && item.DeviceID) {
          const letter = item.DeviceID.toUpperCase(); // 예: "C:"
          labels[letter] = {
            volumeName: item.VolumeName || '',
            driveType: item.DriveType
          };
        }
      });
    }
    driveLabelsCache = labels;
    lastCacheTime = now;
  } catch (e) {
    console.warn('PowerShell 드라이브 라벨 수집 실패/시간초과 (캐시 대체 작동):', e.message);
    if (driveLabelsCache) return driveLabelsCache;
  }
  return labels;
}

// 윈도우 드라이브 리스트 획득 헬퍼
function getWindowsDrives() {
  const drives = [];
  const labels = getWindowsDriveLabels();
  
  // powershell에서 수집한 드라이브 목록만 사용 (A-Z 스캔시 네트워크 드라이브 행 걸림 방지)
  const validLetters = Object.keys(labels).sort();
  
  for (const letter of validLetters) {
    const drivePath = letter + '\\';
    try {
      const info = labels[letter] || { volumeName: '', driveType: 3 };
      let name = info.volumeName;
      
      if (!name) {
        if (letter === 'C:') name = '로컬 디스크';
        else if (info.driveType === 5) name = 'CD 드라이브';
        else name = '로컬 디스크';
      }
      
      const formattedName = `${name} (${letter})`;
      drives.push({
        name: formattedName,
        path: drivePath,
        isDrive: true
      });
    } catch (e) {
      // 권한 문제 등 예외 디렉토리는 건너뜀
    }
  }
  
  if (drives.length === 0) {
    drives.push({
      name: '로컬 디스크 (C:)',
      path: 'C:\\',
      isDrive: true
    });
  }
  return drives;
}

// 1. 디렉토리 탐색 API
app.get('/api/explore', async (req, res) => {
  let targetPath = req.query.path || DEFAULT_START_DIR;
  if (String(targetPath).toLowerCase() !== 'drives') {
    try {
      targetPath = normalizeUserPath(targetPath);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
  }
  const favorites = await loadFavorites();

  // 드라이브 목록 요청 처리 (path가 'drives'일 때)
  if (targetPath.toLowerCase() === 'drives') {
    const drives = getWindowsDrives();
    return res.json({
      currentPath: 'drives',
      parentPath: null,
      folders: drives,
      files: [],
      favorites
    });
  }

  try {
    // 디렉토리 존재 확인
    if (!fs.existsSync(targetPath)) {
      return res.status(404).json({ error: '경로가 존재하지 않습니다.' });
    }

    const stat = fs.statSync(targetPath);
    if (!stat.isDirectory()) {
      return res.status(400).json({ error: '지정된 경로는 디렉토리가 아닙니다.' });
    }

    const parentPath = path.dirname(targetPath) === targetPath ? 'drives' : path.dirname(targetPath);
    const dirContents = fs.readdirSync(targetPath, { withFileTypes: true });

    const folders = [];
    const files = [];

    for (const entry of dirContents) {
      const entryPath = path.join(targetPath, entry.name);

      try {
        // 숨김 파일/폴더는 스킵 (윈도우에서 이름이 .으로 시작하는 파일 포함)
        if (entry.name.startsWith('.')) continue;

        if (entry.isDirectory()) {
          folders.push({
            name: entry.name,
            path: entryPath
          });
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (ext === '.hwp' || ext === '.hwpx') {
            const fileStat = fs.statSync(entryPath);
            files.push({
              name: entry.name,
              path: entryPath,
              size: fileStat.size,
              birthtime: fileStat.birthtime || fileStat.ctime,
              mtime: fileStat.mtime
            });
          }
        }
      } catch (err) {
        // 특정 권한 없는 폴더나 깨진 링크 파일 등 읽기 실패 시 무시하고 진행
      }
    }

    // 이름순으로 정렬
    folders.sort((a, b) => a.name.localeCompare(b.name, 'ko'));
    files.sort((a, b) => a.name.localeCompare(b.name, 'ko'));

    // 윈도우 OneDrive 환경 변수 분석을 통한 실제 드라이브 경로 수집
    const onedrives = [];
    const envKeys = ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'];
    const addedPaths = new Set();
    
    envKeys.forEach(key => {
      const odPath = process.env[key];
      if (odPath && fs.existsSync(odPath) && !addedPaths.has(odPath)) {
        addedPaths.add(odPath);
        const name = path.basename(odPath);
        onedrives.push({
          name: name === 'OneDrive' ? 'OneDrive - 개인' : name,
          path: odPath
        });
      }
    });

    res.json({
      currentPath: targetPath,
      parentPath,
      folders,
      files,
      onedrives,
      favorites
    });
  } catch (err) {
    console.error(`Failed to read path: ${targetPath}`, err);
    res.status(500).json({ error: '디렉토리를 읽지 못했습니다. 권한이 없거나 다른 프로세스에서 사용 중일 수 있습니다.' });
  }
});

// 2. 한글 파일 다운로드/스트림 API (파일 Lock 우회를 위해 fs.readFile 사용)
app.get('/api/file', (req, res) => {
  const filePath = req.query.path;
  if (!filePath) {
    return res.status(400).json({ error: '파일 경로가 필요합니다.' });
  }

  let normalizedPath;
  try {
    normalizedPath = normalizeUserPath(filePath);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  try {
    if (!fs.existsSync(normalizedPath)) {
      return res.status(404).json({ error: '파일을 찾을 수 없습니다.' });
    }

    const stat = fs.statSync(normalizedPath);
    if (!stat.isFile()) {
      return res.status(400).json({ error: '지정된 경로는 파일이 아닙니다.' });
    }

    const ext = path.extname(normalizedPath).toLowerCase();
    if (ext !== '.hwp' && ext !== '.hwpx') {
      return res.status(400).json({ error: '한글 문서(.hwp, .hwpx) 파일만 읽을 수 있습니다.' });
    }

    // 파일 이름 인코딩 처리
    const safeName = path.basename(normalizedPath);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(safeName)}`);
    
    // 스트림 대신 완전히 파일을 다 읽은 후 즉시 닫아 윈도우 파일 락 예방
    fs.readFile(normalizedPath, (err, data) => {
      if (err) {
        console.error(`Failed to read file: ${normalizedPath}`, err);
        return res.status(500).json({ error: '파일을 읽어오지 못했습니다.' });
      }
      res.send(data);
    });
  } catch (err) {
    console.error(`Failed to stream file: ${normalizedPath}`, err);
    res.status(500).json({ error: '파일을 스트리밍하지 못했습니다.' });
  }
});

// 2.1 파일 정보 API (Windows 파일 연결/최근 문서에서 뷰어를 직접 열 때 사용)
app.get('/api/file-info', async (req, res) => {
  try {
    const normalized = normalizeUserPath(req.query.path);
    if (!isSupportedDocument(normalized)) {
      return res.status(400).json({ error: '한글 문서(.hwp, .hwpx)만 열 수 있습니다.' });
    }
    const stat = await fsp.stat(normalized);
    if (!stat.isFile()) return res.status(400).json({ error: '지정된 경로는 파일이 아닙니다.' });
    return res.json({
      path: normalized,
      name: path.basename(normalized),
      size: stat.size,
      mtime: stat.mtime.toISOString(),
      mtimeMs: stat.mtimeMs
    });
  } catch (error) {
    return res.status(404).json({ error: error.message || '파일 정보를 읽지 못했습니다.' });
  }
});

// 2.2 최근 문서 API
app.get('/api/recent-documents', async (_req, res) => {
  const recent = await loadRecentDocuments();
  const available = [];
  for (const item of recent) {
    try {
      const stat = await fsp.stat(item.path);
      if (stat.isFile() && isSupportedDocument(item.path)) {
        available.push({
          ...item,
          name: path.basename(item.path),
          size: stat.size,
          mtime: stat.mtime.toISOString()
        });
      }
    } catch {
      // 삭제되거나 이동된 문서는 최근 목록에서 숨긴다.
    }
  }
  if (available.length !== recent.length) await saveRecentDocuments(available);
  return res.json({ recent: available.slice(0, 30) });
});

app.post('/api/recent-documents', async (req, res) => {
  try {
    const recent = await recordRecentDocument(req.body && req.body.path);
    return res.status(201).json({ success: true, recent });
  } catch (error) {
    return res.status(400).json({ error: error.message || '최근 문서를 저장하지 못했습니다.' });
  }
});

app.delete('/api/recent-documents', async (_req, res) => {
  await saveRecentDocuments([]);
  return res.json({ success: true, recent: [] });
});

// 2.3 HWP/HWPX 본문 SQLite 색인 API
app.get('/api/document-index/settings', async (_req, res) => {
  try {
    const settings = await loadIndexSettings();
    return res.json({
      ...settings,
      databasePath: resolveDocumentIndexPath(settings),
      encryptedAtRest: true,
      bodyLeavesThisDevice: false
    });
  } catch (error) {
    return res.status(503).json({ error: error.message || '문서 색인 설정을 읽지 못했습니다.' });
  }
});

app.patch('/api/document-index/settings', async (req, res) => {
  try {
    const current = await loadIndexSettings();
    const requested = { ...current, ...(req.body || {}) };
    if (requested.databasePath && !path.isAbsolute(String(requested.databasePath))) {
      return res.status(400).json({ error: '색인 데이터베이스 경로는 절대 경로여야 합니다.' });
    }
    for (const key of ['excludedRoots', 'watchRoots']) {
      if (!Array.isArray(requested[key])) continue;
      const relativeRoot = requested[key].find((root) => root && !path.isAbsolute(String(root)));
      if (relativeRoot) {
        return res.status(400).json({ error: `${key === 'watchRoots' ? '감시' : '제외'} 폴더는 절대 경로여야 합니다.` });
      }
    }
    const settings = await saveIndexSettings(requested);
    return res.json({
      ...settings,
      databasePath: resolveDocumentIndexPath(settings),
      encryptedAtRest: true,
      bodyLeavesThisDevice: false
    });
  } catch (error) {
    return res.status(400).json({ error: error.message || '문서 색인 설정을 저장하지 못했습니다.' });
  }
});

app.get('/api/document-index/status', async (_req, res) => {
  try {
    const index = await getDocumentIndex();
    return res.json({
      indexedDocuments: await index.count(),
      database: resolveDocumentIndexPath(await loadIndexSettings()),
      encryptedAtRest: true
    });
  } catch (error) {
    return res.status(503).json({ error: error.message });
  }
});

app.get('/api/document-index/files', async (req, res) => {
  try {
    const roots = resolveIndexRoots(req.query.roots || req.query.root);
    if (roots.length === 0) return res.status(400).json({ error: '색인할 폴더를 하나 이상 지정하십시오.' });
    const settings = await loadIndexSettings();
    const result = await collectIndexedDocuments(roots, {
      maxFiles: req.query.maxFiles,
      maxDepth: req.query.maxDepth,
      excludedRoots: settings.excludedRoots
    });
    return res.json({ roots, ...result });
  } catch (error) {
    return res.status(400).json({ error: error.message || '색인 대상 폴더를 읽지 못했습니다.' });
  }
});

function isPathWithinRoot(candidatePath, rootPath) {
  const candidate = path.resolve(candidatePath).toLowerCase();
  const root = path.resolve(rootPath).toLowerCase();
  return candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

app.get('/api/document-index/changes', async (req, res) => {
  try {
    const roots = resolveIndexRoots(req.query.roots || req.query.root);
    if (roots.length === 0) return res.status(400).json({ error: '변경을 확인할 색인 폴더를 지정하십시오.' });
    const result = await getDocumentIndexChanges(roots, {
      maxFiles: req.query.maxFiles,
      maxDepth: req.query.maxDepth
    });
    return res.json(result);
  } catch (error) {
    return res.status(400).json({ error: error.message || '문서 색인 변경 사항을 확인하지 못했습니다.' });
  }
});

app.post('/api/document-index/jobs', async (req, res) => {
  try {
    const roots = resolveIndexRoots(req.body?.roots || req.body?.root);
    if (roots.length === 0) return res.status(400).json({ error: '색인할 폴더를 하나 이상 지정하십시오.' });
    const settings = await loadIndexSettings();
    const { job, changeSet } = await startDocumentIndexJob({
      roots,
      maxFiles: req.body?.maxFiles,
      maxDepth: req.body?.maxDepth,
      concurrency: req.body?.concurrency || settings.maxConcurrency,
      silent: req.body?.silent === true
    });
    job.done.then(async (result) => {
      if (result.status !== 'cancelled') {
        await operationHistory.recordJob({
          id: result.id,
          status: result.status,
          progress: result.progress,
          result: { roots, changeSet }
        });
      }
    }).catch(() => {});
    return res.status(202).json({
      job: indexJobManager.get(job.id),
      roots,
      changed: changeSet.files.length,
      removed: changeSet.removed.length
    });
  } catch (error) {
    return res.status(400).json({ error: error.message || '문서 색인 작업을 시작하지 못했습니다.' });
  }
});

app.get('/api/document-index/jobs/:jobId', (req, res) => {
  const job = indexJobManager.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: '문서 색인 작업을 찾을 수 없습니다.' });
  return res.json({ job });
});

app.post('/api/document-index/jobs/:jobId/pause', (req, res) => {
  if (!indexJobManager.pause(req.params.jobId)) {
    return res.status(409).json({ error: '일시정지할 수 없는 문서 색인 작업입니다.' });
  }
  return res.json({ job: indexJobManager.get(req.params.jobId) });
});

app.post('/api/document-index/jobs/:jobId/resume', (req, res) => {
  if (!indexJobManager.resume(req.params.jobId)) {
    return res.status(409).json({ error: '재개할 수 없는 문서 색인 작업입니다.' });
  }
  return res.json({ job: indexJobManager.get(req.params.jobId) });
});

app.post('/api/document-index/jobs/:jobId/cancel', (req, res) => {
  if (!indexJobManager.cancel(req.params.jobId)) {
    return res.status(409).json({ error: '취소할 수 없는 문서 색인 작업입니다.' });
  }
  return res.json({ job: indexJobManager.get(req.params.jobId) });
});

app.get('/api/document-index/jobs/:jobId/events', (req, res) => {
  if (!indexJobManager.get(req.params.jobId)) return res.status(404).json({ error: '문서 색인 작업을 찾을 수 없습니다.' });
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  const emit = () => {
    const job = indexJobManager.get(req.params.jobId);
    if (!job || res.writableEnded) return;
    res.write(`event: progress\ndata: ${JSON.stringify(job)}\n\n`);
    if (['completed', 'completed-with-errors', 'cancelled', 'failed'].includes(job.status)) cleanup();
  };
  const timer = setInterval(emit, 500);
  const cleanup = () => {
    clearInterval(timer);
    req.off('close', cleanup);
  };
  req.on('close', cleanup);
  emit();
});

app.post('/api/document-index', async (req, res) => {
  try {
    const requestedPath = normalizeUserPath(req.body && req.body.path);
    if (!isSupportedDocument(requestedPath)) {
      return res.status(400).json({ error: '한글 문서(.hwp, .hwpx)만 색인할 수 있습니다.' });
    }
    const stat = await fsp.stat(requestedPath);
    if (!stat.isFile()) return res.status(400).json({ error: '지정된 경로는 파일이 아닙니다.' });
    const text = typeof req.body.text === 'string' ? req.body.text : '';
    const pages = Array.isArray(req.body.pages) ? req.body.pages : [];
    if (text.length > 25 * 1024 * 1024) {
      return res.status(413).json({ error: '문서 본문이 너무 커서 색인할 수 없습니다.' });
    }
    const index = await getDocumentIndex();
    const record = normalizeIndexRecord({
      path: requestedPath,
      name: path.basename(requestedPath),
      size: stat.size,
      mtime: stat.mtime.toISOString(),
      mtimeMs: stat.mtimeMs,
      text,
      pages
    });
    await index.upsert(record);
    return res.status(201).json({ success: true, path: requestedPath, indexedAt: new Date().toISOString() });
  } catch (error) {
    return res.status(400).json({ error: error.message || '문서 본문을 색인하지 못했습니다.' });
  }
});

app.post('/api/document-index/batch', async (req, res) => {
  try {
    const documents = Array.isArray(req.body?.documents) ? req.body.documents : [];
    if (documents.length === 0) {
      return res.status(400).json({ error: '저장할 문서 색인 항목이 없습니다.' });
    }
    if (documents.length > 16) {
      return res.status(413).json({ error: '한 번에 저장할 수 있는 문서는 16개까지입니다.' });
    }

    const records = [];
    for (const document of documents) {
      const requestedPath = normalizeUserPath(document?.path);
      if (!isSupportedDocument(requestedPath)) {
        throw new Error('한글 문서(.hwp, .hwpx)만 색인할 수 있습니다.');
      }
      const stat = await fsp.stat(requestedPath);
      if (!stat.isFile()) throw new Error('색인 대상 경로가 파일이 아닙니다.');
      const text = typeof document?.text === 'string' ? document.text : '';
      const pages = Array.isArray(document?.pages) ? document.pages : [];
      if (text.length > 25 * 1024 * 1024) {
        throw new Error('문서 본문이 너무 커서 색인할 수 없습니다.');
      }
      records.push(normalizeIndexRecord({
        path: requestedPath,
        name: path.basename(requestedPath),
        size: stat.size,
        mtime: stat.mtime.toISOString(),
        mtimeMs: stat.mtimeMs,
        text,
        pages
      }));
    }

    const index = await getDocumentIndex();
    await index.upsertMany(records);
    return res.status(201).json({
      success: true,
      indexed: records.length,
      paths: records.map((record) => record.path),
      indexedAt: new Date().toISOString()
    });
  } catch (error) {
    return res.status(400).json({ error: error.message || '문서 색인을 일괄 저장하지 못했습니다.' });
  }
});

app.delete('/api/document-index', async (req, res) => {
  try {
    const index = await getDocumentIndex();
    if (req.body && req.body.clear === true) await index.clear();
    else await index.remove(normalizeUserPath(req.body?.path || req.query.path));
    return res.json({ success: true, indexedDocuments: await index.count() });
  } catch (error) {
    return res.status(400).json({ error: error.message || '문서 색인을 삭제하지 못했습니다.' });
  }
});

app.get('/api/document-search', async (req, res) => {
  try {
    const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!query) return res.json({ query: '', results: [], indexedDocuments: 0 });
    const index = await getDocumentIndex();
    let root = null;
    if (req.query.root) root = normalizeUserPath(req.query.root);
    const extensions = String(req.query.extensions || '')
      .split(',')
      .map((extension) => extension.trim())
      .filter(Boolean);
    const results = await index.search(query, {
      limit: req.query.limit,
      exactPhrase: req.query.exactPhrase === 'true',
      root,
      extensions,
      modifiedAfter: req.query.modifiedAfter || '',
      modifiedBefore: req.query.modifiedBefore || ''
    });
    const withFreshness = await Promise.all(results.map(async (result) => {
      try {
        const stat = await fsp.stat(result.path);
        return { ...result, stale: stat.mtimeMs !== result.mtimeMs || stat.size !== result.size };
      } catch {
        return { ...result, stale: true };
      }
    }));
    return res.json({ query, results: withFreshness, indexedDocuments: await index.count() });
  } catch (error) {
    return res.status(503).json({ error: error.message || '문서 본문 검색에 실패했습니다.' });
  }
});

app.get('/api/document-index/watch', (req, res) => {
  let roots;
  try {
    roots = resolveIndexRoots(req.query.roots || req.query.root);
    if (roots.length === 0) return res.status(400).json({ error: '감시할 색인 폴더를 지정하십시오.' });
  } catch (error) {
    return res.status(400).json({ error: error.message || '색인 폴더를 확인하지 못했습니다.' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  const settingsPromise = loadIndexSettings();
  let closed = false;
  let watcherManager;
  settingsPromise.then((settings) => {
    if (closed) return;
    watcherManager = new DocumentWatchManager({
      resyncIntervalMs: settings.syncIntervalMinutes * 60 * 1000
    });
    watcherManager.start(roots, (event) => {
      if (closed || res.writableEnded) return;
      if (event.type === 'resync') {
        res.write(`event: resync\ndata: ${JSON.stringify(event)}\n\n`);
        return;
      }
      if (isExcludedPath(event.path, settings.excludedRoots)) return;
      res.write(`event: document-change\ndata: ${JSON.stringify({
        path: event.path,
        eventType: event.eventType,
        exists: fs.existsSync(event.path),
        changedAt: event.changedAt || new Date().toISOString()
      })}\n\n`);
    });
  }).catch((error) => console.warn('[document-index] 감시 설정을 읽지 못했습니다:', error.message));

  const heartbeat = setInterval(() => {
    if (!closed && !res.writableEnded) res.write(': keep-alive\n\n');
  }, 15000);
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    watcherManager?.stop();
  };
  req.on('close', cleanup);
});

// 2.5 일괄 파일 작업 API (휴지통 이동, 복사, 이동, 진행률, 취소, 실행 취소)
function parseOperationRequest(body = {}) {
  const operation = body.operation;
  if (!['copy', 'move', 'trash'].includes(operation)) {
    throw new Error('지원하지 않는 파일 작업입니다.');
  }

  if (!Array.isArray(body.items) || body.items.length === 0) {
    throw new Error('작업할 파일이나 폴더를 하나 이상 선택하십시오.');
  }

  return {
    operation,
    items: body.items.map(normalizeUserPath),
    destinationDir: operation === 'trash' ? null : normalizeUserPath(body.destinationDir),
    conflictPolicy: ['prompt', 'overwrite', 'skip', 'rename'].includes(body.conflictPolicy)
      ? body.conflictPolicy
      : 'prompt'
  };
}

app.post('/api/file-operations', async (req, res) => {
  try {
    const request = parseOperationRequest(req.body);
    const plan = await createOperationPlan(request);

    if (plan.conflicts.length > 0 && request.conflictPolicy === 'prompt') {
      return res.status(409).json({
        error: '같은 이름의 항목이 있습니다. 처리 방법을 선택하십시오.',
        conflicts: plan.conflicts,
        plan
      });
    }

    if (plan.entries.length === 0 && plan.errors.length > 0) {
      return res.status(400).json({ error: plan.errors[0].error, plan });
    }

    const job = await startOperationJob(plan);
    return res.status(202).json({ jobId: job.id, status: job.status });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

app.get('/api/file-operations/:jobId', (req, res) => {
  const job = operationJobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: '파일 작업을 찾을 수 없습니다.' });
  }
  return res.json(serializeJob(job));
});

app.post('/api/file-operations/:jobId/cancel', (req, res) => {
  const job = operationJobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: '파일 작업을 찾을 수 없습니다.' });
  }
  job.controller.abort();
  return res.json({ success: true });
});

app.post('/api/file-operations/undo', async (req, res) => {
  const token = req.body && req.body.token;
  const record = token ? await operationHistory.getUndo(token) : null;
  if (!record) {
    return res.status(404).json({ error: '실행 취소할 파일 작업을 찾을 수 없습니다.' });
  }

  const restored = [];
  const errors = [];
  for (const entry of record.entries) {
    try {
      await undoOperationEntry(entry);
      restored.push(entry.originalPath);
    } catch (error) {
      errors.push({ path: entry.originalPath, error: error.message });
    }
  }

  if (errors.length === 0) {
    await operationHistory.consumeUndo(token);
  }
  return res.json({ success: errors.length === 0, restored, errors });
});

app.get('/api/file-operations/history', async (_req, res) => {
  return res.json({ jobs: await operationHistory.listJobs() });
});

// 2.6 새 폴더 생성 API
app.post('/api/folder', async (req, res) => {
  try {
    const destinationDir = normalizeUserPath(req.body && req.body.destinationDir);
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    if (!name || name === '.' || name === '..' || /[<>:"/\\|?*]/.test(name)) {
      return res.status(400).json({ error: '사용할 수 없는 폴더 이름입니다.' });
    }

    const newPath = path.join(destinationDir, name);
    if (await fsp.stat(newPath).then(() => true).catch(() => false)) {
      return res.status(409).json({ error: '같은 이름의 폴더가 이미 있습니다.' });
    }
    await fsp.mkdir(newPath);
    return res.status(201).json({ success: true, path: newPath, name });
  } catch (error) {
    return res.status(400).json({ error: error.message || '폴더를 만들지 못했습니다.' });
  }
});

// 2.7 사용자 즐겨찾기 저장 API
app.get('/api/favorites', async (req, res) => {
  return res.json({ favorites: await loadFavorites() });
});

app.post('/api/favorites', async (req, res) => {
  try {
    const favoritePath = normalizeUserPath(req.body && req.body.path);
    const stat = await fsp.stat(favoritePath);
    if (!stat.isDirectory()) {
      return res.status(400).json({ error: '폴더만 즐겨찾기에 추가할 수 있습니다.' });
    }

    const favorites = await loadFavorites();
    const alreadyPinned = favorites.some((item) => item.path.toLowerCase() === favoritePath.toLowerCase());
    if (!alreadyPinned) {
      favorites.push({
        name: (req.body.name || path.basename(favoritePath) || favoritePath).trim(),
        path: favoritePath
      });
      await saveFavorites(favorites);
    }
    return res.status(201).json({ success: true, favorites });
  } catch (error) {
    return res.status(400).json({ error: error.message || '즐겨찾기를 저장하지 못했습니다.' });
  }
});

app.delete('/api/favorites', async (req, res) => {
  try {
    const favoritePath = normalizeUserPath(req.query.path);
    const favorites = await loadFavorites();
    const nextFavorites = favorites.filter((item) => item.path.toLowerCase() !== favoritePath.toLowerCase());
    await saveFavorites(nextFavorites);
    return res.json({ success: true, favorites: nextFavorites });
  } catch (error) {
    return res.status(400).json({ error: error.message || '즐겨찾기를 삭제하지 못했습니다.' });
  }
});

// 2.8 현재 폴더 변경 감지 Server-Sent Events
app.get('/api/watch', (req, res) => {
  let targetPath;
  try {
    targetPath = normalizeUserPath(req.query.path);
    if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isDirectory()) {
      return res.status(404).end();
    }
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  res.write('retry: 3000\n\n');

  let closed = false;
  const watcherManager = new DocumentWatchManager({
    debounceMs: 250,
    reconnectDelayMs: 1500,
    resyncIntervalMs: 60 * 1000,
    filter: () => true,
    eventName: 'change'
  });
  watcherManager.start([targetPath], (event) => {
    if (!closed && !res.writableEnded) {
      if (event.type === 'resync') {
        res.write(`event: resync\ndata: ${JSON.stringify(event)}\n\n`);
        return;
      }
      res.write(`event: change\ndata: ${JSON.stringify({
        filename: event.path ? path.relative(targetPath, event.path) : null,
        path: event.path,
        eventType: event.eventType
      })}\n\n`);
    }
  });
  const heartbeat = setInterval(() => {
    if (!closed && !res.writableEnded) res.write(': keep-alive\n\n');
  }, 15000);
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    watcherManager.stop();
  };
  req.on('close', cleanup);
});

// 3. OS 시스템 오픈 API (한글 프로그램 연동 및 연결 앱 지정 지원 - hwp.exe 직접 경로 실행 지원)
// 윈도우 레지스트리에서 한글 프로그램(Hwp.exe) 경로를 찾는 헬퍼 함수
function findHwpExecutablePath() {
  const regPaths = [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Hwp.exe',
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Hwp.exe',
    'HKLM\\SOFTWARE\\Wow6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Hwp.exe',
    'HKCU\\SOFTWARE\\Wow6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Hwp.exe'
  ];

  for (const regPath of regPaths) {
    try {
      const regQuery = `reg query "${regPath}" /ve`;
      const output = execSync(regQuery, { encoding: 'utf8', timeout: 1000 });
      const match = output.match(/REG_SZ\s+(.+)/);
      if (match && match[1]) {
        const hwpPath = match[1].trim();
        if (fs.existsSync(hwpPath)) {
          return hwpPath;
        }
      }
    } catch (e) {
      // 개별 레지스트리 조회 실패 시 건너뜀
    }
  }

  // 표준 디렉토리 후보군 직접 탐색 (한글 2026, 2024, 2022, 2020, 2018, NEO(2016), 2014 및 구버전)
  const candidates = [
    'C:\\Program Files\\HNC\\Office 2026\\HOffice140\\Bin\\Hwp.exe',
    'C:\\Program Files\\HNC\\Office 2024\\HOffice130\\Bin\\Hwp.exe',
    'C:\\Program Files\\HNC\\Office 2022\\HOffice120\\Bin\\Hwp.exe',
    'C:\\Program Files\\HNC\\Office 2020\\HOffice110\\Bin\\Hwp.exe',
    'C:\\Program Files\\HNC\\Office 2018\\HOffice100\\Bin\\Hwp.exe',
    'C:\\Program Files\\HNC\\Office 2016\\HOffice96\\Bin\\Hwp.exe',
    'C:\\Program Files\\HNC\\Office 2014\\HOffice90\\Bin\\Hwp.exe',
    'C:\\Program Files (x86)\\HNC\\Office 2026\\HOffice140\\Bin\\Hwp.exe',
    'C:\\Program Files (x86)\\HNC\\Office 2024\\HOffice130\\Bin\\Hwp.exe',
    'C:\\Program Files (x86)\\HNC\\Office 2022\\HOffice120\\Bin\\Hwp.exe',
    'C:\\Program Files (x86)\\HNC\\Office 2020\\HOffice110\\Bin\\Hwp.exe',
    'C:\\Program Files (x86)\\HNC\\Office 2018\\HOffice100\\Bin\\Hwp.exe',
    'C:\\Program Files (x86)\\HNC\\Office 2016\\HOffice96\\Bin\\Hwp.exe',
    'C:\\Program Files (x86)\\HNC\\Office 2014\\HOffice90\\Bin\\Hwp.exe',
    'C:\\Program Files (x86)\\HNC\\Hwp80\\Hwp.exe'
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

app.post('/api/open-system', (req, res) => {
  const filePath = req.body.path;
  const targetApp = req.body.app; // 'notepad' or 'code' 등
  if (!filePath) {
    return res.status(400).json({ error: '파일 경로가 필요합니다.' });
  }
  
  let normalized;
  try {
    normalized = normalizeUserPath(filePath);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  try {
    if (!fs.existsSync(normalized)) {
      return res.status(404).json({ error: '파일이 존재하지 않습니다.' });
    }
    
    const ext = path.extname(normalized).toLowerCase();
    
    // 일반 실행(더블클릭) 시 기본 연결 프로그램으로 우회 실행
    // Session 0 격리 및 백그라운드 멈춤 방지를 위해 cmd /c start 사용
    if (!targetApp) {
      console.log(`[System Start] Launching file via cmd start: ${normalized}`);
      try {
        const child = spawn('cmd.exe', ['/c', 'start', '""', normalized], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        });
        child.unref();
        return res.json({ success: true, method: 'cmd_start' });
      } catch (err) {
        console.error('실행 실패:', err);
        return res.status(500).json({ error: '프로그램을 실행하지 못했습니다.' });
      }
    }
    
    let command = '';
    if (targetApp === 'notepad') {
      command = `notepad "${normalized}"`;
    } else if (targetApp === 'code') {
      command = `code "${normalized}"`;
    }
      // 텍스트 편집기(메모장, VS Code) 호출 시에도 비동기 spawn 활용
      const appCmd = targetApp === 'notepad' ? 'notepad.exe' : 'code';
      try {
        const child = spawn(appCmd, [normalized], {
          detached: true,
          stdio: 'ignore',
          shell: true
        });
        child.unref();
        res.json({ success: true, method: `${targetApp}_spawn` });
      } catch (err) {
        console.error(`${targetApp} 실행 실패 (spawn폴백):`, err);
        exec(command, (execErr) => {
          if (execErr) {
            return res.status(500).json({ error: `${targetApp} 프로그램으로 파일을 열지 못했습니다.` });
          }
          res.json({ success: true, method: `${targetApp}_exec` });
        });
      }

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. 기존 단일 삭제 API도 휴지통으로 이동하도록 유지
app.delete('/api/file', async (req, res) => {
  const filePath = req.query.path;
  if (!filePath) {
    return res.status(400).json({ error: '파일 경로가 필요합니다.' });
  }

  try {
    const normalized = normalizeUserPath(filePath);
    if (!fs.existsSync(normalized)) {
      return res.status(404).json({ error: '파일을 찾을 수 없습니다.' });
    }

    await moveToRecycleBin(normalized);
    res.json({ success: true });
  } catch (err) {
    console.error('파일 삭제 실패:', err);
    res.status(500).json({ error: err.message || '파일을 휴지통으로 이동하지 못했습니다. 권한이 없거나 사용 중일 수 있습니다.' });
  }
});

// 5. 물리 파일 복사 API
app.post('/api/copy', (req, res) => {
  const { src, destDir } = req.body;
  if (!src || !destDir) {
    return res.status(400).json({ error: '소스 경로와 목적지 폴더가 필요합니다.' });
  }
  
  let srcNormalized;
  let destDirNormalized;
  try {
    srcNormalized = normalizeUserPath(src);
    destDirNormalized = normalizeUserPath(destDir);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  
  try {
    if (!fs.existsSync(srcNormalized)) {
      return res.status(404).json({ error: '복사할 소스 파일을 찾을 수 없습니다.' });
    }
    if (!fs.existsSync(destDirNormalized)) {
      return res.status(404).json({ error: '목적지 디렉토리가 존재하지 않습니다.' });
    }
    
    const baseName = path.basename(srcNormalized);
    let destPath = path.join(destDirNormalized, baseName);
    
    // 파일명 충돌 회피 (윈도우 복사본 네이밍 매핑)
    if (fs.existsSync(destPath)) {
      const ext = path.extname(baseName);
      const nameWithoutExt = path.basename(baseName, ext);
      let counter = 1;
      let candidateName = `${nameWithoutExt} - 복사본${ext}`;
      let candidatePath = path.join(destDirNormalized, candidateName);
      
      while (fs.existsSync(candidatePath)) {
        counter++;
        candidateName = `${nameWithoutExt} - 복사본 (${counter})${ext}`;
        candidatePath = path.join(destDirNormalized, candidateName);
      }
      destPath = candidatePath;
    }
    
    const stat = fs.statSync(srcNormalized);
    if (stat.isDirectory()) {
      if (fs.cpSync) {
        fs.cpSync(srcNormalized, destPath, { recursive: true });
      } else {
        return res.status(500).json({ error: '해당 환경은 디렉토리 복사를 지원하지 않습니다.' });
      }
    } else {
      fs.copyFileSync(srcNormalized, destPath);
    }
    
    res.json({ success: true, newPath: destPath });
  } catch (err) {
    console.error('파일 복사 실패:', err);
    res.status(500).json({ error: '파일 복사에 실패했습니다.' });
  }
});

// 6. 물리 파일 이동 및 이름 바꾸기 API
app.post('/api/move', (req, res) => {
  const { src, dest } = req.body;
  if (!src || !dest) {
    return res.status(400).json({ error: '소스 경로와 목적지 경로가 필요합니다.' });
  }
  
  let srcNormalized;
  let destNormalized;
  try {
    srcNormalized = normalizeUserPath(src);
    destNormalized = normalizeUserPath(dest);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  
  try {
    if (!fs.existsSync(srcNormalized)) {
      return res.status(404).json({ error: '이동할 파일을 찾을 수 없습니다.' });
    }
    
    // dest가 존재하는 디렉토리이면 디렉토리 안으로 이동
    if (fs.existsSync(destNormalized) && fs.statSync(destNormalized).isDirectory()) {
      destNormalized = path.join(destNormalized, path.basename(srcNormalized));
    }
    
    if (srcNormalized === destNormalized) {
      return res.status(400).json({ error: '동일한 경로로는 이동할 수 없습니다.' });
    }
    
    if (fs.existsSync(destNormalized)) {
      return res.status(400).json({ error: '해당 경로에 동일한 이름의 파일이나 폴더가 이미 존재합니다.' });
    }
    
    try {
      fs.renameSync(srcNormalized, destNormalized);
    } catch (renameErr) {
      if (renameErr.code === 'EXDEV') {
        fs.cpSync(srcNormalized, destNormalized, { recursive: true });
        fs.rmSync(srcNormalized, { recursive: true, force: true });
      } else {
        throw renameErr;
      }
    }
    res.json({ success: true, newPath: destNormalized });
  } catch (err) {
    console.error('파일 이동 실패:', err);
    res.status(500).json({ error: '파일 이동 및 이름 바꾸기에 실패했습니다.' });
  }
});

// JSON 본문 오류도 HTML 대신 API 형식으로 반환하여 클라이언트가 멈추지 않도록 한다.
app.use((error, _req, res, next) => {
  if (error instanceof SyntaxError && error.status === 400 && Object.prototype.hasOwnProperty.call(error, 'body')) {
    return res.status(400).json({ error: '요청 JSON을 해석하지 못했습니다.' });
  }
  return next(error);
});

// 서버 기동
app.listen(PORT, '127.0.0.1', () => {
  console.log(`HwpLens Web Server running at http://127.0.0.1:${PORT}`);
});
