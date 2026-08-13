const test = require('node:test');
const assert = require('node:assert/strict');

const { DocumentWatchManager } = require('../document-watch');

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('debounces duplicate document events and emits periodic resync signals', async () => {
  const watchers = [];
  const events = [];
  const manager = new DocumentWatchManager({
    debounceMs: 10,
    resyncIntervalMs: 25,
    watchFactory: (_root, _options, callback) => {
      const watcher = {
        callback,
        close() { watcher.closed = true; },
        on() { return watcher; }
      };
      watchers.push(watcher);
      return watcher;
    }
  });

  manager.start(['L:\\docs'], (event) => events.push(event));
  watchers[0].callback('change', '계약.hwp');
  watchers[0].callback('change', '계약.hwp');
  await wait(18);
  assert.equal(events.filter((event) => event.type === 'document-change').length, 1);
  await wait(20);
  assert.ok(events.some((event) => event.type === 'resync'));
  manager.stop();
  assert.equal(watchers[0].closed, true);
});

test('reconnects a watcher after a watch error', async () => {
  let attempts = 0;
  const watchers = [];
  const manager = new DocumentWatchManager({
    reconnectDelayMs: 10,
    watchFactory: (_root, _options, callback) => {
      attempts += 1;
      const watcher = { callback, close() {}, on() { return watcher; } };
      watchers.push(watcher);
      return watcher;
    }
  });
  manager.start(['L:\\docs'], () => {});
  watchers[0].emitError?.();
  manager.handleWatchError?.('L:\\docs');
  await wait(20);
  assert.ok(attempts >= 2);
  manager.stop();
});

test('supports generic directory events for the explorer watcher', async () => {
  const watchers = [];
  const events = [];
  const manager = new DocumentWatchManager({
    debounceMs: 10,
    resyncIntervalMs: 0,
    filter: () => true,
    eventName: 'change',
    watchFactory: (_root, _options, callback) => {
      const watcher = {
        callback,
        close() {},
        on() { return watcher; }
      };
      watchers.push(watcher);
      return watcher;
    }
  });

  manager.start(['L:\\docs'], (event) => events.push(event));
  watchers[0].callback('rename', 'notes.txt');
  await wait(18);
  assert.equal(events[0].type, 'change');
  assert.match(events[0].path, /notes\.txt$/i);
  manager.stop();
});
