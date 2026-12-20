'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_ATTEMPTS = 5;

class StoreReadError extends Error {
  constructor(message, { file, backupPath, cause } = {}) {
    super(message);
    this.name = 'StoreReadError';
    this.file = file;
    this.backupPath = backupPath || null;
    if (cause) this.cause = cause;
  }
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* spin */ }
  }
}

function renameWithRetry(from, to) {
  let delay = 20;
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      if (!RETRY_CODES.has(err && err.code) || attempt >= RENAME_ATTEMPTS) throw err;
      sleepSync(delay);
      delay *= 2;
    }
  }
}

function writeJsonAtomic(file, data, { mode = 0o600, pretty = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const text = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
  let fd;
  try {
    fd = fs.openSync(tmp, 'w', mode);
    fs.writeSync(fd, text, 0, 'utf8');
    try { fs.fsyncSync(fd); } catch { /* best effort */ }
    fs.closeSync(fd);
    fd = undefined;
    renameWithRetry(tmp, file);
    if (process.platform !== 'win32') {
      try { fs.chmodSync(file, mode); } catch { /* ignore */ }
    }
  } catch (err) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function readJsonStrict(file, { fallback = null } = {}) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return fallback;
    throw new StoreReadError(`Could not read ${path.basename(file)}: ${err.message}`, { file, cause: err });
  }
  try {
    return JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
  } catch (err) {
    let backupPath = `${file}.bak`;
    if (fs.existsSync(backupPath)) backupPath = `${file}.bak-${Date.now()}`;
    try { fs.copyFileSync(file, backupPath); } catch { backupPath = null; }
    throw new StoreReadError(
      `${path.basename(file)} is corrupt${backupPath ? `; a backup was saved as ${path.basename(backupPath)}` : ''}`,
      { file, backupPath, cause: err }
    );
  }
}

function atomicCopyFile(srcPath, destPath) {
  const resolvedSrc = path.resolve(srcPath);
  const resolvedDest = path.resolve(destPath);
  if (resolvedSrc === resolvedDest) return resolvedDest;
  fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
  const tmpDest = `${resolvedDest}.part-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.copyFileSync(resolvedSrc, tmpDest);
    renameWithRetry(tmpDest, resolvedDest);
    return resolvedDest;
  } catch (err) {
    try { if (fs.existsSync(tmpDest)) fs.unlinkSync(tmpDest); } catch { /* ignore */ }
    throw err;
  }
}

module.exports = { writeJsonAtomic, readJsonStrict, renameWithRetry, atomicCopyFile, StoreReadError };
