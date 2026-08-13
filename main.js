const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { configureAutoUpdater } = require('./updater');

// 일부 Windows 환경에서는 GPU 프로세스가 필요한 시스템 DLL을 찾지 못해
// Electron 전체가 시작 직후 종료될 수 있다. 파일 탐색·문서 미리보기의
// 신뢰성을 우선해 앱 시작 전에 하드웨어 가속을 끈다.
if (process.platform === 'win32') {
  app.disableHardwareAcceleration();
}

let mainWindow;
let updateManager;
let pendingOpenPaths = collectDocumentPaths(process.argv);

function collectDocumentPaths(commandLine) {
  return [...new Set((Array.isArray(commandLine) ? commandLine : [])
    .map((value) => String(value || '').replace(/^"|"$/g, ''))
    .filter((value) => /\.(hwp|hwpx)$/i.test(value))
    .map((value) => path.resolve(value)))];
}

function writeRegistryValue(key, valueName, value, type = 'REG_SZ') {
  try {
    const args = ['add', key, '/f', '/t', type];
    if (valueName) args.push('/v', valueName);
    else args.push('/ve');
    args.push('/d', value);
    execFileSync('reg.exe', args, { windowsHide: true, stdio: 'ignore' });
  } catch (error) {
    console.warn('[file-association] 레지스트리 등록 실패:', error.message);
  }
}

function registerFileAssociations() {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  const executable = app.getPath('exe');
  const command = `"${executable}" "%1"`;
  const extensions = [
    { ext: 'hwp', progId: 'HwpLens.Hwp', description: 'HwpLens HWP 문서' },
    { ext: 'hwpx', progId: 'HwpLens.Hwpx', description: 'HwpLens HWPX 문서' }
  ];

  for (const { ext, progId, description } of extensions) {
    const extensionKey = `HKCU\\Software\\Classes\\.${ext}`;
    const progIdKey = `HKCU\\Software\\Classes\\${progId}`;
    const shellVerbKey = `${progIdKey}\\shell\\HwpLens`;
    const associationVerbKey = `HKCU\\Software\\Classes\\SystemFileAssociations\\.${ext}\\shell\\HwpLens`;

    writeRegistryValue(extensionKey, '', progId);
    writeRegistryValue(`${extensionKey}\\OpenWithProgids`, progId, '', 'REG_NONE');
    writeRegistryValue(progIdKey, '', description);
    writeRegistryValue(`${progIdKey}\\DefaultIcon`, '', `${executable},0`);
    writeRegistryValue(`${progIdKey}\\shell\\open\\command`, '', command);
    writeRegistryValue(shellVerbKey, '', 'HwpLens로 열기');
    writeRegistryValue(`${shellVerbKey}\\command`, '', command);
    writeRegistryValue(associationVerbKey, '', 'HwpLens로 열기');
    writeRegistryValue(`${associationVerbKey}\\command`, '', command);
  }
}

function sendOpenDocuments(paths) {
  const validPaths = collectDocumentPaths(paths);
  if (!mainWindow || validPaths.length === 0) {
    pendingOpenPaths.push(...validPaths);
    return;
  }
  mainWindow.webContents.send('open-document', validPaths);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    },
    icon: path.join(__dirname, 'public/icons/favicon.ico'),
    autoHideMenuBar: true
  });

  // Give the internal Express server a brief moment to bind to the port
  setTimeout(() => {
    mainWindow.loadURL('http://127.0.0.1:8800').catch(err => {
      console.error('Failed to load local server URL:', err);
      // Retry once after 1 second if it failed
      setTimeout(() => {
        mainWindow.loadURL('http://127.0.0.1:8800');
      }, 1000);
    });
  }, 300);

  mainWindow.webContents.on('did-finish-load', () => {
    const paths = [...new Set(pendingOpenPaths)];
    pendingOpenPaths = [];
    if (paths.length > 0) setTimeout(() => sendOpenDocuments(paths), 250);
  });

  mainWindow.on('closed', function () {
    mainWindow = null;
  });
}

function initializeAutoUpdates() {
  // Development runs use `electron .` and do not have release metadata.
  if (!app.isPackaged || process.platform !== 'win32') {
    return;
  }

  updateManager = configureAutoUpdater({
    updater: autoUpdater,
    dialog,
    getMainWindow: () => mainWindow,
    logger: console
  });

  // Let the local server and the first window finish loading before checking.
  setTimeout(() => {
    if (updateManager) {
      updateManager.checkForUpdates();
    }
  }, 4000);
}

const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', (event, commandLine, workingDirectory) => {
    const documentPaths = collectDocumentPaths(commandLine);
    if (documentPaths.length > 0) {
      pendingOpenPaths.push(...documentPaths);
      if (mainWindow && !mainWindow.webContents.isLoading()) {
        const paths = [...new Set(pendingOpenPaths)];
        pendingOpenPaths = [];
        sendOpenDocuments(paths);
      }
    }
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    // Start the local API after Electron is ready so shell.trashItem is available.
    require('./server.js');
    registerFileAssociations();
    createWindow();
    initializeAutoUpdates();

    ipcMain.handle('export-pdf', async (event, suggestedName = 'HwpLens-document.pdf') => {
      const window = BrowserWindow.fromWebContents(event.sender);
      if (!window) return { canceled: true };
      const safeName = String(suggestedName).replace(/[<>:"/\\|?*]/g, '_').replace(/\.pdf$/i, '') + '.pdf';
      const result = await dialog.showSaveDialog(window, {
        title: 'PDF로 내보내기',
        defaultPath: path.join(app.getPath('documents'), safeName),
        filters: [{ name: 'PDF 문서', extensions: ['pdf'] }]
      });
      if (result.canceled || !result.filePath) return { canceled: true };
      const pdf = await window.webContents.printToPDF({
        printBackground: true,
        pageSize: 'A4',
        margins: { marginType: 'none' }
      });
      await fs.promises.writeFile(result.filePath, pdf);
      return { canceled: false, filePath: result.filePath };
    });

    app.on('activate', function () {
      if (mainWindow === null) createWindow();
    });
  });

  app.on('window-all-closed', function () {
    if (process.platform !== 'darwin') app.quit();
  });
}
