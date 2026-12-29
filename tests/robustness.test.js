'use strict';

// What happens when Moodle says no, says nothing, or cannot be reached. The answers below are copies of what a
// real Moodle 5.0 sent for the same requests.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const mainMod = require('../main/index');
const { MoodleClient } = require('../main/services/moodleClient');
const { createConfigStore } = require('../main/services/configStore');
const { installTestHtmlParser } = require('./htmlParser');
const { warningText, plainTextToHtml, parseSubmissionRules, checkFilesAgainstRules } = require('../main/services/moodle/submissionHelpers');

installTestHtmlParser();

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `pk-moodle-${name}-`));
const json = (data) => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify(data) });

/** A client whose Moodle is `answers`: { wsfunction: value | (params) => value }. Unlisted functions are refused. */
function clientWith(answers) {
  const store = createConfigStore({ dataDir: tmp('client') });
  store.saveConfig({ moodle: { base_url: 'https://moodle.example.edu', token: 't0ken', user_info: { userid: 5 } } });
  const client = new MoodleClient({ configStore: store, minRequestIntervalMs: 0 });
  const calls = [];
  client.call = async (fn, params = {}) => {
    calls.push([fn, params]);
    if (!(fn in answers)) throw Object.assign(new Error(`${fn} is not available`), { code: 'refused' });
    const answer = typeof answers[fn] === 'function' ? answers[fn](params) : answers[fn];
    if (answer instanceof Error) throw answer;
    return structuredClone(answer);
  };
  return { client, calls, store };
}
const offline = () => Object.assign(new Error('Could not reach Moodle.'), { code: 'offline' });

const fileConfig = (over = {}) => Object.entries({ enabled: '1', maxfilesubmissions: '3', maxsubmissionsizebytes: '1048576', filetypeslist: '', ...over })
  .map(([name, value]) => ({ plugin: 'file', subtype: 'assignsubmission', name, value }));
const textConfig = { plugin: 'onlinetext', subtype: 'assignsubmission', name: 'enabled', value: '1' };
const assignments = (over = {}) => ({ courses: [{ id: 6, shortname: 'PK', fullname: 'PK', assignments: [{ id: 1, name: 'Essay', submissiondrafts: 1, configs: [...fileConfig(), textConfig], ...over }] }] });
const status = ({ files = [], text = '', state = 'draft' } = {}) => ({
  lastattempt: {
    submission: {
      status: state,
      plugins: [
        { type: 'onlinetext', editorfields: [{ name: 'onlinetext', text, format: 1 }] },
        { type: 'file', fileareas: [{ area: 'submission_files', files: files.map((filename) => ({ filename, filesize: 5, fileurl: `https://moodle.example.edu/webservice/pluginfile.php/1/${filename}` })) }] },
      ],
    },
    canedit: true,
    gradingstatus: 'notgraded',
  },
});

test('a save or submit that Moodle refuses with a warning is an error, not a success', async () => {
  const { client } = clientWith({
    mod_assign_get_assignments: assignments(),
    mod_assign_get_submission_status: status({ text: '<p>x</p>' }),
    mod_assign_submit_for_grading: [{ item: 'User id: 5, Assignment id: 1 Notices:', itemid: 1, warningcode: 'couldnotsubmitforgrading', message: 'Could not submit assignment for grading.' }],
    mod_assign_save_submission: [{ item: 'The due date for this assignment has now passed', itemid: 1, warningcode: 'couldnotsavesubmission', message: 'Could not save submission.' }],
  });
  await assert.rejects(client.submitAssignment(1), /Could not submit assignment for grading\.$/);
  await assert.rejects(client.saveAssignmentDraft(1, { onlineText: 'late' }), /Could not save submission\. The due date for this assignment has now passed\./);
  assert.equal(warningText([]), '');
});

test('an empty submission is never handed in', async () => {
  const { client, calls } = clientWith({ mod_assign_get_assignments: assignments(), mod_assign_get_submission_status: status(), mod_assign_submit_for_grading: [] });
  await assert.rejects(client.submitAssignment(1), /nothing to submit yet/);
  assert.ok(!calls.some(([fn]) => fn === 'mod_assign_submit_for_grading'));
});

