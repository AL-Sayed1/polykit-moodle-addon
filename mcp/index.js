'use strict';

// MCP module for the official Moodle LMS addon.
// Registers read-only Moodle tools sharing PolyKit's DownloadManager & OfflineVault.
function register(opts) {
  const { server, z, data, registerTool, annotations } = opts;
  const readCache = () => data.readJson('coursework_cache.json', {}) || {};
  const ro = annotations?.READ_ONLY_ANNOTATIONS || { readOnlyHint: true, destructiveHint: false, idempotentHint: true };

  registerTool(server, {
    name: 'polykit_moodle_courses',
    description: 'Read Moodle courses, dashboard summary, announcements, and notifications from the synced Moodle cache.',
    shape: {
      course_id: z.number().int().positive().optional().describe('Optional numeric Moodle course id.'),
    },
    actions: {
      list: { optional: ['course_id'], note: 'List enrolled Moodle courses.' },
      announcements: { optional: ['course_id'], note: 'List recent Moodle announcements.' },
      dashboard: { optional: [], note: 'Return synced Moodle dashboard overview.' },
      notifications: { optional: [], note: 'List recent Moodle notifications.' },
    },
    annotations: ro,
    run: ({ action }) => {
      const cache = readCache();
      if (action === 'announcements') return { announcements: cache.announcements || [] };
      if (action === 'notifications') return { notifications: cache.notifications || [] };
      if (action === 'dashboard') return { syncedAt: cache.syncedAt || null, courseCount: (cache.courses || []).length };
      return { courses: cache.courses || [] };
    },
  });

  registerTool(server, {
    name: 'polykit_moodle_assignments',
    description: 'Read-only access to Moodle assignments and due dates.',
    shape: {
      assignment_id: z.number().int().positive().optional().describe('Numeric assignment id.'),
    },
    actions: {
      list: { optional: [], note: 'List synced Moodle assignments.' },
      get: { required: ['assignment_id'], note: 'Get one synced Moodle assignment by id.' },
    },
    annotations: ro,
    run: ({ action, assignment_id }) => {
      const list = readCache().assignments || [];
      if (action === 'get') {
        const hit = list.find((a) => Number(a.id) === Number(assignment_id));
        return hit || { error: `Assignment ${assignment_id} not found` };
      }
      return { assignments: list };
    },
  });

  registerTool(server, {
    name: 'polykit_moodle_assessments',
    description: 'Read-only access to Moodle quizzes and grades.',
    shape: {},
    actions: {
      quizzes: { optional: [], note: 'List synced Moodle quizzes.' },
      grades: { optional: [], note: 'List synced Moodle course grades.' },
    },
    annotations: ro,
    run: ({ action }) => {
      const cache = readCache();
      return action === 'grades' ? { grades: cache.grades || [] } : { quizzes: cache.assessments || [] };
    },
  });

  registerTool(server, {
    name: 'polykit_moodle_materials',
    description: 'Read-only access to synced Moodle course materials and file names.',
    shape: {
      query: z.string().optional().describe('Optional search text matching module, course, or filename.'),
      course_id: z.number().int().positive().optional().describe('Optional numeric Moodle course id.'),
    },
    actions: {
      list: { optional: ['course_id'], note: 'List known Moodle materials.' },
      search: { required: ['query'], optional: ['course_id'], note: 'Search synced Moodle materials by name or filename.' },
    },
    annotations: ro,
    run: ({ action, query, course_id }) => {
      let list = Array.isArray(readCache().materials) ? readCache().materials : [];
      if (course_id) list = list.filter((m) => Number(m.courseId) === Number(course_id));
      if (action === 'search') {
        const q = String(query || '').toLowerCase();
        list = list.filter((m) => {
          const hay = [
            m.name,
            m.courseCode,
            m.section,
            ...(Array.isArray(m.files) ? m.files.map((f) => f.filename) : []),
          ].filter(Boolean).join(' ').toLowerCase();
          return hay.includes(q);
        });
      }
      return { materials: list };
    },
  });
}

module.exports = { register };
