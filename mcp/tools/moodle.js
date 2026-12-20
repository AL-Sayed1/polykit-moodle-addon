'use strict';

// Moodle courses, assignments and assessments. PolyKit's MCP surface never writes to Moodle: submitting
// work is only possible in the desktop app.
const path = require('path');
const { sanitizeSegment, READ_ONLY_ANNOTATIONS, describeActions } = require('../lib/helpers');
const { resolveCustomDestDir, ensureWritableDir, resolveCourseTarget } = require('../lib/common');
const { attachmentFiles } = require('../lib/materialIds');

const TOOL_NAMES = Object.freeze(['polykit_moodle_courses', 'polykit_moodle_assignments', 'polykit_moodle_assessments']);

const COURSE_ACTIONS = {
  list: { optional: ['include_past'], note: 'returns `[{ id, shortname, fullname, is_active, url }]`' },
  dashboard: { note: 'returns `{ upcoming_deadlines, recent_announcements, summary }`' },
  announcements: { optional: ['limit'], note: 'returns announcement posts, newest first' },
  notifications: { optional: ['force_refresh'], note: 'returns `{ unread_notifications, unread_messages, notifications, conversations }`' },
};

const ASSIGNMENT_ACTIONS = {
  list: {
    optional: ['course_id', 'course_code', 'only_unsubmitted'],
    note: 'returns `[{ id, course_id, course_shortname, name, duedate_formatted, hours_left, is_overdue, status, grading_status, attachments: [{ material_id, filename }], url }]`',
  },
  get: {
    required: ['assignment_id'],
    optional: ['download_attachments', 'dest_dir'],
    note: 'returns the instructions, submission status, feedback and the downloaded starter files',
  },
};

const ASSESSMENT_ACTIONS = {
  quizzes: { optional: ['course_id', 'course_code', 'only_upcoming'], note: 'returns quiz open/close dates, limits, attempts and URLs' },
  grades: { note: 'returns Moodle grade items, weights and feedback per course' },
};

const isUnsubmitted = (a) => !a.nosubmissions && (a.submission_status?.status || 'new') !== 'submitted';

