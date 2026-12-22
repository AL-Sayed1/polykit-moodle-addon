'use strict';

// MCP module for the official Moodle LMS addon.
// Registers read-only Moodle tools sharing PolyKit's DownloadManager & OfflineVault.
// What the sync saved, made small enough for an assistant: HTML removed, long text cut, and access keys taken
// out of addresses (a course file's URL can carry one).
function compact(value, max, depth = 0) {
  if (typeof value === 'string') {
    const text = /^https?:\/\//i.test(value)
      ? value.replace(/([?&])(verifier|token|access_token|sf_verifier)=[^&#]*/gi, '$1').replace(/[?&]+(?=#|$)/, '')
      : value.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    return text.length > max ? `${text.slice(0, max)}…` : text;
  }
  if (!value || typeof value !== 'object') return value;
  if (depth > 3) return undefined;
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => compact(v, max, depth + 1));
  return Object.fromEntries(Object.entries(value)
    .map(([k, v]) => [k, compact(v, max, depth + 1)])
    .filter(([, v]) => v !== undefined && v !== null && v !== ''));
}

/** One page of a list, with how many there are and where the next page starts. */
function page(key, list, { offset = 0, limit = 30 } = {}) {
  const next = offset + limit;
  return { total: list.length, nextOffset: next < list.length ? next : null, [key]: list.slice(offset, next).map((x) => compact(x, 300)) };
}

function register(opts) {
  const { server, z, data, registerTool, annotations } = opts;
  const readCache = () => data.readJson('coursework_cache.json', {}) || {};
  const ro = annotations?.READ_ONLY_ANNOTATIONS || { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
  const list = (key) => (Array.isArray(readCache()[key]) ? readCache()[key] : []);
  const inCourse = (items, courseId) => (courseId ? items.filter((x) => Number(x.course_id ?? x.courseId ?? x.courseid ?? x.course) === Number(courseId)) : items);
  const paging = { optional: ['offset', 'limit'] };
  const paged = {
    offset: z.number().int().min(0).optional().describe('First item to return (list actions).'),
    limit: z.number().int().min(1).max(100).optional().describe('Items to return (list actions, default 30).'),
  };

  registerTool(server, {
    name: 'polykit_moodle_courses',
    description: 'Moodle courses, course announcements and recent course updates, as of the last sync in PolyKit (read-only). Actions: `list` (optional: course_id) → `{ courses }`; `announcements` → `{ announcements }`; `updates` → `{ updates }` (what changed lately). List actions take `offset` and `limit` (default 30, at most 100) and add `{ total, nextOffset }`; long text is cut.',
    shape: {
      course_id: z.number().int().positive().optional().describe('Numeric Moodle course id (list).'),
      ...paged,
    },
    actions: {
      list: { optional: ['course_id', ...paging.optional], note: 'Enrolled Moodle courses.' },
      announcements: { ...paging, note: 'Recent course announcements.' },
      updates: { ...paging, note: 'Recent course updates.' },
    },
    annotations: ro,
    run: ({ action, course_id, offset, limit }) => {
      if (action === 'list') return page('courses', course_id ? list('courses').filter((c) => Number(c.id) === Number(course_id)) : list('courses'), { offset, limit });
      return page(action, list(action), { offset, limit });
    },
  });

  registerTool(server, {
    name: 'polykit_moodle_assignments',
    description: 'Moodle assignments as of the last sync (read-only; nothing can be submitted). Actions: `list` (optional: course_id) → `{ assignments }`, each with its name, due date and `status` (pending, draft, submitted, graded, overdue); `get` (required: assignment_id) → the one assignment with its instructions as plain text. List actions take `offset` and `limit` (default 30, at most 100) and add `{ total, nextOffset }`; long text is cut.',
    shape: {
      assignment_id: z.number().int().positive().optional().describe('Numeric assignment id (get).'),
      course_id: z.number().int().positive().optional().describe('Numeric Moodle course id (list).'),
      ...paged,
    },
    actions: {
      list: { optional: ['course_id', ...paging.optional], note: 'Assignments.' },
      get: { required: ['assignment_id'], note: 'One assignment in full.' },
    },
    annotations: ro,
    run: ({ action, assignment_id, course_id, offset, limit }) => {
      if (action === 'get') {
        const hit = list('assignments').find((a) => Number(a.id) === Number(assignment_id));
        return hit ? compact(hit, 4000) : { error: `Assignment ${assignment_id} not found` };
      }
      return page('assignments', inCourse(list('assignments'), course_id), { offset, limit });
    },
  });

  registerTool(server, {
    name: 'polykit_moodle_assessments',
    description: 'Moodle quizzes and course grades as of the last sync (read-only). Actions: `quizzes` (optional: course_id) → `{ quizzes }` with open and close times; `grades` → `{ grades }`, one per course. List actions take `offset` and `limit` (default 30, at most 100) and add `{ total, nextOffset }`; long text is cut.',
    shape: {
      course_id: z.number().int().positive().optional().describe('Numeric Moodle course id (quizzes).'),
      ...paged,
    },
    actions: {
      quizzes: { optional: ['course_id', ...paging.optional], note: 'Quizzes.' },
      grades: { ...paging, note: 'Course grades.' },
    },
    annotations: ro,
    run: ({ action, course_id, offset, limit }) => (action === 'grades'
      ? page('grades', list('grades'), { offset, limit })
      : page('quizzes', inCourse(list('assessments'), course_id), { offset, limit })),
  });

  registerTool(server, {
    name: 'polykit_moodle_materials',
    description: 'Course files and resources of the first 12 Moodle courses, as of the last sync (read-only, names and links only, no file contents). Actions: `list` (optional: course_id) and `search` (required: query, matched against names, course codes, sections and file names; optional: course_id) → `{ materials: [{ id, courseId, courseCode, section, name, files }] }`. List actions take `offset` and `limit` (default 30, at most 100) and add `{ total, nextOffset }`; long text is cut.',
    shape: {
      query: z.string().max(200).optional().describe('Text to look for (search).'),
      course_id: z.number().int().positive().optional().describe('Numeric Moodle course id.'),
      ...paged,
    },
    actions: {
      list: { optional: ['course_id', ...paging.optional], note: 'Known materials.' },
      search: { required: ['query'], optional: ['course_id', ...paging.optional], note: 'Search by name or file name.' },
    },
    annotations: ro,
    run: ({ action, query, course_id, offset, limit }) => {
      let found = inCourse(list('materials'), course_id);
      if (action === 'search') {
        const q = String(query || '').toLowerCase();
        found = found.filter((m) => [m.name, m.courseCode, m.section, ...(Array.isArray(m.files) ? m.files.map((f) => f.filename) : [])]
          .filter(Boolean).join(' ').toLowerCase().includes(q));
      }
      return page('materials', found, { offset, limit });
    },
  });
}

module.exports = { register };
