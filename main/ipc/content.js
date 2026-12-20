'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
function register(ctx) {
  const { app, ipcMain, dialog, shell, offlineVault, downloadManager, downloads, moodleClient, getMainWindow, confinement: injectedConfinement } = ctx;
  const confinement = injectedConfinement || {
    toAssetUrl: (p) => (downloads?.toAssetUrl ? downloads.toAssetUrl(p) : null),
    isPathInsideAllowedRoots: () => true,
  };

  ipcMain.handle('moodle:courseContents', async (_, courseId, force = false) => {
    try {
      return { success: true, sections: await moodleClient.getCourseContents(courseId, Boolean(force)) };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:searchMaterials', async (_, opts = {}) => {
    try {
      const result = await moodleClient.searchMaterials(opts?.query || '', {
        courseId: opts?.courseId ?? null,
        courseCode: opts?.courseCode ?? null,
        forceRefresh: Boolean(opts?.force),
      });
      return { success: true, ...result };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:downloadFile', async (_, fileUrl, filename) => {
    try {
      const safeName = path.basename(filename || 'download');
      if (downloads?.available?.() && typeof downloads.saveWithDialog === 'function') {
        const res = await downloads.saveWithDialog({
          sourceId: 'moodle',
          fileUrl,
          defaultFilename: safeName,
        });
        if (res?.success && res.filePath) {
          try { shell?.showItemInFolder?.(res.filePath); } catch {}
        }
        return res;
      }
      if (!dialog?.showSaveDialog || !downloadManager) {
        return { success: false, message: 'Download service is unavailable.' };
      }
      const { canceled, filePath } = await dialog.showSaveDialog(getMainWindow?.(), {
        title: 'Save Moodle File',
        defaultPath: path.join(app.getPath('downloads'), safeName),
      });
      if (canceled || !filePath) return { success: false, canceled: true };
      await downloadManager.materializeToDest(
        moodleClient,
        { fileurl: fileUrl, filename: safeName, destPath: filePath },
        { skipExisting: false }
      );
      try { shell?.showItemInFolder?.(filePath); } catch {}
      return { success: true, filePath };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:searchFiles', async (_, opts = {}) => {
    try {
      const files = await moodleClient.searchFiles(opts?.query || '', {
        courseId: opts?.courseId || null,
        courseCode: opts?.courseCode || null,
        cachedOnly: Boolean(opts?.cachedOnly),
        forceRefresh: Boolean(opts?.forceRefresh),
      });
      return { success: true, files };
    } catch (err) {
      return { success: false, message: err.message, files: [] };
    }
  });

  ipcMain.handle('moodle:previewFile', async (_, { fileUrl, filename = 'document', mimetype = '' } = {}) => {
    try {
      if (!fileUrl) return { success: false, message: 'No file URL provided.' };
      const base = path.basename(String(filename || 'document')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
      let localPath = '';
      let previewUrl = null;

      if (downloads?.available?.() && typeof downloads.fetchToCache === 'function') {
        const cached = await downloads.fetchToCache({
          sourceId: 'moodle',
          fileUrl,
          filename: base,
          stallTimeoutMs: 45000,
        });
        localPath = cached?.localPath || '';
        previewUrl = cached?.assetUrl || (localPath ? confinement.toAssetUrl(localPath) : null);
      } else {
        const previewDir = path.join(app.getPath('userData'), 'preview_cache');
        fs.mkdirSync(previewDir, { recursive: true });
        const hash = crypto.createHash('sha1').update(String(fileUrl)).digest('hex').slice(0, 12);
        localPath = path.join(previewDir, `${hash}_${base}`);

        const vaultHit = offlineVault?.findLocalFile?.({ fileurl: fileUrl, filename: base });
        if (vaultHit && vaultHit.localPath) {
          localPath = vaultHit.localPath;
        } else {
          const cacheHit = downloadManager?.resolveCachedFile?.({ fileurl: fileUrl, filename: base });
          if (cacheHit && cacheHit.localPath) {
            localPath = cacheHit.localPath;
          } else {
            let existsAndNonEmpty = false;
            try {
              const st = fs.statSync(localPath);
              existsAndNonEmpty = st.isFile() && st.size > 0;
            } catch {
              existsAndNonEmpty = false;
            }
            if (!existsAndNonEmpty) {
              await downloadManager.downloadToPath(moodleClient, fileUrl, localPath, { stallTimeoutMs: 45000 });
            }
          }
        }
        previewUrl = confinement.toAssetUrl(localPath);
      }

      if (!localPath) return { success: false, message: 'Could not cache file for preview.' };
      const st = fs.statSync(localPath);
      const ext = path.extname(base).toLowerCase();
      const textExts = new Set(['.txt', '.md', '.csv', '.json', '.js', '.ts', '.py', '.java', '.c', '.cpp', '.h', '.css', '.html', '.xml', '.sql', '.log', '.ics', '.yml', '.yaml']);
      let textContent = null;
      if ((textExts.has(ext) || String(mimetype).startsWith('text/')) && st.size <= 300 * 1024) {
        try {
          textContent = fs.readFileSync(localPath, 'utf-8');
        } catch {
          textContent = null;
        }
      }
      return {
        success: true,
        localPath,
        previewUrl,
        filename: base,
        ext,
        mimetype: mimetype || '',
        size: st.size,
        textContent,
      };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:coursePages', async (_, courseId, force = false) => {
    try {
      const pages = await moodleClient.getCoursePages(courseId, Boolean(force));
      return { success: true, pages };
    } catch (err) {
      return { success: false, message: err.message, pages: [] };
    }
  });

  ipcMain.handle('moodle:courseCompletion', async (_, courseId, force = false) => {
    try {
      const completion = await moodleClient.getCourseCompletion(courseId, Boolean(force));
      return { success: true, ...completion };
    } catch (err) {
      return { success: false, message: err.message, statuses: [], byCmid: {} };
    }
  });

  ipcMain.handle('moodle:setActivityCompletion', async (_, { cmid, completed } = {}) => {
    try {
      const res = await moodleClient.setActivityCompletion(cmid, Boolean(completed));
      return res;
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:toggleCourseFavourite', async (_, { courseId, favourite } = {}) => {
    try {
      return await moodleClient.toggleCourseFavourite(courseId, Boolean(favourite));
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:readBook', async (_, { courseId, moduleId, force = false } = {}) => {
    try {
      const book = await moodleClient.getBookContent(courseId, moduleId, Boolean(force));
      return { success: true, book };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:fetchImageDataUrl', async (_, fileUrl) => {
    try {
      const res = await moodleClient.fetchImageAsDataUrl(fileUrl);
      return { success: true, ...res };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });
}

module.exports = { register };
