'use strict';

// Self-contained Moodle addon config store implementing the interface MoodleClient expects.
// Backed by an addon config JSON file (or PolyKit's api.settings + api.secrets when wrapped in main/index.js).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeJsonAtomic } = require('./storage/atomicJson');

const DEFAULT_MOODLE_URL = '';

function defaultDataDir() {
  return process.env.POLYKIT_DATA_DIR || path.join(os.tmpdir(), 'polykit-moodle-addon');
}

function makeDefaultConfig() {
  return {
    moodle: {
      base_url: DEFAULT_MOODLE_URL,
      token: '',
      user_info: null,
    },
    notifier: {
      enabled: false,
      thresholds_hours: [48, 24, 6, 2],
    },
  };
}

function normalizeConfig(raw) {
  const base = makeDefaultConfig();
  const src = raw && typeof raw === 'object' ? raw : {};
  const m = src.moodle && typeof src.moodle === 'object' ? src.moodle : {};
  return {
    ...base,
    ...src,
    moodle: {
      base_url: typeof m.base_url === 'string' ? m.base_url.trim().replace(/\/+$/, '') : (typeof src.moodle_url === 'string' ? src.moodle_url.trim().replace(/\/+$/, '') : ''),
      token: typeof m.token === 'string' ? m.token : (typeof src.token === 'string' ? src.token : ''),
      user_info: m.user_info && typeof m.user_info === 'object' ? m.user_info : (src.user_info && typeof src.user_info === 'object' ? src.user_info : null),
    },
  };
}

function createConfigStore({ configPath = null, dataDir = null } = {}) {
  const resolvedPath = configPath
    ? path.resolve(configPath)
    : path.join(dataDir ? path.resolve(dataDir) : defaultDataDir(), 'moodle_config.json');

  return {
    DEFAULT_MOODLE_URL,
    getConfigPath: () => resolvedPath,
    getUserDataDir: () => path.dirname(resolvedPath),
    getDefaultConfig: makeDefaultConfig,
    loadConfig() {
      try {
        if (fs.existsSync(resolvedPath)) {
          return normalizeConfig(JSON.parse(fs.readFileSync(resolvedPath, 'utf8')));
        }
      } catch {
        // return default on corrupt/missing file
      }
      return makeDefaultConfig();
    },
    saveConfig(patch = {}) {
      const current = this.loadConfig();
      const next = normalizeConfig({
        ...current,
        ...patch,
        moodle: {
          ...current.moodle,
          ...(patch.moodle || {}),
          ...(patch.base_url !== undefined ? { base_url: patch.base_url } : {}),
          ...(patch.token !== undefined ? { token: patch.token } : {}),
          ...(patch.user_info !== undefined ? { user_info: patch.user_info } : {}),
        },
      });
      writeJsonAtomic(resolvedPath, next, { mode: 0o600, pretty: true });
      return next;
    },
    clearCredentials(target = 'moodle') {
      if (target !== 'moodle' && target !== 'all') return this.loadConfig();
      return this.saveConfig({ moodle: { base_url: '', token: '', user_info: null } });
    },
  };
}

const defaultStore = createConfigStore();

module.exports = {
  ...defaultStore,
  DEFAULT_MOODLE_URL,
  createConfigStore,
};
