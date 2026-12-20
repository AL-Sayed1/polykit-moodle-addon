'use strict';

// Course materials: list, search, read as text (one file, several, or a whole course) and download.
// Every transfer goes through the shared DownloadManager.
const fs = require('fs');
const path = require('path');
const { atomicCopyFile, sanitizeSegment, describeActions } = require('../lib/helpers');
const { READ_MAX_BYTES, resolveCustomDestDir, ensureWritableDir, resolveCourseTarget } = require('../lib/common');
const { moduleFiles, resolveMaterialIds } = require('../lib/materialIds');

const TOOL_NAMES = Object.freeze(['polykit_moodle_materials']);

const MAX_BATCH = 20;
const DEFAULT_MAX_CHARS = 40000;
const MAX_CHARS = 120000;
const READABLE_RE = /\.(pdf|pptx|docx|xlsx|html?|txt|md|csv|json|xml|ya?ml|sql|java|py|js|ts|c|h|cpp|cs|go|rs|php|rb|sh|css)$/i;

const ACTIONS = {
  list: { atLeastOneOf: ['course_id', 'course_code'], optional: ['section', 'query', 'offset', 'limit'], note: 'one course\'s sections, modules and files with their material_id' },
  search: { required: ['query'], optional: ['course_id', 'course_code', 'section'], note: 'keyword search across active courses' },
  read: {
    oneOf: ['material_id', 'material_ids', 'course_id', 'course_code'],
    optional: ['section', 'query', 'offset', 'limit', 'offset_chars', 'max_chars'],
    note: 'text of one file, several files, or every readable file of a course (study guides)',
  },
  download: { required: ['material_id'], optional: ['dest_dir'], note: 'saves one file to disk' },
  job_status: { required: ['job_id'], optional: ['wait_seconds', 'cancel'], note: 'follows a download that is still running' },
};

const tokensOf = (query) => String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
const matches = (text, tokens) => tokens.every((t) => text.toLowerCase().includes(t));

/** Sections of one course narrowed by name and keywords, with ids on the files. */
function shapeSections(client, courseId, sections, { section, query }) {
  const needle = String(section || '').trim().toLowerCase();
  const tokens = tokensOf(query);
  return sections
    .filter((s) => !needle || String(s.name || '').toLowerCase().includes(needle))
    .map((s) => ({
      name: s.name,
      modules: (s.modules || [])
        .map((mod) => {
          const base = `${s.name || ''} ${mod.name || ''} ${mod.description || ''} ${mod.modname || ''}`;
          let files = moduleFiles(client, courseId, mod);
          if (tokens.length && !matches(base, tokens)) {
            files = files.filter((f) => matches(`${base} ${f.filename} ${f.mimetype}`, tokens));
            if (!files.length) return null;
          }
          return { name: mod.name, modname: mod.modname, description: mod.description || '', url: mod.url, files };
        })
        .filter(Boolean),
    }))
    .filter((s) => !tokens.length || s.modules.length);
}

const publicFile = ({ material_id, filename, mimetype, filesize }) => ({ material_id, filename, mimetype, filesize });
const publicSections = (sections) =>
  sections.map((s) => ({ ...s, modules: s.modules.map((m) => ({ ...m, files: m.files.map(publicFile) })) }));

