const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { configureAutoUpdater } = require('../updater');

class FakeUpdater extends EventEmitter {
  constructor() {
    super();
    this.downloadCount = 0;
    this.installCount = 0;
    this.checkCount = 0;
  }

  checkForUpdates() {
    this.checkCount += 1;
    return Promise.resolve();
  }

  downloadUpdate() {
    this.downloadCount += 1;
    return Promise.resolve();
  }

  quitAndInstall() {
    this.installCount += 1;
  }
}

function flushPromises() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('prompts before downloading and installing an available update', async () => {
  const updater = new FakeUpdater();
  const responses = [0, 0];
  const dialogs = [];
  const dialog = {
    showMessageBox: async (options) => {
      dialogs.push(options);
      return { response: responses.shift() };
    }
  };

  const manager = configureAutoUpdater({ updater, dialog });
  await manager.checkForUpdates();
  updater.emit('update-available', { version: '1.0.5' });
  await flushPromises();
  updater.emit('update-downloaded', { version: '1.0.5' });
  await flushPromises();

  assert.equal(updater.autoDownload, false);
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.equal(updater.checkCount, 1);
  assert.equal(updater.downloadCount, 1);
  assert.equal(updater.installCount, 1);
  assert.equal(dialogs[0].buttons[0], '지금 다운로드');
  assert.equal(dialogs[1].buttons[0], '지금 재시작');
});

test('does not download when the user postpones the update', async () => {
  const updater = new FakeUpdater();
  const dialog = {
    showMessageBox: async () => ({ response: 1 })
  };

  configureAutoUpdater({ updater, dialog });
  updater.emit('update-available', { version: '1.0.5' });
  await flushPromises();

  assert.equal(updater.downloadCount, 0);
});
