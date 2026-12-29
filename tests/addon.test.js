'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const mainMod = require('../main/index');
const mcpMod = require('../mcp/index');

test('addon.json manifest is valid for PolyKit 4.4+', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'addon.json'), 'utf8'));
  assert.equal(manifest.id, 'moodle');
  assert.equal(manifest.polykit, '>=4.4.0');
  assert.equal(manifest.main, 'main/index.js');
  assert.equal(manifest.mcp, 'mcp/index.js');
  assert.ok(manifest.logo, 'manifest.logo must be set');
  const logoPath = path.join(__dirname, '..', manifest.logo);
  assert.ok(fs.existsSync(logoPath), `missing logo: ${manifest.logo}`);
  const logoBuf = fs.readFileSync(logoPath);
  assert.equal(logoBuf.toString('hex', 0, 8), '89504e470d0a1a0a', 'logo must be a PNG');
  assert.equal(logoBuf.readUInt32BE(16), logoBuf.readUInt32BE(20), 'logo must be square');
  assert.ok(fs.existsSync(path.join(__dirname, '..', manifest.main)));
  assert.ok(fs.existsSync(path.join(__dirname, '..', manifest.mcp)));
  for (const rel of [...manifest.renderer.scripts, ...manifest.renderer.styles]) {
    assert.ok(fs.existsSync(path.join(__dirname, '..', rel)), `missing ${rel}`);
  }
});

test('main module registers exclusively against generic LMS hooks', () => {
  const registered = { fileSources: [], headerRules: [], notifiers: [], importSources: [], capabilities: [], ipc: [] };
  const store = new Map();
  const api = {
    id: 'moodle',
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'pk-moodle-')),
    settings: { get: () => store.get('settings') || {}, set: (v) => store.set('settings', v) },
    secrets: { get: (k) => store.get(`s:${k}`) || '', set: (k, v) => store.set(`s:${k}`, v), clear: () => store.delete('s:token') },
    data: { readJson: (_f, fb) => fb, writeJson() {}, deleteFile() {} },
    cache: { dir: fs.mkdtempSync(path.join(os.tmpdir(), 'pk-moodle-')), readJson: (_f, fb) => fb, writeJson() {}, deleteFile() {} },
    log: { redact() {}, info() {}, warn() {}, error() {} },
    emit() {},
    onSignOut() {},
    ipc: { handle: (name) => registered.ipc.push(name) },
    fileSources: { register: (def) => registered.fileSources.push(def.id) },
    net: { addHeaderRule: (def) => registered.headerRules.push(def) },
    notifier: { addSource: (def) => registered.notifiers.push(def.id) },
    study: { addImportSource: (def) => registered.importSources.push(def.id) },
    capabilities: { provide: (name) => registered.capabilities.push(name) },
  };
  mainMod.activate(api);
  assert.deepEqual(registered.fileSources, ['moodle']);
  assert.equal(registered.headerRules.length, 1);
  assert.deepEqual(registered.notifiers, ['assignments', 'quizzes']);
  assert.deepEqual(registered.importSources, ['quiz-bank']);
  assert.deepEqual(registered.capabilities, ['lms.moodle']);
  assert.ok(registered.ipc.includes('saveLogin'));
  assert.ok(registered.ipc.includes('sync'));
  const st = mainMod._getState();
  assert.ok(st && typeof st.client.getQuizAttemptReview === 'function', 'wires the real MoodleClient, not a shim');
  assert.equal(typeof st.client.getAssignments, 'function');
  assert.equal(typeof st.client.getGrades, 'function');
  mainMod.deactivate();
});

