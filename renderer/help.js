// The Help pages for Moodle Hub: courses, assignments, quizzes, grades and messages.
(function attachMoodleHelpPages(pkRoot) {
  'use strict';
  pkRoot.__PolyKitMoodleHelpPages = [
  {
    id: 'moodle-courses',
    group: 'coursework',
    title: 'Moodle courses',
    kicker: 'Your courses',
    icon: 'cap',
    summary: 'Moodle Hub opens every course with its sections, files, pages, forums, classmates and grades, right inside PolyKit. No browser tabs, no hunting through menus.',
    open: { view: 'moodle', label: 'Open Moodle Hub' },
    keywords: ['moodle', 'courses', 'sections', 'files', 'forum', 'participants', 'lecturer', 'star', 'completion', 'preview', 'hub'],
    sections: [
      { id: 'hub', title: 'Your whole Moodle in one place', blocks: [
        ['p', 'Click **Moodle Hub** in the sidebar to open it. Once you are signed in, the bar across the top has six tabs: {ui:Courses}, {ui:Assignments}, {ui:Quizzes}, {ui:Grades}, {ui:Announcements} and {ui:Inbox}. This page covers Courses; the others have pages of their own.'],
        ['p', 'Not signed in yet? Moodle Hub shows {ui:Connect Moodle Account}. Enter your username and password once and PolyKit swaps them for an official Moodle Mobile token, so your password is not stored. More in [[setup]].'],
        ['keys', [
          ['key:Alt+1–6', 'Jump to a Moodle Hub tab, in order'],
          ['key:Alt+]', 'Next Moodle Hub tab'],
          ['key:Alt+[', 'Previous Moodle Hub tab'],
        ]],
      ] },
      { id: 'pick', title: 'Pick a course', blocks: [
        ['p', 'The list on the left holds your courses. Type in {ui:Filter courses or code...} to narrow it, and use the menu next to it to switch between {ui:Current Courses}, {ui:Starred Courses} and {ui:All Enrolled}. Older courses carry a **Past** tag.'],
        ['p', 'Click the star on a row, or {ui:☆ Star} in the course header, to star a course. Stars are saved on Moodle itself, so they match the Moodle website and app.'],
        ['p', 'The course header also has {ui:Keep Offline} (see [[offline-vault]]), {ui:Course Notebook}, {ui:Refresh} and {ui:Moodle Web ↗}. Under it, the lecturer strip shows who teaches the course, with {ui:Copy Email} and {ui:Open Outlook Compose ↗}.'],
        ['tip', 'Drag the edge of the course list to make it wider or narrower, and double-click the edge to reset it. The panel button folds the list away, and {ui:Courses ⟩} brings it back.', 'Make room'],
      ] },
      { id: 'workspace', title: 'Inside a course', blocks: [
        ['p', 'Each course opens on four tabs:'],
        ['cards', [
          ['book', 'Content & Files', 'Every Moodle section as a card that opens and closes, with an item count. Files, folders, pages, books, links and activities are all here.'],
          ['people', 'Forums', 'Pick a forum, read threads, reply, or start a discussion with {ui:+ New Discussion}.'],
          ['people', 'Participants', 'Everyone in the course, with their role. Filter by name or role, and {ui:Message} anyone.'],
          ['chart', 'Course Grades', 'The full grade breakdown for this course, item by item, with the total.'],
        ]],
        ['table', ['On an item', 'What it does'], [
          ['{ui:Read}', 'Opens a PDF, Word or PowerPoint file in the document reader, where you can highlight it, write on it and cite it in your notes. Assignment files and documents linked in posts open there too.'],
          ['{ui:Preview}', 'Shows other files, such as pictures and code, inside PolyKit.'],
          ['{ui:Download}', 'Saves the file where you choose.'],
          ['{ui:Read In-App}', 'Reads a Moodle page without leaving PolyKit. Books get {ui:Read Book In-App} with a button per chapter.'],
          ['{ui:Mark as done}', 'Ticks an activity off on Moodle. Items Moodle ticks for you show **To do** or **✓ Done** instead.'],
          ['{ui:Open Assignment} / {ui:Open Quizzes}', 'Jumps to that item in the Assignments or Quizzes tab.'],
          ['{ui:+ Send to Deck}', 'Turns a quiz\'s attempts into Study Hub cards. See [[quizzes-grades]].'],
        ]],
        ['p', 'Many other activities work in PolyKit too, such as choices ({ui:View / Vote}), feedback, checklists, H5P, and live classes with {ui:Join Live Class ↗} and {ui:Recorded Lectures}. Anything locked shows a 🔒 line saying why.'],
      ] },
      { id: 'preview', title: 'Preview and keep what you read', blocks: [
        ['p', 'Documents open over your course; close the reader and you are back where you were. Highlight a passage or drag a box around a figure, then add it to a note with a link back to the page. For Excel and other files the preview offers {ui:Open in Default App ↗}.'],
        ['p', 'For pictures and other files, {ui:+ Add to Journal} in the preview links the file into today\'s journal. {ui:Course Notebook} in the course header opens the notebook for that course in Study Hub, and makes one the first time.'],
        ['tip', 'If you keep the course offline, previews open straight from your computer with no download. See [[offline-vault]].'],
      ] },
      { id: 'talk', title: 'Forums and messages', blocks: [
        ['steps', [
          'Open the {ui:Forums} tab and choose a forum from the menu. Each one shows how many discussions it has.',
          'Press {ui:Open Thread & Reply} on a discussion. Press {ui:Reply} on any post to answer that post, then write and press {ui:Post Reply}.',
          'To message someone, open {ui:Participants}, press {ui:Message} next to their name, write, and press {ui:Send Message}.',
        ]],
        ['warn', 'Posts, replies and messages go to Moodle the moment you press the button. There is no second "are you sure", so read it over first. Announcement forums and locked threads are read-only and show {ui:Read Thread} instead.', 'It sends right away'],
      ] },
    ],
    related: ['offline-vault', 'assignments', 'quizzes-grades', 'notebook-materials'],
  },
  {
    id: 'assignments',
    group: 'coursework',
    title: 'Assignments',
    kicker: 'Submit from PolyKit',
    icon: 'upload',
    summary: 'Every Moodle assignment in one list, sorted by how soon it is due. Read the brief, stage your files, save a draft to Moodle and submit for grading, all without opening the website.',
    open: { view: 'moodle', label: 'Open Moodle Hub' },
    keywords: ['assignment', 'submit', 'upload', 'draft', 'due', 'deadline', 'pin', 'grading', 'feedback', 'overdue'],
    sections: [
      { id: 'list', title: 'Everything due, in order', blocks: [
        ['p', 'Open Moodle Hub and press {ui:Assignments}, or {key:Alt+2}. Your assignments from every course are grouped for you:'],
        ['table', ['Group', 'What goes in it'], [
          ['**Pinned**', 'Assignments you pinned with ★, whatever their date.'],
          ['**Due within 48h**', 'Not submitted and due in the next two days, or already past due. Shown in red.'],
          ['**This Week**', 'Due within seven days.'],
          ['**Later**', 'Everything else still to do, including items with no due date.'],
          ['**Submitted**', 'Already handed in.'],
        ]],
        ['p', 'Filter by name with {ui:Filter assignments...}, by course, or by status: {ui:All}, {ui:Pinned Only}, {ui:Not Submitted}, {ui:Draft} or {ui:Submitted}.'],
        ['launch', [['assign: ', 'Find an assignment'], ['is:pending ', 'What you have not handed in'], ['is:overdue ', 'What is past due']]],
      ] },
      { id: 'detail', title: 'Read the brief', blocks: [
        ['p', 'Click an assignment to see its status, due date and grade, the brief, and any starter files or rubrics with a {ui:Download} button. Files you already saved on Moodle are listed under **Saved on Moodle**, and your lecturer\'s comments appear under **Instructor Feedback**.'],
        ['table', ['Status', 'Means'], [
          ['**Not Submitted**', 'Nothing handed in yet. In red with the time left when it is due within 48 hours, or **Overdue**.'],
          ['**Draft**', 'Your work is on Moodle as a draft, not yet submitted.'],
          ['**Submitted**', 'Handed in for grading.'],
          ['**Graded**', 'Marked, with the grade shown.'],
          ['**Info Only**', 'This item does not take submissions.'],
        ]],
      ] },
      { id: 'submit', title: 'Hand in your work', blocks: [
        ['steps', [
          'Under **Your Submission**, drag files onto the page, or press {ui:Choose Files…}. They are staged on your computer and nothing is sent yet. Press ✕ to unstage one.',
          'If the assignment wants typed text, write it under **Written Answer**.',
          'Press {ui:Save Draft to Moodle} to upload what you staged as a draft on Moodle. The status becomes **Draft**. An assignment without drafts has no such button.',
          'When you are ready, press {ui:Submit for Grading…}. Read the summary, tick the statement that this is your own work, and press {ui:Submit Assignment}.',
        ]],
        ['p', 'If you staged files without saving a draft, {ui:Submit Assignment} uploads them as a draft first, then submits.'],
        ['warn', 'Staged files and typed text only live in PolyKit until you save a draft. If you quit before then, stage them again.', 'Save a draft early'],
        ['note', 'Submitting can only happen from that confirmation, with the box ticked. AI apps connected through [[ai-mcp|MCP]] can read assignments but cannot save drafts or submit.', 'Nothing submits by accident'],
      ] },
      { id: 'plan', title: 'Plan around it', blocks: [
        ['cards', [
          ['check', 'Plan It', 'Opens the assignment as a task beside the page: choose a day to do it, set a reminder, add a checklist, notes and links. Assignments are in **Tasks** and the **Calendar** by themselves.'],
          ['calendar', '+ Calendar', 'Adds the deadline to Outlook, Google Calendar or an .ics file, whichever you chose in Settings.'],
          ['spark', '☆ Pin', 'Keeps it at the top of the list and on the **Pinned Assignments** strip on Today.'],
          ['bridge', 'Copy AI Prompt', 'Copies a prompt for your AI app that loads the brief and starter files through PolyKit and helps you work through it. You still submit yourself.'],
        ]],
        ['p', 'Want a desktop reminder? Turn on **Moodle Assignment Deadlines** in Settings, under Notifications.'],
      ] },
    ],
    related: ['tasks', 'moodle-courses', 'calendar', 'ai-mcp'],
  },
  {
    id: 'quizzes-grades',
    group: 'coursework',
    title: 'Quizzes, grades and messages',
    kicker: 'The rest of Moodle',
    icon: 'chart',
    summary: 'See every quiz with its open and close times and your attempts, turn past attempts into study cards, check your grades, read announcements and keep up with LMS messages.',
    open: { view: 'moodle', label: 'Open Moodle Hub' },
    keywords: ['quiz', 'grades', 'forum', 'messages', 'inbox', 'attempts', 'announcements', 'notifications', 'question bank', 'import'],
    sections: [
      { id: 'quizzes', title: 'Quizzes', blocks: [
        ['p', 'Press {ui:Quizzes} in Moodle Hub, or {key:Alt+3}. The left side lists your courses with how many quizzes are open, and the right side shows a card for each quiz. Switch between {ui:All Quizzes}, {ui:Open & Upcoming} and {ui:Closed}.'],
        ['p', 'A pill on each card tells you whether it is open now, closing soon, opening later or closed. Each card also shows the time limit and how many attempts you get. Press {ui:Attempts} to see each attempt with its state, date and score, and your best grade.'],
        ['p', '{ui:Plan It} opens the quiz as a task beside the page, to choose a day to prepare or set a reminder, and {ui:Calendar} sends the close time to your calendar. You take the quiz itself on Moodle with {ui:Open in Moodle ↗}.'],
        ['launch', [['quiz: ', 'Find a quiz']]],
        ['tip', 'Turn on **Moodle Quizzes Closing Soon** in Settings, under Notifications, for a desktop alert before an open quiz closes. It is off until you turn it on.'],
      ] },
      { id: 'deck', title: 'Turn attempts into study cards', blocks: [
        ['p', 'Your finished attempts are great revision material. PolyKit can copy their questions into a Study Hub deck.'],
        ['steps', [
          'Press {ui:+ Send to Deck} on a quiz card, on one attempt, or on a quiz inside a course.',
          'In **Build Question Bank from Quizzes**, pick the course and press {ui:Load Quizzes & Attempts}.',
          'Tick the attempts you want, or {ui:Select All}.',
          'Choose {ui:Add to Existing Deck} or {ui:Create New Deck}, then press {ui:Import Selected Attempts}.',
        ]],
        ['p', 'PolyKit tells you how many questions it added and skipped, then opens the deck in Study Hub. Leave **Skip duplicates & enrich ungraded questions automatically** ticked to avoid repeats when you import several attempts.'],
        ['note', 'Attempts whose review is turned off on Moodle are skipped. The default deck choice comes from **Quiz Import Behavior** in Settings, under Study.'],
      ] },
      { id: 'grades', title: 'Grades', blocks: [
        ['p', 'Press {ui:Grades}, or {key:Alt+4}. Pick **All Courses** or one course on the left to see each graded item with its grade and percentage. Press {ui:Refresh} for the latest.'],
        ['p', 'The same breakdown sits in each course under {ui:Course Grades}.'],
      ] },
      { id: 'announcements', title: 'Announcements', blocks: [
        ['p', 'Press {ui:Announcements}, or {key:Alt+5}, for the latest posts from your current courses\' announcement forums, each marked with its course colour.'],
      ] },
      { id: 'inbox', title: 'Inbox', blocks: [
        ['p', 'Press {ui:Inbox}, or {key:Alt+6}. Switch between {ui:Messages} and {ui:Notifications} at the top.'],
        ['list', [
          '**Messages**: your Moodle conversations, shown by people\'s real names, with an unread count. Opening one marks it read. Type in {ui:Send a Moodle message...} and press Enter or {ui:Send}.',
          '**Notifications**: Moodle\'s alerts, with {ui:Open ↗} where an alert links somewhere, and {ui:Mark All Read}.',
          'To message someone new, open their course, go to {ui:Participants} and press {ui:Message}.',
        ]],
        ['warn', 'Pressing Enter in a conversation sends the message to Moodle straight away. There is no confirm step.'],
      ] },
    ],
    related: ['decks', 'moodle-courses', 'today-widgets'],
  },
    {
      "id": "moodle-addon-logins",
      "group": "developers",
      "title": "Extending the Moodle sign-in",
      "kicker": "Moodle addon",
      "icon": "key",
      "summary": "Add a campus preset to the Moodle sign-in window, or finish a single sign-on for it.",
      "keywords": [
        "moodle",
        "login",
        "sso",
        "preset",
        "campus",
        "token",
        "addon"
      ],
      "sections": [
        {
          "id": "preset",
          "title": "Add a campus preset",
          "blocks": [
            [
              "p",
              "The Moodle addon provides the `lms.loginProviders` capability in the app window. A preset appears as a button in its sign-in window, beside **Any Moodle site**, and fills in your site address."
            ],
            [
              "code",
              "app.js",
              "api.capabilities.when('lms.loginProviders', (moodle) => moodle.register({\n  id: 'myuni',\n  label: 'My University',\n  url: 'https://moodle.myuni.edu',\n  lockUrl: true,\n  default: true,\n}));"
            ],
            [
              "table",
              [
                "Field",
                "What it does"
              ],
              [
                [
                  "`id`, `label`",
                  "A unique id and the name on the button."
                ],
                [
                  "`url`",
                  "The Moodle site address the preset fills in."
                ],
                [
                  "`description`",
                  "A line above the form, such as which password to use."
                ],
                [
                  "`fields`",
                  "Which of `username`, `password` and `token` to show. All three without it."
                ],
                [
                  "`signIn(form)`",
                  "Your own sign-in, run instead of Moodle's. `form` holds `moodleUrl`, `username`, `password` and `token`. Leave Moodle connected (`completeLogin` of `lms.moodle`) and return `{ success: true }`, or `{ success: false, message }`."
                ],
                [
                  "`lockUrl`",
                  "Keeps the address from being edited."
                ],
                [
                  "`default`",
                  "Chosen when nobody has signed in yet."
                ]
              ]
            ]
          ]
        },
        {
          "id": "sso",
          "title": "Single sign-on through the Moodle app launch",
          "blocks": [
            [
              "p",
              "Many single sign-on sites still let the Moodle mobile app in. The app opens `admin/tool/mobile/launch.php`, the user signs in on the university's own page, and Moodle redirects to `moodlemobile://token=…` with the token. Your main module can do the same, then hand the token to the Moodle addon with its `lms.moodle` capability."
            ],
            [
              "code",
              "main.js",
              "const crypto = require('crypto');\nconst BASE = 'https://moodle.myuni.edu';\n\nexports.activate = async (api) => {\n  const { BrowserWindow, session } = api.electron;\n\n  api.ipc.handle('sso:signIn', () => new Promise((resolve) => {\n    const passport = crypto.randomBytes(8).toString('hex');\n    const win = new BrowserWindow({\n      width: 480, height: 720, title: 'Sign in',\n      webPreferences: { session: session.fromPartition('myuni-sso'), sandbox: true },\n    });\n    const onUrl = (event, url) => {\n      if (!url.startsWith('moodlemobile://token=')) return;\n      event.preventDefault();\n      // token= base64(\"<signature>:::<token>[:::<privatetoken>]\")\n      const [signature, token] = Buffer.from(url.slice('moodlemobile://token='.length), 'base64').toString('utf8').split(':::');\n      const expected = crypto.createHash('md5').update(BASE + passport).digest('hex');\n      const moodle = api.capabilities.get('lms.moodle');\n      if (signature !== expected || !token) resolve({ success: false, message: 'Sign-in could not be checked.' });\n      else if (!moodle) resolve({ success: false, message: 'Install the Moodle addon first.' });\n      else {\n        api.log.redact(token);\n        resolve(moodle.completeLogin({ baseUrl: BASE, token }));\n      }\n      win.close();\n    };\n    win.webContents.on('will-redirect', onUrl);\n    win.webContents.on('will-navigate', onUrl);\n    win.on('closed', () => resolve({ success: false, message: 'Sign-in was closed.' }));\n    win.loadURL(`${BASE}/admin/tool/mobile/launch.php?service=moodle_mobile_app&passport=${passport}&urlscheme=moodlemobile`);\n  }));\n};"
            ],
            [
              "note",
              "The Moodle site must allow the mobile app (Site administration → Mobile app). Check the signature as shown: it proves the token came from your launch and not from another page."
            ]
          ]
        }
      ],
      "related": [
        "addon-login",
        "addon-main-api"
      ]
    },
  ];
})(typeof window !== 'undefined' ? window : globalThis);
