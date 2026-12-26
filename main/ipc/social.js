'use strict';

const { read, act } = require('./reply');

function register(ctx) {
  const { ipcMain, moodleClient } = ctx;

  ipcMain.handle('moodle:courseForums', (_, courseId, force = false) =>
    read(async () => ({ forums: await moodleClient.getCourseForums(courseId, Boolean(force)) }), { forums: [] }));

  ipcMain.handle('moodle:forumDiscussions', (_, { forumId, page = 0, perpage = 25, force = false } = {}) =>
    read(() => moodleClient.getForumDiscussions(forumId, page, perpage, Boolean(force)), { discussions: [] }));

  ipcMain.handle('moodle:forumDiscussionPosts', (_, discussionId, force = false) =>
    read(() => moodleClient.getForumDiscussionPosts(discussionId, Boolean(force)), { posts: [] }));

  ipcMain.handle('moodle:replyForumPost', (_, { postId, subject, message } = {}) =>
    act(() => moodleClient.replyToForumPost(postId, subject, message)));

  ipcMain.handle('moodle:createForumDiscussion', (_, { forumId, subject, message } = {}) =>
    act(() => moodleClient.createForumDiscussion(forumId, subject, message)));

  ipcMain.handle('moodle:courseParticipants', (_, courseId, force = false) =>
    read(async () => ({ participants: await moodleClient.getCourseParticipants(courseId, Boolean(force)) }), { participants: [] }));

  ipcMain.handle('moodle:quizAttempts', (_, quizId, force = false) =>
    read(() => moodleClient.getQuizAttempts(quizId, Boolean(force)), { attempts: [], best_grade: null }));

  ipcMain.handle('moodle:conversationMessages', (_, conversationId, force = false) =>
    read(() => moodleClient.getConversationMessages(conversationId, 50, Boolean(force)), { messages: [] }));

  ipcMain.handle('moodle:sendConversationMessage', (_, { conversationId, text } = {}) =>
    act(() => moodleClient.sendConversationMessage(conversationId, text)));

  ipcMain.handle('moodle:sendInstantMessage', (_, { userId, text } = {}) =>
    act(() => moodleClient.sendInstantMessage(userId, text)));

  ipcMain.handle('moodle:markConversationRead', (_, conversationId) =>
    act(() => moodleClient.markConversationRead(conversationId)));

  ipcMain.handle('moodle:markAllNotificationsRead', () =>
    act(() => moodleClient.markAllNotificationsRead()));
}

module.exports = { register };
