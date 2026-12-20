// Official Moodle LMS addon renderer entry for PolyKit 4.0+.
// Registers exclusively through PolyKit's general-purpose LMS extension points.
(function attachMoodleAddon(pkRoot) {
  'use strict';

  const HUB_ICON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>';
  const PULL_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/></svg>';
  const TABS = ['courses', 'assignments', 'quizzes', 'grades', 'announcements', 'inbox'];

  pkRoot.PolyKitAddons.register('moodle', async (api) => {
    const loginProviders = [];
    let auth = { authenticated: false, baseUrl: '', userInfo: null };
    let cache = { courses: [], assignments: [], assessments: [], grades: [], announcements: [], updates: [], teachers: [] };
    let activeTab = 'courses';

    const statusRes = await api.invoke('status').catch(() => null);
    if (statusRes?.success) auth = statusRes;
    const cachedRes = await api.invoke('cached').catch(() => null);
    if (cachedRes?.success && cachedRes.data) cache = { ...cache, ...cachedRes.data };

    const openConnectSheet = () =>
      api.ui.sheet({
        title: 'Connect Moodle',
        text: 'Enter your Moodle site address and sign in with your username/password or a security token.',
        html: `
          <form class="moodle-login-form" id="pk-moodle-login-form">
            <input class="input" name="baseUrl" type="url" placeholder="https://moodle.youruniversity.edu" value="${String(auth.baseUrl || '').replace(/"/g, '&quot;')}" required />
            <input class="input" name="username" type="text" placeholder="Username" />
            <input class="input" name="password" type="password" placeholder="Password" />
            <input class="input" name="token" type="password" placeholder="Or Moodle security token" />
          </form>`,
        buttons: [
          { label: 'Cancel', value: null },
          {
            label: 'Connect',
            primary: true,
            value: async () => {
              const form = pkRoot.document?.getElementById('pk-moodle-login-form');
              if (!form) return null;
              const fd = new FormData(form);
              const res = await api.invoke('saveLogin', {
                baseUrl: fd.get('baseUrl'),
                username: fd.get('username'),
                password: fd.get('password'),
                token: fd.get('token'),
              });
              if (!res?.success) {
                api.toast(res?.message || 'Could not connect to Moodle.');
                return undefined;
              }
              auth = { authenticated: true, baseUrl: res.baseUrl, userInfo: res.userInfo };
              api.status.refresh();
              api.render();
              api.toast('Connected to Moodle.');
              await api.invoke('sync');
              return true;
            },
          },
        ],
      });

    // Shared Coursework Hub view with extension capability for campus addons.
    const hubSection = api.views.add({
      id: 'moodle',
      title: 'Moodle Hub',
      navLabel: 'Moodle Hub',
      layout: 'full',
      workspaceTab: true,
      role: 'coursework-hub',
      icon: HUB_ICON,
      spotlight: TABS.map((t) => ({ label: `Moodle ${t[0].toUpperCase()}${t.slice(1)}` })),
      html: `
        <div class="moodle-hub-shell">
          <div class="moodle-subbar">
            ${TABS.map((t) => `<button type="button" class="moodle-tab-btn${t === 'courses' ? ' active' : ''}" data-moodle-tab="${t}">${t[0].toUpperCase()}${t.slice(1)}</button>`).join('')}
          </div>
          <div class="moodle-tab-body" id="pk-moodle-hub-body"></div>
        </div>`,
      onShow: () => {
        const body = hubSection.querySelector('#pk-moodle-hub-body');
        if (!body) return;
        if (!auth.authenticated) {
          body.innerHTML = `<div class="card moodle-empty"><h3>Connect your Moodle site</h3><p>Sign in to view courses, assignments, grades, quizzes, and offline materials.</p><button type="button" class="btn btn-primary" data-connect-moodle>Connect Moodle</button></div>`;
          body.querySelector('[data-connect-moodle]')?.addEventListener('click', openConnectSheet);
          return;
        }
        body.innerHTML = `<div class="card"><div class="section-heading">${activeTab[0].toUpperCase()}${activeTab.slice(1)}</div><p class="pk-muted-text">${cache.courses.length} course(s) synced.</p></div>`;
      },
    });

    const showTab = (tab) => {
      activeTab = TABS.includes(tab) ? tab : 'courses';
      api.views.show('moodle');
    };

    // Expose generic capabilities for campus addons (e.g. polykit-polytechnic-addon).
    api.capabilities.provide('coursework-hub', {
      id: 'moodle',
      showTab,
      openConnect: openConnectSheet,
    });
    api.capabilities.provide('lms.loginProviders', {
      register(provider) {
        if (!provider?.id) return () => {};
        loginProviders.push(provider);
        return () => {
          const at = loginProviders.indexOf(provider);
          if (at >= 0) loginProviders.splice(at, 1);
        };
      },
      list: () => loginProviders.slice(),
    });

    // Normalized multi-LMS coursework data provider.
    api.coursework.registerProvider({
      id: 'moodle',
      label: 'Moodle',
      capabilities: ['courses', 'assignments', 'assessments', 'grades', 'announcements', 'updates', 'teachers', 'materials', 'messages', 'quizzes'],
      getData: (kind) => (Array.isArray(cache[kind]) ? cache[kind] : []),
      openItem: () => showTab('courses'),
    });

    // Account card in Settings -> Accounts + sidebar connection chip.
    api.accounts.register({
      id: 'moodle',
      label: 'Moodle',
      description: 'Connect any Moodle site with mobile web services enabled.',
      isConnected: () => Boolean(auth.authenticated),
      statusLabel: () => (auth.authenticated ? 'Connected' : 'Not connected'),
      openConnect: openConnectSheet,
      signOut: async () => {
        await api.invoke('logout');
      },
    });

    api.status.add({
      id: 'moodle',
      label: (online) => (online ? 'Moodle · Connected' : 'Moodle · Not connected'),
      isOnline: () => Boolean(auth.authenticated),
      title: 'Moodle status — click to connect or manage',
      onClick: () => (auth.authenticated ? api.views.show('moodle') : openConnectSheet()),
    });

    // Study Hub action slots — restores "Pull Quiz" cleanly without core hardcoding!
    const openQuizImporter = () => {
      if (!auth.authenticated) {
        api.toast('Connect Moodle first to import quizzes.');
        return openConnectSheet();
      }
      return api.ui.sheet({
        title: 'Pull Moodle Quizzes',
        text: 'Select a course and quiz attempts to import into Study Hub.',
        buttons: [{ label: 'Close', value: null, primary: true }],
      });
    };

    api.study.addImportSource({
      id: 'quiz-bank',
      label: 'Moodle Quizzes',
      description: 'Import finished Moodle quiz attempts into a Study Hub deck.',
      open: openQuizImporter,
    });

    for (const [surface, id, label, order] of [
      ['study.sidebar.create', 'pull-quiz', 'Pull Quiz', 20],
      ['study.ribbon.study', 'pull-quizzes', 'Pull Quizzes', 30],
      ['study.overview.empty', 'pull-quiz-empty', 'Pull Quiz', 20],
      ['study.decks.empty', 'pull-moodle-quizzes', '+ Pull Moodle Quizzes', 20],
    ]) {
      api.surfaces.addAction({
        surface,
        id,
        label,
        title: 'Pull quiz questions from Moodle',
        icon: PULL_ICON,
        order,
        run: openQuizImporter,
      });
    }

    // Named Spotlight scopes & course dictionary for natural-language task/note parsing.
    for (const [id, aliases, label] of [
      ['assign', ['assignment', 'assignments', 'hw', 'homework'], 'Assignments'],
      ['quiz', ['quizzes'], 'Quizzes'],
      ['course', ['courses'], 'Courses'],
      ['materials', ['material'], 'Course Materials'],
    ]) {
      api.spotlight.addScope({
        id,
        aliases,
        label,
        description: `Search Moodle ${label.toLowerCase()}.`,
        search: (query) => {
          const q = String(query || '').toLowerCase();
          const bucket = id === 'course' ? cache.courses : id === 'quiz' ? cache.assessments : cache.assignments;
          return (bucket || [])
            .filter((item) => !q || String(item.title || item.name || item.fullname || '').toLowerCase().includes(q))
            .slice(0, 12)
            .map((item) => ({
              label: item.title || item.name || item.fullname || 'Untitled',
              sub: item.courseCode || item.course_shortname || 'Moodle',
              badge: label,
              action: () => showTab(id === 'quiz' ? 'quizzes' : id === 'assign' ? 'assignments' : 'courses'),
            }));
        },
      });
    }
    api.spotlight.addCourseProvider(() =>
      (cache.courses || []).map((c) => ({ code: c.shortname || c.code || '', title: c.fullname || c.title || '', id: String(c.id || '') }))
    );

    // Sync lifecycle hooks.
    api.sync.onHydrate(async () => {
      const res = await api.invoke('cached').catch(() => null);
      if (res?.success && res.data) cache = { ...cache, ...res.data };
    });
    api.sync.register(async () => {
      if (!auth.authenticated) return;
      const res = await api.invoke('sync').catch(() => null);
      if (res?.success && res.data) cache = { ...cache, ...res.data };
    });

    // Live updates from main module.
    api.on('auth-changed', (next) => {
      auth = next || { authenticated: false, baseUrl: '', userInfo: null };
      api.status.refresh();
      api.render();
    });
    api.on('coursework-updated', (next) => {
      if (next && typeof next === 'object') {
        cache = { ...cache, ...next };
        api.render();
      }
    });

    // MCP tool cards on AI Integration & MCP page.
    for (const [name, description] of [
      ['polykit_moodle_courses', 'Courses, dashboard, announcements and notifications (read-only)'],
      ['polykit_moodle_assignments', 'Assignments and starter files (read-only)'],
      ['polykit_moodle_materials', 'List, search, read and download course files (read-only)'],
      ['polykit_moodle_assessments', 'Quizzes, attempts and grades (read-only)'],
    ]) {
      api.mcp.addToolCard({ name, description });
    }
  });
})(typeof window !== 'undefined' ? window : globalThis);
