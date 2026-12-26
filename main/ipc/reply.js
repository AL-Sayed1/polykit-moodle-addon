'use strict';

const { readStale } = require('../services/moodle/staleCache');

const failed = (err, extra = {}) => ({ success: false, message: err?.message || 'Something went wrong.', code: err?.code || '', ...extra });

/**
 * Answers a page's request for data. When Moodle cannot be reached, the answer is what was saved last, however old,
 * marked `stale`. `extra` goes with a failure, for callers that expect a list either way.
 */
async function read(fn, extra = {}) {
  try {
    return { success: true, ...(await fn()) };
  } catch (err) {
    if (err?.code === 'offline' || err?.code === 'timeout') {
      const saved = await readStale(fn).catch(() => null); // nothing saved: the original error is the one to show
      if (saved) return { success: true, stale: true, message: 'Moodle can’t be reached. This is the copy saved last.', ...saved };
    }
    return failed(err, extra);
  }
}

/** Runs something that changes Moodle. */
async function act(fn) {
  try {
    return { success: true, ...(await fn()) };
  } catch (err) {
    return failed(err);
  }
}

module.exports = { read, act };
