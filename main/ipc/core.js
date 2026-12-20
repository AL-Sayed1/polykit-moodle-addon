'use strict';

const { readStale } = require('../services/moodle/staleCache');


function register(ctx) {
  const { ipcMain, Notification, store, moodleClient, notifier } = ctx;

  // Moodle
  ipcMain.handle('moodle:status', () => {
    moodleClient.reloadConfig();
    const cfg = store.loadConfig();
    return {
      success: true,
      authenticated: moodleClient.isAuthenticated,
      moodle_url: moodleClient.baseUrl,
      user: cfg.moodle.user_info || {},
      notifier: cfg.notifier || {},
    };
  });

  ipcMain.handle('moodle:login', async (_, { username, password, token, moodle_url } = {}) => {
    try {
      let user;
      if (token && String(token).trim()) {
        user = await moodleClient.loginWithToken(String(token).trim(), moodle_url || null);
      } else if (username && password) {
        user = await moodleClient.loginWithCredentials(String(username).trim(), password, moodle_url || null);
      } else {
        return { success: false, message: 'Enter your Moodle username & password, or a security token.' };
      }
      return { success: true, user };
    } catch (err) {
      return { success: false, message: err.message || 'Moodle login failed.' };
    }
  });

  ipcMain.handle('moodle:loginWithToken', async (_, tokenOrOpts, maybeUrl = null) => {
    try {
      const token = typeof tokenOrOpts === 'object' && tokenOrOpts !== null ? tokenOrOpts.token : tokenOrOpts;
      const baseUrl =
        typeof tokenOrOpts === 'object' && tokenOrOpts !== null ? tokenOrOpts.moodle_url : maybeUrl;
      if (!token || !String(token).trim()) {
        return { success: false, message: 'Enter a valid Moodle security token.' };
      }
      const user = await moodleClient.loginWithToken(String(token).trim(), baseUrl || null);
      return { success: true, user };
    } catch (err) {
      return { success: false, message: err.message || 'Moodle token login failed.' };
    }
  });

  ipcMain.handle('moodle:logout', () => {
    moodleClient.logout();
    return { success: true };
  });

  // Whatever is already saved, however old, with no network traffic: pages paint from this first.
  ipcMain.handle('moodle:cached', async () => {
    const readers = {
      dashboard: () => moodleClient.getDashboardSummary(false),
      quizzes: () => moodleClient.getQuizzes(null, false),
      assignments: () => moodleClient.getAssignments({ courseIds: null, includeStatus: true, forceRefresh: false }),
      courses: () => moodleClient.getCourses(false),
      grades: () => moodleClient.getGrades(false),
      notifications: () => moodleClient.getNotificationsAndMessages(false),
    };
    const data = {};
    if (moodleClient.isAuthenticated) {
      await readStale(() =>
        Promise.all(
          Object.entries(readers).map(async ([name, read]) => {
            try {
              data[name] = await read();
            } catch {
              // not saved yet
            }
          })
        )
      );
    }
    return { success: true, data };
  });

  ipcMain.handle('moodle:dashboard', async (_, force = false) => {
    try {
      const data = await moodleClient.getDashboardSummary(Boolean(force));
      return { success: true, data };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:courses', async (_, force = false) => {
    try {
      return { success: true, courses: await moodleClient.getCourses(Boolean(force)) };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:grades', async (_, force = false) => {
    try {
      return { success: true, grades: await moodleClient.getGrades(Boolean(force)) };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:announcements', async (_, force = false) => {
    try {
      return { success: true, announcements: await moodleClient.getAnnouncements(4, Boolean(force)) };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:quizzes', async (_, optsOrForce = false, maybeForce = false) => {
    try {
      let courseIds = null;
      let force = false;
      if (typeof optsOrForce === 'boolean') {
        force = optsOrForce;
      } else if (optsOrForce && typeof optsOrForce === 'object') {
        if (Array.isArray(optsOrForce.courseIds)) courseIds = optsOrForce.courseIds;
        else if (optsOrForce.courseId) courseIds = [optsOrForce.courseId];
        force = Boolean(optsOrForce.force ?? maybeForce);
      }
      const quizzes = await moodleClient.getQuizzes(courseIds, force);
      return { success: true, quizzes };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:notifications', async (_, force = false) => {
    try {
      const data = await moodleClient.getNotificationsAndMessages(Boolean(force));
      return { success: true, data };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:calendarExportUrl', async (_, force = false) => {
    try {
      const res = await moodleClient.getCalendarExportUrl(Boolean(force));
      return { success: true, ...res };
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:recentUpdates', async (_, opts = {}) => {
    try {
      const payload = await moodleClient.getRecentUpdates({
        sinceTs: opts?.sinceTs ?? null,
        forceRefresh: Boolean(opts?.forceRefresh),
      });
      return { success: true, ...payload };
    } catch (err) {
      return { success: false, message: err.message, updates: [] };
    }
  });

  ipcMain.handle('moodle:badges', async (_, force = false) => {
    try {
      const badges = await moodleClient.getUserBadges(Boolean(force));
      return { success: true, badges };
    } catch (err) {
      return { success: false, message: err.message, badges: [] };
    }
  });
}

module.exports = { register };