function register(server, ctx) {
  const { client, downloadManager, checkAuth, resolveDownloadsDir, downloadAnnotations, z, registerTool } = ctx;
  const courseFilter = {
    course_id: z.number().int().positive().optional().describe('Numeric Moodle course id from `polykit_moodle_courses` action "list".'),
    course_code: z.string().max(80).optional().describe('Course code or name fragment such as "IT6012"; alternative to `course_id`.'),
  };

  const signedIn = (fn) => async (args) => {
    const authErr = checkAuth();
    return authErr ? JSON.parse(authErr.content[0].text) : fn(args);
  };

  /** `null` means every course. Returns `{ error }` for a code that matches nothing. */
  async function courseIds({ course_id, course_code }) {
    if (course_id) return { ids: [course_id] };
    if (!String(course_code || '').trim()) return { ids: null };
    const resolved = await resolveCourseTarget(client, { course_code });
    return resolved.error ? resolved : { ids: [resolved.course_id] };
  }

  registerTool(server, {
    name: 'polykit_moodle_courses',
    description: `Moodle overview: courses, dashboard, announcements and notifications (read-only). Use "list" first when you need a numeric course id; use "dashboard" for urgent deadlines. Inputs (snake_case): \`action\` (required), \`include_past\` (boolean, list only, default false), \`limit\` (1-100, announcements only, default 10), \`force_refresh\` (boolean, notifications only). Actions: ${describeActions(COURSE_ACTIONS)}.`,
    actions: COURSE_ACTIONS,
    shape: {
      include_past: z.boolean().optional().describe('Include finished past-semester courses (list).'),
      limit: z.number().int().min(1).max(100).optional().describe('Maximum announcement posts (announcements, default 10).'),
      force_refresh: z.boolean().optional().describe('Skip the notification cache (notifications).'),
    },
    annotations: READ_ONLY_ANNOTATIONS,
    run: signedIn(async ({ action, include_past, limit, force_refresh }) => {
      if (action === 'dashboard') return client.getDashboardSummary();
      if (action === 'announcements') return (await client.getAnnouncements()).slice(0, limit || 10);
      if (action === 'notifications') return client.getNotificationsAndMessages(Boolean(force_refresh));
      const courses = await client.getCourses();
      return include_past ? courses : courses.filter((c) => c.is_active);
    }),
  });

  async function listAssignments(args) {
    const target = await courseIds(args);
    if (target.error) return target;
    const list = await client.getAssignments({ courseIds: target.ids, includeStatus: true });
    return (args.only_unsubmitted ? list.filter(isUnsubmitted) : list).map((a) => ({
      id: a.id,
      course_id: a.course_id,
      course_shortname: a.course_shortname,
      name: a.name,
      duedate_formatted: a.duedate_formatted,
      hours_left: a.hours_left,
      is_overdue: a.is_overdue,
      status: a.submission_status?.status || 'new',
      grading_status: a.submission_status?.grading_status || 'notgraded',
      attachments: attachmentFiles(client, a).map((f) => ({ material_id: f.material_id, filename: f.filename })),
      url: a.url,
    }));
  }

  async function getAssignment({ assignment_id, download_attachments, dest_dir }) {
    const all = await client.getAssignments({ includeStatus: false });
    const target = all.find((a) => Number(a.id) === Number(assignment_id));
    if (!target) return { error: `Assignment ID ${assignment_id} not found.` };
    const status = await client.getSubmissionStatus(assignment_id, true);
    const destRoot = resolveCustomDestDir({ dest_dir }, path.join(resolveDownloadsDir(), `assign_${assignment_id}`));
    const files = attachmentFiles(client, target);
    const downloaded = [];
    if (download_attachments !== false && files.length) {
      const dirErr = ensureWritableDir(destRoot);
      if (dirErr) return dirErr;
      for (const file of files) {
        const safeName = sanitizeSegment(file.filename, 'attachment');
        const saved = await downloadManager.materializeToDest(
          client,
          { ...file, filename: safeName, destPath: path.join(destRoot, safeName) },
          { skipExisting: false, stallTimeoutMs: 45000 }
        );
        downloaded.push({ material_id: file.material_id, filename: safeName, local_path: saved.localPath, source: saved.source });
      }
    }
    return {
      id: target.id,
      course_shortname: target.course_shortname,
      course_name: target.course_name,
      name: target.name,
      duedate_formatted: target.duedate_formatted,
      hours_left: target.hours_left,
      url: target.url,
      instructions: target.intro_text,
      submission_status: status,
      attachments: files.map((f) => ({ material_id: f.material_id, filename: f.filename })),
      dest_root: destRoot,
      downloaded_attachments: downloaded,
      workflow_hint:
        'Read attachments with polykit_moodle_materials action "read". Help the user with the work; PolyKit tools cannot submit or save anything on Moodle, so the user submits in PolyKit or Moodle themselves.',
    };
  }

  registerTool(server, {
    name: 'polykit_moodle_assignments',
    description: `List Moodle assignments with due dates and live submission status, or get one assignment's instructions and starter files. Read-only on Moodle: nothing can be submitted or saved there ("get" only writes the downloaded files to this computer). Inputs (snake_case): \`action\` (required), \`course_id\` / \`course_code\` (list filters), \`only_unsubmitted\` (boolean, list), \`assignment_id\` (number, required for get), \`download_attachments\` (boolean, get, default true), \`dest_dir\` (string, get: folder for the files, supports ~; default PolyKit downloads). Actions: ${describeActions(ASSIGNMENT_ACTIONS)}.`,
    actions: ASSIGNMENT_ACTIONS,
    shape: {
      ...courseFilter,
      only_unsubmitted: z.boolean().optional().describe('Hide submitted work (list).'),
      assignment_id: z.number().int().positive().optional().describe('Assignment id from action "list" (get).'),
      download_attachments: z.boolean().optional().describe('Save the brief and starter files to disk (get, default true).'),
      dest_dir: z.string().max(500).optional().describe('Folder for downloaded files (get).'),
    },
    annotations: downloadAnnotations,
    run: signedIn((args) => (args.action === 'get' ? getAssignment(args) : listAssignments(args))),
  });

  registerTool(server, {
    name: 'polykit_moodle_assessments',
    description: `Moodle quizzes and grades (read-only; quizzes cannot be started or submitted). Inputs (snake_case): \`action\` (required), \`course_id\` / \`course_code\` (quizzes filters), \`only_upcoming\` (boolean, quizzes: hide closed ones). Actions: ${describeActions(ASSESSMENT_ACTIONS)}.`,
    actions: ASSESSMENT_ACTIONS,
    shape: {
      ...courseFilter,
      only_upcoming: z.boolean().optional().describe('Exclude quizzes that have closed (quizzes).'),
    },
    annotations: READ_ONLY_ANNOTATIONS,
    run: signedIn(async (args) => {
      if (args.action === 'grades') return client.getGrades();
      const target = await courseIds(args);
      if (target.error) return target;
      const quizzes = await client.getQuizzes(target.ids);
      return args.only_upcoming ? quizzes.filter((q) => !q.is_overdue) : quizzes;
    }),
  });
}

module.exports = { register, TOOL_NAMES };
