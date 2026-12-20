'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_FOREGROUND_WAIT_MS = 16000;
const READ_MAX_BYTES = 15 * 1024 * 1024;

function jsonResult(obj) {
  return {
    content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }],
  };
}

function expandHomeDir(dirPath) {
  const raw = String(dirPath || '').trim();
  if (!raw) return '';
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return raw;
}

function resolveCustomDestDir({ dest_dir } = {}, fallbackDir) {
  const chosen = expandHomeDir(dest_dir);
  return chosen ? path.resolve(chosen) : path.resolve(fallbackDir);
}

function ensureWritableDir(dirPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    return null;
  } catch (err) {
    return {
      error: `Cannot create or write to destination directory "${dirPath}": ${err?.message || err}`,
      dest_dir: dirPath,
      suggestion: 'Pass a writable dest_dir, e.g. "~/Downloads/PolyKit", or omit it to use PolyKit defaults.',
    };
  }
}

async function resolveCourseTarget(client, { course_id, course_code } = {}) {
  if (course_id !== undefined && course_id !== null && Number(course_id) > 0) {
    return { course_id: Number(course_id), course_shortname: '' };
  }
  const trimmedCode = String(course_code || '').trim();
  if (!trimmedCode) {
    return { error: 'Provide either course_id or course_code. Call polykit_moodle_courses with action "list" to see available courses.' };
  }
  const courses = await client.getCourses();
  const needle = trimmedCode.toLowerCase();
  const matched = courses.filter((c) => `${c.shortname || ''} ${c.fullname || ''}`.toLowerCase().includes(needle));
  const preferred = matched.find((c) => c.is_active) || matched[0];
  if (!preferred) {
    return {
      error: `No Moodle course matched course_code "${trimmedCode}".`,
      suggestion: 'Call polykit_moodle_courses with action "list" (optionally include_past=true) to inspect exact course IDs and shortnames.',
    };
  }
  return { course_id: preferred.id, course_shortname: preferred.shortname || '' };
}

module.exports = {
  DEFAULT_FOREGROUND_WAIT_MS,
  READ_MAX_BYTES,
  jsonResult,
  expandHomeDir,
  resolveCustomDestDir,
  ensureWritableDir,
  resolveCourseTarget,
};