test('renderer registers all Study surfaces, Hub view, coursework, accounts, spotlight, and MCP cards', async () => {
  const seen = { views: [], surfaces: [], capabilities: [], coursework: [], accounts: [], status: [], importSources: [], scopes: [], courseProviders: 0, mcpCards: [], shortcuts: [], helpPages: [], layers: [] };
  delete require.cache[require.resolve('../renderer/help')];
  require('../renderer/help');
  let initFn = null;
  globalThis.PolyKitAddons = { register: (id, fn) => { assert.equal(id, 'moodle'); initFn = fn; } };
  delete require.cache[require.resolve('../renderer/main')];
  require('../renderer/main');
  assert.equal(typeof initFn, 'function');
  const fakeEl = { querySelector: () => null, querySelectorAll: () => [] };
  await initFn({
    invoke: async () => ({
      success: true,
      authenticated: false,
      baseUrl: '',
      userInfo: null,
      data: {
        assignments: [{ id: 4, name: 'Essay', course_shortname: 'HIS1', duedate: 1000, effective_duedate: 2000 }, { id: 5, name: 'Open ended', duedate: 0 }],
        assessments: [{ id: 9, name: 'Quiz 1', timeclose: 3000 }],
      },
    }),
    on() {},
    toast() {},
    render() {},
    ui: { sheet: async () => null },
    status: { add: (d) => seen.status.push(d.id), refresh() {} },
    views: { add: (d) => { seen.views.push(d.id); return fakeEl; }, show() {} },
    surfaces: { addAction: (d) => seen.surfaces.push(`${d.surface}:${d.id}`) },
    capabilities: { provide: (k) => seen.capabilities.push(k) },
    coursework: { registerProvider: (d) => seen.coursework.push(d.id) },
    accounts: { register: (d) => seen.accounts.push(d.id) },
    study: { addImportSource: (d) => seen.importSources.push(d.id) },
    spotlight: { addScope: (d) => seen.scopes.push(d.id), addCourseProvider: () => { seen.courseProviders += 1; } },
    sync: { onHydrate() {}, register() {} },
    calendar: { addLayer: (d) => seen.layers.push(d) },
    tasks: { onChange() {}, open: () => true },
    mcp: { addToolCard: (d) => seen.mcpCards.push(d.name) },
    shortcuts: { on: (name) => seen.shortcuts.push(name) },
    help: { addPages: (list) => seen.helpPages.push(...list.map((p) => p.id)) },
  });
  assert.deepEqual(seen.views, ['moodle']);
  // The calendar needs a start, and the item to open when it is clicked.
  assert.deepEqual(seen.layers[0].items().map((i) => [i.start.getTime(), i.title, i.view, i.coursework]), [
    [2000000, 'Essay', 'moodle', { kind: 'assignments', id: 4 }],
    [3000000, 'Quiz 1 closes', 'moodle', { kind: 'assessments', id: 9 }],
  ]);
  // Every manifest shortcut has a handler, and the Moodle Hub's Help pages come with the addon.
  assert.deepEqual(seen.shortcuts.sort(), require('../addon.json').shortcuts.filter((s) => !s.view).map((s) => s.name).sort());
  assert.deepEqual(seen.helpPages, ['moodle-courses', 'assignments', 'quizzes-grades', 'moodle-addon-logins']);
  assert.deepEqual(seen.capabilities.sort(), ['coursework-hub', 'lms.loginProviders']);
  assert.deepEqual(seen.coursework, ['moodle']);
  assert.deepEqual(seen.accounts, ['moodle']);
  assert.deepEqual(seen.status, ['moodle']);
  assert.deepEqual(seen.importSources, ['quiz-bank']);
  assert.deepEqual(seen.surfaces.sort(), [
    'study.decks.empty:pull-moodle-quizzes',
    'study.overview.empty:pull-quiz-empty',
    'study.ribbon.study:pull-quizzes',
    'study.sidebar.create:pull-quiz',
  ]);
  assert.deepEqual(seen.scopes.sort(), ['assign', 'course', 'materials', 'quiz']);
  assert.equal(seen.courseProviders, 1);
  assert.equal(seen.mcpCards.length, 4);
  delete globalThis.PolyKitAddons;
});

