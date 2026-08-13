const fs = require('node:fs/promises');
const path = require('node:path');

const EMPTY_HISTORY = Object.freeze({ version: 1, undo: {}, jobs: [] });

function cloneEmptyHistory() {
  return { version: EMPTY_HISTORY.version, undo: {}, jobs: [] };
}

class OperationHistory {
  constructor(filePath, { maxJobs = 100, maxUndo = 100, undoTtlMs = 24 * 60 * 60 * 1000 } = {}) {
    this.filePath = filePath;
    this.maxJobs = Math.max(1, Number(maxJobs) || 100);
    this.maxUndo = Math.max(1, Number(maxUndo) || 100);
    this.undoTtlMs = Math.max(60_000, Number(undoTtlMs) || 24 * 60 * 60 * 1000);
    this.writeQueue = Promise.resolve();
    this.cached = null;
  }

  async _read() {
    if (this.cached) return this.cached;
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, 'utf8'));
      this.cached = {
        version: 1,
        undo: parsed && typeof parsed.undo === 'object' ? parsed.undo : {},
        jobs: Array.isArray(parsed?.jobs) ? parsed.jobs : []
      };
    } catch {
      this.cached = cloneEmptyHistory();
    }
    return this.cached;
  }

  async _write(data) {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tempPath = this.filePath + '.tmp-' + process.pid + '-' + Date.now();
    await fs.writeFile(tempPath, JSON.stringify(data, null, 2), 'utf8');
    await fs.rename(tempPath, this.filePath);
  }

  _enqueue(task) {
    const next = this.writeQueue.then(task, task);
    this.writeQueue = next.catch(() => {});
    return next;
  }

  async _mutate(mutator) {
    return this._enqueue(async () => {
      const data = await this._read();
      const result = await mutator(data);
      await this._write(data);
      return result;
    });
  }

  _prune(data, now = Date.now()) {
    for (const [token, entry] of Object.entries(data.undo)) {
      if (!entry || Number(entry.expiresAt) <= now) delete data.undo[token];
    }
    const tokens = Object.keys(data.undo);
    tokens.slice(0, Math.max(0, tokens.length - this.maxUndo)).forEach((token) => delete data.undo[token]);
    if (data.jobs.length > this.maxJobs) data.jobs.splice(this.maxJobs);
  }

  async recordUndo(token, entries, metadata = {}) {
    if (!token || !Array.isArray(entries) || entries.length === 0) return null;
    return this._mutate((data) => {
      const now = Date.now();
      data.undo[token] = {
        token,
        entries,
        metadata,
        createdAt: new Date(now).toISOString(),
        expiresAt: now + this.undoTtlMs
      };
      this._prune(data, now);
      return data.undo[token];
    });
  }

  async getUndo(token) {
    return this._enqueue(async () => {
      const data = await this._read();
      this._prune(data);
      const entry = data.undo[token];
      if (!entry) return null;
      return { ...entry, entries: [...entry.entries] };
    });
  }

  async consumeUndo(token) {
    return this._mutate((data) => {
      const entry = data.undo[token] || null;
      if (entry) delete data.undo[token];
      this._prune(data);
      return entry;
    });
  }

  async recordJob(job) {
    if (!job?.id) return null;
    return this._mutate((data) => {
      data.jobs = [
        {
          id: job.id,
          status: job.status,
          progress: job.progress || null,
          result: job.result || null,
          error: job.error || null,
          createdAt: job.createdAt || new Date().toISOString(),
          finishedAt: job.finishedAt || new Date().toISOString()
        },
        ...data.jobs.filter((item) => item.id !== job.id)
      ].slice(0, this.maxJobs);
      this._prune(data);
      return data.jobs[0];
    });
  }

  async listJobs() {
    return this._enqueue(async () => {
      const data = await this._read();
      return data.jobs.map((job) => ({ ...job }));
    });
  }
}

module.exports = { OperationHistory };
