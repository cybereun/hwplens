function configureAutoUpdater({ updater, dialog, getMainWindow = () => null, logger = console } = {}) {
  if (!updater) {
    throw new Error('An electron-updater instance is required.');
  }

  if (!dialog) {
    throw new Error('An Electron dialog instance is required.');
  }

  let downloadPromptInFlight = false;
  let installPromptInFlight = false;

  const log = (level, ...args) => {
    if (logger && typeof logger[level] === 'function') {
      logger[level](...args);
    }
  };

  const showMessageBox = (options) => {
    const window = getMainWindow();
    return window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options);
  };

  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = true;

  updater.on('checking-for-update', () => {
    log('info', '[auto-update] Checking for updates.');
  });

  updater.on('update-not-available', () => {
    log('info', '[auto-update] HwpLens is up to date.');
  });

  updater.on('update-available', async (info = {}) => {
    if (downloadPromptInFlight) {
      return;
    }

    downloadPromptInFlight = true;
    const version = info.version ? `v${info.version}` : '새 버전';

    try {
      const result = await showMessageBox({
        type: 'info',
        buttons: ['지금 다운로드', '나중에'],
        defaultId: 0,
        cancelId: 1,
        title: 'HwpLens 업데이트',
        message: `${version} 업데이트가 있습니다.`,
        detail: '업데이트를 다운로드한 뒤 앱을 재시작하면 새 버전이 설치됩니다.'
      });

      if (result.response === 0) {
        log('info', `[auto-update] Downloading ${version}.`);
        await updater.downloadUpdate();
      }
    } catch (error) {
      log('error', '[auto-update] Failed to download update:', error);
    } finally {
      downloadPromptInFlight = false;
    }
  });

  updater.on('download-progress', (progress = {}) => {
    if (typeof progress.percent === 'number') {
      log('info', `[auto-update] Download progress: ${progress.percent.toFixed(1)}%`);
    }
  });

  updater.on('update-downloaded', async (info = {}) => {
    if (installPromptInFlight) {
      return;
    }

    installPromptInFlight = true;
    const version = info.version ? `v${info.version}` : '새 버전';

    try {
      const result = await showMessageBox({
        type: 'info',
        buttons: ['지금 재시작', '나중에'],
        defaultId: 0,
        cancelId: 1,
        title: 'HwpLens 업데이트 준비 완료',
        message: `${version} 업데이트를 설치할 준비가 되었습니다.`,
        detail: '지금 재시작하면 업데이트가 적용됩니다. 나중에 종료할 때 자동으로 설치됩니다.'
      });

      if (result.response === 0) {
        updater.quitAndInstall();
      }
    } catch (error) {
      log('error', '[auto-update] Failed to install update:', error);
    } finally {
      installPromptInFlight = false;
    }
  });

  updater.on('error', (error) => {
    log('error', '[auto-update] Update check failed:', error);
  });

  return {
    checkForUpdates() {
      return updater.checkForUpdates().catch((error) => {
        log('error', '[auto-update] Unable to check for updates:', error);
        return null;
      });
    }
  };
}

module.exports = { configureAutoUpdater };
