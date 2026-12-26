'use strict';

const { parseChecklistHtml, parseOublogHtml } = require('../services/moodleWebActivities');
const { USER_AGENT } = require('../services/moodleClient');
const { read, act } = require('./reply');

const MOODLE_WEB_PARTITION = 'persist:moodle-web';

function register(ctx) {
  const { BrowserWindow, ipcMain, shell, session, moodleClient, getMainWindow, emit } = ctx;

  // =========================================================================
  // Additional Moodle Activities & Authenticated Web Sheet
  // =========================================================================
  let partitionHardened = false;

  function positiveInt(val) {
    const n = Number(val);
    return Number.isInteger(n) && n > 0 ? n : null;
  }

  function hardenMoodlePartition() {
    if (partitionHardened || !session || typeof session.fromPartition !== 'function') return;
    partitionHardened = true;
    try {
      const ses = session.fromPartition(MOODLE_WEB_PARTITION);
      ses?.setPermissionRequestHandler?.((_wc, permission, callback) => {
        callback(permission === 'fullscreen' || permission === 'clipboard-sanitized-write');
      });
    } catch {
      // ignore on mocked sessions
    }
  }

  function isSameOriginAsMoodle(rawUrl) {
    try {
      const base = new URL(moodleClient.baseUrl);
      const target = new URL(String(rawUrl || ''), base);
      return target.origin === base.origin;
    } catch {
      return false;
    }
  }

  async function fetchMoodleWebPage(targetUrl, { method = 'GET', body = null } = {}) {
    if (!isSameOriginAsMoodle(targetUrl)) {
      throw new Error('Blocked non-Moodle URL for Moodle web session request.');
    }
    let cookieHeader = '';
    if (session && typeof session.fromPartition === 'function') {
      try {
        const ses = session.fromPartition(MOODLE_WEB_PARTITION);
        if (ses && ses.cookies && typeof ses.cookies.get === 'function') {
          const cookies = await ses.cookies.get({ url: targetUrl });
          cookieHeader = (cookies || []).map((c) => `${c.name}=${c.value}`).join('; ');
        }
      } catch {
        cookieHeader = '';
      }
    }
    const headers = {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    };
    if (cookieHeader) headers.Cookie = cookieHeader;
    if (body !== null && body !== undefined) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    const res = await moodleClient._fetch(targetUrl, {
      method,
      headers,
      body: body !== null && body !== undefined ? String(body) : undefined,
      redirect: 'follow',
    });
    const html = await res.text();
    return { status: res.status, finalUrl: res.url || targetUrl, html };
  }

  function openMoodleActivityWindow({ url, title = 'Moodle Activity', courseId = 0, cmid = 0, modname = '' } = {}) {
    const rawUrl = String(url || '').trim();
    if (!/^https?:\/\//i.test(rawUrl) || !isSameOriginAsMoodle(rawUrl)) {
      return { success: false, message: 'Invalid Moodle activity URL.' };
    }
    hardenMoodlePartition();
    const actWin = new BrowserWindow({
      width: 1080,
      height: 760,
      parent: getMainWindow() && !getMainWindow().isDestroyed?.() ? getMainWindow() : undefined,
      title: String(title || 'Moodle Activity').slice(0, 120),
      autoHideMenuBar: true,
      backgroundColor: '#141210',
      webPreferences: {
        partition: MOODLE_WEB_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
      },
    });
    actWin.webContents?.setWebRTCIPHandlingPolicy?.('disable_non_proxied_udp');
    actWin.webContents?.on?.('will-attach-webview', (e) => e.preventDefault());
    if (actWin.webContents && typeof actWin.webContents.setWindowOpenHandler === 'function') {
      actWin.webContents.setWindowOpenHandler(({ url: nextUrl }) => {
        if (isSameOriginAsMoodle(nextUrl)) {
          return { action: 'allow' };
        }
        if (/^https?:\/\//i.test(nextUrl || '')) {
          shell.openExternal(nextUrl).catch(() => {});
        }
        return { action: 'deny' };
      });
    }
    let notified = false;
    const notifyUpdated = () => {
      if (notified) return;
      notified = true;
      emit('web-session-updated', { courseId: Number(courseId || 0), cmid: Number(cmid || 0), modname: String(modname || '') });
    };
    actWin.webContents?.on?.('did-navigate', (_e, navUrl) => {
      if (isSameOriginAsMoodle(navUrl) && !/\/login\/|\/auth\/|samlsso/i.test(String(navUrl || ''))) {
        notified = false;
      }
    });
    actWin.on?.('closed', () => {
      notifyUpdated();
    });
    if (typeof actWin.loadURL === 'function') {
      actWin.loadURL(rawUrl).catch(() => {});
    }
    return { success: true };
  }

  ipcMain.handle('moodle:choiceDetail', (_, { choiceId, courseId = null, force = false } = {}) =>
    read(() => moodleClient.getChoiceDetail(choiceId, { courseId, forceRefresh: Boolean(force) }).then((choice) => ({ choice }))));

  ipcMain.handle('moodle:submitChoice', (_, { choiceId, responses = [] } = {}) =>
    act(() => moodleClient.submitChoiceResponse(choiceId, responses)));

  ipcMain.handle('moodle:deleteChoice', (_, { choiceId, responses = [] } = {}) =>
    act(() => moodleClient.deleteChoiceResponses(choiceId, responses)));

  ipcMain.handle('moodle:feedbackDetail', (_, { feedbackId, courseId = null, force = false } = {}) =>
    read(() => moodleClient.getFeedbackDetail(feedbackId, { courseId, forceRefresh: Boolean(force) }).then((feedback) => ({ feedback }))));

  ipcMain.handle('moodle:submitFeedback', (_, { feedbackId, responses = {} } = {}) =>
    act(() => moodleClient.submitFeedbackResponses(feedbackId, responses)));

  ipcMain.handle('moodle:questionnaireDetail', async (_, { cmid, courseId, includeQuestions = true, force = false } = {}) => {
    try {
      const detail = await moodleClient.getQuestionnaireDetail(cmid, courseId, {
        includeQuestions: Boolean(includeQuestions),
        forceRefresh: Boolean(force),
      });
      return { success: true, questionnaire: detail };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:submitQuestionnaire', (_, { questionnaireId, responses = [] } = {}) =>
    act(() => moodleClient.submitQuestionnaireResponse(questionnaireId, responses)));

  ipcMain.handle('moodle:checklistDetail', async (_, { cmid } = {}) => {
    try {
      const id = positiveInt(cmid);
      if (!id) return { success: false, message: 'Invalid checklist id.' };
      const viewUrl = `${moodleClient.baseUrl}/mod/checklist/view.php?id=${id}`;
      const { html } = await fetchMoodleWebPage(viewUrl);
      const parsed = parseChecklistHtml(html, moodleClient.baseUrl);
      return { success: true, checklist: { ...parsed, webUrl: viewUrl } };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:toggleChecklistItem', async (_, { cmid, checklistId = 0, sesskey = '', checkedItemIds = [] } = {}) => {
    try {
      const id = positiveInt(cmid);
      if (!id) return { success: false, message: 'Invalid checklist id.' };
      const viewUrl = `${moodleClient.baseUrl}/mod/checklist/view.php?id=${id}`;
      let sk = String(sesskey || '').trim();
      let cid = Number(checklistId || 0);
      if (!sk) {
        const cur = await fetchMoodleWebPage(viewUrl);
        const parsedCur = parseChecklistHtml(cur.html, moodleClient.baseUrl);
        if (parsedCur.requiresLogin) {
          return { success: true, checklist: { ...parsedCur, webUrl: viewUrl } };
        }
        sk = parsedCur.sesskey;
        cid = cid || parsedCur.checklistId;
      }
      const postUrl = `${moodleClient.baseUrl}/mod/checklist/view.php`;
      const form = new URLSearchParams({
        id: String(id),
        sesskey: sk,
        studentaction: '1',
      });
      if (cid) form.append('checklist', String(cid));
      for (const itemId of Array.isArray(checkedItemIds) ? checkedItemIds : []) {
        const cleanItem = positiveInt(itemId);
        if (cleanItem) form.append('items[]', String(cleanItem));
      }
      await fetchMoodleWebPage(postUrl, { method: 'POST', body: form.toString() });
      const refreshed = await fetchMoodleWebPage(viewUrl);
      const parsed = parseChecklistHtml(refreshed.html, moodleClient.baseUrl);
      return { success: true, checklist: { ...parsed, webUrl: viewUrl } };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:oublogDetail', async (_, { cmid } = {}) => {
    try {
      const id = positiveInt(cmid);
      if (!id) return { success: false, message: 'Invalid OU Blog id.' };
      const viewUrl = `${moodleClient.baseUrl}/mod/oublog/view.php?id=${id}`;
      const { html } = await fetchMoodleWebPage(viewUrl);
      const parsed = parseOublogHtml(html, moodleClient.baseUrl);
      return { success: true, oublog: { ...parsed, webUrl: viewUrl } };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:h5pDetail', async (_, { h5pId = 0, cmid = 0, courseId = 0, modname = 'hvp', force = false } = {}) => {
    try {
      const webUrl = `${moodleClient.baseUrl}/mod/${modname === 'h5pactivity' ? 'h5pactivity' : 'hvp'}/view.php?id=${Number(cmid)}`;
      if (modname === 'h5pactivity' && h5pId) {
        const detail = await moodleClient.getH5pActivityDetail(h5pId, { courseId, forceRefresh: Boolean(force) });
        return { success: true, h5p: { ...detail, modname, cmid: Number(cmid), webUrl } };
      }
      return {
        success: true,
        h5p: {
          id: Number(h5pId || 0),
          cmid: Number(cmid),
          courseId: Number(courseId || 0),
          modname: String(modname || 'hvp'),
          attempts: [],
          webUrl,
        },
      };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:bbbRooms', (_, force = false) =>
    read(() => moodleClient.getBigBlueButtons(null, Boolean(force)).then((rooms) => ({ rooms })), { rooms: [] }));

  ipcMain.handle('moodle:bbbMeetingInfo', async (_, { bigbluebuttonbnId, force = false } = {}) => {
    try {
      const info = await moodleClient.getBigBlueButtonMeetingInfo(bigbluebuttonbnId, {
        updateCache: Boolean(force),
        forceRefresh: Boolean(force),
      });
      return { success: true, info };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:bbbJoinUrl', (_, { cmid = 0, bigbluebuttonbnId = null } = {}) =>
    act(() => moodleClient.getBigBlueButtonJoinUrl(cmid, bigbluebuttonbnId)));

  ipcMain.handle('moodle:bbbRecordings', (_, { bigbluebuttonbnId, force = false } = {}) =>
    read(() => moodleClient.getBigBlueButtonRecordings(bigbluebuttonbnId, Boolean(force)).then((recordings) => ({ recordings })), { recordings: [] }));

  ipcMain.handle('moodle:markUrlViewed', (_, urlId) =>
    act(() => moodleClient.markUrlViewed(urlId)));

  ipcMain.handle('moodle:openActivityWindow', async (_, payload = {}) => {
    try {
      return openMoodleActivityWindow(payload);
    } catch (err) {
      return { success: false, message: err.message };
    }
  });
}

module.exports = { register, MOODLE_WEB_PARTITION };
