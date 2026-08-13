const { randomUUID } = require('node:crypto');

function nowIso() {
  return new Date().toISOString();
}

class IndexJobManager {
  constructor({ defaultConcurrency = 2, maxConcurrency = 4 } = {}) {
    this.defaultConcurrency = Math.max(1, Number(defaultConcurrency) || 2);
    this.maxConcurrency = Math.max(this.defaultConcurrency, Number(maxConcurrency) || 4);
    this.jobs = new Map();
  }

  start({ items = [], concurrency = this.defaultConcurrency, processItem, onItem = async () => {}, onComplete = async () => {} } = {}) {
    if (!Array.isArray(items)) throw new Error('색인 작업 목록이 필요합니다.');
    if (typeof processItem !== 'function') throw new Error('색인 작업 처리 함수가 필요합니다.');
    const job = {
      id: randomUUID(),
      status: 'queued',
      createdAt: nowIso(),
      items: [...items],
      nextIndex: 0,
      active: 0,
      concurrency: Math.min(this.maxConcurrency, Math.max(1, Number(concurrency) || this.defaultConcurrency)),
      processItem,
      onItem,
      onComplete,
      controller: new AbortController(),
      pauseRequested: false,
      progress: {
        total: items.length,
        processed: 0,
        completed: 0,
        failed: 0,
        skipped: 0,
        percent: items.length ? 0 : 100,
        current: null,
        etaMs: 0,
        startedAt: null
      },
      results: [],
      errors: [],
      done: null,
      resolveDone: null,
      rejectDone: null
    };
    job.done = new Promise((resolve, reject) => {
      job.resolveDone = resolve;
      job.rejectDone = reject;
    });
    this.jobs.set(job.id, job);
    if (job.items.length === 0) {
      job.progress.startedAt = nowIso();
      queueMicrotask(() => this._finish(job));
    } else {
      queueMicrotask(() => this._pump(job));
    }
    return this._snapshot(job, true);
  }

  get(id) {
    const job = this.jobs.get(id);
    return job ? this._snapshot(job) : null;
  }

  pause(id) {
    const job = this.jobs.get(id);
    if (!job || ['completed', 'completed-with-errors', 'cancelled', 'failed'].includes(job.status)) return false;
    job.pauseRequested = true;
    if (job.status === 'queued' || job.status === 'running') job.status = 'paused';
    return true;
  }

  resume(id) {
    const job = this.jobs.get(id);
    if (!job || job.status !== 'paused') return false;
    job.pauseRequested = false;
    job.status = 'running';
    this._pump(job);
    return true;
  }

  cancel(id) {
    const job = this.jobs.get(id);
    if (!job || ['completed', 'completed-with-errors', 'cancelled', 'failed'].includes(job.status)) return false;
    job.controller.abort();
    job.status = 'cancelled';
    if (job.active === 0) this._finish(job);
    return true;
  }

  _snapshot(job, includeDone = false) {
    const snapshot = {
      id: job.id,
      status: job.status,
      createdAt: job.createdAt,
      progress: { ...job.progress },
      results: [...job.results],
      errors: [...job.errors]
    };
    if (includeDone) snapshot.done = job.done;
    return snapshot;
  }

  _updateProgress(job, item) {
    const { total, processed } = job.progress;
    const elapsed = job.progress.startedAt ? Date.now() - Date.parse(job.progress.startedAt) : 0;
    job.progress.current = item?.path || item?.name || String(item || '');
    job.progress.percent = total ? Math.round((processed / total) * 100) : 100;
    job.progress.etaMs = processed > 0 && elapsed > 0
      ? Math.max(0, Math.round((elapsed / processed) * (total - processed)))
      : 0;
  }

  _pump(job) {
    if (!job.progress.startedAt) job.progress.startedAt = nowIso();
    if (job.status === 'queued') job.status = 'running';
    if (job.status === 'paused' || job.controller.signal.aborted) {
      if (job.controller.signal.aborted && job.active === 0) this._finish(job);
      return;
    }
    while (
      job.active < job.concurrency &&
      job.nextIndex < job.items.length &&
      !job.pauseRequested &&
      !job.controller.signal.aborted
    ) {
      const item = job.items[job.nextIndex++];
      job.active += 1;
      Promise.resolve()
        .then(() => job.processItem(item, { signal: job.controller.signal, jobId: job.id }))
        .then(async (result) => {
          if (job.controller.signal.aborted) return;
          await job.onItem(result, item, { signal: job.controller.signal, jobId: job.id });
          job.results.push(result);
          job.progress.completed += 1;
        })
        .catch((error) => {
          if (job.controller.signal.aborted) return;
          job.progress.failed += 1;
          job.errors.push({ item, error: error.message || String(error) });
        })
        .finally(() => {
          job.active -= 1;
          job.progress.processed += 1;
          this._updateProgress(job, item);
          if (job.controller.signal.aborted) {
            if (job.active === 0) this._finish(job);
            return;
          }
          if (job.nextIndex >= job.items.length && job.active === 0) {
            this._finish(job);
            return;
          }
          this._pump(job);
        });
    }
    if (job.nextIndex >= job.items.length && job.active === 0) this._finish(job);
  }

  _finish(job) {
    if (job.finishPromise) return job.finishPromise;
    job.finishPromise = (async () => {
      try {
        await job.onComplete(this._snapshot(job));
      } catch (error) {
        job.progress.failed += 1;
        job.errors.push({ item: null, error: error.message || String(error) });
      }
      if (job.status !== 'cancelled') {
        job.status = job.progress.failed > 0 ? 'completed-with-errors' : 'completed';
      }
      job.progress.percent = job.status === 'cancelled'
        ? job.progress.percent
        : 100;
      job.progress.etaMs = 0;
      job.finishedAt = nowIso();
      job.resolveDone(this._snapshot(job));
    })();
    return job.finishPromise;
  }
}

module.exports = { IndexJobManager };
