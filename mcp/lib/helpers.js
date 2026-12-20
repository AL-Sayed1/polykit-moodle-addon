'use strict';

// Shared lightweight helpers for MCP tools inside polykit-moodle-addon.
const path = require('path');
const { atomicCopyFile } = require('../../main/services/storage/atomicJson');

const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

function sanitizeSegment(value, fallback = 'item') {
  const cleaned = String(value || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\.+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const base = path.basename(cleaned || fallback).slice(0, 120).trim();
  return base && base !== '.' && base !== '..' ? base : fallback;
}

function describeActions(actions = {}) {
  return Object.entries(actions)
    .map(([name, spec]) => `\`${name}\`${spec?.note ? ` (${spec.note})` : ''}`)
    .join(', ');
}

module.exports = {
  READ_ONLY_ANNOTATIONS,
  sanitizeSegment,
  atomicCopyFile,
  describeActions,
};
