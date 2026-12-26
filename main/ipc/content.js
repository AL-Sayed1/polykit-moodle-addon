'use strict';

const fs = require('fs');
const path = require('path');
const { read, act } = require('./reply');

const TEXT_EXTENSIONS = new Set(['.txt', '.md', '.csv', '.json', '.js', '.ts', '.py', '.java', '.c', '.cpp', '.h', '.css', '.html', '.xml', '.sql', '.log', '.ics', '.yml', '.yaml']);
const TEXT_PREVIEW_MAX = 300 * 1024;

function register(ctx) {
  const { ipcMain, shell, downloads, moodleClient } = ctx;

  ipcMain.handle('moodle:courseContents', (_, courseId, force = false) =>
    read(async () => ({ sections: await moodleClient.getCourseContents(courseId, Boolean(force)) })));

  ipcMain.handle('moodle:searchMaterials', (_, opts = {}) =>
    read(() => moodleClient.searchMaterials(opts?.query || '', {
      courseId: opts?.courseId ?? null,
      courseCode: opts?.courseCode ?? null,
      forceRefresh: Boolean(opts?.force),
    })));

  ipcMain.handle('moodle:searchFiles', (_, opts = {}) =>
    read(async () => ({
      files: await moodleClient.searchFiles(opts?.query || '', {
        courseId: opts?.courseId || null,
        courseCode: opts?.courseCode || null,
        cachedOnly: Boolean(opts?.cachedOnly),
        forceRefresh: Boolean(opts?.forceRefresh),
      }),
    }), { files: [] }));

  ipcMain.handle('moodle:downloadFile', async (_, fileUrl, filename) => {
    try {
      const res = await downloads.saveWithDialog({
        sourceId: 'moodle',
        fileUrl,
        defaultFilename: path.basename(String(filename || 'download')),
      });
      if (res?.success && res.filePath) shell?.showItemInFolder?.(res.filePath);
      return res;
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:previewFile', async (_, { fileUrl, filename = 'document', mimetype = '' } = {}) => {
    try {
      if (!fileUrl) return { success: false, message: 'No file URL provided.' };
      const base = path.basename(String(filename || 'document')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
      const cached = await downloads.fetchToCache({ sourceId: 'moodle', fileUrl, filename: base, stallTimeoutMs: 45000 });
      const localPath = cached?.localPath || '';
      if (!localPath) return { success: false, message: cached?.message || 'Could not download the file for a preview.' };
      const { size } = fs.statSync(localPath);
      const ext = path.extname(base).toLowerCase();
      const isText = TEXT_EXTENSIONS.has(ext) || String(mimetype).startsWith('text/');
      return {
        success: true,
        localPath,
        previewUrl: cached.assetUrl || downloads.toAssetUrl(localPath),
        filename: base,
        ext,
        mimetype: mimetype || '',
        size,
        textContent: isText && size <= TEXT_PREVIEW_MAX ? fs.readFileSync(localPath, 'utf-8') : null,
      };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:coursePages', (_, courseId, force = false) =>
    read(async () => ({ pages: await moodleClient.getCoursePages(courseId, Boolean(force)) }), { pages: [] }));

  ipcMain.handle('moodle:courseCompletion', (_, courseId, force = false) =>
    read(() => moodleClient.getCourseCompletion(courseId, Boolean(force)), { statuses: [], byCmid: {} }));

  ipcMain.handle('moodle:setActivityCompletion', (_, { cmid, completed } = {}) =>
    act(() => moodleClient.setActivityCompletion(cmid, Boolean(completed))));

  ipcMain.handle('moodle:toggleCourseFavourite', (_, { courseId, favourite } = {}) =>
    act(() => moodleClient.toggleCourseFavourite(courseId, Boolean(favourite))));

  ipcMain.handle('moodle:readBook', (_, { courseId, moduleId, force = false } = {}) =>
    read(async () => ({ book: await moodleClient.getBookContent(courseId, moduleId, Boolean(force)) })));

  ipcMain.handle('moodle:fetchImageDataUrl', (_, fileUrl) => read(() => moodleClient.fetchImageAsDataUrl(fileUrl)));
}

module.exports = { register };
