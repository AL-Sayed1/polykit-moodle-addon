'use strict';
// Unit tests for MoodleClient, Moodle site discovery, grade/submission helpers,
// stale-cache reads, and addon sync normalization.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { APP_VERSION } = require('../main/services/appVersion');
const { extractWwwrootFromHtml, discoverMoodleSite } = require('../main/services/moodle/moodleUrl');
const { parseCourseGrades } = require('../main/services/moodle/gradeHelpers');
const { parseSubmissionStatus, applyExtensionDueDate } = require('../main/services/moodle/submissionHelpers');
const { readStale } = require('../main/services/moodle/staleCache');
const { setHtmlParser } = require('../main/services/htmlLoader');
const { MoodleClient } = require('../main/services/moodleClient');
const { createConfigStore } = require('../main/services/configStore');

function installTestHtmlParser() {
  setHtmlParser((html) => {
    const raw = String(html || '');
    const stripped = raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    const sel = { text: () => stripped, remove: () => sel, each: () => sel, replaceWith: () => sel };
    const $ = () => sel;
    $.root = () => sel;
    $.text = () => stripped;
    $.html = () => raw;
    return $;
  });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function startMockServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => handler(req, res, body, srv));
    });
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => srv.close(done)),
      });
    });
  });
}

test('extractWwwrootFromHtml and discoverMoodleSite resolve Moodle subpath redirects', async () => {
  assert.equal(
    extractWwwrootFromHtml('<script>var M = {"wwwroot":"https:\\/\\/lms.example.edu\\/moodle"};</script>'),
    'https://lms.example.edu/moodle'
  );

  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(String(url));
    if (url === 'https://lms.example.edu/lib/ajax/service.php?info=tool_mobile_get_public_config') {
      return { ok: false, status: 404, async json() { return {}; } };
    }
    if (url === 'https://lms.example.edu/') {
      return {
        ok: true,
        status: 200,
        url: 'https://lms.example.edu/moodle/login/index.php',
        async text() { return '<html>"wwwroot":"https:\\/\\/lms.example.edu\\/moodle"</html>'; },
      };
    }
    if (url === 'https://lms.example.edu/moodle/lib/ajax/service.php?info=tool_mobile_get_public_config') {
      return {
        ok: true,
        status: 200,
        async json() {
          return [{ error: false, data: { wwwroot: 'https://lms.example.edu/moodle', typeoflogin: 1, lang: 'en' } }];
        },
      };
    }
    return { ok: false, status: 404 };
  };

  const out = await discoverMoodleSite('lms.example.edu', { fetchImpl: fakeFetch, userAgent: `PolyKit/${APP_VERSION}` });
  assert.equal(out.baseUrl, 'https://lms.example.edu/moodle');
  assert.equal(out.publicConfig?.typeoflogin, 1);
  assert.ok(calls.length >= 2);
});

