const path = require('node:path');

const SUPPORTED = /\.(hwp|hwpx)$/i;

class DocumentWatchManager {
  constructor({
    debounceMs = 350,
    reconnectDelayMs = 1500,
    resyncIntervalMs = 15 * 60 * 1000,
    filter = (changedPath) => SUPPORTED.test(changedPath),
    eventName = 'document-change',
    watchFactory = (root, options, callback) => require('node:fs').watch(root, options, callback)
  } = {}) {
    this.debounceMs = Math.max(0, Number(debounceMs) || 350);
    this.reconnectDelayMs = Math.max(0, Number(reconnectDelayMs) || 1500);
    this.resyncIntervalMs = Math.max(0, Number(resyncIntervalMs) || 15 * 60 * 1000);
    this.filter = typeof filter === 'function' ? filter : () => true;
    this.eventName = String(eventName || 'document-change');
    this.watchFactory = watchFactory;
    this.watchers = new Map();
    this.timers = new Map();
    this.pending = new Map();
    this.resyncTimer = null;
    this.emit = () => {};
    this.stopped = true;
  }

  start(roots, emit) {
    this.stop();
    this.emit = typeof emit === 'function' ? emit : () => {};
    this.stopped = false;
    [...new Set((Array.isArray(roots) ? roots : []).map((root) => path.resolve(root)))].forEach((root) => {
      this._open(root);
    });
    if (this.resyncIntervalMs > 0) {
      this.resyncTimer = setInterval(() => this.emit({ type: 'resync', at: new Date().toISOString() }), this.resyncIntervalMs);
    }
  }

  stop() {
    this.stopped = true;
    this.watchers.forEach((watcher) => watcher.close?.());
    this.watchers.clear();
    this.timers.forEach((timer) => clearTimeout(timer));
    this.timers.clear();
    this.pending.clear();
    if (this.resyncTimer) clearInterval(this.resyncTimer);
    this.resyncTimer = null;
  }

  handleWatchError(root) {
    if (this.stopped) return;
    const current = this.watchers.get(root);
    current?.close?.();
    this.watchers.delete(root);
    const timer = setTimeout(() => {
      this.timers.delete('reconnect:' + root);
      this._open(root);
    }, this.reconnectDelayMs);
    this.timers.set('reconnect:' + root, timer);
  }

  _open(root) {
    if (this.stopped || this.watchers.has(root)) return;
    let watcher;
    try {
      watcher = this.watchFactory(root, { recursive: true, persistent: false }, (eventType, filename) => {
        this._queue(root, eventType, filename);
      });
    } catch {
      try {
        watcher = this.watchFactory(root, { persistent: false }, (eventType, filename) => {
          this._queue(root, eventType, filename);
        });
      } catch {
        this.handleWatchError(root);
        return;
      }
    }
    this.watchers.set(root, watcher);
    watcher.on?.('error', () => this.handleWatchError(root));
  }

  _queue(root, eventType, filename) {
    if (!filename) return;
    const relative = String(filename);
    const changedPath = path.normalize(path.isAbsolute(relative) ? relative : path.resolve(root, relative));
    if (!this.filter(changedPath)) return;
    const key = changedPath.toLowerCase();
    this.pending.set(key, { type: this.eventName, path: changedPath, eventType });
    const oldTimer = this.timers.get('debounce:' + key);
    if (oldTimer) clearTimeout(oldTimer);
    const timer = setTimeout(() => {
      this.timers.delete('debounce:' + key);
      const event = this.pending.get(key);
      this.pending.delete(key);
      if (!this.stopped && event) this.emit({ ...event, changedAt: new Date().toISOString() });
    }, this.debounceMs);
    this.timers.set('debounce:' + key, timer);
  }
}

module.exports = { DocumentWatchManager };
