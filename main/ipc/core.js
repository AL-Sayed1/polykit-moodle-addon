'use strict';

const { read } = require('./reply');

function register(ctx) {
  const { ipcMain, moodleClient } = ctx;

  ipcMain.handle('moodle:dashboard', (_, force = false) =>
    read(async () => ({ dashboard: await moodleClient.getDashboardSummary(Boolean(force)) })));

  ipcMain.handle('moodle:courses', (_, force = false) =>
    read(async () => ({ courses: await moodleClient.getCourses(Boolean(force)) })));

  ipcMain.handle('moodle:grades', (_, force = false) =>
    read(async () => ({ grades: await moodleClient.getGrades(Boolean(force)) })));

  ipcMain.handle('moodle:announcements', (_, force = false) =>
    read(async () => ({ announcements: await moodleClient.getAnnouncements(15, Boolean(force)) })));

  ipcMain.handle('moodle:quizzes', (_, optsOrForce = false, maybeForce = false) => {
    let courseIds = null;
    let force = optsOrForce === true;
    if (optsOrForce && typeof optsOrForce === 'object') {
      if (Array.isArray(optsOrForce.courseIds)) courseIds = optsOrForce.courseIds;
      else if (optsOrForce.courseId) courseIds = [optsOrForce.courseId];
      force = Boolean(optsOrForce.force ?? maybeForce);
    }
    return read(async () => ({ quizzes: await moodleClient.getQuizzes(courseIds, force) }));
  });

  ipcMain.handle('moodle:notifications', (_, force = false) =>
    read(async () => ({ data: await moodleClient.getNotificationsAndMessages(Boolean(force)) })));

  ipcMain.handle('moodle:calendarExportUrl', (_, force = false) =>
    read(() => moodleClient.getCalendarExportUrl(Boolean(force))));

  ipcMain.handle('moodle:recentUpdates', (_, opts = {}) =>
    read(() => moodleClient.getRecentUpdates({ sinceTs: opts?.sinceTs ?? null, forceRefresh: Boolean(opts?.forceRefresh) }), { updates: [] }));

  ipcMain.handle('moodle:badges', (_, force = false) =>
    read(async () => ({ badges: await moodleClient.getUserBadges(Boolean(force)) }), { badges: [] }));
}

module.exports = { register };