test('mcp module registers all 4 read-only Moodle tools', () => {
  const tools = [];
  const chain = () => new Proxy({}, { get: () => chain });
  const zStub = { string: chain, number: chain };
  const many = Array.from({ length: 45 }, (_, i) => ({ id: i + 1, course_id: i < 5 ? 7 : 8, name: `A${i}`, fileurl: 'https://m.example/pluginfile.php/1/f.pdf?forcedownload=1&token=secret' }));
  mcpMod.register({
    server: {},
    z: zStub,
    cache: { readJson: () => ({ courses: [{ id: 1, shortname: 'IT101' }], assignments: many }) },
    registerTool: (_srv, def) => tools.push(def),
    annotations: { READ_ONLY_ANNOTATIONS: { readOnlyHint: true } },
  });
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'polykit_moodle_assessments',
    'polykit_moodle_assignments',
    'polykit_moodle_courses',
    'polykit_moodle_materials',
  ]);
  for (const t of tools) assert.equal(t.annotations.readOnlyHint, true);
  // Lists come back in pages, and a file address never carries the access key.
  const first = tools.find((t) => t.name === 'polykit_moodle_assignments').run({ action: 'list' });
  assert.deepEqual([first.total, first.assignments.length, first.nextOffset], [45, 30, 30]);
  assert.equal(tools.find((t) => t.name === 'polykit_moodle_assignments').run({ action: 'list', course_id: 7 }).total, 5);
  assert.equal(first.assignments[0].fileurl, 'https://m.example/pluginfile.php/1/f.pdf?forcedownload=1');
});

test('MoodleClient._rewriteHtmlMediaUrls resolves relative and pluginfile media URLs', () => {
  const { setHtmlParser } = require('../main/services/htmlLoader');
  const { MoodleClient } = require('../main/services/moodleClient');
  const attrsSeen = [];
  // Minimal attribute-rewriting parser stub so the unit test stays zero-dependency.
  setHtmlParser((html) => {
    let out = html;
    const elements = [];
    const tagRe = /<(img|video|audio|source)\b[^>]*>/gi;
    out = out.replace(tagRe, (full, tag) => {
      const entry = { tag: tag.toLowerCase(), raw: full, attrs: {} };
      full.replace(/\b(src|poster)=(["'])([^"']*)\2/gi, (_, k, _q, v) => {
        entry.attrs[k.toLowerCase()] = v;
        return '';
      });
      elements.push(entry);
      return `__EL_${elements.length - 1}__`;
    });
    const $ = (arg) => {
      if (typeof arg === 'string') {
        const specs = arg.split(',').map((s) => s.trim().toLowerCase());
        return {
          each: (fn) => {
            elements.forEach((el, idx) => {
              if (specs.some((sp) => {
                const m = sp.match(/^([a-z]+)\[([a-z]+)\]$/);
                return m && el.tag === m[1] && Object.prototype.hasOwnProperty.call(el.attrs, m[2]);
              })) {
                fn(idx, el);
              }
            });
          },
        };
      }
      return {
        attr: (name, value) => {
          const key = name.toLowerCase();
          if (value === undefined) return arg.attrs[key];
          attrsSeen.push([arg.tag, key, arg.attrs[key], value]);
          arg.attrs[key] = value;
          return value;
        },
      };
    };
    $.html = () => out.replace(/__EL_(\d+)__/g, (_, i) => {
      const el = elements[Number(i)];
      let s = el.raw;
      for (const [k, v] of Object.entries(el.attrs)) {
        s = s.replace(new RegExp(`\\b${k}=(["'])[^"']*\\1`, 'i'), `${k}="${v}"`);
      }
      return s;
    });
    return $;
  });
  try {
    const client = new MoodleClient();
    client.config = { moodle: { base_url: 'https://lms.example.edu', token: 'tok123' } };
    const input = [
      '<video poster="/pluginfile.php/1/mod_page/content/0/thumb.jpg" controls>',
      '<source src="https://lms.example.edu/pluginfile.php/1/mod_page/content/0/lecture.mp4" type="video/mp4">',
      '</video>',
      '<audio src="/pluginfile.php/1/mod_page/content/0/clip.mp3"></audio>',
      '<img src="diagram.png">',
    ].join('');
    const result = client._rewriteHtmlMediaUrls(input, 'https://lms.example.edu/pluginfile.php/1/mod_book/chapter/2/index.html');
    assert.match(result, /poster="https:\/\/lms\.example\.edu\/webservice\/pluginfile\.php\/1\/mod_page\/content\/0\/thumb\.jpg\?token=tok123"/);
    assert.match(result, /src="https:\/\/lms\.example\.edu\/webservice\/pluginfile\.php\/1\/mod_page\/content\/0\/lecture\.mp4\?token=tok123"/);
    assert.match(result, /src="https:\/\/lms\.example\.edu\/webservice\/pluginfile\.php\/1\/mod_page\/content\/0\/clip\.mp3\?token=tok123"/);
    assert.match(result, /src="https:\/\/lms\.example\.edu\/pluginfile\.php\/1\/mod_book\/chapter\/2\/diagram\.png"/);
    assert.ok(attrsSeen.length >= 4);
  } finally {
    setHtmlParser(null);
  }
});

test('MoodleClient surfaces readable errors for HTML login/SSO/404 pages instead of JSON SyntaxError', async () => {
  const { MoodleClient } = require('../main/services/moodleClient');
  const client = new MoodleClient();
  const fakeHtmlRes = {
    ok: true,
    status: 200,
    headers: { get: () => 'text/html; charset=utf-8' },
    text: async () => '<!DOCTYPE html><html><head><title>Microsoft Sign In</title></head><body>login.microsoftonline.com</body></html>',
  };
  const sso = await client._parseJsonResponse(fakeHtmlRes, 'Moodle login endpoint');
  assert.equal(sso.data, null);
  assert.match(sso.htmlError, /SSO|Token Login/i);
  assert.doesNotMatch(sso.htmlError, /Unexpected token/i);

  const notFoundRes = {
    ok: false,
    status: 404,
    headers: { get: () => 'text/html' },
    text: async () => '<!DOCTYPE html><html><head><title>404 Not Found</title></head></html>',
  };
  const nf = await client._parseJsonResponse(notFoundRes, 'Moodle login endpoint');
  assert.equal(nf.data, null);
  assert.match(nf.htmlError, /not found|\/moodle/i);
});

test('renderer CSS files are strictly scoped under #view-moodle or Moodle modal IDs', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'addon.json'), 'utf8'));
  assert.equal(manifest.renderer.styles.some((s) => s.includes('18-v202')), false, 'duplicate core study CSS must not load');
  for (const rel of manifest.renderer.styles) {
    const css = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    assert.equal(/^\.split-list\b|^\.master-item\b|^\.vault-dir-box\b/m.test(css), false, `unscoped core selector leaked in ${rel}`);
  }
});