test('adding a file keeps the files and the text that are already on Moodle', async () => {
  const { client, calls } = clientWith({
    mod_assign_get_assignments: assignments(),
    mod_assign_get_submission_status: status({ files: ['one.txt', 'two.txt'], text: '<p>my <b>answer</b></p>' }),
    mod_assign_save_submission: [],
  });
  const sent = [];
  client._copySubmittedFile = async (f) => { sent.push(`kept ${f.filename}`); return { itemid: 77 }; };
  client.uploadDraftFile = async (fp, itemid) => { sent.push(`new ${path.basename(fp)} in ${itemid}`); return { itemid }; };
  const two = path.join(tmp('files'), 'two.txt');
  fs.writeFileSync(two, 'newer');
  await client.saveAssignmentDraft(1, { filePaths: [two] });
  assert.deepEqual(sent, ['kept one.txt', 'new two.txt in 77'], 'a new file replaces the one with its name');
  const params = calls.find(([fn]) => fn === 'mod_assign_save_submission')[1];
  assert.equal(params['plugindata[files_filemanager]'], 77);
  assert.equal(params['plugindata[onlinetext_editor][text]'], '<p>my <b>answer</b></p>');

  // Saving only text says nothing about files, which Moodle reads as "leave them".
  calls.length = 0;
  await client.saveAssignmentDraft(1, { onlineText: 'a < b\nnext\n\nlast' });
  const textOnly = calls.find(([fn]) => fn === 'mod_assign_save_submission')[1];
  assert.equal(textOnly['plugindata[onlinetext_editor][text]'], '<p>a &lt; b<br>next</p><p>last</p>');
  assert.ok(!('plugindata[files_filemanager]' in textOnly));
});

test('files the assignment would silently drop are refused before anything is sent', () => {
  const rules = (over) => parseSubmissionRules({ configs: fileConfig(over) }, { htmlToCleanText: (s) => s });
  const file = { name: 'a.txt', size: 10 };
  assert.match(checkFilesAgainstRules([file], 0, rules({ filetypeslist: '.pdf,.docx' })), /not an accepted file type.*\.pdf, \.docx/);
  assert.match(checkFilesAgainstRules([file], 1, rules({ maxfilesubmissions: '1' })), /at most one file/);
  assert.match(checkFilesAgainstRules([{ name: 'b.pdf', size: 5e6 }], 0, rules()), /too large\. The limit is 1 MB/);
  assert.match(checkFilesAgainstRules([file], 0, rules({ enabled: '0' })), /does not take files/);
  assert.equal(checkFilesAgainstRules([file], 0, rules({ filetypeslist: 'document' })), '', 'a named group is left to Moodle');
  assert.equal(checkFilesAgainstRules([file], 0, null), '');
});

test('typed text reaches Moodle as text, with its line breaks', () => {
  assert.equal(plainTextToHtml('one\r\ntwo & <b>'), '<p>one<br>two &amp; &lt;b&gt;</p>');
});

test('a message Moodle did not deliver is an error', async () => {
  const { client } = clientWith({ core_message_send_instant_messages: [{ msgid: -1, errormessage: 'You cannot send a message to this user.' }] });
  await assert.rejects(client.sendInstantMessage(4, 'hi'), /cannot send a message to this user/);
});

test('null, 0 and false are answers; an expired sign-in says so; no network says so', async () => {
  const { client } = clientWith({});
  delete client.call;
  const real = globalThis.fetch;
  try {
    for (const value of [null, 0, false]) {
      globalThis.fetch = async () => json(value);
      assert.equal(await client.call('x'), value);
    }
    globalThis.fetch = async () => json({ exception: 'moodle_exception', errorcode: 'invalidtoken', message: 'Invalid token - token not found' });
    await assert.rejects(client.call('x'), (e) => e.code === 'expired' && /Sign in again/.test(e.message));
    globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
    await assert.rejects(client.call('x'), (e) => e.code === 'offline' && !/fetch failed/.test(e.message));
  } finally {
    globalThis.fetch = real;
  }
});

