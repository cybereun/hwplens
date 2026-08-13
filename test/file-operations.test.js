const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

const modulePath = path.join(__dirname, '..', 'file-operations.js');

async function makeTempWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hwplens-file-ops-'));
  const sourceDir = path.join(root, 'source');
  const destinationDir = path.join(root, 'destination');
  await fs.mkdir(sourceDir);
  await fs.mkdir(destinationDir);
  return { root, sourceDir, destinationDir };
}

test('plans a conflict-safe rename for a batch copy', async () => {
  assert.ok(await fs.stat(modulePath).catch(() => null), 'file-operations.js is required');
  const { createOperationPlan } = require(modulePath);
  const { root, sourceDir, destinationDir } = await makeTempWorkspace();
  const source = path.join(sourceDir, '보고서.txt');

  try {
    await fs.writeFile(source, 'new');
    await fs.writeFile(path.join(destinationDir, '보고서.txt'), 'existing');

    const plan = await createOperationPlan({
      operation: 'copy',
      items: [source],
      destinationDir,
      conflictPolicy: 'rename'
    });

    assert.equal(plan.conflicts.length, 0);
    assert.equal(path.basename(plan.entries[0].destination), '보고서 - 복사본.txt');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('executes multiple file copies and reports progress', async () => {
  assert.ok(await fs.stat(modulePath).catch(() => null), 'file-operations.js is required');
  const { createOperationPlan, executeOperationPlan } = require(modulePath);
  const { root, sourceDir, destinationDir } = await makeTempWorkspace();
  const sourceFiles = [path.join(sourceDir, 'a.txt'), path.join(sourceDir, 'b.txt')];
  const progress = [];

  try {
    await Promise.all(sourceFiles.map((file, index) => fs.writeFile(file, `file-${index}`)));
    const plan = await createOperationPlan({
      operation: 'copy',
      items: sourceFiles,
      destinationDir,
      conflictPolicy: 'prompt'
    });

    const result = await executeOperationPlan(plan, {
      onProgress: (value) => progress.push(value)
    });

    assert.equal(result.status, 'completed');
    assert.equal(result.completed, 2);
    assert.equal(progress.at(-1).percent, 100);
    assert.equal(await fs.readFile(path.join(destinationDir, 'a.txt'), 'utf8'), 'file-0');
    assert.equal(await fs.readFile(path.join(destinationDir, 'b.txt'), 'utf8'), 'file-1');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('supports explicit overwrite and skip conflict policies', async () => {
  assert.ok(await fs.stat(modulePath).catch(() => null), 'file-operations.js is required');
  const { createOperationPlan, executeOperationPlan } = require(modulePath);
  const { root, sourceDir, destinationDir } = await makeTempWorkspace();
  const source = path.join(sourceDir, 'same.txt');
  const destination = path.join(destinationDir, 'same.txt');

  try {
    await fs.writeFile(source, 'new');
    await fs.writeFile(destination, 'old');

    const skipPlan = await createOperationPlan({
      operation: 'copy',
      items: [source],
      destinationDir,
      conflictPolicy: 'skip'
    });
    const skipResult = await executeOperationPlan(skipPlan);
    assert.equal(skipResult.skipped, 1);
    assert.equal(await fs.readFile(destination, 'utf8'), 'old');

    const overwritePlan = await createOperationPlan({
      operation: 'copy',
      items: [source],
      destinationDir,
      conflictPolicy: 'overwrite'
    });
    const overwriteResult = await executeOperationPlan(overwritePlan);
    assert.equal(overwriteResult.completed, 1);
    assert.equal(await fs.readFile(destination, 'utf8'), 'new');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('detects duplicate destinations inside one batch plan', async () => {
  assert.ok(await fs.stat(modulePath).catch(() => null), 'file-operations.js is required');
  const { createOperationPlan } = require(modulePath);
  const { root, sourceDir, destinationDir } = await makeTempWorkspace();
  const secondSourceDir = path.join(root, 'source-2');
  await fs.mkdir(secondSourceDir);
  const first = path.join(sourceDir, 'duplicate.txt');
  const second = path.join(secondSourceDir, 'duplicate.txt');

  try {
    await fs.writeFile(first, 'first');
    await fs.writeFile(second, 'second');
    const promptPlan = await createOperationPlan({
      operation: 'copy',
      items: [first, second],
      destinationDir,
      conflictPolicy: 'prompt'
    });
    assert.equal(promptPlan.conflicts.length, 1);

    const renamePlan = await createOperationPlan({
      operation: 'copy',
      items: [first, second],
      destinationDir,
      conflictPolicy: 'rename'
    });
    assert.equal(new Set(renamePlan.entries.map((entry) => entry.destination)).size, 2);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('rejects copying a folder into itself', async () => {
  assert.ok(await fs.stat(modulePath).catch(() => null), 'file-operations.js is required');
  const { createOperationPlan } = require(modulePath);
  const { root, sourceDir } = await makeTempWorkspace();
  try {
    const plan = await createOperationPlan({
      operation: 'copy',
      items: [sourceDir],
      destinationDir: sourceDir,
      conflictPolicy: 'prompt'
    });
    assert.equal(plan.entries.length, 0);
    assert.equal(plan.errors.length, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('cancels a batch before starting the next item', async () => {
  assert.ok(await fs.stat(modulePath).catch(() => null), 'file-operations.js is required');
  const { createOperationPlan, executeOperationPlan } = require(modulePath);
  const { root, sourceDir, destinationDir } = await makeTempWorkspace();
  const sourceFiles = Array.from({ length: 4 }, (_, index) => path.join(sourceDir, `${index}.txt`));
  const controller = new AbortController();

  try {
    await Promise.all(sourceFiles.map((file) => fs.writeFile(file, 'data')));
    const plan = await createOperationPlan({
      operation: 'copy',
      items: sourceFiles,
      destinationDir,
      conflictPolicy: 'prompt'
    });

    const result = await executeOperationPlan(plan, {
      signal: controller.signal,
      onProgress: (value) => {
        if (value.completed === 1) controller.abort();
      }
    });

    assert.equal(result.status, 'cancelled');
    assert.equal(result.completed, 1);
    assert.equal((await fs.readdir(destinationDir)).length, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('records original paths when moving items to the recycle bin adapter', async () => {
  assert.ok(await fs.stat(modulePath).catch(() => null), 'file-operations.js is required');
  const { createOperationPlan, executeOperationPlan } = require(modulePath);
  const { root, sourceDir, destinationDir } = await makeTempWorkspace();
  const source = path.join(sourceDir, '삭제대상.txt');
  const trashed = [];

  try {
    await fs.writeFile(source, 'trash me');
    const plan = await createOperationPlan({
      operation: 'trash',
      items: [source],
      conflictPolicy: 'prompt'
    });

    const result = await executeOperationPlan(plan, {
      trashItem: async (filePath) => {
        trashed.push(filePath);
        await fs.rename(filePath, path.join(destinationDir, path.basename(filePath)));
      }
    });

    assert.equal(result.status, 'completed');
    assert.deepEqual(result.undoEntries, [{ originalPath: source }]);
    assert.deepEqual(trashed, [source]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
