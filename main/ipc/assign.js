'use strict';

const fs = require('fs');
const path = require('path');
const { read } = require('./reply');

const DROPPED_MAX_BYTES = 250 * 1024 * 1024;

function positiveId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function register(ctx) {
  const { ipcMain, dialog, moodleClient, getMainWindow, stagedDir } = ctx;

  // Only files the person chose in the file window or dropped on the page can be sent to Moodle.
  const chosen = new Set();
  const describe = (fp) => {
    chosen.add(fp);
    return { name: path.basename(fp), path: fp, size: fs.statSync(fp).size };
  };
  // Copies of dropped files, left from the last run. One that another program holds open stays until the next start.
  try { fs.rmSync(stagedDir, { recursive: true, force: true }); } catch { /* the addon starts without it */ }

  ipcMain.handle('moodle:assignments', (_, opts = {}) =>
    read(async () => ({
      assignments: await moodleClient.getAssignments({
        courseIds: opts?.courseId ? [opts.courseId] : null,
        includeStatus: !opts?.quick, // one more request for each assignment
        forceRefresh: Boolean(opts?.force),
      }),
    })));

  ipcMain.handle('moodle:submissionStatus', (_, assignId, force = false) =>
    read(async () => ({ status: await moodleClient.getSubmissionStatus(assignId, Boolean(force)) })));

  ipcMain.handle('moodle:pickFiles', async () => {
    try {
      const { canceled, filePaths } = await dialog.showOpenDialog(getMainWindow(), {
        title: 'Choose files to add to your submission',
        properties: ['openFile', 'multiSelections'],
      });
      if (canceled || !filePaths?.length) return { success: true, canceled: true, files: [] };
      return { success: true, canceled: false, files: filePaths.map(describe) };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  // A dropped file arrives as its bytes: a page has no path to read it from.
  ipcMain.handle('moodle:addDroppedFile', (_, { name, bytes } = {}) => {
    try {
      const base = path.basename(String(name || '')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+/, '').trim();
      if (!base || !(bytes instanceof Uint8Array || bytes instanceof ArrayBuffer)) return { success: false, message: 'That file could not be read.' };
      if (bytes.byteLength > DROPPED_MAX_BYTES) return { success: false, message: `"${base}" is too large to drop here. Use Choose Files instead.` };
      const dir = path.join(stagedDir, String(Date.now()) + Math.random().toString(36).slice(2, 8));
      fs.mkdirSync(dir, { recursive: true });
      const fp = path.join(dir, base);
      fs.writeFileSync(fp, Buffer.from(bytes));
      return { success: true, file: describe(fp) };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  /** Text, files and kept files as the client takes them, or an error message. */
  function readChanges({ onlineText = null, filePaths = null, keepFiles = null } = {}) {
    const paths = (Array.isArray(filePaths) ? filePaths : []).map(String);
    if (paths.some((p) => !chosen.has(p))) throw new Error('Choose the files again before sending them to Moodle.');
    return {
      onlineText: typeof onlineText === 'string' ? onlineText : null,
      filePaths: paths,
      keepFiles: Array.isArray(keepFiles) ? keepFiles.map(String) : null,
    };
  }

  ipcMain.handle('moodle:saveDraft', async (_, { assignId, ...changes } = {}) => {
    const id = positiveId(assignId);
    if (!id) return { success: false, message: 'Invalid assignment ID.' };
    try {
      const rules = await moodleClient.getSubmissionRules(id);
      if (rules?.drafts === false) return { success: false, message: 'This assignment has no drafts: saving hands it in. Use Submit instead.' };
      const result = await moodleClient.saveAssignmentDraft(id, readChanges(changes));
      return { success: true, result, status: await freshStatus(id) };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  /** Sends what changed, then hands the work in. Only with `confirm: true`, after the person ticked the statement. */
  ipcMain.handle('moodle:submitAssignment', async (_, { assignId, confirm = false, ...changes } = {}) => {
    if (confirm !== true) {
      return { success: false, message: 'Explicit confirmation (confirm: true) is required to submit for grading.' };
    }
    const id = positiveId(assignId);
    if (!id) return { success: false, message: 'Invalid assignment ID.' };
    try {
      const parts = readChanges(changes);
      if (parts.onlineText !== null || parts.filePaths.length || parts.keepFiles) await moodleClient.saveAssignmentDraft(id, parts);
      const result = await moodleClient.submitAssignment(id, true);
      return { success: true, result, status: await freshStatus(id) };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  /** The status after a change. The change itself went through, so a failure here is not an error; `null` means "ask again". */
  async function freshStatus(id) {
    const status = await moodleClient.getSubmissionStatus(id, true).catch(() => null);
    // Moodle has the work already: a saved copy that cannot be updated must not read as a failed submission.
    try {
      if (status) moodleClient._patchSubmissionStatus(id, status);
      ctx.onSubmissionChanged?.(id, status);
    } catch { /* the next sync brings it */ }
    return status;
  }
}

module.exports = { register };
