'use strict';

// Official Moodle LMS addon main module for PolyKit 4.0+.
// Wires Moodle capabilities strictly through PolyKit's general-purpose addon APIs (no core shims).
const fs = require('fs');
const path = require('path');
const { normalizeMoodleUrl, MOODLE_URL_HINT } = require('./services/moodle/moodleUrl');
const { createDataProviders } = require('./services/moodle/dataProviders');
const { setHtmlParser } = require('./services/htmlLoader');
const { setAddonParserLookup } = require('./services/moodle/questionParsers');
const { MoodleClient, USER_AGENT } = require('./services/moodleClient');
const { createConfigStore } = require('./services/configStore');
const quizBank = require('./quizBank');
const { moveLegacySignIn } = require('./legacySignIn');
const ipcCore = require('./ipc/core');
const ipcContent = require('./ipc/content');
const ipcAssign = require('./ipc/assign');
const ipcActivities = require('./ipc/activities');
const ipcSocial = require('./ipc/social');

const CACHE_FILE = 'coursework_cache.json';
const TEACHER_ROLE_RE = /teacher|lecturer|professor|instructor|tutor/i;
const STAGED_DIR = 'staged-uploads';

function inTime(hours) {
  if (hours < 1) return 'in less than an hour';
  if (hours < 36) return `in ${Math.round(hours)} hour${Math.round(hours) === 1 ? '' : 's'}`;
  return `in ${Math.round(hours / 24)} days`;
}

const isDone = (item) => item.status === 'submitted' || item.status === 'graded';

/** pending, draft, submitted, graded, overdue, or unknown when Moodle could not say. */
function assignmentStatus(a, nowSec = Date.now() / 1000) {
  const sub = a?.submission_status;
  if (!sub) return a?.nosubmissions ? 'pending' : 'unknown';
  if (String(sub.grading_status).toLowerCase() === 'graded') return 'graded';
  if (sub.status === 'submitted' || sub.status === 'draft') return sub.status;
  const due = Number(a.effective_duedate || a.duedate || 0);
  return due && due < nowSec ? 'overdue' : 'pending';
}

function normalizeFileUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    u.searchParams.delete('token');
    u.searchParams.delete('wstoken');
    u.searchParams.delete('forcedownload');
    u.pathname = u.pathname.replace(/\/webservice\/pluginfile\.php\//i, '/pluginfile.php/');
    return u.toString();
  } catch {
    return String(rawUrl || '').replace(/\/webservice\/pluginfile\.php\//i, '/pluginfile.php/');
  }
}

