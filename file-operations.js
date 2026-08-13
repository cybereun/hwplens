const fs = require('node:fs/promises');
const path = require('node:path');

const COPY_SUFFIX = ' - 복사본';

async function pathExists(targetPath, fsApi = fs) {
  try {
    await fsApi.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function isPathInside(parentPath, childPath) {
  const relative = path.relative(path.resolve(parentPath), path.resolve(childPath));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function splitFileName(fileName) {
  const extension = path.extname(fileName);
  return {
    stem: extension ? path.basename(fileName, extension) : fileName,
    extension
  };
}

async function getUniqueDestinationPath(destinationPath, fsApi = fs, reservedPaths = new Set()) {
  const isReserved = (candidate) => reservedPaths.has(path.resolve(candidate).toLowerCase());
  if (!(await pathExists(destinationPath, fsApi)) && !isReserved(destinationPath)) {
    return destinationPath;
  }

  const directory = path.dirname(destinationPath);
  const { stem, extension } = splitFileName(path.basename(destinationPath));
  let counter = 1;

  while (true) {
    const suffix = counter === 1 ? COPY_SUFFIX : `${COPY_SUFFIX} (${counter})`;
    const candidate = path.join(directory, `${stem}${suffix}${extension}`);
    if (!(await pathExists(candidate, fsApi)) && !isReserved(candidate)) {
      return candidate;
    }
    counter += 1;
  }
}

async function createOperationPlan({
  operation,
  items = [],
  destinationDir = null,
  conflictPolicy = 'prompt',
  fsApi = fs
} = {}) {
  if (!['copy', 'move', 'trash'].includes(operation)) {
    throw new Error(`Unsupported file operation: ${operation}`);
  }

  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('At least one file operation item is required.');
  }

  if (operation !== 'trash' && !destinationDir) {
    throw new Error('A destination directory is required for copy and move.');
  }

  const entries = [];
  const conflicts = [];
  const errors = [];
  const reservedDestinations = new Set();

  for (const rawSource of items) {
    if (typeof rawSource !== 'string' || !rawSource.trim()) {
      errors.push({ source: rawSource, error: '소스 경로가 필요합니다.' });
      continue;
    }
    const source = path.normalize(rawSource.trim());
    const sourceExists = await pathExists(source, fsApi);

    if (!sourceExists) {
      errors.push({ source, error: '소스 항목을 찾을 수 없습니다.' });
      continue;
    }

    if (operation === 'trash') {
      entries.push({ source, action: 'trash' });
      continue;
    }

    const destination = path.join(path.normalize(destinationDir), path.basename(source));
    let sourceStat;
    try {
      sourceStat = await fsApi.stat(source);
    } catch (error) {
      errors.push({ source, error: error.message });
      continue;
    }

    if (sourceStat.isDirectory() && (
      path.resolve(source) === path.resolve(destinationDir) ||
      isPathInside(source, destinationDir)
    )) {
      errors.push({ source, error: '폴더를 자기 자신 또는 하위 폴더로 복사하거나 이동할 수 없습니다.' });
      continue;
    }

    if (path.resolve(source) === path.resolve(destination)) {
      errors.push({ source, destination, error: '동일한 경로로 작업할 수 없습니다.' });
      continue;
    }

    const destinationKey = path.resolve(destination).toLowerCase();
    const destinationExists = (await pathExists(destination, fsApi)) || reservedDestinations.has(destinationKey);
    if (!destinationExists) {
      entries.push({ source, destination, action: operation });
      reservedDestinations.add(destinationKey);
      continue;
    }

    if (conflictPolicy === 'skip') {
      entries.push({ source, destination, action: 'skip' });
    } else if (conflictPolicy === 'overwrite') {
      entries.push({ source, destination, action: 'overwrite' });
    } else if (conflictPolicy === 'rename') {
      const renamedDestination = await getUniqueDestinationPath(destination, fsApi, reservedDestinations);
      entries.push({ source, destination: renamedDestination, action: operation });
      reservedDestinations.add(path.resolve(renamedDestination).toLowerCase());
    } else {
      const conflict = { source, destination };
      conflicts.push(conflict);
      entries.push({ source, destination, action: 'conflict' });
    }
    reservedDestinations.add(destinationKey);
  }

  return { operation, entries, conflicts, errors };
}

async function copyEntry(source, destination, fsApi) {
  if (typeof fsApi.cp === 'function') {
    await fsApi.cp(source, destination, { recursive: true, force: true });
    return;
  }

  await fsApi.copyFile(source, destination);
}

async function moveEntry(source, destination, fsApi) {
  try {
    await fsApi.rename(source, destination);
  } catch (error) {
    if (error.code !== 'EXDEV') {
      throw error;
    }
    await copyEntry(source, destination, fsApi);
    await fsApi.rm(source, { recursive: true, force: true });
  }
}

async function executeOperationPlan(plan, {
  fsApi = fs,
  trashItem = null,
  signal = null,
  onProgress = () => {}
} = {}) {
  if (!plan || !Array.isArray(plan.entries)) {
    throw new Error('A valid file operation plan is required.');
  }

  if (plan.operation === 'trash' && typeof trashItem !== 'function') {
    throw new Error('A recycle bin adapter is required for trash operations.');
  }

  const total = plan.entries.length;
  let processed = 0;
  let completed = 0;
  let skipped = 0;
  let failed = 0;
  const errors = [...(plan.errors || [])];
  const undoEntries = [];

  const report = (current = null) => {
    onProgress({
      total,
      processed,
      completed,
      skipped,
      failed,
      percent: total === 0 ? 100 : Math.round((processed / total) * 100),
      current
    });
  };

  for (const entry of plan.entries) {
    if (signal?.aborted) {
      return { status: 'cancelled', total, processed, completed, skipped, failed, errors, undoEntries };
    }

    if (entry.action === 'skip') {
      skipped += 1;
      processed += 1;
      report(entry.source);
      continue;
    }

    if (entry.action === 'conflict') {
      failed += 1;
      processed += 1;
      errors.push({ source: entry.source, error: '충돌 해결 정책이 선택되지 않았습니다.' });
      report(entry.source);
      continue;
    }

    try {
      if (plan.operation === 'trash') {
        const trashResult = await trashItem(entry.source);
        undoEntries.push({
          originalPath: trashResult?.originalPath || entry.source,
          ...(trashResult?.restorePath ? { restorePath: trashResult.restorePath } : {})
        });
      } else {
        if (entry.action === 'overwrite') {
          await fsApi.rm(entry.destination, { recursive: true, force: true });
        }

        if (plan.operation === 'copy') {
          await copyEntry(entry.source, entry.destination, fsApi);
        } else {
          await moveEntry(entry.source, entry.destination, fsApi);
        }
        undoEntries.push({
          operation: plan.operation,
          originalPath: entry.source,
          destinationPath: entry.destination
        });
      }
      completed += 1;
    } catch (error) {
      failed += 1;
      errors.push({ source: entry.source, destination: entry.destination, error: error.message });
    }

    processed += 1;
    report(entry.source);
    await new Promise((resolve) => setImmediate(resolve));
  }

  return {
    status: failed > 0 ? 'completed-with-errors' : 'completed',
    total,
    processed,
    completed,
    skipped,
    failed,
    errors,
    undoEntries
  };
}

module.exports = {
  createOperationPlan,
  executeOperationPlan,
  getUniqueDestinationPath,
  isPathInside
};
