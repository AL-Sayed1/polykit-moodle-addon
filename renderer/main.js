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
    return new Date(n * 1000).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  };
  // The colours and the order PolyKit itself uses, so a course looks the same in Tasks and on the Calendar.
  const COURSE_PALETTE = [
    'var(--course-c0, #e09132)', 'var(--course-c1, #58b2ba)', 'var(--course-c2, #6f9ceb)',
    'var(--course-c3, #9c88ff)', 'var(--course-c4, #e17055)', 'var(--course-c5, #47b881)',
  ];
  const courseColor = (key) => {
    const s = String(key || 'POLY').toUpperCase().replace(/[^A-Z0-9]/g, '');
    let h = 0;
    for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return COURSE_PALETTE[h % COURSE_PALETTE.length];
  };
  const instructorInitials = (name) => {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    return (parts.length >= 2 ? parts[0][0] + parts[parts.length - 1][0] : parts[0].slice(0, 2)).toUpperCase();
  };
  const statusOf = (a) => {
    const st = a?.submission_status;
    const due = Number(a?.effective_duedate || a?.duedate || 0);
    if (st?.grading_status === 'graded') return ['Graded', 'pill-submitted'];
    if (st?.status === 'submitted') return ['Submitted', 'pill-submitted'];
    if (a?.nosubmissions) return ['No Submission Needed', 'pill-neutral'];
    if (!st) return [a?.checkingStatus ? 'Checking…' : 'Unknown', 'pill-neutral'];
    if (due && due * 1000 < Date.now()) return [st.status === 'draft' ? 'Overdue Draft' : 'Overdue', 'pill-overdue'];
    return st.status === 'draft' ? ['Draft', 'pill-draft'] : ['Not Submitted', 'pill-upcoming'];
  };
  const humanStatusLabel = (a) => statusOf(a)[0];
  const statusPill = (a) => {
    const [label, cls] = statusOf(a);
    return `<span class="pill ${cls}">${esc(label)}</span>`;
  };
  const TEACHER_ROLE_RE = /teacher|lecturer|professor|instructor|tutor/i;

  pkRoot.PolyKitAddons.register('moodle', async (api) => {
    const doc = pkRoot.document;
    const $ = (id) => doc?.getElementById(id) || null;
    const loginProviders = [];
    let auth = { authenticated: false, baseUrl: '', userInfo: null };
    const emptyCache = () => ({ courses: [], assignments: [], assessments: [], grades: [], announcements: [], updates: [], messages: [], materials: [], teachers: [] });
    let cache = emptyCache();
    let webLinkEl = null;

    const statusRes = await api.invoke('status').catch(() => null);
    if (statusRes?.success) auth = statusRes;
    const cachedRes = await api.invoke('cached').catch(() => null);
    if (cachedRes?.success && cachedRes.data) cache = { ...cache, ...cachedRes.data };
    for (const [kind, list] of Object.entries(emptyCache())) if (!Array.isArray(cache[kind])) cache[kind] = list;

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

    // What belongs to the signed-in account. Another account starts from this again.
    const freshAccountState = () => ({
      selectedCourseId: null,
      selectedAssignId: null,
      selectedGradesCourseId: 'all',
      selectedConversationId: null,
      activeCourseContext: null,
      pendingSubmitAssignId: null,
      pendingCourseForumId: 0,
      pendingCourseForumCmid: 0,
      inboxSearch: '',
      stagedFilesByAssign: new Map(),
      removedFilesByAssign: new Map(),
      onlineTextByAssign: new Map(),
      courseWorkspaceTabById: new Map(),
      favouriteCourseIds: new Set(),
      courseTeachersByCourseId: {},
      notifications: null,
    });
    const state = {
      view: 'moodle',
      moodleTab: 'courses',
      inboxMode: 'messages',
      pinnedIds: [],
      todos: [],
      studyDecks: [],
      settings: {},
      vaultStatus: null,
      ...freshAccountState(),
    };

    const syncStateFromAuthAndCache = () => {
      state.moodleAuth = Boolean(auth.authenticated);
      state.moodleUrl = auth.baseUrl || '';
      state.user = auth.userInfo || null;
      state.allCourses = cache.courses;
      const active = state.allCourses.filter((c) => c.is_active);
      state.courses = active.length ? active : state.allCourses;
      state.assignments = cache.assignments;
      state.quizzes = cache.assessments;
      state.grades = cache.grades;
      state.announcements = cache.announcements;
    };
    syncStateFromAuthAndCache();

    const mergeCache = (next) => {
      cache = { ...cache, ...next };
      for (const [kind, list] of Object.entries(emptyCache())) if (!Array.isArray(cache[kind])) cache[kind] = list;
      syncStateFromAuthAndCache();
    };

    /** Asks Moodle for everything. Returns what went wrong, or ''. What Moodle did not answer keeps the last sync. */
    const syncNow = async (force = false) => {
      const res = await api.invoke('sync', { force }).catch((err) => ({ success: false, message: err?.message }));
      if (!res?.success || !res.data) return res?.message || 'Moodle could not be synced.';
      mergeCache(res.data);
      return res.partial ? res.message : '';
    };

    /** Draws the open tab again, unless someone is typing in it. */
    const redrawIfIdle = () => {
      const view = $('view-moodle');
      if (!auth.authenticated || !view || view.classList.contains('hidden')) return;
      if (view.contains(doc.activeElement) && doc.activeElement.matches('input, textarea, select')) return;
      features.moodleLayout?.redrawTab?.();
    };

    // Pins and tasks are PolyKit's own, so they are read from it, and again when an addon or AI tool changes them.
    const readTasks = async () => {
      const res = await pkRoot.polykit?.tasks?.getState?.().catch(() => null); // no list: the pins and planned days stay off
      if (!res?.success) return;
      state.pinnedIds = res.pinnedAssignmentIds || [];
      state.todos = res.todos || [];
    };
    readTasks();
    pkRoot.polykit?.tasks?.onChanged?.(readTasks);
    // A day chosen in the task panel shows on the button here at once.
    api.tasks.onChange(async () => {
      await readTasks();
      redrawIfIdle();
    });

    // Hydrate OfflineVault status for Keep Offline buttons.
    if (pkRoot.polykit?.vault?.status) {
      pkRoot.polykit.vault.status().then((vs) => {
        if (vs?.success) state.vaultStatus = vs;
      }).catch(() => {});
    }

    // Build proxy polykit.moodle.* adapter backed by addon IPC.
    const moodleInvokeAdapter = new Proxy({}, {
      get: (_target, prop) => (typeof prop === 'string' ? (...args) => api.invoke(prop, ...args) : undefined),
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
                accountChanged({ authenticated: true, baseUrl: loginRes.baseUrl, userInfo: loginRes.userInfo });
                api.toast('Connected to Moodle. Getting your courses…');
                // In the background, so the sheet closes at once.
                syncNow(true).then((problem) => {
                  api.render();
                  redrawIfIdle();
                  if (problem) api.toast(problem);
                });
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
        if (!auth.authenticated) return;
        readTasks();
        features.moodleLayout?.switchMoodleTab(state.moodleTab);
        features.moodleLayout?.moodleViewShown?.();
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
      copyText: async (text, done = 'Copied') => {
        try {
          await pkRoot.navigator.clipboard.writeText(String(text || ''));
          api.toast(done);
        } catch {
          api.toast('Could not copy that.');
        }
      },
      toast: (msg) => api.toast(String(msg ?? '')),
      switchView: (view) => api.views.show(view),
      renderDashboard: () => api.render(),
      openSpotlight: (q) => api.spotlight.open(q),
      loadCourseTeachers: async (courseId) => {
        const res = await api.invoke('courseParticipants', courseId, false).catch(() => null); // no list: the last sync's teachers stay
        if (res?.success) state.courseTeachersByCourseId[courseId] = res.participants.filter((p) => p.roles.some((r) => TEACHER_ROLE_RE.test(r)))
          .map((p) => ({ name: p.fullname, email: p.email }));
      },
      resolveCourseInstructors: (course) => state.courseTeachersByCourseId[course.id]
        || cache.teachers.filter((t) => String(t.courseId) === String(course.id)),
      // A pin is "moodle:<id>". PolyKit 4.1 and older saved only the number.
      isPinned: (id) => state.pinnedIds.some((pin) => pin === `moodle:${id}` || pin === Number(id)),
      // Assignments and quizzes are in Tasks by themselves (PolyKit 4.4.0). The button opens that task beside the page.
      planLabel: (kind, id) => {
        const task = state.todos.find((t) => t.coursework?.provider === 'moodle' && t.coursework.kind === kind && t.coursework.id === String(id));
        if (!task?.planDate || task.completed) return 'Plan It';
        return `Planned for ${new Date(`${task.planDate}T12:00:00`).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}`;
      },
      plan: (kind, id) => {
        if (!api.tasks.open({ kind, id: String(id) })) api.toast('Moodle has not sent this one yet. Sync and try again.');
      },
      togglePinAssignment: async (id) => {
        const r = await pkRoot.polykit.tasks.togglePin(state.pinnedIds.includes(Number(id)) ? Number(id) : `moodle:${id}`);
        if (!r?.success) {
          api.toast(r?.message || 'Could not pin this assignment.');
          return;
        }
        state.pinnedIds = r.pinnedAssignmentIds || [];
        features.moodleAssignments?.pinsChanged?.();
        api.render();
      },
      wireSplitSidebar: (opts) => api.ui.wireSplitSidebar(opts),
      documents: api.documents,
      notes: api.notes,
      navigate: api.navigate,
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

    // Someone signed in or out. The last account's courses, answers and messages go with it.
    const accountChanged = (next) => {
      const last = auth;
      auth = next || { authenticated: false, baseUrl: '', userInfo: null };
      const samePerson = last.baseUrl === auth.baseUrl && String(last.userInfo?.userid ?? '') === String(auth.userInfo?.userid ?? '');
      if (!samePerson) {
        cache = emptyCache();
        Object.assign(state, freshAccountState());
        features.moodleLayout?.clearPanes?.();
      }
      syncStateFromAuthAndCache();
      updateWebLink();
      updateAuthGate();
      api.status.refresh();
      api.render();
      if (!samePerson && !$('view-moodle')?.classList.contains('hidden')) features.moodleLayout?.switchMoodleTab(state.moodleTab);
    };

    // Keep OfflineVault updates live inside Moodle course workspaces.
    if (pkRoot.polykit?.vault?.onUpdated) {
      pkRoot.polykit.vault.onUpdated((payload) => {
        if (!payload?.status) return;
        state.vaultStatus = payload.status;
        features.moodleCourses?.drawOfflineButton?.();
      });
    }

    // An activity was used in its own window: the course page shows what changed.
    api.on('web-session-updated', ({ courseId, cmid, modname } = {}) => {
      if (Number(courseId) === state.selectedCourseId) $('course-ws-body')?._refreshWebActivity?.(cmid, modname);
    });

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
      const id = String(item.id ?? '').replace(/^moodle:/, '');
      if (kind === 'assignments') {
        if (id) features.moodleAssignments?.openNext?.(Number(id)); // first, so that no other one is shown before it
        showTab('assignments');
      } else if (kind === 'assessments' || kind === 'quizzes') {
        showTab('quizzes');
        if (id) features.moodleQuizzes?.renderQuizzesTab?.(Number(id));
      } else if (kind === 'announcements') {
        showTab('announcements');
        if (id) features.moodleAnnouncements?.loadAnnouncements?.(id);
      } else if (kind === 'grades') {
        showTab('grades');
      } else if (kind === 'messages' || kind === 'inbox') {
        if (id) state.selectedConversationId = Number(id);
        state.inboxMode = 'messages';
        showTab('inbox');
      } else {
        showTab('courses');
        const cid = Number(String(item.courseId || id).replace(/^moodle:/, ''));
        if (cid) features.moodleCourses?.loadCourseMaterials?.(cid, item.moduleName || null, false);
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
      getData: (kind) => {
        const list = Array.isArray(cache[kind]) ? cache[kind] : [];
        return kind === 'courses' ? list.map((c) => ({ ...c, active: c.is_active !== false })) : list;
      },
      openItem,
      // Another computer may use another account: PolyKit keeps its tasks apart by this.
      account: () => (auth.baseUrl && auth.userInfo?.userid ? { site: auth.baseUrl, user: auth.userInfo.userid } : null),
      syncedAt: () => cache.workAt || cache.syncedAt || '',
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
      signOut: () => api.invoke('logout'),
    });

    api.status.add({
      id: 'moodle',
      label: 'Moodle',
      isOnline: () => Boolean(auth.authenticated),
      title: 'Moodle status — click to connect or manage',
      onClick: () => (auth.authenticated ? api.views.show('moodle') : openConnectSheet()),
    });

    // Assignments due and quizzes closing, on the calendar.
    api.calendar.addLayer({
      id: 'moodle-deadlines',
      label: 'Moodle',
      color: 'var(--course-c2)',
      items: () => [
        ...cache.assignments.map((a) => ({ a, due: Number(a.effective_duedate || a.duedate || 0) })).filter(({ due }) => due).map(({ a, due }) => ({
          start: new Date(due * 1000),
          title: a.name,
          sub: a.course_shortname || 'Moodle assignment',
          view: 'moodle',
          coursework: { kind: 'assignments', id: a.id },
          completed: ['Graded', 'Submitted'].includes(statusOf(a)[0]),
        })),
        ...cache.assessments.filter((q) => q.timeclose).map((q) => ({
          start: new Date(q.timeclose * 1000),
          title: `${q.name} closes`,
          sub: q.course_shortname || 'Moodle quiz',
          view: 'moodle',
          coursework: { kind: 'assessments', id: q.id },
        })),
      ],
    });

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
      if (res?.success && res.data) mergeCache(res.data);
    });
    api.sync.register(async ({ force = false } = {}) => {
      if (!auth.authenticated) return;
      // PolyKit shows the message when the person pressed Refresh.
      // Sync pressed by the person asks Moodle again; the hourly one may use answers a few minutes old.
      const problem = await syncNow(Boolean(force));
      redrawIfIdle();
      if (problem) throw new Error(problem);
    });

    // Live updates from main module.
    api.on('auth-changed', accountChanged);
    api.on('coursework-updated', (next) => {
      if (!next || typeof next !== 'object') return;
      mergeCache(next);
      api.render();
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