test('MoodleQuickChatWidget migrates legacy quick-chat id via formerIds and stays shelf-only', () => {
  require('../renderer/features/quickChatWidget');
  const registered = [];
  globalThis.MoodleQuickChatWidget.register({
    api: {
      widgets: { register: (spec, opts) => registered.push({ spec, opts }) },
      invoke: async () => ({ success: true, data: {} }),
      toast() {},
    },
    getAuth: () => ({ authenticated: false }),
    getState: () => ({ notifications: { conversations: [] } }),
    openConnect() {},
  });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].spec.id, 'moodle-quick-chat');
  assert.equal(Boolean(registered[0].spec.multiple), false, 'must be single instance so formerIds migrates saved cards');
  assert.deepEqual(registered[0].opts.formerIds, ['quick-chat']);
  assert.equal(registered[0].opts.autoAdd, false);
  delete globalThis.MoodleQuickChatWidget;
});

test('sign-in presets keep their fields and own sign-in, and search commands open their tab', async () => {
  const provided = {};
  let view = null;
  const opened = [];
  delete require.cache[require.resolve('../renderer/help')];
  require('../renderer/help');
  let initFn = null;
  globalThis.PolyKitAddons = { register: (_id, fn) => { initFn = fn; } };
  delete require.cache[require.resolve('../renderer/main')];
  require('../renderer/main');
  const noop = () => {};
  await initFn({
    invoke: async () => ({ success: true, authenticated: false, baseUrl: '', userInfo: null, data: {} }),
    on: noop,
    toast: noop,
    render: noop,
    ui: { sheet: async () => null },
    status: { add: noop, refresh: noop },
    views: { add: (d) => { view = d; return { querySelector: () => null, querySelectorAll: () => [] }; }, show: (id) => opened.push(id) },
    surfaces: { addAction: noop },
    capabilities: { provide: (name, impl) => { provided[name] = impl; } },
    coursework: { registerProvider: noop },
    accounts: { register: noop },
    study: { addImportSource: noop },
    spotlight: { addScope: noop, addCourseProvider: noop },
    sync: { onHydrate: noop, register: noop },
    calendar: { addLayer: noop },
    tasks: { onChange: noop, open: () => true },
    mcp: { addToolCard: noop },
    shortcuts: { on: noop },
    help: { addPages: noop },
  });

  const logins = provided['lms.loginProviders'];
  const signIn = async () => ({ success: true });
  logins.register({ id: 'plain', label: 'Plain', url: 'https://moodle.a.edu' });
  logins.register({ id: 'sso', url: 'https://moodle.b.edu', fields: [], signIn, description: 'Single sign-on.' });
  logins.register({ id: 'odd', fields: ['nope'] });
  const [plain, sso, odd] = logins.list();
  assert.deepEqual(plain.fields, ['username', 'password', 'token']);
  assert.equal(plain.signIn, null);
  assert.deepEqual([sso.label, sso.fields, sso.signIn, sso.description], ['sso', [], signIn, 'Single sign-on.']);
  assert.deepEqual(odd.fields, ['username', 'password', 'token']);

  const hub = provided['coursework-hub'];
  assert.equal(hub.label, 'Moodle');
  assert.equal(hub.hasTab('grades'), true);
  assert.equal(hub.hasTab('nowhere'), false);
  for (const cmd of view.spotlight) cmd.run();
  assert.equal(opened.length, view.spotlight.length);
  delete globalThis.PolyKitAddons;
});

