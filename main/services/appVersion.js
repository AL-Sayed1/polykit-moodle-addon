'use strict';

const pkg = require('../../package.json');
const APP_VERSION = String(pkg.version || '1.0.0').trim();

module.exports = { APP_VERSION };
