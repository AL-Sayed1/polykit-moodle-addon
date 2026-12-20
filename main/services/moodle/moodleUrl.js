'use strict';

// Moodle site address helpers, shared by MoodleClient and the login screen.

const MOODLE_URL_HINT = 'Enter your Moodle site address, like https://moodle.youruniversity.edu';

/**
 * Turns what a student types or pastes ("moodle.uni.edu", ".../login/index.php", ".../my/") into the
 * site's base address. Returns '' when it is not an http(s) address.
 */
function normalizeMoodleUrl(input) {
  let raw = String(input || '').trim();
  if (!raw) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return '';
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
  if (!u.hostname) return '';
  let p = u.pathname
    .replace(/\/(login\/index\.php|login\/token\.php|my\/?|index\.php|webservice\/rest\/server\.php|admin\/tool\/mobile\/launch\.php)$/i, '')
    .replace(/\/+$/, '');
  return `${u.protocol}//${u.host}${p}`;
}

function extractWwwrootFromHtml(html) {
  const m = /"wwwroot"\s*:\s*("(?:\\.|[^"\\])*")/.exec(String(html || ''));
  if (!m) return '';
  try {
    return normalizeMoodleUrl(JSON.parse(m[1]));
  } catch {
    return normalizeMoodleUrl(m[1].slice(1, -1).replace(/\\\//g, '/'));
  }
}

function extractDiscoveryCandidatesFromHtml(html, baseUrl) {
  const text = String(html || '');
  const found = [];
  const add = (raw) => {
    const n = normalizeMoodleUrl(raw);
    if (n) found.push(n);
  };
  add(extractWwwrootFromHtml(text));
  // <meta http-equiv="refresh" content="0;url=https://...">
  const metaMatch = /<meta[^>]+http-equiv\s*=\s*["']?refresh["']?[^>]+content\s*=\s*["'][^"']*url\s*=\s*([^"'>;\s]+)/i.exec(text);
  if (metaMatch) {
    try { add(new URL(metaMatch[1], baseUrl).href); } catch {}
  }
  // JS window.location / location.href redirects
  const jsMatch = /(?:window\.)?location(?:\.href)?\s*=\s*["']([^"']+)["']/i.exec(text);
  if (jsMatch) {
    try { add(new URL(jsMatch[1], baseUrl).href); } catch {}
  }
  // Common /moodle/login/ link on portal landing pages
  const linkMatch = /href\s*=\s*["']([^"']*\/moodle(?:\/login\/index\.php|\/my\/?|\/)?)["']/i.exec(text);
  if (linkMatch) {
    try { add(new URL(linkMatch[1], baseUrl).href); } catch {}
  }
  return found;
}

function isLocalHostname(urlStr) {
  try {
    const h = new URL(urlStr).hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.local');
  } catch {
    return false;
  }
}

async function discoverMoodleSite(inputUrl, { fetchImpl = fetch, userAgent = 'PolyKit' } = {}) {
  const base = normalizeMoodleUrl(inputUrl);
  if (!base || typeof fetchImpl !== 'function') return { baseUrl: base, publicConfig: null };

  const probePublicConfig = async (candidate) => {
    if (!candidate) return null;
    try {
      // Check redirect first with GET so a 301/302 http->https redirect never drops the POST body.
      let target = candidate;
      const endpoint = `${candidate}/lib/ajax/service.php?info=tool_mobile_get_public_config`;
      if (/^http:\/\//i.test(candidate) && !isLocalHostname(candidate)) {
        const probeGet = await fetchImpl(`${candidate}/`, { redirect: 'follow', headers: { 'User-Agent': userAgent } }).catch(() => null);
        const finalBase = normalizeMoodleUrl(probeGet?.url);
        if (finalBase && /^https:\/\//i.test(finalBase)) target = finalBase;
      }
      const res = await fetchImpl(`${target}/lib/ajax/service.php?info=tool_mobile_get_public_config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': userAgent },
        body: JSON.stringify([{ index: 0, methodname: 'tool_mobile_get_public_config', args: {} }]),
      });
      if (!res || !res.ok) return null;
      const text = typeof res.text === 'function' ? await res.text() : '';
      let payload = null;
      try { payload = text ? JSON.parse(text) : (typeof res.json === 'function' ? await res.json() : null); } catch { return null; }
      const first = Array.isArray(payload) ? payload[0] : null;
      if (first && !first.error && first.data && typeof first.data === 'object') {
        return first.data;
      }
    } catch {
      // ignore probe errors
    }
    return null;
  };

  // Build ordered candidate list: direct URL, https upgrade, /moodle subpath fallback, and HTML/redirect discoveries.
  const tried = new Set();
  const tryCandidate = async (candidate) => {
    const clean = normalizeMoodleUrl(candidate);
    if (!clean || tried.has(clean)) return null;
    tried.add(clean);
    const cfg = await probePublicConfig(clean);
    if (cfg) {
      return { baseUrl: normalizeMoodleUrl(cfg.wwwroot) || clean, publicConfig: cfg };
    }
    return null;
  };

  const directHit = await tryCandidate(base);
  if (directHit) return directHit;

  const extraCandidates = [];
  if (/^http:\/\//i.test(base) && !isLocalHostname(base)) {
    const httpsBase = base.replace(/^http:\/\//i, 'https://');
    extraCandidates.push(httpsBase);
    try {
      const u = new URL(httpsBase);
      if (!u.pathname || u.pathname === '/') extraCandidates.push(`${u.origin}/moodle`);
    } catch {}
  } else {
    try {
      const u = new URL(base);
      if (!u.pathname || u.pathname === '/') extraCandidates.push(`${u.origin}/moodle`);
    } catch {}
  }

  for (const seed of [base, ...extraCandidates]) {
    try {
      const res = await fetchImpl(`${seed}/`, {
        redirect: 'follow',
        headers: { 'User-Agent': userAgent },
      });
      const finalUrl = normalizeMoodleUrl(res?.url);
      if (finalUrl) extraCandidates.push(finalUrl);
      const html = typeof res?.text === 'function' ? await res.text() : '';
      for (const found of extractDiscoveryCandidatesFromHtml(html, res?.url || seed)) {
        extraCandidates.push(found);
      }
      if (finalUrl) {
        try {
          const fu = new URL(finalUrl);
          if (!fu.pathname || fu.pathname === '/') extraCandidates.push(`${fu.origin}/moodle`);
        } catch {}
      }
    } catch {
      // ignore discovery fetch failure
    }
  }

  let fallbackUrl = '';
  for (const candidate of extraCandidates) {
    const clean = normalizeMoodleUrl(candidate);
    if (!clean || clean === base) continue;
    if (!fallbackUrl) fallbackUrl = clean;
    const hit = await tryCandidate(clean);
    if (hit) return hit;
  }

  return { baseUrl: fallbackUrl || base, publicConfig: null };
}

module.exports = { MOODLE_URL_HINT, normalizeMoodleUrl, extractWwwrootFromHtml, extractDiscoveryCandidatesFromHtml, discoverMoodleSite };