test('a sync lists the files of every course, not only the first twelve', async () => {
  const handlers = {};
  const written = {};
  const store = new Map();
  mainMod.activate({
    id: 'moodle',
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'pk-moodle-')),
    settings: { get: () => store.get('settings') || {}, set: (v) => store.set('settings', v) },
    secrets: { get: (k) => store.get(k) || '', set: (k, v) => store.set(k, v), clear: () => store.clear() },
    data: { readJson: (_f, fb) => fb, writeJson() {}, deleteFile() {} },
    cache: { dir: fs.mkdtempSync(path.join(os.tmpdir(), 'pk-moodle-')), readJson: (_f, fb) => fb, writeJson: (f, v) => { written[f] = v; }, deleteFile() {} },
    log: { redact() {}, info() {}, warn() {}, error() {} },
    emit() {},
    onSignOut() {},
    ipc: { handle: (name, fn) => { handlers[name] = fn; } },
    fileSources: { register() {} },
    net: { addHeaderRule() {} },
    notifier: { addSource() {} },
    study: { addImportSource() {} },
    capabilities: { provide() {} },
  });
  const { client } = mainMod._getState();
  const courses = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, shortname: `C${i + 1}` }));
  Object.defineProperty(client, 'isAuthenticated', { get: () => true, configurable: true });
  Object.assign(client, {
    getCourses: async () => courses,
    getAssignments: async () => [],
    getQuizzes: async () => [],
    getGrades: async () => [],
    getAnnouncements: async () => [],
    getRecentUpdates: async () => ({ updates: [] }),
    getCourseParticipants: async () => [],
    getCourseContents: async (id) => [{ name: 'Week 1', modules: [{ id, modname: 'resource', name: `Notes ${id}`, files: [] }] }],
  });
  await handlers.sync({});
  const cache = written['coursework_cache.json'];
  assert.equal(cache.materials.length, 30);
  assert.equal(cache.materials.at(-1).courseCode, 'C30');
  mainMod.deactivate();
});

