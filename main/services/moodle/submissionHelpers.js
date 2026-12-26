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
  let online_text_html = '';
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
        if (!ef.text) continue;
        online_text_html = ef.text;
        online_text = clean(ef.text.replace(/<\/p>\s*(?=<)/gi, '</p><br>')); // the blank line between paragraphs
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
    online_text_html,
  };
}

/**
 * What an assignment accepts, from mod_assign_get_assignments:
 * { drafts, statement, files, maxFiles, maxBytes, types: ['.pdf'], text, wordLimit, other }.
 * `drafts: false` means saving hands the work in; `other` means a submission type PolyKit cannot fill in.
 */
function parseSubmissionRules(assign, { htmlToCleanText }) {
  const configs = (Array.isArray(assign?.configs) ? assign.configs : []).filter((c) => c.subtype === 'assignsubmission');
  const value = (plugin, name) => configs.find((c) => c.plugin === plugin && c.name === name)?.value;
  const on = (plugin) => (configs.length ? Number(value(plugin, 'enabled')) === 1 : true);
  const types = String(value('file', 'filetypeslist') || '').split(/[\s,;]+/).filter(Boolean);
  return {
    drafts: Number(assign?.submissiondrafts ?? 1) !== 0,
    statement: Number(assign?.requiresubmissionstatement) ? htmlToCleanText(assign.submissionstatement || '') || 'This submission is my own work.' : '',
    files: on('file'),
    maxFiles: Number(value('file', 'maxfilesubmissions')) || 0,
    maxBytes: Number(value('file', 'maxsubmissionsizebytes')) || 0,
    types,
    text: on('onlinetext'),
    wordLimit: Number(value('onlinetext', 'wordlimitenabled')) === 1 ? Number(value('onlinetext', 'wordlimit')) || 0 : 0,
    other: configs.some((c) => c.name === 'enabled' && Number(c.value) === 1 && !['file', 'onlinetext', 'comments'].includes(c.plugin)),
  };
}

/** Why Moodle would drop or reject these files, or ''. Moodle itself says nothing when it drops one. */
function checkFilesAgainstRules(files, keptCount, rules) {
  if (!rules) return '';
  if (!rules.files && files.length) return 'This assignment does not take files.';
  if (rules.maxFiles && keptCount + files.length > rules.maxFiles) {
    const s = rules.maxFiles === 1 ? 'one file' : `${rules.maxFiles} files`;
    return `This assignment takes at most ${s}. Remove a file first.`;
  }
  const big = rules.maxBytes ? files.find((f) => f.size > rules.maxBytes) : null;
  if (big) return `"${big.name}" is too large. The limit is ${Math.floor(rules.maxBytes / 1048576) || 1} MB per file.`;
  // Moodle also has named groups ("document", "image"); only plain endings can be checked here.
  if (rules.types.length && rules.types.every((t) => t.startsWith('.'))) {
    const wrong = files.find((f) => !rules.types.some((t) => f.name.toLowerCase().endsWith(t.toLowerCase())));
    if (wrong) return `"${wrong.name}" is not an accepted file type. This assignment takes ${rules.types.join(', ')}.`;
  }
  return '';
}

/** Moodle answers a refused save or submit with a warning and no error. Returns what it said, or ''. */
function warningText(warnings) {
  const w = (Array.isArray(warnings) ? warnings : [])[0];
  if (!w) return '';
  const reason = String(w.item || '').replace(/^User id: \d+, Assignment id: \d+\s*(Notices:)?\s*/, '').trim();
  const message = String(w.message || 'Moodle did not accept this.').trim();
  return reason ? `${message} ${reason}${/[.!?]$/.test(reason) ? '' : '.'}` : message;
}

/** Typed text as the HTML Moodle stores: line breaks stay, and < and & are characters, not markup. */
function plainTextToHtml(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').trim().split(/\n{2,}/).filter(Boolean)
    .map((p) => `<p>${p.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>')}</p>`)
    .join('');
}

/** `hours_left` and `is_overdue` as of now. A list read from the cache has them from when it was saved. */
function withTimeLeft(list, closeKey, nowSec = Date.now() / 1000) {
  for (const item of list) {
    const at = Number(item.effective_duedate || item[closeKey] || 0);
    item.hours_left = at ? Math.round(((at - nowSec) / 3600) * 10) / 10 : null;
    item.is_overdue = Boolean(at && at < nowSec);
  }
  return list;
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

module.exports = {
  parseSubmissionStatus,
  applyExtensionDueDate,
  parseSubmissionRules,
  checkFilesAgainstRules,
  warningText,
  plainTextToHtml,
  withTimeLeft,
};