test('a failed sign-in leaves the account that was signed in, with its address and saved pages', async () => {
  const { client, store } = clientWith({ core_webservice_get_site_info: () => offline() });
  client._setCached('courses', [{ id: 1 }]);
  const real = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
  try {
    await assert.rejects(client.loginWithToken('other', 'https://typo.example.edu'));
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(client.token, 't0ken');
  assert.equal(client.baseUrl, 'https://moodle.example.edu');
  assert.deepEqual(client._getCached('courses'), [{ id: 1 }]);
  assert.equal(store.loadConfig().moodle.token, 't0ken');
});

test('a status that could not be read is unknown, not "not submitted"', async () => {
  const { client } = clientWith({ mod_assign_get_assignments: assignments() });
  assert.equal((await client.getAssignments())[0].submission_status, null);
});

function addonWith(clientParts, files = {}) {
  const handlers = {};
  const emitted = [];
  const secrets = new Map([['token', 't0ken']]);
  const sources = {};
  let settings = { baseUrl: 'https://moodle.example.edu', userInfo: { userid: 5 } };
  let onSignOut = null;
  mainMod.activate({
    id: 'moodle',
    dataDir: tmp('addon'),
    settings: { get: () => settings, set: (v) => { settings = v; } },
    secrets: { get: (k) => secrets.get(k) || '', set: (k, v) => secrets.set(k, v), clear: () => secrets.clear() },
    data: { readJson: (_f, fb) => fb, writeJson() {}, deleteFile() {} },
    cache: { dir: tmp('cache'), readJson: (f, fb) => files[f] ?? fb, writeJson: (f, v) => { files[f] = structuredClone(v); }, deleteFile: (f) => { delete files[f]; } },
    log: { redact() {}, info() {}, warn() {}, error() {} },
    emit: (name, payload) => emitted.push([name, payload]),
    onSignOut: (fn) => { onSignOut = fn; },
    ipc: { handle: (name, fn) => { assert.ok(!handlers[name], `"${name}" is registered twice`); handlers[name] = fn; } },
    fileSources: { register() {} },
    net: { addHeaderRule() {} },
    notifier: { addSource: (def) => { sources[def.id] = def; } },
    study: { addImportSource() {} },
    capabilities: { provide() {} },
  });
  Object.assign(mainMod._getState().client, {
    getCourses: async () => [{ id: 6, shortname: 'PK' }],
    getAssignments: async () => [],
    getQuizzes: async () => [],
    getQuizAttempts: async () => ({ attempts: [] }),
    getGrades: async () => [],
    getAnnouncements: async () => [],
    getRecentUpdates: async () => ({ updates: [] }),
    getCourseParticipants: async () => [],
    getCourseContents: async () => [],
    ...clientParts,
  });
  return { handlers, emitted, files, sources, signOut: () => onSignOut() };
}
const CACHE = 'coursework_cache.json';
const reject = async () => { throw offline(); };

test('a sync without a connection keeps everything the last one had', async () => {
  const before = { courses: [{ id: 6 }], assignments: [{ id: 1, name: 'Essay' }] };
  const a = addonWith({ getCourses: reject }, { [CACHE]: before });
  const res = await a.handlers.sync({ force: true });
  assert.equal(res.success, false);
  assert.match(res.message, /Could not reach Moodle/);
  assert.deepEqual(a.files[CACHE], before);
});

test('a sync that loses some parts keeps those from the last one and says so', async () => {
  const before = {
    assignments: [{ id: 1, name: 'Essay', submission_status: { status: 'submitted' } }],
    announcements: [{ id: 3 }],
    materials: [{ id: 9, courseId: '6' }],
  };
  const a = addonWith({ getAssignments: reject, getCourseContents: reject, getAnnouncements: async () => { throw Object.assign(new Error('no'), { code: 'refused' }); } }, { [CACHE]: before });
  const res = await a.handlers.sync({ force: true });
  assert.equal(res.success, true);
  assert.equal(res.partial, true);
  assert.equal(a.files[CACHE].assignments[0].status, 'submitted');
  assert.deepEqual(a.files[CACHE].materials, before.materials);
  assert.deepEqual(a.files[CACHE].announcements, [], 'what the site closes is empty, not kept');
});

test('signing out while a sync runs leaves none of that account behind', async () => {
  let release;
  const a = addonWith({ getCourses: () => new Promise((r) => { release = () => r([{ id: 6, shortname: 'PK' }]); }) });
  const running = a.handlers.sync({});
  await a.signOut();
  release();
  assert.equal((await running).success, false);
  assert.equal(a.files[CACHE], undefined);
  assert.ok(!a.emitted.some(([name]) => name === 'coursework-updated'));
});

test('reminders skip finished work, use the extended date, and read like a person wrote them', async () => {
  const now = Math.floor(Date.now() / 1000);
  const done = { state: 'finished' };
  const a = addonWith({
    getAssignments: async () => [
      { id: 1, name: 'Graded', duedate: now + 3600, submission_status: { status: 'submitted', grading_status: 'graded' } },
      { id: 2, name: 'Extended', duedate: now - 3600, effective_duedate: now + 47 * 3600, submission_status: { status: 'new' } },
    ],
    getQuizzes: async () => [{ id: 1, name: 'Done', timeclose: now + 3600 }, { id: 2, name: 'Open', timeclose: now + 1800 }],
    getQuizAttempts: async (id) => ({ attempts: id === 1 ? [done] : [] }),
  });
  await a.handlers.sync({});
  const ask = { nowSec: now, thresholdsHours: [2, 6, 24, 48] };
  assert.deepEqual((await a.sources.assignments.check(ask)).map((x) => [x.title, x.body]), [['Due in 2 days', 'Moodle: Extended']]);
  assert.deepEqual((await a.sources.quizzes.check(ask)).map((x) => [x.title, x.body]), [['Quiz closes in less than an hour', 'Moodle: Open']]);
});

test('only files the person chose can be uploaded, and a dropped file is one', async () => {
  const saved = [];
  const a = addonWith({ saveAssignmentDraft: async (id, opts) => { saved.push(opts.filePaths); return {}; }, getSubmissionStatus: async () => null });
  assert.equal((await a.handlers.saveDraft({ assignId: 1, filePaths: ['C:/secret.txt'] })).success, false);
  const dropped = await a.handlers.addDroppedFile({ name: '../../essay.txt', bytes: new TextEncoder().encode('hello') });
  assert.equal(dropped.file.name, 'essay.txt');
  assert.equal((await a.handlers.saveDraft({ assignId: 1, filePaths: [dropped.file.path] })).success, true);
  assert.equal(saved.length, 1);
  assert.equal((await a.handlers.submitAssignment({ assignId: 1 })).success, false, 'needs confirm: true');
});

test('work Moodle accepted is never told as failed, whatever happens to the saved copy', async () => {
  const a = addonWith({
    submitAssignment: async () => ({ ok: true }),
    getSubmissionStatus: async () => ({ status: 'submitted' }),
    _patchSubmissionStatus() { throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); },
  });
  const res = await a.handlers.submitAssignment({ assignId: 1, confirm: true });
  assert.equal(res.success, true, res.message);
  assert.deepEqual(res.status, { status: 'submitted' });
});

