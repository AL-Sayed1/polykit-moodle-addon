'use strict';

// Builds up to 1.0.3 wrote the sign-in, unencrypted, to a file in the system temp folder. This moves it into
// PolyKit's encrypted store once and removes the old file.
const fs = require('fs');
const path = require('path');
const legacyStore = require('./services/configStore');

function moveLegacySignIn(api, stateStore) {
  if (!api.dataDir) return;
  const file = legacyStore.getConfigPath();
  if (path.resolve(file) === path.resolve(stateStore.getConfigPath()) || !fs.existsSync(file)) return;
  try {
    const { moodle = {} } = legacyStore.createConfigStore({ configPath: file }).loadConfig();
    if (moodle.token && moodle.base_url && !stateStore.get().token) {
      stateStore.save({ baseUrl: moodle.base_url, token: moodle.token, userInfo: moodle.user_info });
    }
    fs.rmSync(file);
    fs.rmSync(path.join(path.dirname(file), 'moodle_cache.json'), { force: true });
  } catch (err) {
    api.log.warn(`could not move the old sign-in file: ${err?.message || err}`);
  }
}

module.exports = { moveLegacySignIn };
