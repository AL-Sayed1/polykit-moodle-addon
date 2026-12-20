'use strict';

// Opaque ids for Moodle files. Tools take ids instead of URLs or paths, so a file can only be one that
// Moodle itself listed: the client appends the account token to whatever URL it downloads.
//   m<course_id>-<module_id>-<file_index>   course material
//   a<assignment_id>-<attachment_index>     assignment attachment

const COURSE_ID_RE = /^m(\d+)-(\d+)-(\d+)$/;
const ASSIGNMENT_ID_RE = /^a(\d+)-(\d+)$/;

const courseFileId = (courseId, moduleId, index) => `m${Number(courseId)}-${Number(moduleId)}-${index}`;
const attachmentId = (assignmentId, index) => `a${Number(assignmentId)}-${index}`;

const originOf = (url) => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

/** On the configured Moodle site. */
function isMoodleFile(client, fileurl) {
  const origin = fileurl && originOf(fileurl);
  if (!origin) return false;
  return !client.baseUrl || origin === originOf(client.baseUrl);
}

/** A module's downloadable files, each with its id. External links are not files. */
function moduleFiles(client, courseId, mod) {
  return (mod.files || [])
    .map((file, index) => ({ file, material_id: courseFileId(courseId, mod.id, index) }))
    .filter(({ file }) => file.type !== 'url' && isMoodleFile(client, file.fileurl))
    .map(({ file, material_id }) => ({
      material_id,
      filename: file.filename || 'file',
      fileurl: file.fileurl,
      mimetype: file.mimetype || '',
      filesize: file.filesize || 0,
      timemodified: file.timemodified || 0,
      courseId: Number(courseId),
    }));
}

const attachmentFiles = (client, assignment) =>
  (assignment.attachments || [])
    .map((att, index) => ({ att, index }))
    .filter(({ att }) => isMoodleFile(client, att.fileurl))
    .map(({ att, index }) => ({
      material_id: attachmentId(assignment.id, index),
      filename: att.filename || 'attachment',
      fileurl: att.fileurl,
      mimetype: att.mimetype || '',
      filesize: att.filesize || 0,
      timemodified: att.timemodified || 0,
      courseId: assignment.course_id,
    }));

/** `{ files, unknown }` in the order asked, reading each course (and the assignment list) once. */
async function resolveMaterialIds(client, ids) {
  const courses = new Map();
  let assignments = null;
  const files = [];
  const unknown = [];
  for (const id of ids) {
    let found = null;
    const inCourse = COURSE_ID_RE.exec(id);
    const inAssignment = ASSIGNMENT_ID_RE.exec(id);
    if (inCourse) {
      const courseId = Number(inCourse[1]);
      if (!courses.has(courseId)) courses.set(courseId, await client.getCourseContents(courseId));
      for (const section of courses.get(courseId)) {
        const mod = (section.modules || []).find((m) => Number(m.id) === Number(inCourse[2]));
        if (mod) found = moduleFiles(client, courseId, mod).find((f) => f.material_id === id);
        if (found) break;
      }
    } else if (inAssignment) {
      assignments = assignments || (await client.getAssignments({ includeStatus: false }));
      const target = assignments.find((a) => Number(a.id) === Number(inAssignment[1]));
      if (target) found = attachmentFiles(client, target).find((f) => f.material_id === id);
    }
    if (found) files.push(found);
    else unknown.push(id);
  }
  return { files, unknown };
}

module.exports = { courseFileId, attachmentId, moduleFiles, attachmentFiles, resolveMaterialIds, isMoodleFile };
