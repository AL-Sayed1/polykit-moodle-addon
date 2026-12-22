// Official Moodle LMS addon renderer entry for PolyKit 4.0+.
// Wires the complete v3.1.0 Moodle Hub UI, all 11 feature modules, and 4 modals
// strictly through PolyKit's general-purpose addon APIs (zero core coupling).
(function attachMoodleAddon(pkRoot) {
  'use strict';

  const HUB_ICON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>';
  const PULL_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/></svg>';
  const TABS = ['courses', 'assignments', 'quizzes', 'grades', 'announcements', 'inbox'];

  const esc = (s) => (pkRoot.PolyKitEscape?.esc ? pkRoot.PolyKitEscape.esc(s) : String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  const safeText = (s, fb = '') => { const v = String(s ?? '').trim(); return v || fb; };
  const formatBytes = (bytes) => {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const idx = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    return `${(n / Math.pow(1024, idx)).toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
  };
  const formatEpoch = (sec) => {
    const n = Number(sec || 0);
    if (!n) return '';
    return new Date(n * 1000).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  };
  const COURSE_PALETTE = [
    'var(--course-c0, #e09132)', 'var(--course-c1, #58b2ba)', 'var(--course-c2, #6f9ceb)',
    'var(--course-c3, #9c88ff)', 'var(--course-c4, #e17055)', 'var(--course-c5, #47b881)',
    'var(--course-c6, #d978a6)', 'var(--course-c7, #c2a04f)',
  ];
  const courseColor = (key) => {
    const s = String(key || 'course');
    let h = 0;
    for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return COURSE_PALETTE[h % COURSE_PALETTE.length];
  };
  const instructorInitials = (name) => {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    return (parts.length >= 2 ? parts[0][0] + parts[parts.length - 1][0] : parts[0].slice(0, 2)).toUpperCase();
  };
  const humanStatusLabel = (a) => {
    const st = a?.submission_status?.status || a?.status || '';
    if (st === 'submitted') return 'Submitted';
    if (st === 'draft') return 'Draft';
    if (a?.is_overdue) return 'Overdue';
    return 'Not Submitted';
  };
  const statusPill = (a) => {
    const label = humanStatusLabel(a);
    const cls = label === 'Submitted' ? 'pill-submitted' : label === 'Draft' ? 'pill-draft' : label === 'Overdue' ? 'pill-overdue' : 'pill-upcoming';
    return `<span class="pill ${cls}">${esc(label)}</span>`;
  };
  const copyText = async (text) => {
    try { await pkRoot.navigator?.clipboard?.writeText?.(String(text || '')); return true; } catch { return false; }
  };

  pkRoot.PolyKitAddons.register('moodle', async (api) => {
    const doc = pkRoot.document;
    const $ = (id) => doc?.getElementById(id) || null;
    const loginProviders = [];
    let auth = { authenticated: false, baseUrl: '', userInfo: null };
    let cache = { courses: [], assignments: [], assessments: [], grades: [], announcements: [], updates: [], materials: [], teachers: [] };
    let webLinkEl = null;

    const statusRes = await api.invoke('status').catch(() => null);
    if (statusRes?.success) auth = statusRes;
    const cachedRes = await api.invoke('cached').catch(() => null);
    if (cachedRes?.success && cachedRes.data) cache = { ...cache, ...cachedRes.data };

    const updateWebLink = () => {
      if (webLinkEl) { webLinkEl.remove(); webLinkEl = null; }
      if (auth.authenticated && auth.baseUrl) {
        try {
          webLinkEl = api.links.add({
            label: 'Moodle Web',
            url: auth.baseUrl,
            title: `Open ${auth.baseUrl} in your browser`,
          });
        } catch {}
      }
    };
    updateWebLink();

    const state = {
      view: 'moodle',
      moodleAuth: Boolean(auth.authenticated),
      moodleUrl: auth.baseUrl || '',
      user: auth.userInfo || null,
      moodleTab: 'courses',
      courses: Array.isArray(cache.courses) ? cache.courses : [],
      allCourses: Array.isArray(cache.courses) ? cache.courses : [],
      assignments: Array.isArray(cache.assignments) ? cache.assignments : [],
      quizzes: Array.isArray(cache.assessments) ? cache.assessments : [],
      grades: Array.isArray(cache.grades) ? cache.grades : [],
      announcements: Array.isArray(cache.announcements) ? cache.announcements : [],
      selectedCourseId: null,
      selectedAssignId: null,
      selectedQuizId: null,
      selectedGradesCourseId: null,
      selectedConversationId: null,
      activeCourseContext: null,
      pendingSubmitAssignId: null,
      pendingCourseForumId: 0,
      pendingCourseForumCmid: 0,
      inboxMode: 'messages',
      inboxSearch: '',
      stale: new Set(),
      stagedFilesByAssign: new Map(),
      onlineTextByAssign: new Map(),
      courseSectionHtmlCache: new Map(),
      courseWorkspaceTabById: new Map(),
      favouriteCourseIds: new Set(),
      pinnedIds: [],
      todos: [],
      studyDecks: [],
      studyNeedsRefresh: false,
      settings: {},
      vaultStatus: null,
      courseTeachersByCourseId: {},
      notifications: { notifications: [], conversations: [] },
      dashboard: null,
    };

    const syncStateFromAuthAndCache = () => {
      state.moodleAuth = Boolean(auth.authenticated);
      state.moodleUrl = auth.baseUrl || '';
      state.user = auth.userInfo || null;
      state.courses = Array.isArray(cache.courses) ? cache.courses : [];
      state.allCourses = state.courses;
      state.assignments = Array.isArray(cache.assignments) ? cache.assignments : [];
      state.quizzes = Array.isArray(cache.assessments) ? cache.assessments : [];
      state.grades = Array.isArray(cache.grades) ? cache.grades : [];
      state.announcements = Array.isArray(cache.announcements) ? cache.announcements : [];
    };

    // Hydrate OfflineVault status for Keep Offline buttons.
    if (pkRoot.polykit?.vault?.status) {
      pkRoot.polykit.vault.status().then((vs) => {
        if (vs?.success) state.vaultStatus = vs;
      }).catch(() => {});
    }

    // Build proxy polykit.moodle.* adapter backed by addon IPC.
    const moodleInvokeAdapter = new Proxy({
      getPathForFile: (file) => (pkRoot.polykit?.files?.getPathForFile ? pkRoot.polykit.files.getPathForFile(file) : (file?.path || '')),
    }, {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (typeof prop !== 'string') return undefined;
        return (...args) => api.invoke(prop, ...args);
      },
    });
    const polykitAdapter = Object.assign({}, pkRoot.polykit || {}, { moodle: moodleInvokeAdapter });

    // A campus preset from lms.loginProviders: { id, label, description?, url?, lockUrl?, fields?, default?, signIn? }.
    const LOGIN_FIELDS = ['username', 'password', 'token'];
    const loginPreset = (provider) => {
      const signIn = typeof provider.signIn === 'function' ? provider.signIn : null;
      const fields = Array.isArray(provider.fields) ? LOGIN_FIELDS.filter((f) => provider.fields.includes(f)) : LOGIN_FIELDS;
      return {
        ...provider,
        id: String(provider.id),
        label: String(provider.label || provider.id),
        description: String(provider.description || ''),
        // Only a preset with its own sign-in can ask for nothing (a single sign-on button).
        fields: fields.length || signIn ? fields : LOGIN_FIELDS,
        signIn,
      };
    };
    const sameSite = (a, b) => String(a || '').replace(/\/+$/, '').toLowerCase() === String(b || '').replace(/\/+$/, '').toLowerCase();

    // Expose connect sheet (reading campus presets from lms.loginProviders!).
    const openConnectSheet = (preset = null) => {
      let current = preset
        || (auth.baseUrl ? loginProviders.find((p) => sameSite(p.url, auth.baseUrl)) : loginProviders.find((p) => p.default))
        || null;
      // "Any Moodle site" is the way back from a preset that locks the address or hides fields.
      const presetsHtml = loginProviders.length
        ? `<div class="moodle-login-presets">${[null, ...loginProviders].map((p, idx) => `<button type="button" class="btn btn-sm${current === p ? ' btn-primary' : ''}" data-moodle-preset="${idx - 1}">${esc(p ? p.label : 'Any Moodle site')}</button>`).join('')}</div>`
        : '';
      const activeUrl = current?.url || auth.baseUrl || '';
      const signedIn = Boolean(auth.authenticated && auth.userInfo);
      const accountHtml = signedIn
        ? `<div class="moodle-login-account">
            <span class="moodle-login-account-name">Signed in as ${esc(auth.userInfo.fullname || auth.userInfo.username || 'Moodle user')}</span>
            <span class="moodle-login-account-sub">${esc([auth.userInfo.username, auth.baseUrl].filter(Boolean).join(' · '))}</span>
          </div>`
        : '';
      let authMode = 'password';
      let busy = false;
      let primaryBtn = null;

      const setError = (msg) => {
        const el = $('pk-moodle-login-error');
        if (!el) return;
        if (msg) {
          el.textContent = msg;
          el.classList.remove('hidden');
        } else {
          el.textContent = '';
          el.classList.add('hidden');
        }
      };

      const runOpen = async () => {
        return api.ui.sheet({
          title: signedIn ? 'Moodle account' : 'Connect Moodle',
          text: signedIn ? 'Sign in again to renew your session or switch accounts.' : '',
          html: `
            ${accountHtml}
            ${presetsHtml}
            <p id="pk-moodle-login-note" class="moodle-login-hint"></p>
            <div id="pk-moodle-login-error" class="moodle-login-error hidden" role="alert"></div>
            <form class="moodle-login-form" id="pk-moodle-login-form" novalidate>
              <label class="moodle-login-field">
                <span class="field-label">Moodle site</span>
                <input class="input" name="baseUrl" type="url" placeholder="https://moodle.youruniversity.edu" value="${esc(activeUrl)}" autocomplete="url" required />
              </label>
              <div id="pk-moodle-cred-fields" class="moodle-login-group">
                <label class="moodle-login-field" id="pk-moodle-user-field">
                  <span class="field-label">Username</span>
                  <input class="input" name="username" type="text" placeholder="Student ID or username" autocomplete="username" />
                </label>
                <label class="moodle-login-field" id="pk-moodle-pass-field">
                  <div class="moodle-login-field-head">
                    <span class="field-label">Password</span>
                    <button type="button" class="btn btn-ghost btn-xs" id="pk-moodle-toggle-pass">Show</button>
                  </div>
                  <input class="input" id="pk-moodle-pass-input" name="password" type="password" placeholder="••••••••" autocomplete="current-password" />
                </label>
              </div>
              <div id="pk-moodle-token-fields" class="moodle-login-group hidden">
                <label class="moodle-login-field">
                  <div class="moodle-login-field-head">
                    <span class="field-label">Security token</span>
                    <button type="button" class="btn btn-ghost btn-xs" id="pk-moodle-toggle-token">Show</button>
                  </div>
                  <input class="input mono" id="pk-moodle-token-input" name="token" type="password" placeholder="Paste your Moodle Mobile token" autocomplete="off" />
                </label>
                <p class="moodle-login-hint">For SSO / Microsoft login sites: open Moodle → Preferences → Security keys and copy the <strong>Moodle mobile web service</strong> token.</p>
              </div>
              <div class="moodle-login-switch-row" id="pk-moodle-switch-row">
                <button type="button" class="moodle-login-link" id="pk-moodle-switch-mode">Use a security token instead (SSO sites)</button>
              </div>
              <p class="moodle-login-privacy" id="pk-moodle-login-privacy">Your password is never stored — PolyKit exchanges it once for a local Moodle Mobile token.</p>
            </form>`,
          buttons: [
            { label: 'Cancel', value: null },
            {
              label: signedIn ? 'Sign in again' : 'Connect',
              primary: true,
              value: async () => {
                if (busy) return undefined;
                const form = $('pk-moodle-login-form');
                if (!form) return null;
                setError('');
                const fd = new FormData(form);
                const baseUrl = String(fd.get('baseUrl') || '').trim();
                const username = authMode === 'password' ? String(fd.get('username') || '').trim() : '';
                const password = authMode === 'password' ? String(fd.get('password') || '') : '';
                const token = authMode === 'token' ? String(fd.get('token') || '').trim() : '';
                if (!baseUrl && !current?.signIn) {
                  setError('Enter your Moodle site address.');
                  form.querySelector('input[name="baseUrl"]')?.focus();
                  return undefined;
                }
                const shown = current?.fields || LOGIN_FIELDS;
                const missing = authMode === 'password'
                  ? ['username', 'password'].filter((f) => shown.includes(f) && !(f === 'username' ? username : password))
                  : [];
                if (missing.length) {
                  setError(missing.length === 2 ? 'Enter both your username and password.' : `Enter your ${missing[0]}.`);
                  form.querySelector(`input[name="${missing[0]}"]`)?.focus();
                  return undefined;
                }
                if (authMode === 'token' && shown.includes('token') && !token) {
                  setError('Paste your Moodle security token.');
                  $('pk-moodle-token-input')?.focus();
                  return undefined;
                }
                busy = true;
                const origLabel = primaryBtn?.textContent || (signedIn ? 'Sign in again' : 'Connect');
                if (primaryBtn) {
                  primaryBtn.disabled = true;
                  primaryBtn.textContent = 'Connecting…';
                }
                let loginRes;
                try {
                  if (current?.signIn) {
                    // The preset signs in itself (single sign-on, say) and leaves Moodle connected.
                    loginRes = (await current.signIn({ moodleUrl: baseUrl, username, password, token })) || {};
                    if (loginRes.success) {
                      const status = await api.invoke('status');
                      loginRes = status?.authenticated
                        ? { success: true, baseUrl: status.baseUrl, userInfo: status.userInfo }
                        : { success: false, message: `${current.label} finished signing in, but Moodle is not connected.` };
                    }
                  } else {
                    loginRes = await api.invoke('saveLogin', { baseUrl, username, password, token });
                  }
                } catch (err) {
                  loginRes = { success: false, message: err?.message || 'Could not connect to Moodle.' };
                } finally {
                  busy = false;
                  if (primaryBtn) {
                    primaryBtn.disabled = false;
                    primaryBtn.textContent = origLabel;
                  }
                }
                if (!loginRes?.success) {
                  setError(loginRes?.message || 'Could not connect to Moodle.');
                  return undefined;
                }
                auth = { authenticated: true, baseUrl: loginRes.baseUrl, userInfo: loginRes.userInfo };
                syncStateFromAuthAndCache();
                updateWebLink();
                api.status.refresh();
                api.render();
                updateAuthGate();
                api.toast('Connected to Moodle.');
                // Sync in the background so the login sheet closes immediately.
                api.invoke('sync', { force: true })
                  .then((synced) => {
                    if (synced?.success && synced.data) {
                      cache = { ...cache, ...synced.data };
                      syncStateFromAuthAndCache();
                      api.render();
                      features.moodleLayout?.switchMoodleTab(state.moodleTab || 'courses');
                    }
                  })
                  .catch(() => {});
                return true;
              },
            },
          ],
        });
      };
      // Wire form interactions right after sheet mounts in DOM.
      setTimeout(() => {
        const form = $('pk-moodle-login-form');
        const sheet = form?.closest('.pk-sheet');
        primaryBtn = sheet?.querySelector('.pk-sheet-actions .btn-primary') || null;
        form?.addEventListener('submit', (e) => {
          e.preventDefault();
          primaryBtn?.click();
        });
        form?.addEventListener('input', () => setError(''));

        const wireToggle = (btnId, inputId) => {
          const btn = $(btnId);
          const inp = $(inputId);
          if (!btn || !inp) return;
          btn.addEventListener('click', () => {
            const show = inp.type === 'password';
            inp.type = show ? 'text' : 'password';
            btn.textContent = show ? 'Hide' : 'Show';
          });
        };
        wireToggle('pk-moodle-toggle-pass', 'pk-moodle-pass-input');
        wireToggle('pk-moodle-toggle-token', 'pk-moodle-token-input');

        const switchBtn = $('pk-moodle-switch-mode');
        const credGroup = $('pk-moodle-cred-fields');
        const tokenGroup = $('pk-moodle-token-fields');
        const shown = () => current?.fields || LOGIN_FIELDS;
        // Which of the username, password and token boxes are on screen, for the chosen preset and mode.
        const showFields = () => {
          const fields = shown();
          const hasPassword = fields.includes('username') || fields.includes('password');
          const hasToken = fields.includes('token');
          if (!hasToken) authMode = 'password';
          else if (!hasPassword) authMode = 'token';
          credGroup?.classList.toggle('hidden', authMode !== 'password' || !hasPassword);
          tokenGroup?.classList.toggle('hidden', authMode !== 'token');
          $('pk-moodle-user-field')?.classList.toggle('hidden', !fields.includes('username'));
          $('pk-moodle-pass-field')?.classList.toggle('hidden', !fields.includes('password'));
          $('pk-moodle-switch-row')?.classList.toggle('hidden', !(hasPassword && hasToken));
          if (switchBtn) {
            switchBtn.textContent = authMode === 'password'
              ? 'Use a security token instead (SSO sites)'
              : 'Use username and password instead';
          }
        };
        const showPreset = () => {
          const urlInput = form?.querySelector('input[name="baseUrl"]');
          if (urlInput) urlInput.readOnly = Boolean(current?.lockUrl && current?.url);
          const note = $('pk-moodle-login-note');
          if (note) note.textContent = current?.description || (signedIn ? '' : 'Sign in to your university’s Moodle site.');
          // The note about the password is true of PolyKit's own sign-in, when it asks for one.
          $('pk-moodle-login-privacy')?.classList.toggle('hidden', Boolean(current?.signIn) || !shown().includes('password'));
          showFields();
        };

        switchBtn?.addEventListener('click', () => {
          authMode = authMode === 'password' ? 'token' : 'password';
          showFields();
          setError('');
          (authMode === 'token' ? $('pk-moodle-token-input') : form?.querySelector('input[name="username"]'))?.focus();
        });

        doc?.querySelectorAll('[data-moodle-preset]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const previous = current;
            current = loginProviders[Number(btn.dataset.moodlePreset)] || null;
            authMode = 'password';
            doc?.querySelectorAll('[data-moodle-preset]').forEach((b) => b.classList.toggle('btn-primary', b === btn));
            const urlInput = form?.querySelector('input[name="baseUrl"]');
            if (urlInput && current?.url) urlInput.value = current.url;
            else if (urlInput && !current && previous?.url === urlInput.value) urlInput.value = auth.baseUrl || '';
            setError('');
            showPreset();
          });
        });
        showPreset();

        // Focus username if site URL is already filled.
        if (activeUrl && form) {
          form.querySelector('input[name="username"]')?.focus();
        }
      }, 20);
      return runOpen();
    };

    // Mount exact v3.1.0 Moodle Hub inner markup and 4 modals.
    const markup = pkRoot.__PolyKitMoodleMarkup || { hubHtml: '<div class="moodle-subbar"></div>', modalsHtml: '' };
    const hubSection = api.views.add({
      id: 'moodle',
      title: 'Moodle Hub',
      navLabel: 'Moodle Hub',
      layout: 'full',
      workspaceTab: true,
      role: 'coursework-hub',
      icon: HUB_ICON,
      spotlight: TABS.map((t) => ({ label: `Moodle ${t[0].toUpperCase()}${t.slice(1)}`, run: () => showTab(t) })),
      html: markup.hubHtml,
      onShow: () => {
        updateAuthGate();
        if (auth.authenticated) {
          features.moodleLayout?.switchMoodleTab(state.moodleTab || 'courses');
        }
      },
      onHide: () => {
        features.moodleLayout?.moodleViewHidden?.();
      },
    });

    // Inject the 4 Moodle modal sheets directly into document.body (outside #view-moodle).
    const MODAL_IDS = ['submit-confirm-sheet', 'doc-preview-sheet', 'message-user-sheet', 'quiz-bank-picker-sheet'];
    if (doc?.body && markup.modalsHtml) {
      for (const mid of MODAL_IDS) doc.getElementById(mid)?.remove();
      const holder = doc.createElement('div');
      holder.innerHTML = markup.modalsHtml;
      for (const child of [...holder.children]) {
        doc.body.appendChild(child);
      }
    }

    // Build Moodle-private feature context and instantiate all 11 v3.1.0 modules.
    const features = {};
    const moodleApi = {
      polykit: polykitAdapter,
      $,
      state,
      esc,
      safeText,
      formatBytes,
      formatEpoch,
      courseColor,
      instructorInitials,
      humanStatusLabel,
      statusPill,
      copyText,
      toast: (msg) => api.toast(String(msg ?? '')),
      switchView: (view) => api.views.show(view),
      renderDashboard: () => api.render(),
      renderDashboardTodos: () => api.render(),
      renderDeskCompanionCard: () => api.render(),
      updateTasksBadge: () => {},
      wireDynamicTriggers: () => {},
      openSpotlight: (q) => pkRoot.PolyKitFeatures?.get?.('spotlight')?.openSpotlight?.(q),
      loadStudyHub: () => api.views.show('study'),
      loadTasksState: () => Promise.resolve(),
      loadCourseTeachers: async (courseId) => {
        const res = await api.invoke('courseParticipants', courseId, false).catch(() => null);
        if (res?.success && Array.isArray(res.participants)) {
          state.courseTeachersByCourseId[courseId] = res.participants.filter((p) =>
            (p.roles || []).some((r) => /teacher|lecturer|professor|instructor|tutor|manager/i.test(String(r?.shortname || r?.name || r || '')))
          );
        }
        return state.courseTeachersByCourseId[courseId] || [];
      },
      resolveCourseInstructors: (courseId) => state.courseTeachersByCourseId[courseId] || [],
      isPinned: (id) => state.pinnedIds.includes(Number(id)),
      togglePinAssignment: async (id) => {
        const r = await pkRoot.polykit?.tasks?.togglePin?.(Number(id));
        if (r?.success) state.pinnedIds = r.pinnedAssignmentIds || [];
        return r;
      },
      loadMoodleDashboard: async () => {
        const r = await api.invoke('dashboard', false).catch(() => null);
        if (r?.success) state.dashboard = r.dashboard || r;
      },
      wireSplitSidebar: (opts) => api.ui.wireSplitSidebar(opts),
    };

    const moodleCtx = { api: moodleApi, polykit: polykitAdapter, $, state, features };
    const featureOrder = [
      'moodleLayout',
      'moodleContent',
      'moodleActivities',
      'moodleCourses',
      'moodleAssignments',
      'moodleQuizzes',
      'moodleGrades',
      'moodleAnnouncements',
      'moodleInbox',
      'studyQuizImport',
    ];
    for (const name of featureOrder) {
      if (pkRoot.PolyKitFeatures?.has?.(name)) {
        try {
          const inst = pkRoot.PolyKitFeatures.create(name, moodleCtx);
          features[name] = inst || {};
          if (inst && typeof inst === 'object') {
            for (const [k, v] of Object.entries(inst)) {
              if (typeof v === 'function' && !(k in moodleApi)) moodleApi[k] = v;
            }
          }
        } catch (err) {
          console.error(`[moodle-addon] failed to init ${name}:`, err);
        }
      }
    }

    function updateAuthGate() {
      const subbar = $('moodle-subbar');
      const gate = $('moodle-disconnected-pane');
      const gateBtn = $('btn-moodle-pane-login');
      const isAuth = Boolean(auth.authenticated);
      if (subbar) subbar.classList.toggle('hidden', !isAuth);
      if (gate) gate.classList.toggle('hidden', isAuth);
      if (gateBtn && gateBtn.dataset.moodleBound !== '1') {
        gateBtn.dataset.moodleBound = '1';
        gateBtn.addEventListener('click', () => openConnectSheet());
      }
      if (!isAuth) {
        TABS.forEach((t) => $(`mtab-${t}`)?.classList.add('hidden'));
      }
    }

    // Bind Moodle subbar buttons (Refresh + Open in Browser).
    const btnMoodleOpenWeb = $('btn-moodle-open-web');
    if (btnMoodleOpenWeb) {
      btnMoodleOpenWeb.addEventListener('click', () => {
        if (auth.baseUrl) pkRoot.polykit?.window?.openExternal?.(auth.baseUrl);
      });
    }
    const btnMoodleRefresh = $('btn-moodle-refresh');
    if (btnMoodleRefresh) {
      btnMoodleRefresh.addEventListener('click', async () => {
        if (!auth.authenticated) return openConnectSheet();
        btnMoodleRefresh.disabled = true;
        try {
          const res = await api.invoke('sync', { force: true });
          if (res?.success && res.data) {
            cache = { ...cache, ...res.data };
            syncStateFromAuthAndCache();
            api.render();
            features.moodleLayout?.switchMoodleTab(state.moodleTab || 'courses');
            api.toast('Moodle refreshed.');
          } else {
            api.toast(res?.message || 'Refresh failed.');
          }
        } finally {
          btnMoodleRefresh.disabled = false;
        }
      });
    }

    // Keep OfflineVault updates live inside Moodle course workspaces.
    if (pkRoot.polykit?.vault?.onUpdated) {
      pkRoot.polykit.vault.onUpdated((payload) => {
        if (payload?.status) {
          state.vaultStatus = payload.status;
          if (state.view === 'moodle' && state.moodleTab === 'courses' && state.selectedCourseId) {
            features.moodleCourses?.loadCourseMaterials?.(state.selectedCourseId, null, false);
          }
        }
      });
    }

    const hubTabIds = () => features.moodleLayout?.moodleTabIds?.() || TABS;
    const showTab = (tab) => {
      state.moodleTab = hubTabIds().includes(tab) ? tab : 'courses';
      api.views.show('moodle');
      updateAuthGate();
      if (auth.authenticated) {
        features.moodleLayout?.switchMoodleTab(state.moodleTab);
      }
    };

    const openItem = (item = {}) => {
      const kind = String(item.kind || '');
      if (kind === 'assignments') {
        showTab('assignments');
        if (item.id && features.moodleAssignments?.selectAssignment) {
          Promise.resolve(features.moodleAssignments.loadAssignments?.(false)).then(() => {
            features.moodleAssignments.selectAssignment(Number(item.id));
          });
        }
      } else if (kind === 'assessments' || kind === 'quizzes') {
        showTab('quizzes');
      } else if (kind === 'announcements') {
        showTab('announcements');
      } else if (kind === 'grades') {
        showTab('grades');
      } else if (kind === 'messages' || kind === 'inbox') {
        showTab('inbox');
      } else {
        showTab('courses');
        const cid = item.courseId || item.id;
        if (cid && features.moodleCourses?.loadCourseMaterials) {
          features.moodleCourses.loadCourseMaterials(Number(String(cid).replace(/^moodle:/, '')), item.moduleName || null, false);
        }
      }
    };

    // Sub-tab keys (addon.json `shortcuts`, live only on this page). The tab bar is read each time, so tabs
    // that other addons add take the next number.
    const openTabAt = (index) => {
      const ids = features.moodleLayout?.moodleTabIds?.() || TABS;
      const tab = ids[(index + ids.length) % ids.length];
      if (!tab) return;
      state.moodleTab = tab;
      if (auth.authenticated) features.moodleLayout?.switchMoodleTab(tab);
    };
    for (let n = 1; n <= 8; n += 1) {
      api.shortcuts.on(`tab-${n}`, () => {
        if (n <= (features.moodleLayout?.moodleTabIds?.() || TABS).length) openTabAt(n - 1);
      });
    }
    const stepTab = (step) => openTabAt(Math.max(0, (features.moodleLayout?.moodleTabIds?.() || TABS).indexOf(state.moodleTab)) + step);
    api.shortcuts.on('tab-prev', () => stepTab(-1));
    api.shortcuts.on('tab-next', () => stepTab(1));

    // Shared Coursework Hub capability (coexists cleanly with Canvas via multi-provider capabilities).
    api.capabilities.provide('coursework-hub', {
      id: 'moodle',
      label: 'Moodle',
      isConnected: () => Boolean(auth.authenticated),
      hasTab: (tab) => hubTabIds().includes(tab),
      showTab,
      openItem,
      openConnect: () => openConnectSheet(),
      openDocPreview: (opts) => features.moodleContent?.openDocPreview?.(opts),
      refreshAssignments: (force) => features.moodleAssignments?.loadAssignments?.(Boolean(force)),
      refreshView: () => features.moodleLayout?.switchMoodleTab?.(state.moodleTab || 'courses'),
    });

    api.capabilities.provide('lms.loginProviders', {
      register(provider) {
        if (!provider?.id) return () => {};
        const preset = loginPreset(provider);
        loginProviders.push(preset);
        return () => {
          const at = loginProviders.indexOf(preset);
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
      openItem,
    });

    // Account card in Settings -> Accounts + unified sidebar Account card profile.
    api.accounts.register({
      id: 'moodle',
      label: 'Moodle',
      description: 'Connect any Moodle site with mobile web services enabled.',
      isConnected: () => Boolean(auth.authenticated),
      statusLabel: () => (auth.authenticated ? 'Connected' : 'Not connected'),
      getUser: () => (auth.authenticated && auth.userInfo ? {
        fullname: auth.userInfo.fullname || auth.userInfo.username || '',
        username: auth.userInfo.username || '',
        avatarUrl: auth.userInfo.userpictureurl || '',
        siteUrl: auth.baseUrl || '',
      } : null),
      openConnect: () => openConnectSheet(),
      signOut: async () => {
        await api.invoke('logout');
      },
    });

    api.status.add({
      id: 'moodle',
      label: 'Moodle',
      isOnline: () => Boolean(auth.authenticated),
      title: 'Moodle status — click to connect or manage',
      onClick: () => (auth.authenticated ? api.views.show('moodle') : openConnectSheet()),
    });

    // Calendar layer for Moodle assignment deadlines & quiz close dates.
    if (api.calendar?.addLayer) {
      api.calendar.addLayer({
        id: 'moodle-deadlines',
        label: 'Moodle',
        color: 'var(--course-c0, #e09132)',
        items: (start, end) => {
          if (!auth.authenticated) return [];
          const out = [];
          const startMs = new Date(start).getTime();
          const endMs = new Date(end).getTime();
          for (const a of cache.assignments || []) {
            const ts = Number(a.duedate || a.dueAt || 0);
            if (!ts) continue;
            const ms = ts * 1000;
            if (ms < startMs || ms > endMs) continue;
            const dt = new Date(ms);
            const hh = String(dt.getHours()).padStart(2, '0');
            const mm = String(dt.getMinutes()).padStart(2, '0');
            out.push({
              dateKey: `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`,
              sortTime: `${hh}:${mm}`,
              timeLabel: `Due ${hh}:${mm}`,
              title: a.name || a.title || 'Assignment',
              sub: `Moodle · ${a.course_shortname || a.courseCode || 'Assignment'}`,
              color: 'var(--course-c0, #e09132)',
              completed: a.submission_status?.status === 'submitted' || a.status === 'submitted',
              onClick: () => openItem({ kind: 'assignments', id: a.id }),
            });
          }
          for (const q of cache.assessments || []) {
            const ts = Number(q.timeclose || q.closeAt || q.timeopen || q.openAt || 0);
            if (!ts) continue;
            const ms = ts * 1000;
            if (ms < startMs || ms > endMs) continue;
            const dt = new Date(ms);
            const hh = String(dt.getHours()).padStart(2, '0');
            const mm = String(dt.getMinutes()).padStart(2, '0');
            out.push({
              dateKey: `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`,
              sortTime: `${hh}:${mm}`,
              timeLabel: `Quiz ${hh}:${mm}`,
              title: q.name || q.title || 'Quiz',
              sub: `Moodle · ${q.course_shortname || q.courseCode || 'Quiz'}`,
              color: 'var(--course-c0, #e09132)',
              onClick: () => openItem({ kind: 'quizzes', id: q.id }),
            });
          }
          return out;
        },
      });
    }

    // Study Hub action slots (clearly labelled Moodle so Canvas + Moodle coexist unambiguously).
    const openQuizImporter = () => {
      if (!auth.authenticated) {
        api.toast('Connect Moodle first to import quizzes.');
        return openConnectSheet();
      }
      if (features.studyQuizImport?.openQuizBankPicker) {
        return features.studyQuizImport.openQuizBankPicker();
      }
      return api.ui.sheet({
        title: 'Pull Moodle Quizzes',
        text: 'Sync Moodle courses first to import quiz attempts into Study Hub.',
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
      ['study.sidebar.create', 'pull-quiz', 'Moodle Quiz', 20],
      ['study.ribbon.study', 'pull-quizzes', 'Moodle Quizzes', 30],
      ['study.overview.empty', 'pull-quiz-empty', 'Pull Moodle Quiz', 20],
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

    // Named Spotlight scopes & course dictionary (real materials search!).
    for (const [id, aliases, label] of [
      ['assign', ['assignment', 'assignments', 'hw', 'homework'], 'Moodle Assignment'],
      ['quiz', ['quizzes'], 'Moodle Quiz'],
      ['course', ['courses'], 'Moodle Course'],
      ['materials', ['material'], 'Moodle Material'],
    ]) {
      api.spotlight.addScope({
        id,
        aliases,
        label,
        description: `Search Moodle ${label.toLowerCase()}.`,
        search: (query) => {
          const q = String(query || '').toLowerCase();
          if (id === 'materials') {
            return (cache.materials || [])
              .filter((m) => {
                if (!q) return true;
                const hay = [m.name, m.courseCode, m.section, ...(m.files || []).map((f) => f.filename)].filter(Boolean).join(' ').toLowerCase();
                return hay.includes(q);
              })
              .slice(0, 12)
              .map((m) => ({
                label: m.name || (m.files?.[0]?.filename) || 'Material',
                sub: `Moodle · ${m.courseCode || m.section || 'Course'}`,
                badge: label,
                action: () => openItem({ kind: 'courses', courseId: m.courseId, moduleName: m.name }),
              }));
          }
          const bucket = id === 'course' ? cache.courses : id === 'quiz' ? cache.assessments : cache.assignments;
          return (bucket || [])
            .filter((item) => !q || String(item.title || item.name || item.fullname || '').toLowerCase().includes(q))
            .slice(0, 12)
            .map((item) => ({
              label: item.title || item.name || item.fullname || 'Untitled',
              sub: `Moodle · ${item.courseCode || item.course_shortname || 'Course'}`,
              badge: label,
              action: () => openItem({ kind: id === 'quiz' ? 'quizzes' : id === 'assign' ? 'assignments' : 'courses', id: item.id }),
            }));
        },
      });
    }
    api.spotlight.addCourseProvider(() =>
      (cache.courses || []).map((c) => ({ code: c.shortname || c.code || '', title: c.fullname || c.title || '', id: String(c.id || '') }))
    );

    api.help.addPages(pkRoot.__PolyKitMoodleHelpPages || []);

    // Sync lifecycle hooks.
    api.sync.onHydrate(async () => {
      const res = await api.invoke('cached').catch(() => null);
      if (res?.success && res.data) {
        cache = { ...cache, ...res.data };
        syncStateFromAuthAndCache();
      }
    });
    api.sync.register(async () => {
      if (!auth.authenticated) return;
      const res = await api.invoke('sync').catch(() => null);
      if (res?.success && res.data) {
        cache = { ...cache, ...res.data };
        syncStateFromAuthAndCache();
      }
    });

    // Live updates from main module.
    api.on('auth-changed', (next) => {
      auth = next || { authenticated: false, baseUrl: '', userInfo: null };
      syncStateFromAuthAndCache();
      updateWebLink();
      updateAuthGate();
      api.status.refresh();
      api.render();
      if (auth.authenticated) {
        features.moodleLayout?.switchMoodleTab(state.moodleTab || 'courses');
      }
    });
    api.on('coursework-updated', (next) => {
      if (next && typeof next === 'object') {
        cache = { ...cache, ...next };
        syncStateFromAuthAndCache();
        api.render();
      }
    });

    // Register Moodle Quick Chat widget (migrates saved 'quick-chat' placements via formerIds).
    if (pkRoot.MoodleQuickChatWidget?.register) {
      pkRoot.MoodleQuickChatWidget.register({
        api,
        getAuth: () => auth,
        getState: () => state,
        openConnect: () => openConnectSheet(),
      });
    }

    // MCP tool cards on AI Integration & MCP page.
    for (const [name, description] of [
      ['polykit_moodle_courses', 'Courses, announcements and recent updates (read-only)'],
      ['polykit_moodle_assignments', 'Assignments and starter files (read-only)'],
      ['polykit_moodle_materials', 'List and search synced course materials and files (read-only)'],
      ['polykit_moodle_assessments', 'Quizzes, attempts and grades (read-only)'],
    ]) {
      api.mcp.addToolCard({ name, description });
    }
  });
})(typeof window !== 'undefined' ? window : globalThis);