test('a page opened without a connection shows the saved copy and says it is one', async () => {
  const a = addonWith({});
  const { client } = mainMod._getState();
  client._setCached('user_badges', [{ id: 1, name: 'Reader' }]);
  client.cache.get('user_badges').ts = 0;
  client.call = reject;
  const res = await a.handlers.badges();
  assert.deepEqual([res.success, res.stale, res.badges.length], [true, true, 1]);
});

test.afterEach(() => mainMod.deactivate());

test('the list needs one request, and a status that several parts want at once is asked for once', async () => {
  const { client, calls } = clientWith({ mod_assign_get_assignments: assignments(), mod_assign_get_submission_status: status() });
  const asked = (fn) => calls.filter(([name]) => name === fn).length;
  const [first] = await client.getAssignments({ includeStatus: false });
  assert.equal(first.submission_status, null);
  assert.equal(asked('mod_assign_get_submission_status'), 0, 'the list does not wait for what was handed in');

  const [a, b, [listed]] = await Promise.all([client.getSubmissionStatus(1), client.getSubmissionStatus(1), client.getAssignments()]);
  assert.equal(asked('mod_assign_get_submission_status'), 1);
  assert.deepEqual([a.status, b.status, listed.submission_status.status], ['draft', 'draft', 'draft']);

  const before = calls.length;
  const [again] = await client.getAssignments({ includeStatus: false });
  assert.equal(again.submission_status.status, 'draft', 'a list with the statuses in it is used when there is one');
  assert.equal(calls.length, before);
});