test('MoodleClient sends dynamic User-Agent and retries login after subpath redirect discovery', async () => {
  const seenUa = [];
  const srv = http.createServer((req, res) => {
    seenUa.push(req.headers['user-agent'] || '');
    if (req.url === '/login/token.php') {
      res.writeHead(404, { 'Content-Type': 'text/html' });
      res.end('<html>Not Found</html>');
      return;
    }
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>M.cfg = {"wwwroot":"http://127.0.0.1:' + srv.address().port + '/moodle"}</html>');
      return;
    }
    if (req.url?.startsWith('/moodle/lib/ajax/service.php')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ error: false, data: { wwwroot: `http://127.0.0.1:${srv.address().port}/moodle`, typeoflogin: 1 } }]));
      return;
    }
    if (req.url === '/moodle/login/token.php') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'tok_subpath_123' }));
      return;
    }
    if (req.url === '/moodle/webservice/rest/server.php') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ userid: 7, username: 'demo', fullname: 'Demo User', sitename: 'Demo LMS' }));
      return;
    }
    res.writeHead(404);
    res.end('missing');
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const tmpDir = makeTempDir('pk-moodle-disc-');
  try {
    const store = createConfigStore({ dataDir: tmpDir });
    const client = new MoodleClient({ configStore: store, minRequestIntervalMs: 0 });
    const rootUrl = `http://127.0.0.1:${srv.address().port}`;
    const info = await client.loginWithCredentials('demo', 'secret', rootUrl);
    assert.equal(info.userid, 7);
    assert.equal(client.baseUrl, `${rootUrl}/moodle`);
    assert.ok(seenUa.every((ua) => ua === `PolyKit/${APP_VERSION}`));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('no hardcoded PolyKit/2.x User-Agent strings remain in moodleClient.js', () => {
  const txt = fs.readFileSync(path.join(ROOT, 'main/services/moodleClient.js'), 'utf8');
  assert.doesNotMatch(txt, /PolyKit\/2\.\d+/);
  assert.ok(txt.includes('APP_VERSION'));
});

test('parseCourseGrades preserves weights, range, letter, average, feedback, and category rows', () => {
  const parsed = parseCourseGrades(
    {
      usergrades: [
        {
          gradeitems: [
            { id: 1, itemname: 'Midterm', itemtype: 'mod', itemmodule: 'quiz', graderaw: 80, gradeformatted: '80.00', grademin: 0, grademax: 100, percentageformatted: '80.00 %', weightraw: 0.4, weightformatted: '40.00 %', averageformatted: '72.00', rangeformatted: '0–100', lettergradeformatted: 'B', feedback: 'Solid proof' },
            { id: 2, itemname: 'Labs', itemtype: 'category', graderaw: 18, gradeformatted: '18.00', grademin: 0, grademax: 20, percentageformatted: '90.00 %' },
            { id: 3, itemname: 'Course Total', itemtype: 'course', graderaw: 80, gradeformatted: '80.00', grademax: 100, percentageformatted: '80.00 %' },
          ],
        },
      ],
    },
    { id: 10, fullname: 'Algorithms', shortname: 'CS201' },
    { htmlToCleanText: (s) => s }
  );

  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0].weight_raw, 0.4);
  assert.equal(parsed.items[0].letter_grade, 'B');
  assert.equal(parsed.items[0].average_formatted, '72.00');
  assert.equal(parsed.items[0].range_formatted, '0–100');
  assert.equal(parsed.items[0].feedback, 'Solid proof');
  assert.equal(parsed.items[1].is_category, true);
  assert.equal(parsed.course_total.percentage, '80.00 %');
});

test('parseSubmissionStatus extracts feedback files (editpdf & attachments) and applies extensionduedate', () => {
  const status = parseSubmissionStatus(
    {
      lastattempt: {
        gradingstatus: 'graded',
        extensionduedate: 1900000000,
        submission: {
          status: 'submitted',
          timemodified: 1899900000,
          plugins: [],
        },
      },
      feedback: {
        gradefordisplay: '92 / 100',
        plugins: [
          { type: 'comments', editorfields: [{ text: '<p>Great structure.</p>' }] },
          { type: 'editpdf', fileareas: [{ files: [{ filename: 'marked.pdf', filesize: 1234, fileurl: 'https://moodle.test/marked.pdf' }] }] },
          { type: 'file', fileareas: [{ files: [{ filename: 'rubric.docx', filesize: 456, fileurl: 'https://moodle.test/rubric.docx' }] }] },
        ],
      },
    },
    {
      htmlToCleanText: (s) => String(s || '').replace(/<[^>]+>/g, '').trim(),
      formatTimestamp: (ts) => `ts:${ts}`,
    }
  );

  assert.equal(status.feedback_text, 'Great structure.');
  assert.equal(status.feedback_files.length, 2);
  assert.equal(status.feedback_files[0].kind, 'annotated_pdf');
  assert.equal(status.feedback_files[1].kind, 'feedback_file');
  assert.equal(status.extension_duedate, 1900000000);

  const assign = { id: 5, duedate: 1800000000, is_overdue: true, hours_left: -10 };
  applyExtensionDueDate(assign, status, 1850000000);
  assert.equal(assign.is_overdue, false);
  assert.equal(assign.effective_duedate, 1900000000);
  assert.ok(assign.hours_left > 0);
});

