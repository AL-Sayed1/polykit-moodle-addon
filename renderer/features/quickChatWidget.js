// Today Bento widget: Moodle Quick Chat (moved out of PolyKit core into polykit-moodle-addon).
// Uses Moodle addon IPC directly and migrates existing saved 'quick-chat' layouts via formerIds.
(function attachMoodleQuickChatWidget(pkRoot) {
  'use strict';

  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  function nameOf(conv, myId) {
    const explicit = String(conv?.name || '').trim();
    if (explicit && explicit.toLowerCase() !== 'conversation') return explicit;
    const members = Array.isArray(conv?.members) ? conv.members : [];
    const others = members
      .filter((m) => Number(m?.id) !== Number(myId))
      .map((m) => String(m?.fullname || '').trim())
      .filter(Boolean);
    if (others.length) return others.join(', ');
    if (Number(conv?.type) === 3) return 'Personal space';
    return String(conv?.subname || '').trim() || 'Direct message';
  }

  const lastText = (conv) => String(conv?.messages?.[0]?.text || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  function register({ api, getAuth, getState, openConnect }) {
    const activeThreads = new WeakMap();

    async function loadConversations(force = false) {
      const state = getState();
      if (!force && state.notifications?.conversations?.length) return state.notifications.conversations;
      const res = await api.invoke('notifications', Boolean(force)).catch(() => null);
      if (!res?.success) return null;
      state.notifications = res.data || { notifications: [], conversations: [] };
      return state.notifications.conversations || [];
    }

    async function renderList(el, force = false) {
      activeThreads.delete(el);
      const body = el.querySelector('.moodle-qc-body');
      const titleEl = el.querySelector('.moodle-qc-title');
      const backBtn = el.querySelector('[data-moodle-qc="back"]');
      if (!body || !titleEl || !backBtn) return;

      titleEl.textContent = 'Moodle Quick Chat';
      backBtn.classList.add('hidden');

      const auth = getAuth();
      if (!auth?.authenticated) {
        body.innerHTML = `<div class="moodle-qc-empty">
          <div class="pk-muted-text">Connect Moodle to read and reply to course messages here.</div>
          <button type="button" class="btn btn-primary btn-sm" data-moodle-qc="connect">Connect Moodle</button>
        </div>`;
        return;
      }

      if (force) body.innerHTML = '<div class="pk-muted-text">Refreshing…</div>';
      const list = await loadConversations(force);
      if (activeThreads.has(el)) return;
      if (!list) {
        body.innerHTML = '<div class="pk-muted-text">Messages could not be loaded.</div>';
        return;
      }
      const myId = getState().user?.userid;
      body.innerHTML = list.length
        ? `<div class="pk-list">${list.slice(0, 20).map((c) => `
            <button type="button" class="pk-row" data-moodle-qc-conv="${Number(c.id)}">
              <span class="pk-row-main">${esc(nameOf(c, myId))}${c.unreadcount ? ` <span class="pill pill-accent mono">${Number(c.unreadcount)}</span>` : ''}</span>
              <span class="pk-row-sub">${esc(lastText(c) || 'No messages yet')}</span>
            </button>`).join('')}</div>`
        : '<div class="pk-muted-text">No conversations yet.</div>';
    }

    async function openThread(el, convId, force = false) {
      const state = getState();
      const conv = (state.notifications?.conversations || []).find((c) => Number(c.id) === convId);
      activeThreads.set(el, convId);
      const body = el.querySelector('.moodle-qc-body');
      const titleEl = el.querySelector('.moodle-qc-title');
      const backBtn = el.querySelector('[data-moodle-qc="back"]');
      if (!body || !titleEl || !backBtn) return;

      titleEl.textContent = nameOf(conv, state.user?.userid);
      backBtn.classList.remove('hidden');
      if (!force) body.innerHTML = '<div class="pk-muted-text">Loading…</div>';

      const res = await api.invoke('conversationMessages', convId, Boolean(force)).catch(() => null);
      if (activeThreads.get(el) !== convId) return;
      if (!res?.success) {
        body.innerHTML = `<div class="pk-muted-text">${esc(res?.message || 'Could not load this conversation.')}</div>`;
        return;
      }

      const messages = res.messages || [];
      body.innerHTML = `
        <div class="moodle-qc-thread">${messages.length
          ? messages.map((m) => `<div class="chat-bubble ${m.is_self ? 'is-self' : ''}">${!m.is_self && m.sender_name ? `<div class="moodle-qc-sender">${esc(m.sender_name)}</div>` : ''}<div class="moodle-qc-text">${esc(m.text)}</div><div class="moodle-qc-time mono">${esc(m.date_formatted || '')}</div></div>`).join('')
          : '<div class="pk-muted-text">No messages yet. Say hello.</div>'}</div>
        <form class="moodle-qc-compose">
          <input type="text" class="input" maxlength="2000" placeholder="Send a message…" aria-label="Message" />
          <button type="submit" class="btn btn-primary btn-sm">Send</button>
        </form>`;

      const thread = body.querySelector('.moodle-qc-thread');
      if (thread) thread.scrollTop = thread.scrollHeight;
      if (conv?.unreadcount) {
        api.invoke('markConversationRead', convId)
          .then(() => { conv.unreadcount = 0; })
          .catch(() => {});
      }
      if (!force) body.querySelector('input')?.focus({ preventScroll: true });
    }

    async function send(el, form) {
      const convId = activeThreads.get(el);
      const input = form.querySelector('input');
      const button = form.querySelector('button[type="submit"]');
      const text = input ? input.value.trim() : '';
      if (!text || !convId) return;
      if (button) button.disabled = true;
      const res = await api.invoke('sendConversationMessage', { conversationId: convId, text })
        .catch((err) => ({ success: false, message: err?.message || 'Could not send message.' }));
      if (button) button.disabled = false;
      if (!res?.success) {
        api.toast(res?.message || 'Could not send the message.');
        return;
      }
      if (input) input.value = '';
      await openThread(el, convId, true);
    }

    api.widgets.register({
      id: 'moodle-quick-chat',
      title: 'Moodle Quick Chat',
      description: 'Read and reply to your Moodle course messages from Today.',
      order: 160,
      category: 'coursework',
      preview: [[8, 8, 50, 10, 0], [38, 22, 50, 10, 1], [8, 36, 44, 10, 0]],
      fill: true,
      defaultSize: { w: 4, h: 7 },
      minSize: { w: 3, h: 5 },
      html: `<div class="card moodle-quick-chat">
          <div class="section-heading">
            <span class="moodle-qc-head">
              <button type="button" class="btn btn-ghost btn-xs hidden" data-moodle-qc="back" aria-label="Back to conversations">←</button>
              <span class="moodle-qc-title">Moodle Quick Chat</span>
            </span>
            <button type="button" class="btn btn-ghost btn-xs" data-moodle-qc="refresh">Refresh</button>
          </div>
          <div class="moodle-qc-body"></div>
        </div>`,
      mount(el, w) {
        if (!el) return;
        el.addEventListener('click', (e) => {
          const conv = e.target.closest('[data-moodle-qc-conv]');
          if (conv) openThread(el, Number(conv.dataset.moodleQcConv));
          else if (e.target.closest('[data-moodle-qc="back"]')) renderList(el);
          else if (e.target.closest('[data-moodle-qc="refresh"]')) {
            const convId = activeThreads.get(el);
            if (convId) openThread(el, convId, true);
            else renderList(el, true);
          } else if (e.target.closest('[data-moodle-qc="connect"]')) {
            openConnect();
          }
        }, { signal: w.signal });
        el.addEventListener('submit', (e) => {
          if (!e.target.closest('.moodle-qc-compose')) return;
          e.preventDefault();
          send(el, e.target);
        }, { signal: w.signal });
        renderList(el);
      },
      update(_data, w) {
        const el = w.root;
        if (el && !activeThreads.has(el)) renderList(el);
      },
    }, { autoAdd: false, formerIds: ['quick-chat'] });
  }

  pkRoot.MoodleQuickChatWidget = { register };
})(typeof window !== 'undefined' ? window : globalThis);
