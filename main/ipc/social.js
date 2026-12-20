'use strict';

const os = require('os');

function register(ctx) {
  const { ipcMain, Notification, moodleClient } = ctx;

  ipcMain.handle('moodle:courseForums', async (_, courseId, force = false) => {
    try {
      const forums = await moodleClient.getCourseForums(courseId, Boolean(force));
      return { success: true, forums };
    } catch (err) {
      return { success: false, message: err.message, forums: [] };
    }
  });

  ipcMain.handle('moodle:forumDiscussions', async (_, { forumId, page = 0, perpage = 25, force = false } = {}) => {
    try {
      const data = await moodleClient.getForumDiscussions(forumId, page, perpage, Boolean(force));
      return { success: true, ...data };
    } catch (err) {
      return { success: false, message: err.message, discussions: [] };
    }
  });

  ipcMain.handle('moodle:forumDiscussionPosts', async (_, discussionId, force = false) => {
    try {
      const data = await moodleClient.getForumDiscussionPosts(discussionId, Boolean(force));
      return { success: true, ...data };
    } catch (err) {
      return { success: false, message: err.message, posts: [] };
    }
  });

  ipcMain.handle('moodle:replyForumPost', async (_, { postId, subject, message } = {}) => {
    try {
      return await moodleClient.replyToForumPost(postId, subject, message);
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:createForumDiscussion', async (_, { forumId, subject, message } = {}) => {
    try {
      return await moodleClient.createForumDiscussion(forumId, subject, message);
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:courseParticipants', async (_, courseId, force = false) => {
    try {
      const participants = await moodleClient.getCourseParticipants(courseId, Boolean(force));
      return { success: true, participants };
    } catch (err) {
      return { success: false, message: err.message, participants: [] };
    }
  });

  ipcMain.handle('moodle:quizAttempts', async (_, quizId, force = false) => {
    try {
      const data = await moodleClient.getQuizAttempts(quizId, Boolean(force));
      return { success: true, ...data };
    } catch (err) {
      return { success: false, message: err.message, attempts: [], best_grade: null };
    }
  });

  ipcMain.handle('moodle:conversationMessages', async (_, conversationId, force = false) => {
    try {
      const data = await moodleClient.getConversationMessages(conversationId, 50, Boolean(force));
      return { success: true, ...data };
    } catch (err) {
      return { success: false, message: err.message, messages: [] };
    }
  });

  ipcMain.handle('moodle:sendConversationMessage', async (_, { conversationId, text } = {}) => {
    try {
      return await moodleClient.sendConversationMessage(conversationId, text);
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:sendInstantMessage', async (_, { userId, text } = {}) => {
    try {
      return await moodleClient.sendInstantMessage(userId, text);
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:markConversationRead', async (_, conversationId) => {
    try {
      return await moodleClient.markConversationRead(conversationId);
    } catch (err) {
      return { success: false, message: err.message };
    }
  });

  ipcMain.handle('moodle:markAllNotificationsRead', async () => {
    try {
      return await moodleClient.markAllNotificationsRead();
    } catch (err) {
      return { success: false, message: err.message };
    }
  });
}

module.exports = { register };