test('an expired cache entry is served only inside readStale, which never calls out or rewrites it', async () => {
  const tmp = makeTempDir('pk-moodle-stale-');
  try {
    const store = createConfigStore({ dataDir: tmp });
    const client = new MoodleClient({ configStore: store });
    client._diskCacheLoaded = true;
    const old = Date.now() - 3 * 24 * 60 * 60 * 1000;
    client.cache.set('courses', { ts: old, data: [{ id: 1 }] });

    assert.equal(client._getCached('courses'), null, 'a normal read still treats it as expired');
    await readStale(async () => {
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(client._getCached('courses'), [{ id: 1 }]);
      client._setCached('courses', []);
      client.config = { token: 'synthetic' };
      await assert.rejects(client.call('core_webservice_get_site_info'), /saved copy/);
    });
    assert.equal(client.cache.get('courses').ts, old);
    assert.deepEqual(client.cache.get('courses').data, [{ id: 1 }]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MoodleClient probed methods, inbox recovery, and logout isolation', async () => {
  installTestHtmlParser();
  const tmp = makeTempDir('pk-moodle-methods-');
  const calledFunctions = [];
  let failAllInbox = false;
  const mockMoodle = await startMockServer((req, res, body) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/login/token.php') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ token: 'mock-ws-token' }));
      return;
    }

    if (u.pathname === '/webservice/rest/server.php') {
      const params = new URLSearchParams(body);
      const fn = params.get('wsfunction');
      calledFunctions.push(fn);
      if (
        failAllInbox &&
        (fn === 'core_message_get_unread_notification_count' ||
          fn === 'message_popup_get_popup_notifications' ||
          fn === 'core_message_get_conversations')
      ) {
        res.statusCode = 500;
        res.end('Moodle inbox down');
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');

      if (fn === 'core_webservice_get_site_info') {
        res.end(JSON.stringify({ userid: 77, username: '999000111', fullname: 'Test Student', sitename: 'Moodle' }));
        return;
      }
      if (fn === 'core_enrol_get_users_courses') {
        res.end(JSON.stringify([{ id: 101, shortname: 'IT7010', fullname: 'Cloud Engineering', startdate: 1700000000, enddate: 0 }]));
        return;
      }
      if (fn === 'mod_quiz_get_quizzes_by_courses') {
        res.end(JSON.stringify({
          quizzes: [{
            id: 501,
            coursemodule: 9001,
            course: 101,
            name: 'Midterm Quiz',
            intro: '<p>Covers Weeks 1-5</p>',
            timeopen: 1700000000,
            timeclose: Math.floor(Date.now() / 1000) + 7200,
            timelimit: 1800,
            attempts: 1,
            grade: 20,
          }],
        }));
        return;
      }
      if (fn === 'core_calendar_get_calendar_export_token') {
        res.end(JSON.stringify({ token: 'cal-export-tok' }));
        return;
      }
      if (fn === 'core_message_get_unread_notification_count') {
        res.end(JSON.stringify(3));
        return;
      }
      if (fn === 'message_popup_get_popup_notifications') {
        res.end(JSON.stringify({
          notifications: [{ id: 1, subject: 'Grade posted', smallmessage: 'Lab 1 graded', timecreated: 1700000000, read: false }],
        }));
        return;
      }
      if (fn === 'core_message_get_conversations') {
        res.end(JSON.stringify({
          conversations: [
            { id: 10, name: 'Dr. Test', isread: false, unreadcount: 2, members: [], messages: [{ id: 1, useridfrom: 9, text: '<p>Hello</p>', timecreated: 1700000000 }] },
            { id: 11, name: 'Lab Group', isread: true, unreadcount: 0, members: [], messages: [] },
          ],
        }));
        return;
      }
      if (fn === 'core_course_get_enrolled_courses_by_timeline_classification') {
        res.end(JSON.stringify({
          courses: [{ id: 101, shortname: 'IT7010', fullname: 'Cloud Engineering', progress: 65, hasprogress: true, isfavourite: true }],
        }));
        return;
      }
      if (fn === 'gradereport_overview_get_course_grades') {
        res.end(JSON.stringify({
          grades: [{ courseid: 101, grade: '88.50 %', rawgrade: 88.5, rank: 2 }],
        }));
        return;
      }
      res.end(JSON.stringify({}));
      return;
    }

    res.statusCode = 404;
    res.end('not found');
  });

  try {
    const store = createConfigStore({ dataDir: tmp, safeStorage: null });
    const client = new MoodleClient({ configStore: store, minRequestIntervalMs: 0 });
    await client.loginWithCredentials('999000111', 'mock-pass', mockMoodle.url);
    assert.equal(client.isAuthenticated, true);

    const quizzes = await client.getQuizzes();
    assert.equal(quizzes.length, 1);
    assert.equal(quizzes[0].course_shortname, 'IT7010');
    assert.equal(quizzes[0].intro_text, 'Covers Weeks 1-5');

    const cal = await client.getCalendarExportUrl();
    assert.equal(cal.authtoken, 'cal-export-tok');
    assert.ok(cal.url.includes('/calendar/export_execute.php?userid=77&authtoken=cal-export-tok'));

    const inbox = await client.getNotificationsAndMessages();
    assert.equal(inbox.unread_notifications_count, 3);
    assert.equal(inbox.unread_conversations_count, 1);
    assert.equal(inbox.notifications[0].subject, 'Grade posted');
    assert.equal(inbox.conversations[0].messages[0].text, 'Hello');
    assert.equal(calledFunctions.includes('core_message_get_unread_conversations_count'), false);

    // All-3-failing getNotificationsAndMessages throws and does NOT cache empty result
    client.clearCache();
    failAllInbox = true;
    await assert.rejects(() => client.getNotificationsAndMessages());
    failAllInbox = false;
    const inboxRecovered = await client.getNotificationsAndMessages();
    assert.equal(inboxRecovered.unread_notifications_count, 3);

    const overview = await client.getEnrolledCoursesOverview('inprogress');
    assert.equal(overview.length, 1);
    assert.equal(overview[0].progress, 65);
    assert.equal(calledFunctions.includes('core_completion_get_course_completion_status'), false);

    const gradeOv = await client.getGradeOverview();
    assert.equal(gradeOv.length, 1);
    assert.equal(gradeOv[0].course_shortname, 'IT7010');
    assert.equal(gradeOv[0].grade, '88.50 %');

    client.logout();
    assert.equal(client.isAuthenticated, false);
  } finally {
    setHtmlParser(null);
    await mockMoodle.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MoodleClient.getRecentUpdates and getUserBadges map updates and badges cleanly', async () => {
  installTestHtmlParser();
  const tmp = makeTempDir('pk-moodle-updates-');
  try {
    const store = createConfigStore({ dataDir: tmp });
    const client = new MoodleClient({ configStore: store, cachePath: path.join(tmp, 'moodle_cache.json') });
    client.config = { moodle: { base_url: 'https://mock.local', token: 'tok', user_info: { userid: 42 } } };
    const origCall = client.call.bind(client);
    client.call = async (fn, params) => {
      if (fn === 'core_enrol_get_users_courses') {
        return [{ id: 701, shortname: 'IT6011', fullname: 'Software Studio', visible: 1, startdate: 0, enddate: 0 }];
      }
      if (fn === 'core_course_get_contents') {
        return [{ id: 1, name: 'Week 1', modules: [{ id: 55, name: 'Week 1 Slides', modname: 'resource', url: 'https://mock.local/mod/resource/view.php?id=55' }] }];
      }
      if (fn === 'core_course_get_updates_since') {
        return {
          instances: [
            {
              contextlevel: 'module',
              id: 55,
              updates: [{ name: 'content', timeupdated: 1796000000 }],
            },
          ],
        };
      }
      if (fn === 'core_badges_get_user_badges') {
        return {
          badges: [{ id: 11, name: 'Early Submitter', description: 'Great work', dateissued: 1796000000, badgeurl: 'https://mock.local/badge', courseid: 701 }],
        };
      }
      return origCall(fn, params);
    };

    await client.getCourseContents(701);
    const upd = await client.getRecentUpdates({ sinceTs: 1795900000 });
    assert.equal(upd.updates.length, 1);
    assert.equal(upd.updates[0].module_name, 'Week 1 Slides');
    assert.equal(upd.updates[0].course_shortname, 'IT6011');
    assert.deepEqual(upd.updates[0].kinds, ['content']);

    const badges = await client.getUserBadges();
    assert.equal(badges.length, 1);
    assert.equal(badges[0].name, 'Early Submitter');
  } finally {
    setHtmlParser(null);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MoodleClient.buildAuthedFileUrl attaches token only to same-origin Moodle URLs', () => {
  const client = new MoodleClient();
  client.config = { moodle: { base_url: 'https://lms.example.edu/moodle', token: 'secret_tok' } };
  const authed = client.buildAuthedFileUrl('https://lms.example.edu/moodle/pluginfile.php/1/mod_resource/content/1/slides.pdf');
  assert.match(authed, /webservice\/pluginfile\.php/);
  assert.match(authed, /token=secret_tok/);

  const foreign = client.buildAuthedFileUrl('https://evil.example.com/pluginfile.php/1/a.pdf');
  assert.equal(foreign.includes('secret_tok'), false, 'must never leak token to foreign origins');
});
