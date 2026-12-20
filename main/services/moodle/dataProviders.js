'use strict';

// Addons can take over how PolyKit gets Moodle data (Help → Addons → Moodle data):
//   • a web service function by name ('core_course_get_contents'), when it goes through client.call();
//   • a whole client method ('getCourses', 'downloadFile', even 'call' for a portal that is not Moodle's web service).
// Each provider receives `next`, the built-in way, so it can change one thing and leave the rest to PolyKit.
// One addon per name: a second addon asking for the same name is turned down with a readable error.

const WS_FUNCTION_RE = /^[a-z][a-z0-9]*_[a-z0-9_]+$/;
// Methods that change who is signed in or how PolyKit stores things stay PolyKit's own; login methods are for login
// providers (api.login.registerProvider and api.completeMoodleLogin).
const NOT_PROVIDABLE = new Set([
  'constructor', 'loginWithCredentials', 'loginWithToken', 'logout', 'saveConfig', 'reloadConfig', 'clearCache',
]);
const MOODLE_BLOCKED_PROPS = new Set([...NOT_PROVIDABLE, 'downloadFile', 'config']);

function createDataProviders(client) {
  const functions = new Map(); // ws function → { addonId, handler }
  const methods = new Map(); // method name → { addonId, handler, original }
  let callWrapped = false;

  function kindOf(name) {
    const n = String(name || '');
    if (WS_FUNCTION_RE.test(n)) return 'function';
    if (/^[a-zA-Z][a-zA-Z0-9]*$/.test(n) && !n.startsWith('_') && !NOT_PROVIDABLE.has(n) && typeof client?.[n] === 'function') return 'method';
    return '';
  }

  // client.call is wrapped once, so a provider for one function sees every caller, built-in features included.
  function wrapCall() {
    if (callWrapped) return;
    callWrapped = true;
    const base = client.call;
    client.call = function callWithProviders(wsfunction, params = {}) {
      const p = functions.get(String(wsfunction));
      const next = (nextParams = params) => base.call(client, wsfunction, nextParams);
      return p ? p.handler(params, next) : next();
    };
  }

  /** Takes over `name` for `addonId`. Returns a function that gives it back. Throws when it cannot. */
  function provide(addonId, name, handler) {
    if (typeof handler !== 'function') throw new Error('moodle.provide needs a function');
    const kind = kindOf(name);
    if (!kind) throw new Error(`"${name}" is not a Moodle web service function or a data method PolyKit lets addons provide`);
    const map = kind === 'function' ? functions : methods;
    const held = map.get(name);
    if (held) {
      const who = held.addonId === addonId ? 'this addon already provides it' : `the addon "${held.addonId}" already provides it`;
      throw new Error(`Could not take over "${name}": ${who}`);
    }
    if (kind === 'function') {
      wrapCall();
      const entry = { addonId, handler: (params, next) => handler(params, next) };
      functions.set(name, entry);
      return () => functions.get(name) === entry && functions.delete(name);
    }
    const original = client[name];
    const entry = { addonId, handler, original };
    client[name] = function providedMethod(...args) {
      const next = (...nextArgs) => original.apply(client, nextArgs.length ? nextArgs : args);
      return handler(next, ...args);
    };
    methods.set(name, entry);
    return () => {
      if (methods.get(name) !== entry) return false;
      client[name] = original;
      methods.delete(name);
      return true;
    };
  }

  /** Who provides what, for Settings and Help: [{ name, kind, addonId }]. */
  function list() {
    return [
      ...[...methods].map(([name, e]) => ({ name, kind: 'method', addonId: e.addonId })),
      ...[...functions].map(([name, e]) => ({ name, kind: 'function', addonId: e.addonId })),
    ];
  }

  return { provide, list, kindOf };
}

module.exports = { createDataProviders, WS_FUNCTION_RE, NOT_PROVIDABLE, MOODLE_BLOCKED_PROPS };
