const test = require('node:test');
const assert = require('node:assert/strict');

const { IndexJobManager } = require('../index-job-manager');
const { extractTextFromLayout } = require('../document-index-worker');

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeout = 1000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error('condition timed out');
    await wait(5);
  }
}

test('limits index concurrency and exposes pause, resume, cancel and ETA state', async () => {
  const manager = new IndexJobManager({ defaultConcurrency: 2 });
  const active = new Set();
  let maxActive = 0;
  const started = [];
  const job = manager.start({
    items: ['a', 'b', 'c', 'd'],
    concurrency: 2,
    processItem: async (item) => {
      started.push(item);
      active.add(item);
      maxActive = Math.max(maxActive, active.size);
      await wait(15);
      active.delete(item);
      return { item };
    }
  });

  await waitFor(() => started.length === 2);
  assert.equal(manager.pause(job.id), true);
  assert.equal(manager.get(job.id).status, 'paused');
  await wait(30);
  assert.equal(started.length, 2);
  assert.equal(manager.resume(job.id), true);
  await job.done;

  assert.equal(maxActive, 2);
  assert.equal(manager.get(job.id).status, 'completed');
  assert.equal(manager.get(job.id).progress.completed, 4);
  assert.ok(manager.get(job.id).progress.etaMs >= 0);
});

test('cancels queued index work without starting every item', async () => {
  const manager = new IndexJobManager({ defaultConcurrency: 1 });
  const started = [];
  const job = manager.start({
    items: ['a', 'b', 'c'],
    processItem: async (item) => {
      started.push(item);
      await wait(30);
      return item;
    }
  });

  await waitFor(() => started.length === 1);
  assert.equal(manager.cancel(job.id), true);
  await job.done;
  assert.equal(manager.get(job.id).status, 'cancelled');
  assert.ok(started.length < 3);
});

test('extracts page text from worker layout JSON without rendering SVG', () => {
  assert.equal(
    extractTextFromLayout({ runs: [{ text: '첫 ' }, { text: '쪽' }], bbox: { text: 'ignored' } }, []).join(''),
    '첫 쪽'
  );
});
