'use strict';

// Official Moodle LMS addon main module for PolyKit 4.0+.
// Wires Moodle capabilities strictly through PolyKit's general-purpose addon APIs (no core shims).
const path = require('path');
const { normalizeMoodleUrl, MOODLE_URL_HINT } = require('./services/moodle/moodleUrl');
const { createDataProviders } = require('./services/moodle/dataProviders');
const { setHtmlParser } = require('./services/htmlLoader');
const { MoodleClient } = require('./services/moodleClient');
const { createConfigStore } = require('./services/configStore');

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
  const dataDir = api.dataDir || '';
  const fallbackStore = dataDir ? createConfigStore({ dataDir }) : null;
  const configPath = fallbackStore ? fallbackStore.getConfigPath() : path.join(process.cwd(), 'moodle_config.json');

  return {
    get() {
      const settings = api.settings.get() || {};
      const token = api.secrets.get('token') || '';
      return {
        baseUrl: String(settings.baseUrl || '').replace(/\/+$/, ''),
        token,
        userInfo: settings.userInfo && typeof settings.userInfo === 'object' ? settings.userInfo : null,
      };
    },
    save({ baseUrl, token, userInfo }) {
      const cur = api.settings.get() || {};
      const next = { ...cur };
      if (baseUrl !== undefined) next.baseUrl = normalizeMoodleUrl(baseUrl);
      if (userInfo !== undefined) next.userInfo = userInfo || null;
      api.settings.set(next);
      if (token !== undefined) {
        if (token) {
          api.secrets.set('token', String(token));
          api.log.redact(String(token));
        } else {
          api.secrets.set('token', '');
        }
      }
      return this.get();
    },
    clear() {
      api.secrets.clear();
      const cur = api.settings.get() || {};
      api.settings.set({ ...cur, userInfo: null });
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
    setHtmlParser(api.html.parse);
  }
  const stateStore = createAddonStateStore(api);
  const initial = stateStore.get();
  if (initial.token) api.log.redact(initial.token);

  const client = new MoodleClient({ store: stateStore });
  const providers = createDataProviders(client);
  activeState = { api, stateStore, client, providers };

  // Remote course-file source backing PolyKit's OfflineVault, DownloadManager & noteMaterials.
  api.fileSources.register({
    id: 'moodle',
    label: 'Moodle',
    isAuthenticated: () => client.isAuthenticated,
    matchesUrl: (url) => /\/pluginfile\.php\//i.test(String(url || '')),
    normalizeUrl: normalizeFileUrl,
    allowedOrigin: () => client.baseUrl,
    listCourses: async () => client.getCourses(),
    listCourseFiles: async (courseId) => client.getCourseContents(courseId),
    buildDownloadRequest: (fileRef) => ({
      url: client.buildAuthedFileUrl(fileRef?.fileurl || fileRef?.url || ''),
    }),
  });

  // Scoped Vimeo / YouTube Referer header rules for embedded course lectures.
  api.net.addHeaderRule({
    urls: [
      'https://player.vimeo.com/*',
      'https://www.youtube-nocookie.com/embed/*',
      'https://www.youtube.com/embed/*',
    ],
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
      const cached = api.data.readJson('coursework_cache.json', {}) || {};
      const out = [];
      for (const a of Array.isArray(cached.assignments) ? cached.assignments : []) {
        const due = Number(a.duedate || a.dueAt || 0);
        if (!due || due <= nowSec || a.status === 'submitted') continue;
        const hoursLeft = (due - nowSec) / 3600;
        const match = thresholdsHours.find((th) => hoursLeft <= th);
        if (!match) continue;
        out.push({
          key: `assign:${a.id}:${match}`,
          title: `Due in ${hoursLeft.toFixed(1)}h`,
          body: `${a.courseCode || a.course_shortname || 'Course'}: ${a.title || a.name}`,
        });
      }
      return out;
    },
  });

  api.notifier.addSource({
    id: 'quizzes',
    check: async ({ nowSec, thresholdsHours }) => {
      if (!client.isAuthenticated) return [];
      const cached = api.data.readJson('coursework_cache.json', {}) || {};
      const out = [];
      for (const q of Array.isArray(cached.assessments) ? cached.assessments : []) {
        const close = Number(q.timeclose || q.closeAt || 0);
        if (!close || close <= nowSec) continue;
        const hoursLeft = (close - nowSec) / 3600;
        const match = thresholdsHours.find((th) => hoursLeft <= th);
        if (!match) continue;
        out.push({
          key: `quiz:${q.id}:${match}`,
          title: `Quiz closes in ${hoursLeft.toFixed(1)}h`,
          body: `${q.courseCode || q.course_shortname || 'Quiz'}: ${q.title || q.name}`,
        });
      }
      return out;
    },
  });

  // Generic Study Hub quiz-bank import source.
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

  // Clear credentials & cached state on sign-out.
  api.onSignOut(() => {
    stateStore.clear();
    client.reloadConfig();
    api.data.deleteFile('coursework_cache.json');
    api.emit('auth-changed', { authenticated: false, baseUrl: '', userInfo: null });
  });

  // Addon IPC endpoints invoked by renderer/main.js.
  api.ipc.handle('status', () => {
    const s = stateStore.get();
    return { success: true, authenticated: Boolean(s.baseUrl && s.token), baseUrl: s.baseUrl, userInfo: s.userInfo };
  });

  api.ipc.handle('saveLogin', async ({ baseUrl, token, username, password } = {}) => {
    const url = normalizeMoodleUrl(baseUrl);
    if (!url) return { success: false, message: MOODLE_URL_HINT };
    let resolvedToken = String(token || '').trim();
    if (!resolvedToken && username && password) {
      const res = await fetch(`${url}/login/token.php?username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}&service=moodle_mobile_app`);
      const json = await res.json();
      if (!json?.token) return { success: false, message: json?.error || 'Moodle login failed.' };
      resolvedToken = json.token;
    }
    if (!resolvedToken) return { success: false, message: 'Enter your Moodle username & password, or a security token.' };
    stateStore.save({ baseUrl: url, token: resolvedToken });
    client.reloadConfig();
    const userInfo = await client.getSiteInfo(true).catch(() => null);
    stateStore.save({ userInfo });
    client.reloadConfig();
    api.emit('auth-changed', { authenticated: true, baseUrl: url, userInfo });
    return { success: true, baseUrl: url, userInfo };
  });

  api.ipc.handle('logout', () => {
    stateStore.clear();
    client.reloadConfig();
    api.data.deleteFile('coursework_cache.json');
    api.emit('auth-changed', { authenticated: false, baseUrl: '', userInfo: null });
    return { success: true };
  });

  api.ipc.handle('cached', () => ({
    success: true,
    data: api.data.readJson('coursework_cache.json', {}) || {},
  }));

  api.ipc.handle('sync', async (opts = {}) => {
    if (!client.isAuthenticated) return { success: false, message: 'Not signed in to Moodle.' };
    const force = Boolean(opts?.force);
    const [courses, assignments, quizzes, grades, announcements, updates] = await Promise.all([
      client.getCourses(force).catch(() => []),
      client.getAssignments({ includeStatus: true, forceRefresh: force }).catch(() => []),
      client.getQuizzes(null, force).catch(() => []),
      client.getGrades(force).catch(() => []),
      client.getAnnouncements(15, force).catch(() => []),
      client.getRecentUpdates({ forceRefresh: force }).then((r) => r?.updates || []).catch(() => []),
    ]);
    const payload = {
      syncedAt: new Date().toISOString(),
      courses: Array.isArray(courses) ? courses : [],
      assignments: Array.isArray(assignments) ? assignments : [],
      assessments: Array.isArray(quizzes) ? quizzes : [],
      grades: Array.isArray(grades) ? grades : [],
      announcements: Array.isArray(announcements) ? announcements : [],
      updates: Array.isArray(updates) ? updates : [],
      teachers: [],
    };
    api.data.writeJson('coursework_cache.json', payload);
    api.emit('coursework-updated', payload);
    return { success: true, data: payload };
  });
}

function deactivate() {
  activeState = null;
}

module.exports = { activate, deactivate, normalizeFileUrl, _getState: () => activeState };