/** The assignments page with elements that only remember what is put into them. */
function assignmentsPage({ list, invoke }) {
  const els = new Map();
  const make = () => ({
    value: '', html: '', drawn: [], classList: { add() {}, remove() {}, toggle() {} },
    set innerHTML(html) { this.html = String(html); this.drawn.push(this.html); }, get innerHTML() { return this.html; },
    addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, contains: () => false, focus() {},
  });
  const $ = (id) => {
    if (id === 'assign-status-wait') return els.get('assign-detail-pane')?.html.includes('id="assign-status-wait"') ? make() : null;
    if (id === 'btn-assign-submit-grading') return null; // the form itself is not looked at here
    if (!els.has(id)) els.set(id, make());
    return els.get(id);
  };
  const esc = (text) => String(text ?? '');
  const saved = [globalThis.document, globalThis.PolyKitFeatures];
  globalThis.PolyKitFeatures = { define: (_name, create) => create };
  globalThis.document = { getElementById: $, activeElement: null, querySelectorAll: () => [], querySelector: () => null, addEventListener() {} };
  const state = {
    view: 'moodle', moodleTab: 'assignments', moodleAuth: true, assignments: list, todos: [], selectedAssignId: null,
    stagedFilesByAssign: new Map(), removedFilesByAssign: new Map(), onlineTextByAssign: new Map(),
  };
  const api = {
    $, state, esc, toast() {}, courseColor: () => '', formatBytes: String, copyText() {}, sanitizeMoodleHtml: String, bindMoodleLinks() {}, hydrateMoodleImages() {},
    isPinned: () => false, togglePinAssignment() {}, plan() {}, planLabel: () => 'Plan It', statusPill: (a) => `[${a.submission_status?.status || (a.checkingStatus ? 'checking' : 'unknown')}]`,
    polykit: { moodle: invoke, tasks: {}, window: {} },
  };
  const { factory } = require('../renderer/features/assignments');
  const page = factory({ api, features: {}, shared: {} });
  return { page, state, pane: () => $('assign-detail-pane'), restore: () => { [globalThis.document, globalThis.PolyKitFeatures] = saved; } };
}

test('a chosen assignment shows at once and no other one before it; what was handed in follows', async () => {
  let answer;
  const invoke = { submissionStatus: () => new Promise((resolve) => { answer = resolve; }) };
  const item = (id) => ({ id, name: `Report ${id}`, course_id: 6, course_shortname: 'PK', intro_html: `Write report ${id}`, intro_text: '', duedate: 0, submission_status: null });
  const { page, state, pane, restore } = assignmentsPage({ list: [item(1), item(2)], invoke });
  try {
    page.openNext(2);
    page.showAssignments();
    assert.equal(state.selectedAssignId, 2);
    assert.match(pane().html, /Write report 2[\s\S]*Asking Moodle for your submission/, 'the instructions do not wait for Moodle');
    assert.ok(!pane().drawn.some((html) => html.includes('Report 1')), 'the first one in the list is not opened on the way');

    answer({ success: true, status: { status: 'submitted', can_edit: false, submitted_files: [] } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(pane().html, /Write report 2[\s\S]*Submitted\. To change it/);
    assert.equal(state.assignments[1].checkingStatus, false);
  } finally {
    restore();
  }
});
