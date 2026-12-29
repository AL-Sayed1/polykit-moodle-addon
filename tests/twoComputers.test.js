'use strict';

// Settings and saved files can come from the person's other computer (PolyKit Sync), where another account may be
// signed in, maybe at another Moodle. Nothing of that account may show here, and this one's sign-in keeps working.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mainMod = require('../main/index');

const CACHE = 'coursework_cache.json';
const folder = (dir) => ({
  dir,
  readJson: (f, fb = null) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return fb; } },
  writeJson: (f, v) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, f), JSON.stringify(v)); return true; },
  deleteFile: (f) => fs.rmSync(path.join(dir, f), { force: true }),
});

/** Moodle on one computer; `start()` is PolyKit starting there. */
function computer(first = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-moodle-two-'));
  const c = { data: folder(path.join(root, 'addon-data')), cache: folder(path.join(root, 'addon-cache')), settings: {}, secrets: new Map(), ...first };
  c.start = () => {
    const handlers = {};
    let signOut = null;
    mainMod.activate({
      id: 'moodle', dataDir: c.data.dir, data: c.data, cache: c.cache,
      settings: { get: () => structuredClone(c.settings), set: (v) => { c.settings = structuredClone(v); } },
      secrets: { get: (k) => c.secrets.get(k) || '', set: (k, v) => { if (v) c.secrets.set(k, v); else c.secrets.delete(k); }, clear: () => c.secrets.clear() },
      log: { redact() {}, info() {}, warn() {}, error() {} },
      emit() {}, onSignOut: (fn) => { signOut = fn; }, ipc: { handle: (name, fn) => { handlers[name] = fn; } },
      fileSources: { register() {} }, net: { addHeaderRule() {} }, notifier: { addSource() {} }, study: { addImportSource() {} }, capabilities: { provide() {} },
    });
    c.client = mainMod._getState().client;
    c.call = (name, ...args) => handlers[name](...args);
    c.signOut = () => signOut();
    c.signIn = (site, userid) => { mainMod._getState().stateStore.save({ baseUrl: site, token: `token-${userid}`, userInfo: { userid, fullname: `Student ${userid}` } }); c.client.reloadConfig(); };
    return c;
  };
  return c.start();
}
/** What PolyKit Sync does: settings and the data folder of one computer arrive on the other. Sign-ins stay. */
function arrive(from, to) {
  to.settings = structuredClone(from.settings);
  fs.rmSync(to.data.dir, { recursive: true, force: true });
  if (fs.existsSync(from.data.dir)) fs.cpSync(from.data.dir, to.data.dir, { recursive: true });
  return to.start();
}

for (const [where, siteB] of [['one site', 'https://a.example.edu'], ['two sites', 'https://b.example.edu/moodle']]) {
  test(`two accounts at ${where}: each computer keeps its own sign-in, courses and grades`, async () => {
    const a = computer();
    a.signIn('https://a.example.edu', 1);
    a.cache.writeJson(CACHE, { grades: ['A of 1'] });
    const b = computer();
    b.signIn(siteB, 2);
    b.cache.writeJson(CACHE, { grades: ['B of 2'] });
    for (let i = 0; i < 2; i += 1) { arrive(a, b); arrive(b, a); }
    a.start();
    const [sa, da] = [await a.call('status'), await a.call('cached')];
    assert.deepEqual([sa.authenticated, sa.baseUrl, sa.userInfo.userid, a.client.baseUrl, a.client.token, da.data.grades], [true, 'https://a.example.edu', 1, 'https://a.example.edu', 'token-1', ['A of 1']]);
    b.start();
    const [sb, db] = [await b.call('status'), await b.call('cached')];
    assert.deepEqual([sb.authenticated, sb.baseUrl, sb.userInfo.userid, b.client.baseUrl, b.client.token, db.data.grades], [true, siteB, 2, siteB, 'token-2', ['B of 2']]);
    // What travels holds no name, grade or token.
    const travels = JSON.stringify(a.settings) + (fs.existsSync(a.data.dir) ? fs.readdirSync(a.data.dir).join() : '');
    assert.ok(!/Student|token|grades|cache/.test(travels), travels);
    // Signing out on one leaves the other signed in.
    await a.start().signOut();
    arrive(a, b);
    assert.equal((await b.call('status')).userInfo.userid, 2);
    mainMod.deactivate();
  });
}

