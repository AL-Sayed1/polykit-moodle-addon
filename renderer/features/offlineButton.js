// The course header's Keep Offline button. Off: one click downloads the course. On: a menu with
// Sync Now, Open Folder and Remove.
(function attachCourseOfflineButton(global) {
  'use strict';

  const ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12M7 11l5 5 5-5M5 21h14"/></svg>';

  // The hover card, laid out like the toolbar's. `size` is already formatted, e.g. "4.2 MB".
  function hint(entry, size, platform) {
    return {
      title: entry ? 'Kept Offline' : 'Keep Offline',
      shortcut: (!platform && global.PolyKitShortcutState?.label('nav.spotlight')) || global.PolyKitPlatform.formatShortcut('Mod+K', platform),
      desc: entry
        ? 'Changes sync automatically, and Spotlight searches inside the files.'
        : 'Downloads slides and PDFs to this computer, keeps them in sync and lets Spotlight search inside them.',
      meta: entry ? `${entry.fileCount} files · ${size} saved` : 'Not saved on this computer yet',
    };
  }

  function html(entry, size) {
    const { esc } = global.PolyKitEscape;
    const tip = hint(entry, size);
    const label = entry ? '<span>✓ Kept Offline ▾</span>' : `${ICON}<span>Keep Offline</span>`;
    const extra = entry ? ' aria-haspopup="menu" aria-expanded="false"' : '';
    return '<span class="pk-hint-wrap course-offline-wrap">'
      + `<button type="button" class="btn btn-sm course-offline-btn ${entry ? 'is-synced' : 'btn-primary'}" id="btn-ws-offline"`
      + ` aria-describedby="ws-offline-hint"${extra}>${label}</button>`
      + '<span class="toolbar-hover-card" id="ws-offline-hint" role="tooltip">'
      + `<span class="toolbar-hover-head"><span class="toolbar-hover-title">${esc(tip.title)}</span><kbd class="kbd">${esc(tip.shortcut)}</kbd></span>`
      + `<span class="toolbar-hover-desc">${esc(tip.desc)}</span>`
      + `<span class="toolbar-hover-meta mono">${esc(tip.meta)}</span>`
      + '</span></span>';
  }

  // sync() resolves to false when it failed, and the button is put back as it was.
  function wire(button, { entry, sync, openFolder, searchFiles, remove }) {
    if (!button) return;
    const run = async () => {
      const before = button.innerHTML;
      button.disabled = true;
      button.textContent = 'Syncing…';
      if (!(await sync())) {
        button.disabled = false;
        button.innerHTML = before;
      }
    };
    button.addEventListener('click', () => {
      if (!entry) {
        run();
        return;
      }
      global.PolyKitMenu.open({
        anchor: button,
        label: 'Offline files',
        items: [
          { label: 'Sync Now', run },
          ...(typeof searchFiles === 'function' ? [{ label: 'Search Course Files…', run: searchFiles }] : []),
          { label: `Open in ${global.PolyKitPlatform?.fileManagerName?.() || 'Folder'}`, run: openFolder },
          { divider: true },
          { label: 'Remove Offline Files', danger: true, run: remove },
        ],
      });
    });
  }

  const api = { html, wire, hint };
  global.PolyKitCourseOffline = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