function createAddonStateStore(api) {
  // What Moodle answered lives in api.cache: it can be fetched again, and it belongs to the account on this computer.
  const dataDir = api.cache.dir || '';
  const fallbackStore = dataDir ? createConfigStore({ dataDir }) : null;
  /** Whose token it is and for which site. Kept beside the token, because settings may come from another computer. */
  const readAccount = () => {
    try {
      return JSON.parse(api.secrets.get('account') || 'null');
    } catch {
      return null;
    }
  };
  const configPath = fallbackStore ? fallbackStore.getConfigPath() : path.join(process.cwd(), 'moodle_config.json');

  return {
    get() {
      const settings = api.settings.get() || {};
      const token = api.secrets.get('token') || '';
      const account = token ? readAccount() || settings : settings;
      return {
        baseUrl: String(account.baseUrl || '').replace(/\/+$/, ''),
        token,
        userInfo: token && account.userInfo && typeof account.userInfo === 'object' ? account.userInfo : null,
      };
    },
    save({ baseUrl, token, userInfo }) {
      const was = this.get();
      const site = baseUrl !== undefined ? normalizeMoodleUrl(baseUrl) : was.baseUrl;
      const { userInfo: _old, ...settings } = api.settings.get() || {};
      if (site !== settings.baseUrl || _old !== undefined) api.settings.set({ ...settings, baseUrl: site }); // the site to offer next time
      if (token !== undefined ? token : was.token) api.secrets.set('account', JSON.stringify({ baseUrl: site, userInfo: (userInfo !== undefined ? userInfo : was.userInfo) || null }));
      if (token !== undefined) {
        if (token) {
          api.secrets.set('token', String(token));
          api.log.redact(String(token));
        } else {
          api.secrets.set('token', '');
          api.secrets.set('account', '');
        }
      }
      return this.get();
    },
    clear() {
      api.secrets.clear();
    },
    /** Up to 1.2.1 the account was in settings, and what Moodle answered in the data folder. */
    moveOldFiles() {
      if (api.secrets.get('token') && !readAccount()) this.save({});
      const old = api.data.readJson(CACHE_FILE, null);
      if (old && !api.cache.readJson(CACHE_FILE, null) && api.secrets.get('token')) api.cache.writeJson(CACHE_FILE, old);
      for (const name of [CACHE_FILE, 'moodle_cache.json', 'image_cache', STAGED_DIR]) fs.rmSync(path.join(api.dataDir, name), { recursive: true, force: true });
    },
    // ConfigStore interface expected by MoodleClient.
    getConfigPath: () => configPath,
    getUserDataDir: () => (dataDir ? path.resolve(dataDir) : path.dirname(configPath)),
    getDefaultConfig: () => ({
      moodle: { base_url: '', token: '', user_info: null },
      notifier: { enabled: false, thresholds_hours: [48, 24, 6, 2] },
    }),
    loadConfig() {
      const s = this.get();
      return {
        moodle: { base_url: s.baseUrl, token: s.token, user_info: s.userInfo },
        notifier: { enabled: false, thresholds_hours: [48, 24, 6, 2] },
      };
    },
    saveConfig(patch = {}) {
      const m = patch.moodle || {};
      const baseUrl = m.base_url !== undefined ? m.base_url : patch.base_url;
      const token = m.token !== undefined ? m.token : patch.token;
      const userInfo = m.user_info !== undefined ? m.user_info : patch.user_info;
      const saved = this.save({ baseUrl, token, userInfo });
      return {
        moodle: { base_url: saved.baseUrl, token: saved.token, user_info: saved.userInfo },
        notifier: { enabled: false, thresholds_hours: [48, 24, 6, 2] },
      };
    },
    clearCredentials(target = 'moodle') {
      if (target === 'moodle' || target === 'all') this.clear();
      return this.loadConfig();
    },
  };
}

let activeState = null;

