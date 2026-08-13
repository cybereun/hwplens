const { contextBridge, ipcRenderer } = require('electron');

const pendingPaths = [];
const listeners = new Set();

function deliver(paths) {
  const normalized = Array.isArray(paths) ? paths.map(String) : [];
  if (listeners.size === 0) {
    pendingPaths.push(...normalized);
    return;
  }
  listeners.forEach((listener) => listener([...normalized]));
}

ipcRenderer.on('open-document', (_event, paths) => deliver(paths));

contextBridge.exposeInMainWorld('electronAPI', {
  onOpenDocument(callback) {
    if (typeof callback !== 'function') return () => {};
    listeners.add(callback);
    if (pendingPaths.length > 0) {
      const paths = pendingPaths.splice(0, pendingPaths.length);
      callback(paths);
    }
    return () => listeners.delete(callback);
  },
  exportPdf(suggestedName) {
    return ipcRenderer.invoke('export-pdf', suggestedName);
  }
});