test('grades, announcements and material search cover every active course', async () => {
  const { MoodleClient } = require('../main/services/moodleClient');
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'moodle-addon-'));
  try {
    const client = new MoodleClient({ configPath: path.join(dir, 'config.json') });
    const courses = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, shortname: `C${i + 1}`, fullname: `Course ${i + 1}`, is_active: true }));
    const graded = [];
    const read = [];
    Object.assign(client, {
      _getCached: () => null,
      _setCached: () => {},
      _getUserId: async () => 5,
      getCourses: async () => courses,
      getCourseContents: async (id) => { read.push(id); return []; },
      call: async (fn, params) => {
        if (fn === 'gradereport_user_get_grade_items') { graded.push(params.courseid); return { usergrades: [] }; }
        if (fn === 'mod_forum_get_forums_by_courses') return Object.values(params).map((course) => ({ id: course, course, type: 'news' }));
        return { discussions: [{ id: params.forumid, discussion: params.forumid, name: 'News' }] };
      },
    });
    await client.getGrades();
    assert.equal(graded.length, 30);
    assert.equal((await client.getAnnouncements()).length, 30);
    await client.searchMaterials('');
    assert.equal(read.length, 30);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a course document opens in PolyKit\'s reader; anything else, or an older PolyKit, keeps the preview', async () => {
  const defined = {};
  const elements = {};
  const element = () => ({ innerHTML: '', textContent: '', dataset: {}, style: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], setAttribute() {}, before() {} });
  const before = { features: globalThis.PolyKitFeatures, document: globalThis.document };
  globalThis.PolyKitFeatures = { define: (name, factory) => { defined[name] = factory; return factory; } };
  globalThis.document = { addEventListener() {}, createElement: element, querySelectorAll: () => [], querySelector: () => null };
  try {
    delete require.cache[require.resolve('../renderer/features/content')];
    require('../renderer/features/content');
    const opened = [];
    const documents = { canOpen: ({ name }) => /\.(pdf|docx)$/.test(name), open: async (doc) => { opened.push(doc); return true; } };
    const mount = (api) => defined.moodleContent({
      state: {}, features: {},
      api: { polykit: {}, $: (id) => (elements[id] ||= element()), esc: String, safeText: String, formatBytes: String, toast() {}, ...api },
    });
    const doc = { title: 'Week 1', fileUrl: 'https://moodle.example/pluginfile.php/1/week1.pdf', filename: 'week1.pdf', mimetype: 'application/pdf', courseId: 3 };
    await mount({ documents }).openDocPreview(doc);
    assert.deepEqual(opened, [{ name: 'week1.pdf', mimetype: 'application/pdf', fileurl: doc.fileUrl, courseId: 3 }]);

    await mount({ documents }).openDocPreview({ title: 'A page', html: '<p>Hi</p>' }).catch(() => {});
    await mount({}).openDocPreview(doc).catch(() => {});
    assert.equal(opened.length, 1, 'pages and older versions stay in the preview');

    // The same for a file linked inside a forum post or page; other links go to the browser.
    const browser = [];
    const follow = (href, api = {}) => {
      const a = { dataset: { extHref: href } };
      mount({ documents, polykit: { window: { openExternal: (url) => browser.push(url) } }, ...api })
        .bindMoodleLinks({ querySelectorAll: (s) => (s === '[data-ext-href]' ? [a] : []) });
      a.onclick({ preventDefault() {} });
    };
    const linked = 'https://moodle.example/webservice/pluginfile.php/5/mod_forum/post/1/Reading%20list.pdf?forcedownload=1';
    follow(linked);
    assert.deepEqual(opened[1], { name: 'Reading list.pdf', fileurl: linked });
    follow('https://moodle.example/mod/page/view.php?id=4.pdf');
    follow('https://moodle.example/pluginfile.php/5/data.zip');
    follow(linked, { documents: undefined });
    assert.deepEqual([opened.length, browser.length], [2, 3]);
    assert.equal(elements['doc-preview-title'].textContent, 'Week 1');
  } finally {
    Object.assign(globalThis, { PolyKitFeatures: before.features, document: before.document });
  }
});