function register(server, ctx) {
  const { client, downloadManager, checkAuth, downloadAnnotations, resolveDownloadsDir, foregroundWaitMs } = ctx;

  async function listCourse(args) {
    const course = await resolveCourseTarget(client, args);
    if (course.error) return course;
    const sections = shapeSections(client, course.course_id, await client.getCourseContents(course.course_id), args);
    const start = args.offset || 0;
    const page = args.limit ? sections.slice(start, start + args.limit) : sections.slice(start);
    const next = start + page.length < sections.length ? start + page.length : null;
    return {
      course_id: course.course_id,
      course_shortname: course.course_shortname,
      total_sections: sections.length,
      offset: start,
      has_more: next !== null,
      next_offset: next,
      sections: publicSections(page),
    };
  }

  async function search(args) {
    let courses = await client.getCourses();
    const code = String(args.course_code || '').trim().toLowerCase();
    if (args.course_id) courses = courses.filter((c) => Number(c.id) === args.course_id);
    else if (code) {
      const hits = courses.filter((c) => `${c.shortname || ''} ${c.fullname || ''}`.toLowerCase().includes(code));
      const active = hits.filter((c) => c.is_active);
      courses = active.length ? active : hits;
    } else courses = courses.filter((c) => c.is_active).slice(0, 12);

    const found = [];
    const queue = [...courses];
    const worker = async () => {
      for (let course = queue.shift(); course; course = queue.shift()) {
        const sections = shapeSections(client, course.id, await client.getCourseContents(course.id), args);
        for (const s of sections) {
          for (const mod of s.modules) {
            found.push({
              course_id: course.id,
              course_shortname: course.shortname,
              section: s.name,
              module_name: mod.name,
              modname: mod.modname,
              url: mod.url,
              files: mod.files.map(publicFile),
            });
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
    return { query: args.query, count: found.length, matches: found };
  }

  /** The files a `read` call asks for, one page at a time. */
  async function readTargets(args) {
    if (args.material_id || args.material_ids) {
      const ids = args.material_ids || [args.material_id];
      const { files, unknown } = await resolveMaterialIds(client, ids);
      return { files, skipped: unknown.map((id) => ({ material_id: id, reason: 'Unknown material_id; list or search again.' })), total: ids.length };
    }
    const course = await resolveCourseTarget(client, args);
    if (course.error) return course;
    const sections = shapeSections(client, course.course_id, await client.getCourseContents(course.course_id), args);
    const all = sections.flatMap((s) => s.modules.flatMap((m) => m.files)).filter((f) => READABLE_RE.test(f.filename));
    const start = args.offset || 0;
    const page = all.slice(start, start + (args.limit || MAX_BATCH));
    return { files: page, skipped: [], total: all.length, next_offset: start + page.length < all.length ? start + page.length : null };
  }

  async function read(args) {
    if (args.offset_chars && !args.material_id) throw new Error('`offset_chars` only applies when reading one `material_id`.');
    const target = await readTargets(args);
    if (target.error) return target;
    const skipped = target.skipped;
    const wanted = target.files.filter((file) => {
      if (file.filesize <= READ_MAX_BYTES) return true;
      skipped.push({ material_id: file.material_id, filename: file.filename, reason: 'Larger than the 15 MB read limit; use action "download".' });
      return false;
    });

    const uncached = wanted.filter((f) => !downloadManager.resolveCachedFile(f));
    let job = null;
    if (uncached.length) {
      const started = downloadManager.startJob(client, uncached, { kind: 'read_material', cacheOnlyToReadCache: true, stallTimeoutMs: 45000 });
      job = await downloadManager.waitForJob(started.job_id, foregroundWaitMs);
    }

    const ready = [];
    const pending = [];
    for (const file of wanted) {
      const cached = downloadManager.resolveCachedFile(file);
      if (cached) ready.push({ file, cached });
      else if (job?.status === 'running') pending.push({ material_id: file.material_id, filename: file.filename });
      else skipped.push({ material_id: file.material_id, filename: file.filename, reason: job?.failed?.[0]?.error || job?.error || 'Download failed.' });
    }

    let budget = args.max_chars || DEFAULT_MAX_CHARS;
    const documents = ready.map(({ file, cached }, i) => {
      const extracted = extractMaterialText(fs.readFileSync(cached.localPath), { filename: file.filename, mimetype: file.mimetype });
      const text = String(extracted.text || '');
      const start = args.offset_chars || 0;
      const chunk = text.slice(start, start + Math.floor(budget / (ready.length - i)));
      budget -= chunk.length;
      const next = start + chunk.length < text.length ? start + chunk.length : null;
      return {
        material_id: file.material_id,
        filename: file.filename,
        source: cached.source,
        extraction_method: extracted.method,
        total_chars: text.length,
        offset_chars: start,
        returned_chars: chunk.length,
        has_more: next !== null,
        next_offset_chars: next,
        text: chunk,
      };
    });

    const guidance = [];
    if (pending.length) guidance.push(`Some files are still downloading: call action "job_status" with job_id "${job.job_id}", then read them again.`);
    if (documents.some((d) => d.has_more)) guidance.push('Truncated documents: read one material_id with offset_chars = next_offset_chars.');
    if (documents.some((d) => !d.total_chars)) guidance.push('A file with no text may be scanned or image-only: download it to look at it.');
    return {
      total_files: target.total,
      next_offset: target.next_offset ?? null,
      documents,
      pending,
      skipped,
      ...(pending.length ? { job_id: job.job_id } : {}),
      ...(guidance.length ? { guidance: guidance.join(' ') } : {}),
    };
  }

  async function download({ material_id, dest_dir }) {
    const [file] = (await resolveMaterialIds(client, [material_id])).files;
    if (!file) return { error: `Unknown material_id "${material_id}"; list or search again.` };
    const targetDir = resolveCustomDestDir({ dest_dir }, path.join(resolveDownloadsDir(), 'materials'));
    const dirErr = ensureWritableDir(targetDir);
    if (dirErr) return dirErr;
    const filename = sanitizeSegment(file.filename, 'file');
    const destPath = path.join(targetDir, filename);
    const done = (source, localPath) => ({ success: true, status: 'completed', source, filename, dest_dir: targetDir, local_path: localPath });

    const cached = downloadManager.resolveCachedFile(file);
    if (cached) {
      atomicCopyFile(cached.localPath, destPath);
      return done(cached.source, destPath);
    }
    const started = downloadManager.startJob(client, [{ ...file, filename, destPath }], {
      kind: 'single_material',
      destRoot: targetDir,
      skipExisting: false,
      stallTimeoutMs: 45000,
    });
    const snap = await downloadManager.waitForJob(started.job_id, foregroundWaitMs);
    if (snap.status === 'running') {
      return {
        success: true,
        status: 'in_progress',
        job_id: snap.job_id,
        filename,
        dest_dir: targetDir,
        local_path: destPath,
        percent: snap.current_file?.percent || 0,
        guidance: `Still downloading. Call action "job_status" with job_id "${snap.job_id}".`,
      };
    }
    if (snap.status === 'failed' || !snap.downloaded?.[0]?.local_path) {
      return { error: snap.error || snap.failed?.[0]?.error || 'Download failed.' };
    }
    return done(snap.downloaded[0].source || 'remote_live', snap.downloaded[0].local_path);
  }

  async function jobStatus({ job_id, wait_seconds, cancel }) {
    const waitMs = (wait_seconds || 0) * 1000;
    const snap = cancel
      ? downloadManager.cancelJob(job_id)
      : waitMs > 0
        ? await downloadManager.waitForJob(job_id, waitMs)
        : downloadManager.getJob(job_id);
    return snap || { error: `Download job not found: ${job_id}` };
  }

  const run = { list: listCourse, search, read, download, job_status: jobStatus };

  registerTool(server, {
    name: 'polykit_moodle_materials',
    description: `Find, read and download Moodle course files (slides, PDFs, documents, code). Read-only on Moodle ("download" writes one file to this computer). Files are named by \`material_id\` (from "list", "search" or polykit_moodle_assignments); URLs and local paths are not accepted. For a study guide call "read" once with \`course_id\` (optionally \`section\`) or with \`material_ids\`. Inputs (snake_case): \`action\` (required), \`course_id\` / \`course_code\`, \`section\` (section name fragment), \`query\` (keywords), \`offset\` / \`limit\` (sections for list; files for a course read, limit max ${MAX_BATCH}), \`material_id\` (string), \`material_ids\` (array, max ${MAX_BATCH}), \`offset_chars\` (continue one long document), \`max_chars\` (total text across the call, default ${DEFAULT_MAX_CHARS}, max ${MAX_CHARS}), \`dest_dir\` (download folder, supports ~), \`job_id\`, \`wait_seconds\` (0-15), \`cancel\` (boolean). Read output: \`{ total_files, next_offset, documents: [{ material_id, filename, text, has_more, next_offset_chars }], pending, skipped, job_id? }\`. Actions: ${describeActions(ACTIONS)}.`,
    actions: ACTIONS,
    shape: {
      course_id: z.number().int().positive().optional().describe('Numeric Moodle course id.'),
      course_code: z.string().max(80).optional().describe('Course code or name fragment; alternative to `course_id`.'),
      section: z.string().max(200).optional().describe('Section name fragment such as "Week 3".'),
      query: z.string().max(200).optional().describe('Keywords matched against titles, descriptions and filenames.'),
      offset: z.number().int().min(0).optional().describe('First section (list) or file (course read) to return.'),
      limit: z.number().int().min(1).max(100).optional().describe(`Sections (list) or files (read, at most ${MAX_BATCH}) to return.`),
      material_id: z.string().max(60).optional().describe('One file id (read, download).'),
      material_ids: z.array(z.string().max(60)).min(1).max(MAX_BATCH).optional().describe('Several file ids (read).'),
      offset_chars: z.number().int().min(0).optional().describe('Character offset into one document (read).'),
      max_chars: z.number().int().min(100).max(MAX_CHARS).optional().describe('Total characters of text to return (read).'),
      dest_dir: z.string().max(500).optional().describe('Folder to save into (download).'),
      job_id: z.string().max(60).optional().describe('Job id returned by read or download (job_status).'),
      wait_seconds: z.number().min(0).max(15).optional().describe('Seconds to wait for the job (job_status).'),
      cancel: z.boolean().optional().describe('Cancel the running job (job_status).'),
    },
    annotations: downloadAnnotations,
    run: async (args) => {
      if (args.action !== 'job_status') {
        const authErr = checkAuth();
        if (authErr) return JSON.parse(authErr.content[0].text);
      }
      if (args.action === 'read' && args.limit > MAX_BATCH) throw new Error(`\`limit\` is at most ${MAX_BATCH} for read.`);
      return run[args.action](args);
    },
  });
}

module.exports = { register, TOOL_NAMES };
