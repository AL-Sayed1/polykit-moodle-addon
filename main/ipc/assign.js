'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

function register(ctx) {
  const { ipcMain, dialog, moodleClient, getMainWindow } = ctx;

  ipcMain.handle('moodle:assignments', async (_, opts = {}) => {
    try {
      const assignments = await moodleClient.getAssignments({
        courseIds: opts?.courseId ? [opts.courseId] : null,
        includeStatus: true,
        forceRefresh: Boolean(opts?.force),
      });
      return { success: true, assignments };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:submissionStatus', async (_, assignId, force = false) => {
    try {
      const status = await moodleClient.getSubmissionStatus(assignId, Boolean(force));
      return { success: true, status };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  // Direct Assignment Interaction (Upload / Save Draft / Explicit Submit)
  ipcMain.handle('moodle:pickFiles', async () => {
    try {
      const { canceled, filePaths } = await dialog.showOpenDialog(getMainWindow(), {
        title: 'Choose Assignment Files',
        properties: ['openFile', 'multiSelections'],
      });
      if (canceled || !filePaths?.length) return { success: true, canceled: true, files: [] };
      const files = filePaths.map((fp) => {
        let size = 0;
        try {
          size = fs.statSync(fp).size;
        } catch {
          size = 0;
        }
        return { name: path.basename(fp), path: fp, size };
      });
      return { success: true, canceled: false, files };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:saveDraft', async (_, { assignId, onlineText = null, filePaths = null } = {}) => {
    try {
      const id = Number(assignId);
      if (!Number.isFinite(id) || id <= 0) {
        return { success: false, message: 'Invalid assignment ID.' };
      }
      const cleanText =
        typeof onlineText === 'string' && onlineText.trim().length > 0 ? onlineText : null;
      const cleanPaths = Array.isArray(filePaths)
        ? filePaths.map((p) => String(p || '').trim()).filter(Boolean)
        : null;
      const result = await moodleClient.saveAssignmentDraft(id, {
        onlineText: cleanText,
        filePaths: cleanPaths && cleanPaths.length ? cleanPaths : null,
      });
      const status = await moodleClient.getSubmissionStatus(id, true).catch(() => null);
      return { success: true, result, status };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:submitAssignment', async (_, { assignId, confirm = false } = {}) => {
    try {
      if (confirm !== true) {
        return {
          success: false,
          message: 'Explicit confirmation (confirm: true) is required to submit for grading.',
        };
      }
      const id = Number(assignId);
      if (!Number.isFinite(id) || id <= 0) {
        return { success: false, message: 'Invalid assignment ID.' };
      }
      const result = await moodleClient.submitAssignment(id, true);
      const status = await moodleClient.getSubmissionStatus(id, true).catch(() => null);
      return { success: true, result, status };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });
}

module.exports = { register };
