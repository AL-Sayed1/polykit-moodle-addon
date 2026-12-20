'use strict';

// Helpers for parsing Moodle assignment submission status, feedback files (editpdf & attachments),
// and applying personal deadline extensions (`extensionduedate`).

function collectPluginFiles(plugin, kind) {
  const out = [];
  for (const area of plugin?.fileareas || []) {
    for (const f of area.files || []) {
      if (!f?.filename) continue;
      out.push({
        filename: f.filename,
        filesize: f.filesize || 0,
        mimetype: f.mimetype || '',
        fileurl: f.fileurl || '',
        kind,
      });
    }
  }
  return out;
}

function parseSubmissionStatus(raw, { htmlToCleanText, formatTimestamp }) {
  const clean = typeof htmlToCleanText === 'function' ? htmlToCleanText : (s) => String(s || '').trim();
  const fmtTs = typeof formatTimestamp === 'function' ? formatTimestamp : (ts) => (ts ? String(ts) : '');

  const lastAttempt = raw?.lastattempt || {};
  // Support both individual submissions and group/team submissions.
  const submission = lastAttempt.teamsubmission || lastAttempt.submission || {};
  const feedback = raw?.feedback || {};

  const rawStatus = submission.status || 'new';
  const gradingStatus = lastAttempt.gradingstatus || (lastAttempt.graded ? 'graded' : 'notgraded');

  const submitted_files = [];
  let online_text = '';
  for (const plugin of submission.plugins || []) {
    if (plugin.type === 'file') {
      for (const f of collectPluginFiles(plugin, 'submission')) {
        submitted_files.push({
          filename: f.filename,
          filesize: f.filesize,
          fileurl: f.fileurl,
        });
      }
    } else if (plugin.type === 'onlinetext') {
      for (const ef of plugin.editorfields || []) {
        if (ef.text) online_text = clean(ef.text);
      }
    }
  }

  let feedback_text = '';
  const feedback_files = [];
  for (const plugin of feedback.plugins || []) {
    if (plugin.type === 'comments') {
      for (const ef of plugin.editorfields || []) {
        if (ef.text) feedback_text = clean(ef.text);
      }
    } else if (plugin.type === 'editpdf') {
      feedback_files.push(...collectPluginFiles(plugin, 'annotated_pdf'));
    } else if (plugin.type === 'file') {
      feedback_files.push(...collectPluginFiles(plugin, 'feedback_file'));
    }
  }

  const extension_duedate = Number(lastAttempt.extensionduedate || 0) || 0;
  return {
    status: rawStatus, // 'submitted' | 'draft' | 'new'
    grading_status: gradingStatus,
    is_team: Boolean(lastAttempt.teamsubmission),
    can_edit: Boolean(lastAttempt.canedit),
    can_submit: Boolean(lastAttempt.cansubmit),
    locked: Boolean(lastAttempt.locked),
    timemodified: submission.timemodified || 0,
    timemodified_formatted: fmtTs(submission.timemodified),
    extension_duedate,
    extension_duedate_formatted: extension_duedate ? fmtTs(extension_duedate) : '',
    marking_workflow_state: String(lastAttempt.markingworkflowstate || ''),
    grade: clean(String(feedback.gradefordisplay || '')),
    feedback_text,
    feedback_files,
    submitted_files,
    online_text,
  };
}

function applyExtensionDueDate(assign, status, nowSec = Date.now() / 1000) {
  if (!assign || !status) return assign;
  const ext = Number(status.extension_duedate || 0);
  const baseDue = Number(assign.duedate || 0);
  if (ext > 0 && ext > baseDue) {
    assign.effective_duedate = ext;
    assign.extension_duedate = ext;
    assign.extension_duedate_formatted = status.extension_duedate_formatted || '';
    assign.hours_left = Math.round(((ext - nowSec) / 3600) * 10) / 10;
    assign.is_overdue = Boolean(ext < nowSec);
  }
  return assign;
}

module.exports = { parseSubmissionStatus, applyExtensionDueDate };
