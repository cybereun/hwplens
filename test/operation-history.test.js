const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { OperationHistory } = require('../operation-history');

test('persists undo records and job history across instances', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hwplens-history-'));
  const filePath = path.join(root, 'operations.json');
  try {
    const first = new OperationHistory(filePath);
    await first.recordUndo('token-1', [{ operation: 'move', destinationPath: 'L:\\b', originalPath: 'L:\\a' }]);
    await first.recordJob({ id: 'job-1', status: 'completed', progress: { percent: 100 } });

    const second = new OperationHistory(filePath);
    assert.equal((await second.getUndo('token-1')).entries.length, 1);
    assert.equal((await second.listJobs())[0].id, 'job-1');
    await second.consumeUndo('token-1');
    assert.equal(await second.getUndo('token-1'), null);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