function activate(api) {
  if (api.html && typeof api.html.parse === 'function') {
    setHtmlParser(api.html.parse, api.html.parseFragment || null);
  }
  const stateStore = createAddonStateStore(api);
  moveLegacySignIn(api, stateStore);
  stateStore.moveOldFiles();
  const initial = stateStore.get();
  if (initial.token) api.log.redact(initial.token);

  const client = new MoodleClient({ configStore: stateStore });
  const providers = createDataProviders(client);
  activeState = { api, stateStore, client, providers };

  const stripCoursePrefix = (courseId) => String(courseId ?? '').replace(/^moodle:/, '');

  // Remote course-file source backing PolyKit's OfflineVault, DownloadManager & noteMaterials.
  api.fileSources.register({
    id: 'moodle',
    label: 'Moodle',
    isAuthenticated: () => client.isAuthenticated,
    matchesUrl: (url) => /\/pluginfile\.php\//i.test(String(url || '')),
    normalizeUrl: normalizeFileUrl,
    allowedOrigin: () => client.baseUrl,
    listCourses: async (forceRefresh = false) => client.getCourses(Boolean(forceRefresh)),
    listCourseFiles: async (courseId, forceRefresh = false) => client.getCourseContents(stripCoursePrefix(courseId), Boolean(forceRefresh)),
    buildDownloadRequest: (fileRef) => ({
      url: client.buildAuthedFileUrl(fileRef?.fileurl || fileRef?.url || ''),
      headers: { 'User-Agent': USER_AGENT },
    }),
    fetchDataUrl: async (fileRef) => client.fetchImageAsDataUrl(fileRef?.fileurl || fileRef?.url || fileRef),
  });

  // Scoped Vimeo / YouTube Referer header rules for embedded course lectures.
  api.net.addHeaderRule({
    urls: [
      'https://player.vimeo.com/*',
      'https://www.youtube-nocookie.com/embed/*',
      'https://www.youtube.com/embed/*',
    ],
    isActive: () => client.isAuthenticated,
    setHeaders: () => {
      const base = client.baseUrl;
      return base ? { Referer: `${base}/` } : {};
    },
  });

  // Scheduled deadline alerts via core DeadlineNotifier.
  api.notifier.addSource({
    id: 'assignments',
    check: async ({ nowSec, thresholdsHours }) => {
      if (!client.isAuthenticated) return [];
      const cached = api.cache.readJson(CACHE_FILE, {}) || {};
      const out = [];
      for (const a of Array.isArray(cached.assignments) ? cached.assignments : []) {
        const due = Number(a.effective_duedate || a.duedate || 0);
        if (!due || due <= nowSec || isDone(a)) continue;
        const hoursLeft = (due - nowSec) / 3600;
        const match = thresholdsHours.find((th) => hoursLeft <= th);
        if (!match) continue;
        out.push({ key: `assign:${a.id}:${match}`, title: `Due ${inTime(hoursLeft)}`, body: `${a.course_shortname || 'Moodle'}: ${a.name}` });
      }
      return out;
    },
  });

  api.notifier.addSource({
    id: 'quizzes',
    check: async ({ nowSec, thresholdsHours }) => {
      if (!client.isAuthenticated) return [];
      const cached = api.cache.readJson(CACHE_FILE, {}) || {};
      const out = [];
      for (const q of Array.isArray(cached.assessments) ? cached.assessments : []) {
        const close = Number(q.timeclose || 0);
        if (!close || close <= nowSec || isDone(q)) continue;
        const hoursLeft = (close - nowSec) / 3600;
        const match = thresholdsHours.find((th) => hoursLeft <= th);
        if (!match) continue;
        out.push({ key: `quiz:${q.id}:${match}`, title: `Quiz closes ${inTime(hoursLeft)}`, body: `${q.course_shortname || 'Moodle'}: ${q.name}` });
      }
      return out;
    },
  });

  // Generic Study Hub quiz-bank import source.
  // Other addons parse their own question types (CodeRunner's programming questions, for one).
  setAddonParserLookup((qtype) => api.study.getQuestionParser('moodle', qtype));

  api.study.addImportSource({
    id: 'quiz-bank',
    label: 'Moodle Quizzes',
    description: 'Import finished Moodle quiz attempts into a Study Hub deck.',
    importSelection: async (payload = {}) => {
      if (Array.isArray(payload.cards)) return { success: true, cards: payload.cards };
      if (!client.isAuthenticated || !payload.attemptId) return { success: false, cards: [] };
      const rev = await client.getQuizAttemptReview(payload.attemptId, Boolean(payload.forceRefresh));
      return { success: true, cards: Array.isArray(rev?.questions) ? rev.questions : [] };
    },
  });

  quizBank.register(api, client);

  // Inter-addon capability for campus SSO / data-provider addons.
  api.capabilities.provide('lms.moodle', {
    client,
    provideData: (name, handler) => providers.provide(api.id, name, handler),
    completeLogin: ({ baseUrl, token, userInfo = null }) => {
      const url = normalizeMoodleUrl(baseUrl);
      if (!url) throw new Error(MOODLE_URL_HINT);
      if (!token) throw new Error('A Moodle web service token is required.');
      stateStore.save({ baseUrl: url, token, userInfo });
      client.reloadConfig();
      api.emit('auth-changed', { authenticated: true, baseUrl: url, userInfo });
      return { success: true, baseUrl: url, userInfo };
    },
  });

  /** Forgets the account and everything saved for it, the Moodle website's own cookies included. */
  async function signOut() {
    client.logout();
    stateStore.clear();
    client.reloadConfig();
    api.cache.deleteFile(CACHE_FILE);
    api.emit('auth-changed', { authenticated: false, baseUrl: '', userInfo: null });
    await api.electron?.session?.fromPartition?.(ipcActivities.MOODLE_WEB_PARTITION)?.clearStorageData?.();
  }
  api.onSignOut(signOut);

  const electronMod = api.electron || {};
  const ipcCtx = {
    // The ipc modules name their channels "moodle:<name>"; the addon's own namespace already says "moodle".
    ipcMain: { handle: (channel, handler) => api.ipc.handle(channel.replace(/^moodle:/, ''), (...args) => handler({}, ...args)) },
    BrowserWindow: electronMod.BrowserWindow,
    dialog: electronMod.dialog,
    shell: electronMod.shell,
    session: electronMod.session,
    moodleClient: client,
    downloads: api.downloads,
    stagedDir: path.join(api.cache.dir, STAGED_DIR),
    getMainWindow: () => electronMod.BrowserWindow?.getAllWindows?.()?.[0] || null,
    emit: (name, payload) => api.emit(name, payload),
    /** Work was saved or handed in: Today, the calendar and the AI tools read the synced copy, so it changes too. */
    onSubmissionChanged(assignId, status) {
      const payload = api.cache.readJson(CACHE_FILE, null);
      const hit = payload?.assignments?.find((a) => Number(a.id) === Number(assignId));
      if (!hit || !status) return;
      hit.submission_status = status;
      hit.status = assignmentStatus(hit);
      payload.workAt = new Date().toISOString();
      api.cache.writeJson(CACHE_FILE, payload);
      api.emit('coursework-updated', payload);
    },
  };
  for (const mod of [ipcCore, ipcContent, ipcAssign, ipcActivities, ipcSocial]) mod.register(ipcCtx);

  api.ipc.handle('status', () => {
    client.reloadConfig();
    const s = stateStore.get();
    return { success: true, authenticated: Boolean(s.baseUrl && s.token), baseUrl: s.baseUrl, userInfo: s.userInfo };
  });

  api.ipc.handle('saveLogin', async ({ baseUrl, token, username, password } = {}) => {
    const url = normalizeMoodleUrl(baseUrl);
    if (!url) return { success: false, message: MOODLE_URL_HINT };
    const cleanToken = String(token || '').trim();
    const cleanUser = String(username || '').trim();
    const cleanPass = String(password || '');
    try {
      let userInfo;
      if (cleanToken) {
        userInfo = await client.loginWithToken(cleanToken, url);
      } else if (cleanUser && cleanPass) {
        userInfo = await client.loginWithCredentials(cleanUser, cleanPass, url);
      } else {
        return { success: false, message: 'Enter your Moodle username & password, or a security token.' };
      }
      const saved = stateStore.get();
      if (saved.token) api.log.redact(saved.token);
      api.emit('auth-changed', { authenticated: true, baseUrl: saved.baseUrl || url, userInfo });
      return { success: true, baseUrl: saved.baseUrl || url, userInfo };
    } catch (err) {
      return { success: false, message: err?.message || 'Could not connect to Moodle.' };
    }
  });

  api.ipc.handle('logout', async () => {
    await signOut();
    return { success: true };
  });

  api.ipc.handle('cached', () => ({ success: true, data: api.cache.readJson(CACHE_FILE, {}) || {} }));

  async function runSync(force) {
    const { token } = stateStore.get();
    // How new the work's statuses are: a sync may use answers saved in the last hour.
    let workAt = force ? Date.now() : client.workReadAt();
    // Without the course list there is nothing to sync, so a failure here leaves the last sync as it was.
    const courses = await client.getCourses(force);
    const prev = api.cache.readJson(CACHE_FILE, {}) || {};
    let missed = 0;
    /** Keeps what the last sync had for a part Moodle could not be asked about now. A part the site refuses is empty. */
    const orKeep = async (promise, kept) => {
      try {
        return await promise;
      } catch (err) {
        if (err?.code === 'expired') throw err;
        if (err?.code === 'refused') return [];
        missed += 1;
        return Array.isArray(kept) ? kept : [];
      }
    };
    const orKeepWork = async (promise, kept) => {
      const before = missed;
      const got = await orKeep(promise, kept);
      if (missed > before) workAt = Math.min(workAt, Date.parse(prev.workAt || prev.syncedAt) || 0);
      return got;
    };
    const ofCourse = (list, id) => (list || []).filter((x) => String(x.courseId) === String(id));

    const [assignments, quizzes, grades, announcements, updates, messages] = await Promise.all([
      orKeepWork(client.getAssignments({ includeStatus: true, forceRefresh: force }), prev.assignments),
      orKeepWork(client.getQuizzes(null, force), prev.assessments),
      orKeep(client.getGrades(force), prev.grades),
      orKeep(client.getAnnouncements(15, force), prev.announcements),
      orKeep(client.getRecentUpdates({ forceRefresh: force }).then((r) => r.updates), prev.updates),
      orKeep(client.getNotificationsAndMessages(force).then((r) => (r.conversations || []).map((c) => ({
        id: c.id,
        title: c.name || (c.members || []).map((m) => m.fullname).filter(Boolean).join(', '),
        unreadCount: Number(c.unreadcount || 0),
        lastText: c.messages?.[0]?.text || '',
        updatedAt: Number(c.messages?.[0]?.timecreated || 0),
      }))), prev.messages),
    ]);

    // Quizzes that can be taken now: one that is done needs no reminder.
    const nowSec = Date.now() / 1000;
    const prevQuiz = new Map((prev.assessments || []).map((q) => [String(q.id), q]));
    const assessments = [];
    for (const q of quizzes) {
      const open = q.timeclose > nowSec && !(q.timeopen > nowSec);
      const found = open ? await orKeepWork(client.getQuizAttempts(q.id, force).then((r) => r.attempts), null) : null;
      const finished = found ? found.filter((a) => a.state === 'finished').length : 0;
      const old = prevQuiz.get(String(q.id));
      assessments.push(found?.length || !old?.status
        ? { ...q, attemptsCount: found ? found.length : 0, status: finished ? 'submitted' : open ? 'pending' : 'unknown' }
        : { ...q, attemptsCount: old.attemptsCount || 0, status: old.status });
    }

    // Every course, one request at a time (the client spaces them out), so search and the AI tools miss none.
    const materials = [];
    const teachers = [];
    for (const c of courses) {
      const own = { courseId: String(c.id), courseCode: c.shortname || '' };
      materials.push(...await orKeep(client.getCourseContents(c.id, force).then((sections) => sections.flatMap((sec) => (sec.modules || [])
        .filter((mod) => mod.modname === 'resource' || mod.modname === 'folder' || mod.files?.length)
        .map((mod) => ({
          ...own,
          id: mod.id,
          section: sec.name || '',
          name: mod.name || '',
          modname: mod.modname || '',
          files: (mod.files || []).map((f) => ({ filename: f.filename, fileurl: f.fileurl, mimetype: f.mimetype || '', filesize: f.filesize || 0 })),
        })))), ofCourse(prev.materials, c.id)));
      teachers.push(...await orKeep(client.getCourseParticipants(c.id, false).then((people) => people
        .filter((u) => u.roles.some((r) => TEACHER_ROLE_RE.test(r)))
        .map((u) => ({ ...own, name: u.fullname, role: u.role_names?.[0] || 'Teacher', email: String(u.email || '').trim() }))), ofCourse(prev.teachers, c.id)));
    }

    if (stateStore.get().token !== token) throw new Error('The Moodle account changed while syncing.');
    const payload = {
      syncedAt: new Date().toISOString(),
      workAt: new Date(workAt).toISOString(),
      courses,
      assignments: assignments.map((a) => ({ ...a, status: assignmentStatus(a) })),
      assessments,
      grades,
      announcements,
      updates,
      messages,
      materials,
      teachers,
    };
    api.cache.writeJson(CACHE_FILE, payload);
    client.flushDiskCache();
    api.emit('coursework-updated', payload);
    return { success: true, data: payload, ...(missed ? { partial: true, message: 'Moodle did not answer for everything, so some pages show the last sync.' } : {}) };
  }

  let syncing = null;
  api.ipc.handle('sync', async (opts = {}) => {
    if (!client.isAuthenticated) return { success: false, message: 'Not signed in to Moodle.' };
    // A second request while one runs gets the same answer, instead of asking Moodle for everything twice.
    syncing = syncing || runSync(Boolean(opts?.force)).finally(() => { syncing = null; });
    try {
      return await syncing;
    } catch (err) {
      return { success: false, tokenExpired: err?.code === 'expired', message: err?.message || 'Moodle sync failed.' };
    }
  });
}

function deactivate() {
  setAddonParserLookup(null);
  activeState = null;
}

module.exports = { activate, deactivate, normalizeFileUrl, _getState: () => activeState };
