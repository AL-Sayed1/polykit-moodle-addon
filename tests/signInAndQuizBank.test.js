'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// Set before the addon is required: its old sign-in file is looked for under this folder, never in the real one.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-moodle-signin-'));
process.env.POLYKIT_DATA_DIR = root;

const test = require('node:test');
const assert = require('node:assert/strict');
const mainMod = require('../main/index');

function fakeApi() {
  const values = new Map();
  const handlers = new Map();
  const saved = [];
  const api = {
    id: 'moodle',
    dataDir: path.join(root, 'addon-data', 'moodle'),
    settings: { get: () => values.get('settings') || {}, set: (v) => values.set('settings', v) },
    secrets: { get: (k) => values.get(`s:${k}`) || '', set: (k, v) => values.set(`s:${k}`, v), clear: () => values.delete('s:token') },
    data: { readJson: (_f, fb) => fb, writeJson() {}, deleteFile() {} },
    cache: { dir: path.join(root, 'addon-cache', 'moodle'), readJson: (_f, fb) => fb, writeJson() {}, deleteFile() {} },
    log: { redact() {}, info() {}, warn() {}, error() {} },
    emit() {},
    onSignOut() {},
    ipc: { handle: (name, fn) => handlers.set(name, fn) },
    fileSources: { register() {} },
    net: { addHeaderRule() {} },
    notifier: { addSource() {} },
    study: { addImportSource() {} },
    capabilities: { provide() {} },
    attachments: { add: async () => ({ ref: 'a'.repeat(40) + '.png' }) },
    decks: { importCards: async (spec) => { saved.push(spec); return { deck: { id: 'deck_1', title: spec.title }, added: spec.cards.length, updated: 0, skippedDuplicates: 0, total: spec.cards.length }; } },
  };
  return { api, values, saved, call: (name, ...args) => handlers.get(name)(...args) };
}

test('the old plaintext sign-in moves into the encrypted store and the file goes', async () => {
  const legacy = path.join(root, 'moodle_config.json');
  fs.writeFileSync(legacy, JSON.stringify({ moodle: { base_url: 'https://lms.example.test', token: 'sample-token', user_info: { userid: 1, fullname: 'Sample Student' } } }));
  const { api, values, call } = fakeApi();
  mainMod.activate(api);
  assert.equal(values.get('s:token'), 'sample-token');
  assert.equal(values.get('settings').baseUrl, 'https://lms.example.test');
  assert.equal(fs.existsSync(legacy), false);
  assert.equal((await call('status')).authenticated, true);
  assert.equal(path.dirname(mainMod._getState().client.configPath), path.resolve(api.cache.dir));
  mainMod.deactivate();
});

test('the quiz bank reports failures and saves reviewed questions as cards', async () => {
  const { api, saved, call, values } = fakeApi();
  values.set('settings', { baseUrl: 'https://lms.example.test' });
  values.set('s:token', 'sample-token');
  mainMod.activate(api);
  const { client } = mainMod._getState();

  client.getCourseQuizAttemptsSummary = async () => { throw new Error('Moodle is in maintenance mode.'); };
  assert.deepEqual(await call('quizSources', 2, true), { success: false, message: 'Moodle is in maintenance mode.', quizzes: [] });

  client.getQuizAttemptReview = async (id) => {
    if (id === 8) throw new Error('Review is not allowed.');
    return { questions: [{ type: 'flashcard', prompt: 'Q', answer: 'A' }] };
  };
  const res = await call('importQuizAttempts', { courseCode: 'CS', createNew: true, selections: [{ attemptId: 7, quizName: 'One' }, { attemptId: 8 }] });
  assert.equal(res.success, true);
  assert.equal(res.added, 1);
  assert.deepEqual(res.errors, ['Attempt #8: Review is not allowed.']);
  assert.equal(saved[0].cards[0].source.quizName, 'One');

  const none = await call('importQuizAttempts', { selections: [{ attemptId: 8 }] });
  assert.equal(none.success, false);
  assert.match(none.message, /Review is not allowed/);
  mainMod.deactivate();
});

test('the Keep Offline button names its course, so PolyKit can show the sync on it', () => {
  global.PolyKitEscape = { esc: String };
  global.PolyKitPlatform = { formatShortcut: () => 'Ctrl+K' };
  const button = require('../renderer/features/offlineButton');
  assert.match(button.html(null, '0 B', '2'), /data-offline-sync="2"/);
});

test('a question type another addon parses comes from PolyKit\'s registry', () => {
  const parsers = require('../main/services/moodle/questionParsers');
  const { api } = fakeApi();
  api.study.getQuestionParser = (format, qtype) => (format === 'moodle' && qtype === 'coderunner' ? () => ({ type: 'coderunner:code', prompt: 'P' }) : null);
  mainMod.activate(api);
  assert.equal(parsers.parseWithFirstParser('coderunner', { aid: 6, rawType: 'coderunner' }).type, 'coderunner:code');
  assert.equal(parsers.parseWithFirstParser('essay', {}), null);
  mainMod.deactivate();
  assert.equal(parsers.parseWithFirstParser('coderunner', {}), null);
});

test('answers from a quiz review are read as Moodle means them', () => {
  const { saysCorrect, namedOptions, acceptedTexts, readNumberAnswer } = require('../main/services/moodle/answerText');
  assert.deepEqual(['Memory', 'Paris, France', 'TCP OR UDP', ''].map(acceptedTexts), [['Memory'], ['Paris, France'], ['TCP OR UDP', 'TCP', 'UDP'], []]);
  const numbers = ['-9.8', '1.5e-3', '9.8 m/s2', '5 ± 0.1 kg', '5 +/- 0.1', '3,14', 'none'].map((text) => Object.values(readNumberAnswer(text)));
  assert.deepEqual(numbers, [[-9.8, 0, ''], [0.0015, 0, ''], [9.8, 0, 'm/s2'], [5, 0.1, 'kg'], [5, 0.1, ''], [3.14, 0, ''], [null, 0, '']]);
  assert.deepEqual(namedOptions(['1', '2', '10', '20'], '10, 20'), [2, 3], 'not the 1 and 2 inside 10 and 20');
  assert.deepEqual(namedOptions(['Paris', 'Paris, France'], 'Paris, France'), [1]);
  assert.deepEqual(namedOptions(['A cat', 'A dog'], '"A dog".'), [1]);
  assert.deepEqual(namedOptions(['red, blue', 'green'], 'red, blue, green'), [0, 1]);
  assert.deepEqual(['Correct', 'Partially correct', 'Incorrect', ''].map(saysCorrect), [true, false, false, false], 'half marks do not make the choice right');
});