test('a computer that is not signed in shows nothing of the other one, only which site to sign in to', async () => {
  const a = computer();
  a.signIn('https://a.example.edu', 1);
  a.cache.writeJson(CACHE, { grades: ['A of 1'] });
  const b = arrive(a, computer());
  assert.deepEqual([await b.call('status'), (await b.call('cached')).data], [{ success: true, authenticated: false, baseUrl: 'https://a.example.edu', userInfo: null }, {}]);
  mainMod.deactivate();
});

test('coming from 1.2.1: the account and the saved copy move out of what travels, and nobody has to sign in again', async () => {
  const c = computer();
  c.settings = { baseUrl: 'https://a.example.edu', userInfo: { userid: 1, fullname: 'Student 1' }, other: 1 };
  c.secrets.set('token', 'token-1');
  c.secrets.delete('account');
  c.data.writeJson(CACHE, { grades: ['A of 1'] });
  c.data.writeJson('moodle_cache.json', {});
  c.start();
  const s = await c.call('status');
  assert.deepEqual([s.authenticated, s.userInfo.userid, (await c.call('cached')).data.grades], [true, 1, ['A of 1']]);
  assert.deepEqual([c.settings, fs.readdirSync(c.data.dir)], [{ baseUrl: 'https://a.example.edu', other: 1 }, []]);
  mainMod.deactivate();
});

/** What the page gives PolyKit about whose work it is and how new it is. */
async function providerOf(c) {
  let init = null;
  let given = null;
  const any = () => new Proxy(function f() {}, { get: (_t, k) => (k === 'then' || k === Symbol.iterator ? undefined : any()), apply: () => undefined });
  globalThis.PolyKitAddons = { register: (_id, fn) => { init = fn; } };
  delete require.cache[require.resolve('../renderer/main')];
  require('../renderer/main');
  const api = { invoke: async (ch, ...args) => (ch === 'status' || ch === 'cached' ? c.call(ch, ...args) : { success: false }), coursework: { registerProvider: (d) => { given = d; } }, views: { add: () => ({ querySelector: () => null, querySelectorAll: () => [] }), show() {} }, ui: { sheet: async () => null } };
  await init(new Proxy(api, { get: (t, k) => (k in t ? t[k] : any()) }));
  return given;
}

test('PolyKit is told whose work this is and how new it is, so tasks of two accounts stay apart', async () => {
  const c = computer();
  assert.equal((await providerOf(c)).account(), null);
  c.signIn('https://a.example.edu', 7);
  assert.deepEqual((await providerOf(c)).account(), { site: 'https://a.example.edu', user: 7 });
  let essays = async () => [{ id: 4, name: 'Essay', duedate: 0 }];
  Object.assign(c.client, {
    getCourses: async () => [], getAssignments: (...a) => essays(...a), getQuizzes: async () => [], getGrades: async () => [], getAnnouncements: async () => [],
    getRecentUpdates: async () => ({ updates: [] }), getNotificationsAndMessages: async () => ({ conversations: [] }),
  });
  const newness = async () => Date.parse((await providerOf(c)).syncedAt());
  assert.ok((await c.call('sync', { force: true })).success);
  assert.ok(Date.now() - await newness() < 5000);
  // A sync that uses statuses read twenty minutes ago says so.
  const old = Date.now() - 20 * 60 * 1000;
  c.client.cache.set('sub_status:4', { ts: old, data: {} });
  await c.call('sync');
  assert.equal(await newness(), old);
  // Moodle did not answer for the assignments: the kept ones are as old as they were.
  essays = async () => { throw new Error('no answer'); };
  await c.call('sync', { force: true });
  assert.equal(await newness(), old);
  mainMod.deactivate();
});
