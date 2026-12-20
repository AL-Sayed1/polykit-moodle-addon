'use strict';

// "Show what we saved, then refresh": inside readStale() the Moodle client answers only from its cache,
// whatever the entry's age, and never touches the network or rewrites the cache.
const { AsyncLocalStorage } = require('async_hooks');

const STALE_KEEP_MS = 14 * 24 * 60 * 60 * 1000;
const scope = new AsyncLocalStorage();

const isStaleRead = () => scope.getStore() === true;
const readStale = (fn) => scope.run(true, fn);

module.exports = { STALE_KEEP_MS, isStaleRead, readStale };