test('every page call passes what its main handler reads', () => {
  const root = path.join(__dirname, '..');
  const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []));
  const handlers = new Map();
  for (const file of files(path.join(root, 'main'))) {
    for (const [, name, args] of fs.readFileSync(file, 'utf8').matchAll(/handle\(\s*'(?:moodle:)?([\w:]+)',\s*(?:async\s*)?\(([^)]*)\)/g)) handlers.set(name, args);
  }
  assert.ok(handlers.size > 50);
  const wrong = [];
  for (const file of files(path.join(root, 'renderer'))) {
    for (const [, page, direct, first] of fs.readFileSync(file, 'utf8').matchAll(/(?:polykit\.moodle\.(\w+)\(|invoke\('(\w+)',\s*)\s*([^\s)])/g)) {
      const name = page || direct;
      if (/^_\w*,\s*\{/.test(handlers.get(name) || '') && first !== '{') wrong.push(`${path.basename(file)}: ${name}`);
    }
  }
  assert.deepEqual(wrong, [], 'the handler reads named fields, so the page must send an object');
});

test('everything a page asks the addon for exists', () => {
  const root = path.join(__dirname, '..', 'renderer');
  const mainText = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const adapter = mainText.slice(mainText.indexOf('const moodleApi = {'), mainText.indexOf('const moodleCtx = {'));
  const has = new Set([...adapter.matchAll(/^ {6}([$\w]+)[,:]/gm)].map((m) => m[1]));
  const used = [];
  for (const name of fs.readdirSync(path.join(root, 'features'))) {
    const text = fs.readFileSync(path.join(root, 'features', name), 'utf8');
    if (!text.includes('pkRegistry.define(')) continue;
    const exported = text.slice(text.lastIndexOf('\n  return {'));
    for (const [, key] of exported.matchAll(/^ {4}(\w+),$/gm)) has.add(key);
    for (const [, key] of text.matchAll(/appApi\.([$\w]+)/g)) used.push(`${name}: ${key}`);
  }
  assert.ok(used.length > 80);
  assert.deepEqual(used.filter((u) => !has.has(u.split(': ')[1])), []);
  // Nothing may be wired to a function that does nothing.
  assert.doesNotMatch(adapter, /\(\) => \{\s*\}/);
});

test('Course Notebook opens the course\'s notebook, making it once', async () => {
  const defined = {};
  const before = { features: globalThis.PolyKitFeatures, document: globalThis.document };
  globalThis.PolyKitFeatures = { define: (name, factory) => { defined[name] = factory; return factory; } };
  globalThis.document = { addEventListener() {}, querySelectorAll: () => [], querySelector: () => null };
  try {
    delete require.cache[require.resolve('../renderer/features/content')];
    require('../renderer/features/content');
    const tree = [{ id: 'nb-1', kind: 'notebook', parentId: null, title: 'Other', courseCode: 'IT1' }];
    const opened = [];
    const feature = defined.moodleContent({
      state: {}, features: {},
      api: {
        polykit: {}, $: () => null, esc: String, safeText: String, formatBytes: String, toast() {},
        notes: { tree: async () => tree, create: async (spec) => { const node = { id: 'nb-2', parentId: null, ...spec }; tree.push(node); return node; } },
        navigate: { open: async (target) => { opened.push(target); return true; } },
      },
    });
    const course = { shortname: 'it8101', fullname: 'Networks' };
    await feature.openCourseNotebook(course);
    await feature.openCourseNotebook(course);
    assert.deepEqual(opened, [{ kind: 'notebook', id: 'nb-2' }, { kind: 'notebook', id: 'nb-2' }]);
    assert.equal(tree.length, 2, 'made only the first time');
    assert.deepEqual([tree[1].title, tree[1].courseCode], ['IT8101 Networks', 'IT8101']);
  } finally {
    Object.assign(globalThis, { PolyKitFeatures: before.features, document: before.document });
  }
});
