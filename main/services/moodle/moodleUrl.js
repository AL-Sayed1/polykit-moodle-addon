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

async function discoverMoodleSite(inputUrl, { fetchImpl = fetch, userAgent = 'PolyKit' } = {}) {
  const base = normalizeMoodleUrl(inputUrl);
  if (!base || typeof fetchImpl !== 'function') return { baseUrl: base, publicConfig: null };

  const probePublicConfig = async (candidate) => {
    if (!candidate) return null;
    try {
      const res = await fetchImpl(`${candidate}/lib/ajax/service.php?info=tool_mobile_get_public_config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': userAgent },
        body: JSON.stringify([{ index: 0, methodname: 'tool_mobile_get_public_config', args: {} }]),
      });
      if (!res || !res.ok) return null;
      const payload = await res.json();
      const first = Array.isArray(payload) ? payload[0] : null;
      if (first && !first.error && first.data && typeof first.data === 'object') {
        return first.data;
      }
    } catch {
      // ignore probe errors
    }
    return null;
  };

  const directCfg = await probePublicConfig(base);
  if (directCfg) {
    return { baseUrl: normalizeMoodleUrl(directCfg.wwwroot) || base, publicConfig: directCfg };
  }

  try {
    const res = await fetchImpl(`${base}/`, {
      redirect: 'follow',
      headers: { 'User-Agent': userAgent },
    });
    const html = typeof res?.text === 'function' ? await res.text() : '';
    const candidates = [extractWwwrootFromHtml(html), normalizeMoodleUrl(res?.url)].filter(
      (c, i, arr) => c && c !== base && arr.indexOf(c) === i
    );
    for (const candidate of candidates) {
      const cfg = await probePublicConfig(candidate);
      if (cfg) {
        return { baseUrl: normalizeMoodleUrl(cfg.wwwroot) || candidate, publicConfig: cfg };
      }
      if (candidate) {
        return { baseUrl: candidate, publicConfig: null };
      }
    }
  } catch {
    // ignore discovery fetch failure
  }
  return { baseUrl: base, publicConfig: null };
}

module.exports = { MOODLE_URL_HINT, normalizeMoodleUrl, extractWwwrootFromHtml, discoverMoodleSite };
