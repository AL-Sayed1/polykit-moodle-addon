const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cheerio = require('./htmlLoader');
const defaultConfigStore = require('./configStore');
const { writeJsonAtomic } = require('./storage/atomicJson');
const {
  decodeHtmlEntities,
  parseQuestionnaireMobileHtml,
  parseQuestionnaireRespondHtml,
  classifyExternalUrl,
} = require('./moodleWebActivities');
const { parseReviewQuestion, parseWithFirstParser } = require('./moodle/questionParsers');
const { STALE_KEEP_MS, isStaleRead } = require('./moodle/staleCache');
const { MOODLE_URL_HINT, normalizeMoodleUrl, discoverMoodleSite } = require('./moodle/moodleUrl');
const { APP_VERSION } = require('./appVersion');
const { parseCourseGrades } = require('./moodle/gradeHelpers');
const {
  parseSubmissionStatus,
  applyExtensionDueDate,
  parseSubmissionRules,
  checkFilesAgainstRules,
  warningText,
  plainTextToHtml,
  withTimeLeft,
} = require('./moodle/submissionHelpers');

const ROLE_NAMES = { editingteacher: 'Teacher', teacher: 'Teaching assistant', manager: 'Manager', coursecreator: 'Course creator', student: 'Student' };
/** A role as people read it: the name the site gave it, or a plain word for Moodle's own role codes. */
const roleName = (r) => String(r?.name || '').trim() || ROLE_NAMES[r?.shortname] || String(r?.shortname || '');
const USER_AGENT = `PolyKit/${APP_VERSION}`;

const { DEFAULT_MOODLE_URL, createConfigStore } = defaultConfigStore;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour to stay lenient on university servers
const IMAGE_DISK_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours for static course images
const CACHE_SCHEMA_VERSION = 4;
const DEFAULT_MIN_REQUEST_INTERVAL_MS = process.env.POLYKIT_MOCK_REWRITE_MAP ? 0 : 250;

const REQUEST_TIMEOUT_MS = 45000;
const UPLOAD_TIMEOUT_MS = 15 * 60 * 1000;
const EXPIRED_MESSAGE = 'Your Moodle sign-in has expired. Sign in again in Settings → Accounts.';

/** `code`: 'offline', 'timeout', 'expired' (signed out by Moodle) or 'refused' (Moodle answered no). */
class MoodleError extends Error {
  constructor(message, code = '') {
    super(message);
    this.name = 'MoodleError';
    this.code = code;
  }
}

// Moodle's own names for what changed in an activity, in a student's words.
const UPDATE_LABELS = {
  configuration: 'Updated', contentfiles: 'New files', content: 'New content', introfiles: 'New files', introattachmentfiles: 'New files',
  gradeitems: 'Grade', outcomes: 'Grade', submissions: 'Submission', submissionfiles: 'Submission', discussions: 'New posts', posts: 'New posts',
  completion: 'Completion', comments: 'Comments', ratings: 'Ratings', attempts: 'Attempt', entries: 'New entries', answers: 'Answers', questions: 'Questions',
};
const updateLabel = (name) => {
  const key = String(name || '').trim();
  if (UPDATE_LABELS[key]) return UPDATE_LABELS[key];
  const words = key.replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** For parts a site can switch off: `fallback` when Moodle refuses, the error itself when it could not be asked. */
const orIfRefused = (promise, fallback) => promise.catch((err) => {
  if (err?.code === 'refused') return fallback;
  throw err;
});

function htmlToCleanText(html) {
  if (!html) return '';
  const cleanedSource = String(html)
    .replace(/\/\/<!\[CDATA\[[\s\S]*?\/\/\]\]>/gi, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/gi, '')
    .replace(/&lt;span\b[^>]*data-mce-type=["']?bookmark["']?[\s\S]*?&lt;\/span&gt;/gi, '');
  const $ = cheerio.load(cleanedSource);
  $('script, style, noscript, iframe, object, embed, span[data-mce-type="bookmark"]').remove();
  $('a').each((_, el) => {
    const href = $(el).attr('href') || '';
    const label = $(el).text().trim();
    if (href && label && href !== label) {
      $(el).replaceWith(`${label} (${href})`);
    }
  });
  $('li').each((_, el) => {
    const t = $(el).text().replace(/\s+/g, ' ').trim();
    $(el).replaceWith(`\n- ${t}\n`);
  });
  $('br').replaceWith('\n');
  $('p, div, h1, h2, h3, h4, tr').each((_, el) => {
    $(el).append('\n');
  });

  const rawLines = $.root().text().split(/\r?\n/);
  const cleaned = [];
  let blanks = 0;
  for (const line of rawLines) {
    const t = line.replace(/[ \t ]+/g, ' ').trim();
    if (!t) {
      blanks += 1;
      if (blanks <= 1) cleaned.push('');
    } else {
      blanks = 0;
      cleaned.push(t);
    }
  }
  return cleaned.join('\n').trim();
}

/** "Sun, Dec 27, 10:38 AM" in the computer's own language and clock, with the year when it is not this one. */
function formatTimestamp(ts) {
  const at = new Date(Number(ts || 0) * 1000);
  if (!ts || Number.isNaN(at.getTime())) return '';
  return at.toLocaleString([], {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(at.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit',
  });
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let idx = 0;
  async function next() {
    while (idx < items.length) {
      const cur = idx++;
      results[cur] = await worker(items[cur], cur);
    }
  }
  const runners = Array.from({ length: Math.min(limit, items.length) }, () => next());
  await Promise.all(runners);
  return results;
}

class MoodleClient {
  constructor(configPathOrOptions = null) {
    let configPath = null;
    let store = null;
    let minRequestIntervalMs = DEFAULT_MIN_REQUEST_INTERVAL_MS;
    if (typeof configPathOrOptions === 'string') {
      configPath = configPathOrOptions;
    } else if (configPathOrOptions && typeof configPathOrOptions === 'object') {
      configPath = configPathOrOptions.configPath || null;
      store = configPathOrOptions.configStore || null;
      if (configPathOrOptions.minRequestIntervalMs !== undefined) {
        minRequestIntervalMs = Math.max(0, Number(configPathOrOptions.minRequestIntervalMs) || 0);
      }
    }

    this.store = store || (configPath ? createConfigStore({ configPath }) : defaultConfigStore);
    this.configPath = this.store.getConfigPath();
    this.cache = new Map();
    this._diskCacheLoaded = false;
    this.minRequestIntervalMs = minRequestIntervalMs;
    this._lastRequestAt = 0;
    this._rateLimitChain = Promise.resolve();
    this._statusRequests = new Map();
    this.config = this._loadConfig();
  }

  _getDiskCachePath() {
    if (!this.configPath) return null;
    return path.join(path.dirname(this.configPath), 'moodle_cache.json');
  }

  _ensureDiskCacheLoaded() {
    if (this._diskCacheLoaded) return;
    this._diskCacheLoaded = true;
    const cachePath = this._getDiskCachePath();
    if (!cachePath) return;
    try {
      if (!fs.existsSync(cachePath)) return;
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return;
      if (parsed.version !== CACHE_SCHEMA_VERSION) return;
      // Raw tokens are never persisted; only a short hash used to detect account switches.
      if (parsed.tokenHash && this.token && parsed.tokenHash !== this._tokenFingerprint()) return;
      const entries = parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {};
      const now = Date.now();
      for (const [k, v] of Object.entries(entries)) {
        if (v && typeof v.ts === 'number' && now - v.ts < STALE_KEEP_MS && v.data !== undefined) {
          this.cache.set(k, { ts: v.ts, data: v.data });
        }
      }
    } catch {
      // Ignore corrupt or unreadable cache file
    }
  }

  _tokenFingerprint() {
    return this.token ? crypto.createHash('sha256').update(String(this.token)).digest('hex').slice(0, 16) : '';
  }

  _persistDiskCache() {
    const cachePath = this._getDiskCachePath();
    if (!cachePath) return;
    try {
      const now = Date.now();
      const entries = {};
      for (const [k, v] of this.cache.entries()) if (v && typeof v.ts === 'number' && now - v.ts < STALE_KEEP_MS) entries[k] = v;
      const payload = { version: CACHE_SCHEMA_VERSION, tokenHash: this._tokenFingerprint(), entries };
      if (this.token) {
        const text = JSON.stringify(payload);
        writeJsonAtomic(cachePath, text.includes(this.token) ? JSON.parse(text.split(this.token).join('')) : payload, { mode: 0o600 });
      } else writeJsonAtomic(cachePath, payload, { mode: 0o600 });
    } catch {}
  }

  /** Writes the cache a moment later, so a sync that saves a hundred answers writes the file a few times, not a hundred. */
  _persistSoon() {
    if (this._persistTimer) return;
    this._persistTimer = setTimeout(() => this.flushDiskCache(), 1500);
    this._persistTimer.unref?.();
  }

  flushDiskCache() {
    if (!this._persistTimer) return;
    clearTimeout(this._persistTimer);
    this._persistTimer = null;
    this._persistDiskCache();
  }

  async _throttleRequest() {
    if (this.minRequestIntervalMs <= 0) return;
    const prev = this._rateLimitChain;
    let release;
    this._rateLimitChain = new Promise((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      const now = Date.now();
      const wait = this.minRequestIntervalMs - (now - this._lastRequestAt);
      if (wait > 0) {
        await new Promise((r) => setTimeout(r, wait));
      }
      this._lastRequestAt = Date.now();
    } finally {
      release();
    }
  }

  _defaultConfig() {
    return this.store.getDefaultConfig();
  }

  _loadConfig() {
    return this.store.loadConfig();
  }

  reloadConfig() {
    this.configPath = this.store.getConfigPath();
    this.config = this._loadConfig();
  }

  saveConfig() {
    const uInfo = this.userInfo;
    const saved = this.store.saveConfig({
      moodle: {
        base_url: this.baseUrl,
        token: this.token,
        user_info: uInfo && Object.keys(uInfo).length > 0 ? uInfo : null,
      },
      notifier: this.config.notifier,
    });
    this.config = saved;
    return saved;
  }

  get baseUrl() {
    return (this.config.moodle?.base_url || this.config.moodle_url || DEFAULT_MOODLE_URL).replace(
      /\/+$/,
      ''
    );
  }

  get token() {
    return this.config.token || this.config.moodle?.token || '';
  }

  get userInfo() {
    if (this.config.user_info && typeof this.config.user_info === 'object' && Object.keys(this.config.user_info).length) {
      return this.config.user_info;
    }
    if (this.config.moodle?.user_info && typeof this.config.moodle.user_info === 'object') {
      return this.config.moodle.user_info;
    }
    return {};
  }

  get isAuthenticated() {
    return Boolean(this.token);
  }

  clearCache() {
    clearTimeout(this._persistTimer);
    this._persistTimer = null;
    this.cache.clear();
    this._imageCache?.clear();
    this._diskCacheLoaded = true;
    const cachePath = this._getDiskCachePath();
    if (!cachePath) return;
    for (const target of [cachePath, path.join(path.dirname(cachePath), 'image_cache')]) {
      try {
        fs.rmSync(target, { recursive: true, force: true });
      } catch {
        // in use: the next sign-in does not read it, because the token no longer matches
      }
    }
  }

  _invalidateCachePrefix(prefixes) {
    this._ensureDiskCacheLoaded();
    const list = Array.isArray(prefixes) ? prefixes : [prefixes];
    let changed = false;
    for (const [key, entry] of this.cache) {
      if (list.some((p) => key.startsWith(p))) {
        // Out of date, but still there to show when Moodle cannot be reached.
        entry.ts = Math.min(entry.ts, Date.now() - CACHE_TTL_MS);
        changed = true;
      }
    }
    if (changed) this._persistSoon();
  }

  _getCached(key, forceRefresh = false) {
    this._ensureDiskCacheLoaded();
    const hit = this.cache.get(key);
    if (isStaleRead()) return hit?.data ?? null;
    if (forceRefresh) return null;
    if (hit && Date.now() - hit.ts < CACHE_TTL_MS) {
      return hit.data;
    }
    return null;
  }

  _setCached(key, data) {
    if (isStaleRead()) return;
    this._ensureDiskCacheLoaded();
    this.cache.set(key, { ts: Date.now(), data });
    this._persistSoon();
  }

  _useMoodleUrl(moodleUrl) {
    if (moodleUrl) {
      const base = normalizeMoodleUrl(moodleUrl);
      if (!base) throw new MoodleError(MOODLE_URL_HINT);
      if (!this.config.moodle) this.config.moodle = {};
      this.config.moodle.base_url = base;
      delete this.config.moodle_url;
    }
    if (!this.baseUrl) throw new MoodleError(MOODLE_URL_HINT);
  }

  async _parseJsonResponse(res, endpointLabel = 'Moodle endpoint') {
    const rawText = typeof res?.text === 'function' ? await res.text() : '';
    const contentType = String(res?.headers?.get?.('content-type') || '').toLowerCase();
    const trimmed = String(rawText || '').trim();
    if (!trimmed) {
      return { data: null, htmlError: '', empty: true };
    }
    try {
      return { data: JSON.parse(trimmed), htmlError: '' };
    } catch {
      const looksHtml = contentType.includes('text/html') || /^<!doctype|^<html/i.test(trimmed);
      if (!looksHtml) {
        return {
          data: null,
          htmlError: `${endpointLabel} returned an unexpected non-JSON response (HTTP ${res?.status || '?'}). Check your Moodle site URL.`,
        };
      }
      const titleMatch = /<title[^>]*>([^<]+)<\/title>/i.exec(trimmed);
      const pageTitle = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim().slice(0, 80) : '';
      const lower = trimmed.toLowerCase();
      if (/microsoftonline|saml|shibboleth|single sign|sso|adfs|cas\/login|oauth/.test(lower)) {
        return {
          data: null,
          htmlError: `This Moodle site redirected to a browser SSO sign-in page${pageTitle ? ` ("${pageTitle}")` : ''}. Sign in via your browser and paste your security token under Token Login.`,
        };
      }
      if (/cloudflare|just a moment|attention required|captcha|ddos/.test(lower)) {
        return {
          data: null,
          htmlError: `The site returned a security challenge page${pageTitle ? ` ("${pageTitle}")` : ''} instead of JSON. Try signing in with a Moodle mobile security token.`,
        };
      }
      if (/maintenance|temporarily unavailable|under maintenance/.test(lower)) {
        return {
          data: null,
          htmlError: `Your Moodle site appears to be in maintenance mode${pageTitle ? ` ("${pageTitle}")` : ''}. Please try again shortly.`,
        };
      }
      if (res?.status === 404 || /404|not found|page not found/.test(pageTitle.toLowerCase())) {
        return {
          data: null,
          htmlError: `${endpointLabel} was not found (HTTP ${res?.status || 404}). Verify your Moodle URL includes the right path (for example https://moodle.example.edu/moodle).`,
        };
      }
      return {
        data: null,
        htmlError: `Received an HTML web page instead of JSON from ${endpointLabel}${pageTitle ? ` ("${pageTitle}")` : ''}. Check your Moodle URL (including https:// and any subpath like /moodle) or use Token Login.`,
      };
    }
  }

  /** Runs a sign-in. When it fails, the account that was signed in before stays, with its own address and saved data. */
  async _signIn(run) {
    this._ensureDiskCacheLoaded();
    const before = { config: structuredClone(this.config), cache: new Map(this.cache), user: this.userInfo.userid, site: this.baseUrl };
    try {
      this.cache = new Map();
      const user = await run();
      if (Number(before.user) === Number(user?.userid) && before.site === this.baseUrl) {
        for (const [key, entry] of before.cache) if (!this.cache.has(key)) this.cache.set(key, entry);
        this._persistSoon();
      } else {
        const fresh = this.cache;
        this.clearCache();
        this.cache = fresh;
        this._persistSoon();
      }
      return user;
    } catch (err) {
      this.config = before.config;
      this.cache = before.cache;
      this._persistSoon();
      throw err;
    }
  }

  async loginWithCredentials(username, password, moodleUrl = null) {
    return this._signIn(() => this._loginWithCredentials(username, password, moodleUrl));
  }

  async loginWithToken(token, moodleUrl = null) {
    return this._signIn(() => this._loginWithToken(token, moodleUrl));
  }

  async _loginWithCredentials(username, password, moodleUrl = null) {
    this._useMoodleUrl(moodleUrl);
    const requestToken = async (targetBase) => {
      const body = new URLSearchParams({
        username: String(username || '').trim(),
        password: String(password || ''),
        service: 'moodle_mobile_app',
      });
      return this._fetch(`${targetBase}/login/token.php`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': USER_AGENT,
        },
        body,
      });
    };

    const isHttp = /^http:\/\//i.test(this.baseUrl);
    let discovered = null;
    if (isHttp && !/localhost|127\.0\.0\.1/i.test(this.baseUrl)) {
      discovered = await discoverMoodleSite(this.baseUrl, { userAgent: USER_AGENT }).catch(() => null);
      if (discovered?.baseUrl && discovered.baseUrl !== this.baseUrl) {
        this._useMoodleUrl(discovered.baseUrl);
      }
    }

    let res = await requestToken(this.baseUrl);
    let parsed = await this._parseJsonResponse(res, 'Moodle login endpoint');

    // Run site discovery whenever response is non-JSON/HTML (even HTTP 200 WAF/SSO/soft-404) or HTTP error.
    if (!parsed.data) {
      discovered = await discoverMoodleSite(this.baseUrl, { userAgent: USER_AGENT }).catch(() => null);
      if (discovered?.baseUrl && discovered.baseUrl !== this.baseUrl) {
        this._useMoodleUrl(discovered.baseUrl);
        res = await requestToken(this.baseUrl);
        parsed = await this._parseJsonResponse(res, 'Moodle login endpoint');
      }
    }

    const data = parsed.data;
    if (!data) {
      const cfg = discovered?.publicConfig;
      if (cfg && Number(cfg.typeoflogin) > 1) {
        throw new MoodleError('This Moodle site uses browser SSO sign-in. Sign in via Moodle in your browser and paste your mobile security token under Token Login.');
      }
      if (parsed.htmlError) throw new MoodleError(parsed.htmlError);
      if (!res.ok) throw new MoodleError(`Moodle login HTTP ${res.status}`);
      throw new MoodleError('Unexpected non-JSON response from Moodle login endpoint.');
    }
    if (data.error || !data.token) {
      if (discovered?.publicConfig && Number(discovered.publicConfig.typeoflogin) > 1) {
        throw new MoodleError(`${data.error || 'SSO sign-in required.'} Paste your Moodle mobile security token under Token Login.`);
      }
      throw new MoodleError(data.error || 'Invalid Moodle credentials.');
    }
    return this._loginWithToken(data.token, this.baseUrl);
  }

  async _loginWithToken(token, moodleUrl = null) {
    if (!this.config.moodle) this.config.moodle = { base_url: this.baseUrl, token: '', user_info: null };
    this._useMoodleUrl(moodleUrl);
    this.config.moodle.token = String(token || '').trim();
    delete this.config.token;
    delete this.config.user_info;

    let info;
    try {
      info = await this.getSiteInfo(true);
    } catch (firstErr) {
      const discovered = await discoverMoodleSite(this.baseUrl, { userAgent: USER_AGENT }).catch(() => null);
      if (discovered?.baseUrl && discovered.baseUrl !== this.baseUrl) {
        this._useMoodleUrl(discovered.baseUrl);
        info = await this.getSiteInfo(true);
      } else if (firstErr?.code === 'expired') {
        throw new MoodleError('Moodle did not accept this security token. Copy it again from Moodle → Preferences → Security keys.', 'refused');
      } else {
        throw firstErr;
      }
    }
    this.config.moodle.user_info = {
      userid: info.userid,
      username: info.username,
      fullname: info.fullname,
      sitename: info.sitename,
      userpictureurl: info.userpictureurl,
    };
    this.saveConfig();
    return this.config.moodle.user_info;
  }

  logout() {
    if (!this.config.moodle) this.config.moodle = { base_url: this.baseUrl, token: '', user_info: null };
    this.config.moodle.token = '';
    this.config.moodle.user_info = null;
    delete this.config.token;
    delete this.config.user_info;
    this.clearCache();
    this.config = this.store.clearCredentials('moodle');
  }

  /** fetch() with a time limit and an error a person can act on. */
  async _fetch(url, init = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
    try {
      return await fetch(url, { signal: AbortSignal.timeout(timeoutMs), ...init });
    } catch (err) {
      if (err?.name === 'TimeoutError') throw new MoodleError('Moodle took too long to answer. Try again in a moment.', 'timeout');
      throw new MoodleError('Could not reach Moodle. Check your internet connection and the site address.', 'offline');
    }
  }

  async call(wsfunction, params = {}) {
    if (!this.token) {
      throw new MoodleError('Not authenticated with Moodle. Please sign in first.');
    }
    if (isStaleRead()) throw new MoodleError('Not in the saved copy.');
    await this._throttleRequest();
    const form = new URLSearchParams({
      wstoken: this.token,
      wsfunction,
      moodlewsrestformat: 'json',
    });
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null) {
        form.append(k, String(v));
      }
    }
    const res = await this._fetch(`${this.baseUrl}/webservice/rest/server.php`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': USER_AGENT,
      },
      body: form,
    });
    const parsed = await this._parseJsonResponse(res, `Moodle API (${wsfunction})`);
    if (!res.ok) throw new MoodleError(parsed.htmlError || `Moodle API HTTP ${res.status}`);
    const data = parsed.data;
    if (parsed.htmlError) throw new MoodleError(parsed.htmlError);
    if (parsed.empty) throw new MoodleError(`Moodle API (${wsfunction}) returned an empty response.`);
    // null, 0 and false are real answers: a function with nothing to return, a count of zero.
    if (data && typeof data === 'object' && data.exception) {
      if (data.errorcode === 'invalidtoken') throw new MoodleError(EXPIRED_MESSAGE, 'expired');
      throw new MoodleError(data.message || data.errorcode || 'Moodle API error', 'refused');
    }
    return data;
  }

  buildAuthedFileUrl(fileUrl) {
    const u = new URL(fileUrl);
    let sameOrigin = false;
    try {
      const base = this.baseUrl ? new URL(this.baseUrl) : null;
      sameOrigin = Boolean(base && u.origin === base.origin);
    } catch {}
    if (!sameOrigin) return u.toString();
    if (u.pathname.includes('/pluginfile.php/') && !u.pathname.includes('/webservice/pluginfile.php/')) {
      u.pathname = u.pathname.replace('/pluginfile.php/', '/webservice/pluginfile.php/');
    }
    u.searchParams.set('token', this.token);
    return u.toString();
  }

  _rewriteHtmlMediaUrls(rawHtml, baseUrl = '') {
    const html = String(rawHtml || '');
    const resolveBase = String(baseUrl || this.baseUrl || '').trim();
    if (!html || !resolveBase || !/<(img|video|audio|source)\b/i.test(html)) {
      return html;
    }
    try {
      const $ = cheerio.load(html, null, false);
      const resolveMediaAttr = (el, attr, { auth = false } = {}) => {
        const rawVal = String($(el).attr(attr) || '').trim();
        if (!rawVal || /^(?:data:|blob:|#)/i.test(rawVal)) return;
        try {
          const abs = /^(?:https?:)/i.test(rawVal) ? rawVal : new URL(rawVal, resolveBase).toString();
          const shouldAuth = auth && this.token && /\/pluginfile\.php\//i.test(abs);
          $(el).attr(attr, shouldAuth ? this.buildAuthedFileUrl(abs) : abs);
        } catch {
          // keep original attribute if URL resolution fails
        }
      };
      $('img[src]').each((_, el) => resolveMediaAttr(el, 'src'));
      $('video[src], audio[src], source[src]').each((_, el) => resolveMediaAttr(el, 'src', { auth: true }));
      $('video[poster]').each((_, el) => resolveMediaAttr(el, 'poster', { auth: true }));
      return $.html();
    } catch {
      return html;
    }
  }

  async getSiteInfo(forceRefresh = false) {
    const hit = this._getCached('site_info', forceRefresh);
    if (hit) return hit;
    const info = await this.call('core_webservice_get_site_info');
    this._setCached('site_info', info);
    return info;
  }

  async _getUserId() {
    const u = this.userInfo;
    if (u && u.userid) {
      return Number(u.userid);
    }
    const info = await this.getSiteInfo();
    return Number(info.userid);
  }

  async getCourses(forceRefresh = false) {
    const hit = this._getCached('courses', forceRefresh);
    if (hit) return hit;

    const userid = await this._getUserId();
    const raw = await this.call('core_enrol_get_users_courses', { userid });
    const nowSec = Date.now() / 1000;
    const courses = (raw || []).map((c) => {
      const enddate = c.enddate || 0;
      const startdate = c.startdate || 0;
      const hasValidEnddate = enddate > 0 && (startdate === 0 || enddate >= startdate);
      const is_active = !hasValidEnddate || enddate >= nowSec - 60 * 86400;
      return {
        id: c.id,
        shortname: decodeHtmlEntities(c.shortname || ''),
        fullname: decodeHtmlEntities(c.fullname || ''),
        summary: htmlToCleanText(c.summary || ''),
        startdate,
        enddate,
        progress: c.progress ?? null,
        completed: Boolean(c.completed),
        isfavourite: Boolean(c.isfavourite),
        is_active,
        url: `${this.baseUrl}/course/view.php?id=${c.id}`,
      };
    });

    courses.sort((a, b) => {
      if (a.is_active !== b.is_active) return a.is_active ? -1 : 1;
      if ((b.startdate || 0) !== (a.startdate || 0)) return (b.startdate || 0) - (a.startdate || 0);
      return a.fullname.localeCompare(b.fullname);
    });

    this._setCached('courses', courses);
    return courses;
  }

  async getSubmissionStatus(assignId, forceRefresh = false) {
    const key = `sub_status:${assignId}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    // The list, a sync and an opened assignment can want the same status at the same moment: one request serves them.
    const running = `${this.token}:${key}`;
    if (!forceRefresh && !isStaleRead() && this._statusRequests.has(running)) return this._statusRequests.get(running);
    const request = (async () => {
      const raw = await this.call('mod_assign_get_submission_status', { assignid: Number(assignId) });
      const result = parseSubmissionStatus(raw, { htmlToCleanText, formatTimestamp });
      this._setCached(key, result);
      return result;
    })();
    if (isStaleRead()) return request;
    this._statusRequests.set(running, request);
    try {
      return await request;
    } finally {
      if (this._statusRequests.get(running) === request) this._statusRequests.delete(running);
    }
  }

  async getAssignments({ courseIds = null, includeStatus = true, forceRefresh = false } = {}) {
    const keyOf = (withStatus) => `assignments:${(courseIds || []).join(',')}:${withStatus}`;
    const key = keyOf(includeStatus);
    // A saved list that has the statuses in it does for both.
    const hit = this._getCached(keyOf(true), forceRefresh) || this._getCached(key, forceRefresh);
    if (hit) return withTimeLeft(hit, 'duedate');

    const params = {};
    if (courseIds && courseIds.length) {
      courseIds.forEach((cid, i) => {
        params[`courseids[${i}]`] = Number(cid);
      });
    }

    const raw = await this.call('mod_assign_get_assignments', params);
    const nowSec = Date.now() / 1000;
    const assignments = [];

    for (const course of raw.courses || []) {
      for (const a of course.assignments || []) {
        const duedate = a.duedate || 0;
        const hours_left = duedate ? Math.round(((duedate - nowSec) / 3600) * 10) / 10 : null;
        assignments.push({
          id: a.id,
          cmid: a.cmid,
          course_id: course.id,
          course_name: decodeHtmlEntities(course.fullname || ''),
          course_shortname: decodeHtmlEntities(course.shortname || ''),
          name: decodeHtmlEntities(a.name || 'Untitled Assignment'),
          intro_html: a.intro || '',
          intro_text: htmlToCleanText(a.intro || ''),
          duedate,
          duedate_formatted: formatTimestamp(duedate),
          cutoffdate: a.cutoffdate || 0,
          allowsubmissionsfromdate: a.allowsubmissionsfromdate || 0,
          hours_left,
          is_overdue: Boolean(duedate && duedate < nowSec),
          nosubmissions: Boolean(a.nosubmissions),
          rules: parseSubmissionRules(a, { htmlToCleanText }),
          attachments: (a.introattachments || []).map((att) => ({
            filename: att.filename || 'attachment',
            filesize: att.filesize || 0,
            mimetype: att.mimetype || '',
            fileurl: att.fileurl || '',
          })),
          url: a.cmid ? `${this.baseUrl}/mod/assign/view.php?id=${a.cmid}` : this.baseUrl,
          submission_status: null,
        });
      }
    }

    // Sort: upcoming due dates soonest-first, then past due dates most-recent-first, then undated items
    assignments.sort((a, b) => {
      const aHasDue = a.duedate > 0;
      const bHasDue = b.duedate > 0;
      if (aHasDue !== bHasDue) return aHasDue ? -1 : 1;
      if (!aHasDue && !bHasDue) return b.id - a.id;
      const aUp = a.duedate >= nowSec;
      const bUp = b.duedate >= nowSec;
      if (aUp && bUp) return a.duedate - b.duedate;
      if (aUp !== bUp) return aUp ? -1 : 1;
      return b.duedate - a.duedate;
    });

    if (includeStatus) {
      // Fetch status upfront for up to 80 submittable assignments (prioritizing dated upcoming/recent courses)
      const toFetch = assignments
        .filter((a) => !a.nosubmissions)
        .slice(0, 80);

      await runWithConcurrency(toFetch, 3, async (assign) => {
        try {
          assign.submission_status = await this.getSubmissionStatus(assign.id, forceRefresh);
          applyExtensionDueDate(assign, assign.submission_status, nowSec);
        } catch {
          assign.submission_status = null; // unknown, which is not the same as "not submitted"
        }
      });
    }

    this._setCached(key, assignments);
    return assignments;
  }

  async getQuizzes(courseIds = null, forceRefresh = false) {
    const normalizedIds = Array.isArray(courseIds)
      ? courseIds.map((id) => Number(id)).filter((n) => Number.isFinite(n) && n > 0)
      : courseIds !== null && courseIds !== undefined && courseIds !== '' && Number.isFinite(Number(courseIds))
        ? [Number(courseIds)]
        : null;
    const key = `quizzes:${(normalizedIds || []).join(',')}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return withTimeLeft(hit, 'timeclose');

    const courses = await orIfRefused(this.getCourses(forceRefresh), []);
    const courseMap = new Map(courses.map((c) => [Number(c.id), c]));

    const targetIds =
      normalizedIds && normalizedIds.length
        ? normalizedIds
        : courses.filter((c) => c.is_active).map((c) => Number(c.id));

    if (!targetIds.length && (!normalizedIds || !normalizedIds.length)) {
      // Fall back to calling without courseids if getCourses returned nothing
      if (!courses.length) {
        const rawFallback = await this.call('mod_quiz_get_quizzes_by_courses', {});
        const nowSec = Date.now() / 1000;
        const quizzes = (rawFallback.quizzes || []).map((q) => {
          const timeclose = Number(q.timeclose || 0);
          const timeopen = Number(q.timeopen || 0);
          return {
            id: q.id,
            cmid: q.coursemodule,
            course_id: q.course,
            course_shortname: '',
            course_name: '',
            name: decodeHtmlEntities(q.name || 'Quiz'),
            intro_text: htmlToCleanText(q.intro || ''),
            timeopen,
            timeopen_formatted: formatTimestamp(timeopen),
            timeclose,
            timeclose_formatted: formatTimestamp(timeclose),
            timelimit: Number(q.timelimit || 0),
            attempts: q.attempts ?? 0,
            grademethod: q.grademethod ?? null,
            grade: q.grade ?? null,
            sumgrades: q.sumgrades ?? null,
            hours_left: timeclose ? Math.round(((timeclose - nowSec) / 3600) * 10) / 10 : null,
            is_overdue: Boolean(timeclose && timeclose < nowSec),
            url: q.coursemodule ? `${this.baseUrl}/mod/quiz/view.php?id=${q.coursemodule}` : this.baseUrl,
          };
        });
        quizzes.sort(
          (a, b) =>
            (a.timeclose || a.timeopen || Number.MAX_SAFE_INTEGER) -
            (b.timeclose || b.timeopen || Number.MAX_SAFE_INTEGER)
        );
        this._setCached(key, quizzes);
        return quizzes;
      }
      this._setCached(key, []);
      return [];
    }

    const params = {};
    targetIds.forEach((cid, i) => {
      params[`courseids[${i}]`] = cid;
    });

    const raw = await this.call('mod_quiz_get_quizzes_by_courses', params);
    const nowSec = Date.now() / 1000;
    const quizzes = (raw.quizzes || []).map((q) => {
      const c = courseMap.get(Number(q.course)) || {};
      const timeclose = Number(q.timeclose || 0);
      const timeopen = Number(q.timeopen || 0);
      return {
        id: q.id,
        cmid: q.coursemodule,
        course_id: q.course,
        course_shortname: decodeHtmlEntities(c.shortname || ''),
        course_name: decodeHtmlEntities(c.fullname || ''),
        name: decodeHtmlEntities(q.name || 'Quiz'),
        intro_text: htmlToCleanText(q.intro || ''),
        timeopen,
        timeopen_formatted: formatTimestamp(timeopen),
        timeclose,
        timeclose_formatted: formatTimestamp(timeclose),
        timelimit: Number(q.timelimit || 0),
        attempts: q.attempts ?? 0,
        grademethod: q.grademethod ?? null,
        grade: q.grade ?? null,
        sumgrades: q.sumgrades ?? null,
        hours_left: timeclose ? Math.round(((timeclose - nowSec) / 3600) * 10) / 10 : null,
        is_overdue: Boolean(timeclose && timeclose < nowSec),
        url: q.coursemodule ? `${this.baseUrl}/mod/quiz/view.php?id=${q.coursemodule}` : this.baseUrl,
      };
    });

    const sortQuizzes = (list) =>
      list.sort((a, b) => {
        const aGroup = !a.is_overdue && a.timeclose ? 0 : !a.timeclose ? 1 : 2;
        const bGroup = !b.is_overdue && b.timeclose ? 0 : !b.timeclose ? 1 : 2;
        if (aGroup !== bGroup) return aGroup - bGroup;
        if (aGroup === 0) return a.timeclose - b.timeclose;
        if (aGroup === 1) return (a.timeopen || 0) - (b.timeopen || 0);
        return b.timeclose - a.timeclose;
      });

    sortQuizzes(quizzes);

    this._setCached(key, quizzes);
    return quizzes;
  }

  async getCalendarExportUrl(forceRefresh = false) {
    const key = 'calendar_export_url';
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const [userid, raw] = await Promise.all([
      this._getUserId(),
      this.call('core_calendar_get_calendar_export_token'),
    ]);

    const authtoken = raw && raw.token ? String(raw.token) : '';
    if (!authtoken) {
      throw new MoodleError('Calendar export token was not returned by Moodle.');
    }

    const url = `${this.baseUrl}/calendar/export_execute.php?userid=${encodeURIComponent(
      userid
    )}&authtoken=${encodeURIComponent(authtoken)}&preset_what=all&preset_time=recentupcoming`;

    const result = { url, authtoken, userid };
    this._setCached(key, result);
    return result;
  }

  async getNotificationsAndMessages(forceRefresh = false) {
    const key = 'notifications_and_messages';
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const userid = await this._getUserId();

    let successCount = 0;
    let lastError = null;
    const [unreadNotifRaw, popupRaw, convRaw] = await Promise.all([
      this.call('core_message_get_unread_notification_count', { useridto: userid }).then(
        (res) => {
          successCount += 1;
          return res;
        },
        (err) => {
          lastError = err;
          return 0;
        }
      ),
      this.call('message_popup_get_popup_notifications', {
        useridto: userid,
        newestfirst: 1,
        limit: 20,
        offset: 0,
      }).then(
        (res) => {
          successCount += 1;
          return res;
        },
        (err) => {
          lastError = err;
          return { notifications: [] };
        }
      ),
      this.call('core_message_get_conversations', {
        userid,
        limitnum: 20,
        limitfrom: 0,
      }).then(
        (res) => {
          successCount += 1;
          return res;
        },
        (err) => {
          lastError = err;
          return { conversations: [] };
        }
      ),
    ]);

    if (successCount === 0) {
      throw lastError || new MoodleError('Failed to fetch Moodle notifications and messages.');
    }

    const unread_notifications_count =
      typeof unreadNotifRaw === 'number'
        ? unreadNotifRaw
        : Number(unreadNotifRaw?.count ?? unreadNotifRaw ?? 0) || 0;

    let notifications = ((popupRaw && popupRaw.notifications) || []).map((n) => ({
      id: n.id,
      subject: n.subject || '',
      text: htmlToCleanText(n.fullmessagehtml || n.fullmessage || n.smallmessage || ''),
      smallmessage: htmlToCleanText(n.smallmessage || ''),
      timecreated: n.timecreated || 0,
      date_formatted: formatTimestamp(n.timecreated),
      read: Boolean(n.read),
      contexturl: n.contexturl || '',
    }));

    if (notifications.length === 0) {
      try {
        const [unreadMsgs, readMsgs] = await Promise.all([
          this.call('core_message_get_messages', {
            useridto: userid,
            type: 'notifications',
            read: 0,
            limitnum: 15,
          }).catch(() => ({ messages: [] })),
          this.call('core_message_get_messages', {
            useridto: userid,
            type: 'notifications',
            read: 1,
            limitnum: 5,
          }).catch(() => ({ messages: [] })),
        ]);
        const merged = [
          ...((unreadMsgs && unreadMsgs.messages) || []).map((m) => ({ ...m, _read: false })),
          ...((readMsgs && readMsgs.messages) || []).map((m) => ({ ...m, _read: true })),
        ];
        notifications = merged
          .map((m) => ({
            id: m.id,
            subject: m.subject || 'Notification',
            text: htmlToCleanText(m.fullmessagehtml || m.fullmessage || m.text || m.smallmessage || ''),
            smallmessage: htmlToCleanText(m.smallmessage || m.text || ''),
            timecreated: m.timecreated || 0,
            date_formatted: formatTimestamp(m.timecreated),
            read: Boolean(m.timeread || m._read),
            contexturl: m.contexturl || '',
          }))
          .sort((a, b) => (b.timecreated || 0) - (a.timecreated || 0));
      } catch {
        // Keep empty notifications if fallback fails
      }
    }

    const conversations = ((convRaw && convRaw.conversations) || []).map((c) => {
      const isread = Boolean(c.isread);
      const unreadcount =
        c.unreadcount !== undefined && c.unreadcount !== null
          ? Number(c.unreadcount)
          : isread
            ? 0
            : 1;
      const rawMembers = Array.isArray(c.members) ? c.members : [];
      const otherMembers = rawMembers.filter((m) => Number(m?.id) !== Number(userid));
      const otherNames = otherMembers.map((m) => String(m?.fullname || '').trim()).filter(Boolean);
      const allNames = rawMembers.map((m) => String(m?.fullname || '').trim()).filter(Boolean);
      const explicitName = String(c.name || '').trim();
      const resolvedName =
        explicitName ||
        (otherNames.length
          ? otherNames.join(', ')
          : Number(c.type) === 3
            ? (allNames[0] ? `${allNames[0]} (Personal)` : 'Personal Space')
            : allNames.join(', '));
      return {
        id: c.id,
        name: resolvedName,
        subname: String(c.subname || '').trim(),
        type: Number(c.type || 1),
        isread,
        unreadcount,
        members: rawMembers,
        messages: Array.isArray(c.messages)
          ? c.messages.map((m) => ({
              id: m.id,
              useridfrom: m.useridfrom,
              text: htmlToCleanText(m.text || ''),
              timecreated: m.timecreated || 0,
              date_formatted: formatTimestamp(m.timecreated),
            }))
          : [],
      };
    });

    const unread_conversations_count = conversations.filter(
      (c) => !c.isread || (c.unreadcount || 0) > 0
    ).length;

    const result = {
      unread_notifications_count,
      unread_conversations_count,
      notifications,
      conversations,
    };

    this._setCached(key, result);
    return result;
  }

  async getEnrolledCoursesOverview(classificationOrOpts = 'inprogress', forceRefreshArg = false) {
    let classification = 'inprogress';
    let forceRefresh = Boolean(forceRefreshArg);
    if (classificationOrOpts && typeof classificationOrOpts === 'object') {
      classification = classificationOrOpts.classification || 'inprogress';
      forceRefresh = Boolean(classificationOrOpts.forceRefresh);
    } else if (typeof classificationOrOpts === 'string' && classificationOrOpts) {
      classification = classificationOrOpts;
    }

    const key = `courses_overview:${classification}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const raw = await this.call('core_course_get_enrolled_courses_by_timeline_classification', {
      classification,
    });

    const courses = ((raw && raw.courses) || []).map((c) => ({
      id: c.id,
      shortname: c.shortname || '',
      fullname: c.fullname || '',
      startdate: c.startdate || 0,
      enddate: c.enddate || 0,
      progress: c.progress ?? null,
      hasprogress: Boolean(c.hasprogress),
      isfavourite: Boolean(c.isfavourite),
      coursecategory: c.coursecategory || '',
      viewurl: c.viewurl || `${this.baseUrl}/course/view.php?id=${c.id}`,
      courseimage: c.courseimage || '',
    }));

    this._setCached(key, courses);
    return courses;
  }

  async getGradeOverview(forceRefresh = false) {
    const key = 'grade_overview';
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const userid = await this._getUserId();
    const [raw, courses] = await Promise.all([
      this.call('gradereport_overview_get_course_grades', { userid }),
      this.getCourses(forceRefresh).catch(() => []),
    ]);

    const courseMap = new Map(courses.map((c) => [Number(c.id), c]));
    const grades = ((raw && raw.grades) || []).map((g) => {
      const c = courseMap.get(Number(g.courseid)) || {};
      return {
        course_id: g.courseid,
        course_shortname: c.shortname || '',
        course_name: c.fullname || '',
        grade: htmlToCleanText(String(g.grade ?? '-')) || '-',
        raw_grade: g.rawgrade ?? null,
        rank: g.rank ?? null,
      };
    });

    this._setCached(key, grades);
    return grades;
  }

  async getUpcomingEvents(days = 30, forceRefresh = false) {
    const key = `upcoming:${days}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const now = Math.floor(Date.now() / 1000);
    const raw = await orIfRefused(this.call('core_calendar_get_action_events_by_timesort', {
      timesortfrom: now - 86400,
      timesortto: now + days * 86400,
      limitnum: 50,
    }), null) || await this.call('core_calendar_get_calendar_upcoming_view');
    const rawEvents = raw.events || [];

    const events = rawEvents
      .map((e) => {
        const ts = e.timesort || e.timestart || 0;
        const course = e.course || {};
        return {
          id: e.id,
          instance: e.instance,
          name: e.name || '',
          description: htmlToCleanText(e.description || ''),
          modulename: e.modulename || '',
          eventtype: e.eventtype || '',
          course_id: course.id,
          course_name: course.fullname || '',
          course_shortname: course.shortname || '',
          timesort: ts,
          due_formatted: formatTimestamp(ts),
          hours_left: ts ? Math.round(((ts - now) / 3600) * 10) / 10 : null,
          url: e.url || (e.action && e.action.url) || this.baseUrl,
        };
      })
      .sort((a, b) => (a.timesort || 0) - (b.timesort || 0));

    this._setCached(key, events);
    return events;
  }

  async getCourseContents(courseId, forceRefresh = false) {
    const key = `contents:${courseId}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) {
      const hasRichMetadata = hit.every(
        (sec) =>
          sec.summary_html !== undefined &&
          (sec.modules || []).every((m) => m.description_html !== undefined && m.uservisible !== undefined)
      );
      if (hasRichMetadata) return hit;
    }

    const raw = await this.call('core_course_get_contents', { courseid: Number(courseId) });
    const sections = (raw || []).map((sec) => ({
      id: sec.id,
      name: decodeHtmlEntities(sec.name || `Section ${sec.section || 0}`),
      summary: htmlToCleanText(sec.summary || ''),
      summary_html: this._rewriteHtmlMediaUrls(sec.summary || ''),
      modules: (sec.modules || []).map((m) => {
        const modname = m.modname || '';
        const rawContents = m.contents || [];
        let book_chapters = [];
        if (modname === 'book') {
          const structItem = rawContents.find((c) => c.type === 'content' && c.filename === 'structure' && c.content);
          const htmlByPath = new Map();
          for (const c of rawContents) {
            if (c.type === 'file' && c.fileurl && /index\.html?$/i.test(c.filename || '')) {
              const seg = String(c.filepath || '/').replace(/^\/+|\/+$/g, '');
              htmlByPath.set(seg ? `${seg}/${c.filename}` : c.filename, c.fileurl);
              if (seg) htmlByPath.set(seg, c.fileurl);
            }
          }
          if (structItem) {
            try {
              const parsed = JSON.parse(structItem.content);
              if (Array.isArray(parsed)) {
                for (const ch of parsed) {
                  const href = String(ch.href || '').replace(/^\/+/, '');
                  const chapterSeg = href.split('/')[0];
                  const fileurl = htmlByPath.get(href) || htmlByPath.get(chapterSeg) || '';
                  if (fileurl) {
                    book_chapters.push({
                      id: chapterSeg || String(book_chapters.length + 1),
                      title: htmlToCleanText(ch.title || `Chapter ${book_chapters.length + 1}`),
                      fileurl,
                    });
                  }
                }
              }
            } catch {
              // ignore malformed book structure
            }
          }
          if (!book_chapters.length) {
            let idx = 1;
            for (const c of rawContents) {
              if (c.type === 'file' && c.fileurl && /index\.html?$/i.test(c.filename || '')) {
                book_chapters.push({
                  id: String(idx),
                  title: `Chapter ${idx}`,
                  fileurl: c.fileurl,
                });
                idx++;
              }
            }
          }
        }

        const hideInlineAssets = modname === 'page' || modname === 'book' || modname === 'label';
        const firstUrlContent = rawContents.find((c) => c.type === 'url' && c.fileurl);
        const externalurl =
          modname === 'url' && firstUrlContent
            ? decodeHtmlEntities(firstUrlContent.fileurl)
            : '';
        const urlMeta = externalurl ? classifyExternalUrl(externalurl, this.baseUrl) : null;

        return {
          id: m.id,
          instance: m.instance,
          name: decodeHtmlEntities(m.name || ''),
          modname,
          description: htmlToCleanText(m.description || ''),
          description_html: this._rewriteHtmlMediaUrls(m.description || ''),
          url: m.url || '',
          externalurl,
          urlMeta,
          uservisible: m.uservisible !== false,
          availabilityinfo: htmlToCleanText(m.availabilityinfo || ''),
          dates: Array.isArray(m.dates) ? m.dates : [],
          customdata: typeof m.customdata === 'string' ? m.customdata : '',
          completion: Number(m.completion || 0),
          completiondata: m.completiondata || null,
          book_chapters,
          files: hideInlineAssets
            ? []
            : rawContents
                .filter((c) => c.type === 'file' || c.type === 'url')
                .map((c) => ({
                  type: c.type,
                  filename: decodeHtmlEntities(c.filename || 'file'),
                  filepath: c.filepath || '/',
                  filesize: c.filesize || 0,
                  timemodified: c.timemodified || 0,
                  fileurl: c.type === 'url' ? decodeHtmlEntities(c.fileurl || '') : c.fileurl || '',
                  mimetype: c.mimetype || '',
                })),
        };
      }),
    }));

    this._setCached(key, sections);
    return sections;
  }

  async searchMaterials(query = '', { courseId = null, courseCode = null, forceRefresh = false } = {}) {
    const tokens = String(query || '')
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const codeNeedle = courseCode ? String(courseCode).trim().toLowerCase() : '';

    let courses = await this.getCourses(forceRefresh);
    if (courseId) {
      courses = courses.filter((c) => Number(c.id) === Number(courseId));
    } else if (codeNeedle) {
      const byCode = courses.filter((c) =>
        `${c.shortname} ${c.fullname}`.toLowerCase().includes(codeNeedle)
      );
      const activeByCode = byCode.filter((c) => c.is_active);
      courses = activeByCode.length ? activeByCode : byCode;
    } else {
      courses = courses.filter((c) => c.is_active);
    }

    const matches = [];
    const failures = [];
    await runWithConcurrency(courses, 4, async (course) => {
      try {
        const sections = await this.getCourseContents(course.id, forceRefresh);
        for (const sec of sections) {
          for (const mod of sec.modules || []) {
            const matchedFiles = tokens.length
              ? (mod.files || []).filter((f) => {
                  const fText = `${f.filename} ${f.mimetype}`.toLowerCase();
                  return tokens.every((tok) => fText.includes(tok));
                })
              : mod.files || [];
            const combinedText = [
              course.shortname,
              course.fullname,
              sec.name,
              mod.name,
              mod.description,
              mod.modname,
              ...(mod.files || []).map((f) => `${f.filename} ${f.mimetype}`),
            ]
              .join(' ')
              .toLowerCase();

            if (tokens.length === 0 || tokens.every((tok) => combinedText.includes(tok))) {
              matches.push({
                course_id: course.id,
                course_shortname: course.shortname,
                course_name: course.fullname,
                section: sec.name,
                module_name: mod.name,
                modname: mod.modname,
                url: mod.url,
                files: matchedFiles.length ? matchedFiles : mod.files || [],
              });
            }
          }
        }
      } catch (err) {
        if (err?.code !== 'refused') failures.push(err);
      }
    });
    if (!matches.length && failures.length) throw failures[0]; // "no matches" would be a guess

    return {
      query: String(query || '').trim(),
      course_code: courseCode || null,
      count: matches.length,
      matches: matches.slice(0, 40),
    };
  }

  async getGrades(forceRefresh = false) {
    const hit = this._getCached('grades', forceRefresh);
    if (hit) return hit;

    const userid = await this._getUserId();
    // Every active course: call() spaces the requests, so more courses only take longer.
    const active = (await this.getCourses(forceRefresh)).filter((c) => c.is_active);

    const results = await runWithConcurrency(active, 3, async (course) => {
      const raw = await orIfRefused(this.call('gradereport_user_get_grade_items', { courseid: Number(course.id), userid }), null);
      return raw ? parseCourseGrades(raw, course, { htmlToCleanText }) : null;
    });

    const filtered = results.filter(Boolean);
    this._setCached('grades', filtered);
    return filtered;
  }

  async getAnnouncements(limitPerCourse = 4, forceRefresh = false) {
    const hit = this._getCached('announcements', forceRefresh);
    if (hit) return hit;

    const active = (await this.getCourses(forceRefresh)).filter((c) => c.is_active);
    if (!active.length) return [];

    const courseMap = new Map(active.map((c) => [c.id, c]));
    const params = {};
    active.forEach((c, i) => {
      params[`courseids[${i}]`] = Number(c.id);
    });

    const forums = await orIfRefused(this.call('mod_forum_get_forums_by_courses', params), []);

    const newsForums = (forums || []).filter((f) => f.type === 'news');
    const batches = await runWithConcurrency(newsForums, 3, async (forum) => {
      const raw = await orIfRefused(this.call('mod_forum_get_forum_discussions', {
        forumid: Number(forum.id),
        perpage: limitPerCourse,
      }), {});
      const c = courseMap.get(forum.course) || {};
      return (raw.discussions || []).map((d) => ({
          id: d.id,
          discussion_id: d.discussion,
          course_id: forum.course,
          course_name: c.fullname || '',
          course_shortname: c.shortname || '',
          subject: decodeHtmlEntities(d.name || d.subject || 'Announcement'),
          message: htmlToCleanText(d.message || ''),
          message_html: this._rewriteHtmlMediaUrls(d.message || ''),
          author: d.userfullname || 'Instructor',
          timemodified: d.timemodified || d.created || 0,
          date_formatted: formatTimestamp(d.timemodified || d.created),
          url: `${this.baseUrl}/mod/forum/discuss.php?d=${d.discussion}`,
        }));
    });

    const all = batches.flat().sort((a, b) => (b.timemodified || 0) - (a.timemodified || 0));
    this._setCached('announcements', all);
    return all;
  }

  async getDashboardSummary(forceRefresh = false) {
    const hit = this._getCached('dashboard_summary', forceRefresh);
    if (hit) return hit;

    const [courses, assignments, events, announcements] = await Promise.all([
      this.getCourses(forceRefresh),
      this.getAssignments({ includeStatus: true, forceRefresh }),
      this.getUpcomingEvents(21, forceRefresh),
      this.getAnnouncements(3, forceRefresh),
    ]);

    const active_courses = courses.filter((c) => c.is_active);
    const nowSec = Date.now() / 1000;

    const upcoming_unsubmitted = assignments.filter(
      (a) =>
        a.duedate >= nowSec &&
        !a.nosubmissions &&
        (a.submission_status?.status || 'new') !== 'submitted'
    );
    const due_this_week = upcoming_unsubmitted.filter((a) => a.duedate <= nowSec + 7 * 86400);
    const due_48h = upcoming_unsubmitted.filter((a) => a.duedate <= nowSec + 48 * 3600);
    const next_up = upcoming_unsubmitted[0] || events[0] || null;

    const summary = {
      user: this.userInfo,
      stats: {
        active_courses: active_courses.length,
        total_courses: courses.length,
        due_48h: due_48h.length,
        due_this_week: due_this_week.length,
        upcoming_unsubmitted: upcoming_unsubmitted.length,
        announcements_count: announcements.length,
      },
      next_up,
      upcoming_assignments: upcoming_unsubmitted.slice(0, 12),
      upcoming_events: events.slice(0, 15),
      recent_announcements: announcements.slice(0, 8),
      active_courses,
    };
    this._setCached('dashboard_summary', summary);
    return summary;
  }

  async downloadFile(
    fileUrl,
    destPath,
    { timeoutMs = 45000, stallTimeoutMs = null, onProgress = null, signal = null } = {}
  ) {
    if (!this.token) throw new MoodleError('Not authenticated with Moodle.');
    const authed = this.buildAuthedFileUrl(fileUrl);
    const controller = new AbortController();
    let timedOutReason = '';

    const armTimer = (ms, label) => {
      if (!(ms > 0)) return null;
      return setTimeout(() => {
        timedOutReason = label;
        controller.abort(new Error(label));
      }, ms);
    };

    let totalTimer = armTimer(timeoutMs, `Download timed out after ${timeoutMs}ms`);
    let stallTimer = stallTimeoutMs > 0 ? armTimer(stallTimeoutMs, `Download stalled after ${stallTimeoutMs}ms`) : null;
    const resetStallTimer = () => {
      if (!(stallTimeoutMs > 0)) return;
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = armTimer(stallTimeoutMs, `Download stalled after ${stallTimeoutMs}ms`);
    };

    const onExternalAbort = () => {
      controller.abort(signal?.reason || new Error('Download aborted'));
    };
    if (signal) {
      if (signal.aborted) onExternalAbort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const resolvedDest = path.resolve(destPath);
    const tmpDest = `${resolvedDest}.part-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    try {
      const res = await fetch(authed, {
        headers: { 'User-Agent': USER_AGENT },
        signal: controller.signal,
      });
      if (!res.ok) throw new MoodleError(`Download failed HTTP ${res.status}`);
      // Reject HTTP 200 HTML login pages or JSON error payloads when downloading binary files.
      const ctype = String(res.headers?.get?.('content-type') || '').toLowerCase();
      const destExt = path.extname(resolvedDest).toLowerCase();
      const expectsBinary = Boolean(destExt && !['.html', '.htm', '.xhtml', '.json'].includes(destExt));
      if (expectsBinary && (ctype.includes('text/html') || ctype.includes('application/json'))) {
        let snippet = '';
        try { snippet = (await res.text()).slice(0, 400); } catch {}
        if (ctype.includes('application/json')) {
          try {
            const j = JSON.parse(snippet);
            if (j?.error || j?.message) throw new MoodleError(`Moodle error downloading file: ${j.error || j.message}`);
          } catch (e) {
            if (e instanceof MoodleError) throw e;
          }
          throw new MoodleError('Moodle returned JSON instead of the requested file.');
        }
        throw new MoodleError('Moodle returned an HTML sign-in or error page instead of the file. Please sign in again.');
      }

      resetStallTimer();
      const totalBytes = Number(res.headers?.get?.('content-length') || 0) || 0;
      let downloadedBytes = 0;

      fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
      if (res.body && typeof res.body.getReader === 'function') {
        const { Readable, Transform } = require('stream');
        const { pipeline } = require('stream/promises');
        const meter = new Transform({
          transform(chunk, _enc, cb) {
            downloadedBytes += chunk.length;
            resetStallTimer();
            if (typeof onProgress === 'function') {
              try {
                onProgress({ downloadedBytes, totalBytes });
              } catch {
                // ignore progress callback error
              }
            }
            cb(null, chunk);
          },
        });
        await pipeline(Readable.fromWeb(res.body), meter, fs.createWriteStream(tmpDest), {
          signal: controller.signal,
        });
      } else {
        const buf = Buffer.from(await res.arrayBuffer());
        downloadedBytes = buf.length;
        if (typeof onProgress === 'function') {
          try {
            onProgress({ downloadedBytes, totalBytes: totalBytes || downloadedBytes });
          } catch {
            // ignore
          }
        }
        fs.writeFileSync(tmpDest, buf);
      }
      fs.renameSync(tmpDest, resolvedDest);
      return destPath;
    } catch (err) {
      try {
        if (fs.existsSync(tmpDest)) fs.unlinkSync(tmpDest);
      } catch {
        // ignore cleanup errors
      }
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        throw new MoodleError(timedOutReason || `Download timed out after ${timeoutMs || stallTimeoutMs}ms`);
      }
      throw err;
    } finally {
      if (totalTimer) clearTimeout(totalTimer);
      if (stallTimer) clearTimeout(stallTimer);
      if (signal) signal.removeEventListener('abort', onExternalAbort);
    }
  }

  /** What the assignment accepts (see parseSubmissionRules), or null when Moodle does not list it. */
  async getSubmissionRules(assignId) {
    const id = Number(assignId);
    for (const [key, entry] of this.cache) {
      if (!key.startsWith('assignments:')) continue;
      const hit = (entry.data || []).find((a) => Number(a.id) === id);
      if (hit?.rules) return hit.rules;
    }
    const all = await this.getAssignments({ includeStatus: false, forceRefresh: true });
    return all.find((a) => Number(a.id) === id)?.rules || null;
  }

  /** Puts a fresh submission status into the saved assignment lists, so they need no new download. */
  _patchSubmissionStatus(assignId, status) {
    for (const [key, entry] of this.cache) {
      if (!key.startsWith('assignments:')) continue;
      const hit = (entry.data || []).find((a) => Number(a.id) === Number(assignId));
      if (hit) hit.submission_status = status;
    }
    this._invalidateCachePrefix(['completion:', 'dashboard_summary']);
    this._persistSoon();
  }

  /** Copies a file that is already part of the submission into the draft area `itemid`. */
  async _copySubmittedFile(file, itemid) {
    const res = await this._fetch(this.buildAuthedFileUrl(file.fileurl), { headers: { 'User-Agent': USER_AGENT } }, UPLOAD_TIMEOUT_MS);
    if (!res.ok) throw new MoodleError(`Could not keep "${file.filename}", which is already on Moodle (HTTP ${res.status}). Nothing was changed.`);
    return this._uploadBlob(await res.blob(), file.filename, itemid);
  }

  async _uploadBlob(blob, filename, itemid) {
    const form = new FormData();
    form.append('token', this.token);
    form.append('itemid', String(itemid));
    form.append('file_1', blob, filename);
    const res = await this._fetch(`${this.baseUrl}/webservice/upload.php`, { method: 'POST', headers: { 'User-Agent': USER_AGENT }, body: form }, UPLOAD_TIMEOUT_MS);
    if (!res.ok) throw new MoodleError(`Uploading "${filename}" failed (HTTP ${res.status}).`);
    const { data, htmlError } = await this._parseJsonResponse(res, 'Moodle upload');
    if (htmlError) throw new MoodleError(htmlError);
    if (Array.isArray(data) && data.length) return data[0];
    throw new MoodleError(data?.error ? `Moodle did not accept "${filename}": ${data.error}` : 'Unexpected upload response from Moodle.');
  }

  async uploadDraftFile(filePath, itemid = 0) {
    if (!this.token) throw new MoodleError('Not authenticated with Moodle.');
    if (!fs.existsSync(filePath)) throw new MoodleError(`File not found: ${filePath}`);
    return this._uploadBlob(await fs.openAsBlob(filePath), path.basename(filePath), itemid);
  }

  /**
   * Saves text and files to the submission. Moodle replaces a submission's files and text with what it is sent,
   * so what is there already is sent along: `keepFiles` names the files to keep (all by default).
   */
  async saveAssignmentDraft(assignId, { onlineText = null, filePaths = null, keepFiles = null } = {}) {
    const id = Number(assignId);
    const newPaths = Array.isArray(filePaths) ? filePaths : [];
    const hasText = onlineText !== null && onlineText !== undefined;
    if (!hasText && !newPaths.length && !Array.isArray(keepFiles)) {
      throw new MoodleError('Provide either onlineText or filePaths to save a draft.');
    }
    const [current, rules] = await Promise.all([this.getSubmissionStatus(id, true), this.getSubmissionRules(id)]);
    const newNames = new Set(newPaths.map((fp) => path.basename(fp)));
    const kept = current.submitted_files.filter((f) => !newNames.has(f.filename) && (!Array.isArray(keepFiles) || keepFiles.includes(f.filename)));
    const filesChange = newPaths.length > 0 || kept.length !== current.submitted_files.length;

    const params = { assignmentid: id };
    if (rules?.text !== false) {
      params['plugindata[onlinetext_editor][text]'] = hasText ? plainTextToHtml(onlineText) : current.online_text_html;
      params['plugindata[onlinetext_editor][format]'] = 1;
      params['plugindata[onlinetext_editor][itemid]'] = 0;
    } else if (hasText) {
      throw new MoodleError('This assignment does not take a text answer.');
    }

    if (filesChange) {
      const files = newPaths.map((fp) => ({ name: path.basename(fp), size: fs.statSync(fp).size }));
      const problem = checkFilesAgainstRules(files, kept.length, rules);
      if (problem) throw new MoodleError(problem);
      let itemid = 0;
      for (const file of kept) itemid = (await this._copySubmittedFile(file, itemid)).itemid || itemid;
      for (const fp of newPaths) itemid = (await this.uploadDraftFile(fp, itemid)).itemid || itemid;
      if (!itemid) itemid = (await this.call('core_files_get_unused_draft_itemid')).itemid;
      params['plugindata[files_filemanager]'] = Number(itemid);
    }

    const warnings = await this.call('mod_assign_save_submission', params);
    const refused = warningText(warnings);
    if (refused) throw new MoodleError(refused, 'refused');
    return { success: true, assign_id: id, mode: rules?.drafts === false ? 'submitted' : 'draft', uploaded_files: [...newNames] };
  }

  async submitAssignment(assignId, acceptSubmissionStatement = true) {
    const id = Number(assignId);
    const [current, rules] = await Promise.all([this.getSubmissionStatus(id, true), this.getSubmissionRules(id)]);
    if (rules && !rules.other && !current.submitted_files.length && !current.online_text_html.trim()) {
      throw new MoodleError('There is nothing to submit yet. Add a file or write an answer first.');
    }
    // Without drafts, saving is submitting and Moodle has nothing left to finalise.
    if (rules?.drafts === false) return { success: true, assign_id: id, mode: 'submitted' };
    const refused = warningText(await this.call('mod_assign_submit_for_grading', {
      assignmentid: id,
      acceptsubmissionstatement: acceptSubmissionStatement ? 1 : 0,
    }));
    if (refused) throw new MoodleError(refused, 'refused');
    return { success: true, assign_id: id, mode: 'submitted' };
  }

  /**
   * Search individual Moodle files across course materials (`resource`, `folder`) and assignment attachments.
   * When `cachedOnly` is true, inspects only already-cached course contents & assignments (0 network calls).
   */
  async searchFiles(
    query = '',
    { courseId = null, courseCode = null, cachedOnly = false, forceRefresh = false } = {}
  ) {
    this._ensureDiskCacheLoaded();
    const tokens = String(query || '')
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const codeNeedle = courseCode ? String(courseCode).trim().toLowerCase() : '';

    let courses = [];
    if (cachedOnly) {
      courses = this._getCached('courses', false) || [];
    } else {
      courses = await this.getCourses(forceRefresh);
    }

    if (courseId) {
      courses = courses.filter((c) => Number(c.id) === Number(courseId));
    } else if (codeNeedle) {
      const byCode = courses.filter((c) =>
        `${c.shortname} ${c.fullname}`.toLowerCase().includes(codeNeedle)
      );
      const activeByCode = byCode.filter((c) => c.is_active);
      courses = activeByCode.length ? activeByCode : byCode;
    } else {
      const active = courses.filter((c) => c.is_active);
      courses = active.length ? active : courses;
    }

    const results = [];
    const seen = new Set();

    const pushFile = (item) => {
      const dedupeKey = `${item.course_id}|${item.filename}|${item.fileurl || item.url || ''}`;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      results.push(item);
    };

    const matchTokens = (itemText, fallbackText) => {
      if (!tokens.length) return true;
      const lower = itemText.toLowerCase();
      if (tokens.every((t) => lower.includes(t))) return true;
      const combined = `${itemText} ${fallbackText}`.toLowerCase();
      return tokens.every((t) => combined.includes(t));
    };

    if (cachedOnly) {
      const courseMap = new Map(courses.map((c) => [Number(c.id), c]));
      for (const [cacheKey, entry] of this.cache.entries()) {
        if (cacheKey.startsWith('contents:') && Array.isArray(entry?.data)) {
          const cid = Number(cacheKey.slice('contents:'.length));
          if (courseId && cid !== Number(courseId)) continue;
          const c = courseMap.get(cid) || { id: cid, shortname: '', fullname: '' };
          if (codeNeedle && !`${c.shortname} ${c.fullname}`.toLowerCase().includes(codeNeedle)) continue;
          for (const sec of entry.data) {
            for (const mod of sec.modules || []) {
              for (const f of mod.files || []) {
                const fText = `${f.filename} ${f.filepath || ''} ${f.mimetype || ''} ${mod.name || ''}`;
                const ctxText = `${c.shortname} ${c.fullname} ${sec.name || ''}`;
                if (!matchTokens(fText, ctxText)) continue;
                pushFile({
                  course_id: cid,
                  course_shortname: c.shortname || '',
                  course_name: c.fullname || '',
                  section: sec.name || '',
                  module_id: mod.id || null,
                  module_name: mod.name || '',
                  modname: mod.modname || 'resource',
                  source_type: mod.modname === 'folder' ? 'folder' : f.type === 'url' ? 'url' : 'resource',
                  filename: f.filename || mod.name || 'file',
                  filepath: f.filepath || '/',
                  filesize: f.filesize || 0,
                  timemodified: f.timemodified || 0,
                  mimetype: f.mimetype || '',
                  fileurl: f.fileurl || '',
                  url: mod.url || f.fileurl || '',
                });
              }
            }
          }
        }
      }
    } else {
      await runWithConcurrency(courses, 4, async (course) => {
        try {
          const sections = await this.getCourseContents(course.id, forceRefresh);
          for (const sec of sections) {
            for (const mod of sec.modules || []) {
              for (const f of mod.files || []) {
                const fText = `${f.filename} ${f.filepath || ''} ${f.mimetype || ''} ${mod.name || ''}`;
                const ctxText = `${course.shortname} ${course.fullname} ${sec.name || ''}`;
                if (!matchTokens(fText, ctxText)) continue;
                pushFile({
                  course_id: course.id,
                  course_shortname: course.shortname || '',
                  course_name: course.fullname || '',
                  section: sec.name || '',
                  module_id: mod.id || null,
                  module_name: mod.name || '',
                  modname: mod.modname || 'resource',
                  source_type: mod.modname === 'folder' ? 'folder' : f.type === 'url' ? 'url' : 'resource',
                  filename: f.filename || mod.name || 'file',
                  filepath: f.filepath || '/',
                  filesize: f.filesize || 0,
                  timemodified: f.timemodified || 0,
                  mimetype: f.mimetype || '',
                  fileurl: f.fileurl || '',
                  url: mod.url || f.fileurl || '',
                });
              }
            }
          }
        } catch {
          // Skip failed course so others still index cleanly
        }
      });
    }

    // Also include assignment intro attachments (prefer existing cache, or fetch lightly when not cachedOnly)
    let cachedAssignments = null;
    for (const keyCandidate of ['assignments::true', 'assignments::false']) {
      const hit = this._getCached(keyCandidate, false);
      if (Array.isArray(hit)) {
        cachedAssignments = hit;
        break;
      }
    }
    if (!cachedAssignments && !cachedOnly) {
      try {
        cachedAssignments = await this.getAssignments({ includeStatus: false, forceRefresh });
      } catch {
        cachedAssignments = [];
      }
    }
    for (const a of cachedAssignments || []) {
      if (courseId && Number(a.course_id) !== Number(courseId)) continue;
      if (codeNeedle && !`${a.course_shortname} ${a.course_name}`.toLowerCase().includes(codeNeedle)) continue;
      for (const att of a.attachments || []) {
        const fText = `${att.filename} ${att.mimetype || ''} ${a.name || ''}`;
        const ctxText = `${a.course_shortname} ${a.course_name}`;
        if (!matchTokens(fText, ctxText)) continue;
        pushFile({
          course_id: a.course_id,
          course_shortname: a.course_shortname || '',
          course_name: a.course_name || '',
          section: 'Assignments',
          module_id: a.cmid || a.id,
          module_name: a.name || 'Assignment',
          modname: 'assign',
          source_type: 'assignment',
          filename: att.filename || 'attachment',
          filepath: '/',
          filesize: att.filesize || 0,
          timemodified: att.timemodified || 0,
          mimetype: att.mimetype || '',
          fileurl: att.fileurl || '',
          url: a.url || att.fileurl || '',
        });
      }
    }

    if (tokens.length) {
      results.sort((a, b) => {
        const aNameHit = tokens.every((t) => `${a.filename}`.toLowerCase().includes(t)) ? 1 : 0;
        const bNameHit = tokens.every((t) => `${b.filename}`.toLowerCase().includes(t)) ? 1 : 0;
        if (aNameHit !== bNameHit) return bNameHit - aNameHit;
        return String(a.filename).localeCompare(String(b.filename));
      });
    }
    return results;
  }

  async getCoursePages(courseId, forceRefresh = false) {
    const cid = Number(courseId);
    const key = `pages:${cid}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const raw = await orIfRefused(this.call('mod_page_get_pages_by_courses', { 'courseids[0]': cid }), { pages: [] });
    const pages = (raw.pages || []).map((p) => ({
      id: p.id,
      cmid: p.coursemodule,
      course_id: p.course || cid,
      name: p.name || 'Page',
      intro: htmlToCleanText(p.intro || ''),
      content: this._rewriteHtmlMediaUrls(p.content || ''),
      content_text: htmlToCleanText(p.content || ''),
      timemodified: p.timemodified || 0,
      date_formatted: formatTimestamp(p.timemodified),
    }));
    this._setCached(key, pages);
    return pages;
  }

  async getCourseCompletion(courseId, forceRefresh = false) {
    const cid = Number(courseId);
    const key = `completion:${cid}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const userid = await this._getUserId();
    const raw = await orIfRefused(this.call('core_completion_get_activities_completion_status', { courseid: cid, userid }), {});
    const statuses = (raw.statuses || []).map((s) => ({
      cmid: s.cmid,
      modname: s.modname || '',
      state: Number(s.state || 0), // 0 incomplete, 1 complete, 2 complete_pass, 3 complete_fail
      completed: Number(s.state || 0) >= 1 && Number(s.state || 0) !== 3,
      tracking: Number(s.tracking || 0), // 1 manual, 2 automatic
      timecompleted: s.timecompleted || 0,
    }));
    const byCmid = {};
    for (const s of statuses) byCmid[s.cmid] = s;
    const result = { statuses, byCmid };
    this._setCached(key, result);
    return result;
  }

  async setActivityCompletion(cmid, completed = true) {
    const res = await this.call('core_completion_update_activity_completion_status_manually', {
      cmid: Number(cmid),
      completed: completed ? 1 : 0,
    });
    if (res?.status === false) throw new MoodleError(warningText(res.warnings) || 'Moodle did not change the completion mark.', 'refused');
    this._invalidateCachePrefix(['completion:', 'courses', 'dashboard_summary']);
    return { success: true, cmid: Number(cmid), completed: Boolean(completed), raw: res };
  }

  async toggleCourseFavourite(courseId, favourite = true) {
    const cid = Number(courseId);
    const res = await this.call('core_course_set_favourite_courses', {
      'courses[0][id]': cid,
      'courses[0][favourite]': favourite ? 1 : 0,
    });
    this._invalidateCachePrefix(['courses', 'courses_overview:', 'dashboard_summary']);
    return { success: true, course_id: cid, favourite: Boolean(favourite), raw: res };
  }

  async getCourseForums(courseId, forceRefresh = false) {
    const cid = Number(courseId);
    const key = `forums:${cid}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const raw = await this.call('mod_forum_get_forums_by_courses', { 'courseids[0]': cid });
    const forums = (Array.isArray(raw) ? raw : []).map((f) => ({
      id: f.id,
      cmid: f.cmid,
      course_id: f.course || cid,
      name: decodeHtmlEntities(f.name || 'Forum'),
      type: f.type || 'general',
      intro: htmlToCleanText(f.intro || ''),
      numdiscussions: Number(f.numdiscussions || 0),
      cancreatediscussions: f.cancreatediscussions !== false,
    }));
    this._setCached(key, forums);
    return forums;
  }

  async getForumDiscussions(forumId, page = 0, perpage = 25, forceRefresh = false) {
    const fid = Number(forumId);
    const key = `forum_discussions:${fid}:${page}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const raw = await this.call('mod_forum_get_forum_discussions', {
      forumid: fid,
      page: Number(page),
      perpage: Number(perpage),
    });
    const discussions = (raw.discussions || []).map((d) => ({
      id: d.id,
      discussion_id: d.discussion || d.id,
      name: decodeHtmlEntities(d.name || d.subject || 'Discussion'),
      subject: decodeHtmlEntities(d.subject || d.name || 'Discussion'),
      message_text: htmlToCleanText(d.message || ''),
      message_html: d.message || '',
      author: decodeHtmlEntities(d.userfullname || 'User'),
      userid: d.userid || null,
      pinned: Boolean(d.pinned),
      locked: Boolean(d.locked),
      numreplies: Number(d.numreplies || 0),
      timemodified: d.timemodified || d.created || 0,
      date_formatted: formatTimestamp(d.timemodified || d.created),
      canreply: Boolean(d.canreply !== false && !d.locked),
    }));
    const result = { discussions };
    this._setCached(key, result);
    return result;
  }

  async getForumDiscussionPosts(discussionId, forceRefresh = false) {
    const did = Number(discussionId);
    const key = `forum_posts:${did}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const raw = await this.call('mod_forum_get_discussion_posts', { discussionid: did });
    const posts = (raw.posts || []).map((p) => ({
      id: p.id,
      parentid: p.parentid || 0,
      subject: decodeHtmlEntities(p.subject || ''),
      message_text: htmlToCleanText(p.message || ''),
      message_html: p.message || '',
      author: decodeHtmlEntities(p.author?.fullname || p.userfullname || 'User'),
      author_id: p.author?.id || p.userid || null,
      author_picture: p.author?.urls?.profileimage || '',
      timecreated: p.timecreated || 0,
      date_formatted: formatTimestamp(p.timecreated),
      canreply: p.capabilities ? Boolean(p.capabilities.reply) : true,
    })).sort((a, b) => a.timecreated - b.timecreated || a.id - b.id); // a conversation reads from its first post
    const result = { discussion_id: did, posts };
    this._setCached(key, result);
    return result;
  }

  async replyToForumPost(postId, subject, message) {
    const res = await this.call('mod_forum_add_discussion_post', {
      postid: Number(postId),
      subject: String(subject || 'Re:'),
      message: plainTextToHtml(message),
    });
    this._invalidateCachePrefix(['forum_posts:', 'forum_discussions:']);
    return { success: true, post: res?.post || null, warnings: res?.warnings || [] };
  }

  async createForumDiscussion(forumId, subject, message) {
    const res = await this.call('mod_forum_add_discussion', {
      forumid: Number(forumId),
      subject: String(subject || ''),
      message: plainTextToHtml(message),
    });
    this._invalidateCachePrefix(['forum_discussions:', 'forums:']);
    return { success: true, discussionid: res?.discussionid || null, warnings: res?.warnings || [] };
  }

  async getCourseParticipants(courseId, forceRefresh = false) {
    const cid = Number(courseId);
    const key = `participants:${cid}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const raw = await this.call('core_enrol_get_enrolled_users', { courseid: cid });
    const users = (Array.isArray(raw) ? raw : []).map((u) => ({
      id: u.id,
      fullname: u.fullname || `${u.firstname || ''} ${u.lastname || ''}`.trim() || 'User',
      email: u.email || '',
      profileimageurl: u.profileimageurlsmall || u.profileimageurl || '',
      roles: Array.isArray(u.roles) ? u.roles.map((r) => r.shortname || r.name).filter(Boolean) : [],
      role_names: Array.isArray(u.roles) ? u.roles.map(roleName).filter(Boolean) : [],
      lastcourseaccess: u.lastcourseaccess || 0,
      lastaccess_formatted: formatTimestamp(u.lastcourseaccess),
    }));
    users.sort((a, b) => {
      const aStaff = a.roles.some((r) => /teacher|tutor|instructor|manager/i.test(r)) ? 0 : 1;
      const bStaff = b.roles.some((r) => /teacher|tutor|instructor|manager/i.test(r)) ? 0 : 1;
      if (aStaff !== bStaff) return aStaff - bStaff;
      return a.fullname.localeCompare(b.fullname);
    });
    this._setCached(key, users);
    return users;
  }

  async getQuizAttempts(quizId, forceRefresh = false) {
    const qid = Number(quizId);
    const key = `quiz_attempts:${qid}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const userid = await this._getUserId();
    const [attRaw, bestRaw] = await Promise.all([
      this.call('mod_quiz_get_user_attempts', { quizid: qid, userid, status: 'all' }),
      orIfRefused(this.call('mod_quiz_get_user_best_grade', { quizid: qid, userid }), null),
    ]);

    const attempts = ((attRaw && attRaw.attempts) || []).map((a) => ({
      id: a.id,
      attempt: a.attempt || 1,
      state: a.state || '',
      timestart: a.timestart || 0,
      timefinish: a.timefinish || 0,
      timestart_formatted: formatTimestamp(a.timestart),
      timefinish_formatted: formatTimestamp(a.timefinish),
      sumgrades: a.sumgrades ?? null,
    }));

    const result = {
      quiz_id: qid,
      attempts,
      best_grade: bestRaw && bestRaw.hasgrade ? bestRaw.grade : null,
      has_grade: Boolean(bestRaw && bestRaw.hasgrade),
    };
    this._setCached(key, result);
    return result;
  }

  async _fetchInProgressAttemptQuestions(attemptId) {
    const aid = Number(attemptId);
    const bySlot = new Map();
    const collected = [];
    let page = 0;
    for (let step = 0; step < 50; step += 1) {
      const data = await this.call('mod_quiz_get_attempt_data', { attemptid: aid, page });
      for (const q of data?.questions || []) {
        const slotKey = q?.slot !== undefined && q?.slot !== null ? `slot:${q.slot}` : `idx:${collected.length}`;
        if (!bySlot.has(slotKey)) {
          bySlot.set(slotKey, q);
          collected.push(q);
        }
      }
      const next = data?.nextpage;
      if (typeof next !== 'number' || next < 0 || next === page) break;
      page = next;
    }
    return { grade: null, questions: collected };
  }

  async getQuizAttemptReview(attemptId, forceRefresh = false, { attemptState = '' } = {}) {
    const aid = Number(attemptId);
    const stateTag = String(attemptState || '').trim().toLowerCase() || 'auto';
    const key = `quiz_attempt_review:${aid}:${stateTag}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    let raw = null;
    if (stateTag === 'inprogress') {
      raw = await this._fetchInProgressAttemptQuestions(aid);
    } else {
      try {
        raw = await this.call('mod_quiz_get_attempt_review', { attemptid: aid, page: -1 });
      } catch (err) {
        const msg = String(err?.message || '');
        if (/not closed|not finished|inprogress|in progress|still open/i.test(msg)) {
          raw = await this._fetchInProgressAttemptQuestions(aid);
        } else {
          throw err;
        }
      }
    }

    const rawQuestions = Array.isArray(raw?.questions) ? raw.questions : [];
    const parsedQuestions = [];

    for (const q of rawQuestions) {
      const rawType = String(q?.type || 'essay').trim().toLowerCase();
      const rawHtml = String(q?.html || '');

      // Extract AMD ddimageortext / ddmarker init JSON before removing <script> tags
      const parseDdInitPayload = (qtypeMod) => {
        const re = new RegExp(
          `require\\(\\['${qtypeMod}\\/question'\\],\\s*function\\([^)]*\\)\\s*\\{\\s*amd\\.init\\([^,]+,\\s*(?:true|false),\\s*([\\s\\S]*?)\\)\\s*;\\s*M\\.util`,
          'i'
        );
        const m = rawHtml.match(re);
        if (!m || !m[1]) return null;
        try {
          return JSON.parse(m[1]);
        } catch {
          return null;
        }
      };

      // Extract raw [bracket] answers inside .rightanswer before Cheerio parses literal tags like [<select>]
      const rawRightMatch = rawHtml.match(/<div[^>]*class="[^"]*\brightanswer\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
      const rawRightInner = rawRightMatch ? rawRightMatch[1] : '';
      const rawBracketAnswers = [...rawRightInner.matchAll(/\[([^\]]+)\]/g)]
        .map((m) =>
          m[1]
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&amp;/gi, '&')
            .replace(/&quot;/gi, '"')
            .replace(/&#0?39;/gi, "'")
            .replace(/\s+/g, ' ')
            .trim()
        )
        .filter(Boolean);

      const $ = cheerio.load(rawHtml, null, false);
      $('script, style, .accesshide, .sr-only, .questionflag').remove();

      const rightAnswerRaw = htmlToCleanText($('.rightanswer').html() || '');
      const cleanAnswerHint = rightAnswerRaw
        .replace(/^The correct answers? (?:is|are):?\s*/i, '')
        .trim();
      const feedback = [
        htmlToCleanText($('.generalfeedback').html() || ''),
        htmlToCleanText($('.feedback .specificfeedback').html() || ''),
        htmlToCleanText($('.comment').html() || ''),
      ]
        .filter(Boolean)
        .join('\n');

      const markNum = Number(q?.mark);
      const maxMarkNum = Number(q?.maxmark);
      const isFullMark =
        Number.isFinite(markNum) && Number.isFinite(maxMarkNum) && maxMarkNum > 0 && markNum >= maxMarkNum;
      const statusStr = String(q?.status || q?.state || '');
      const isCorrectState =
        isFullMark || (/\bcorrect\b/i.test(statusStr) && !/\bincorrect\b/i.test(statusStr));
      const isIncorrectState = /\bincorrect\b/i.test(statusStr) && !isFullMark;

      // Capture inline content images inside .qtext (ignoring Moodle theme UI icons)
      let promptImageUrl = '';
      let promptImageAlt = '';
      $('.qtext img').each((_, imgEl) => {
        if (promptImageUrl) return;
        const $img = $(imgEl);
        const src = String($img.attr('src') || '').trim();
        if (!src || /\/theme\/image\.php\//i.test(src) || $img.hasClass('icon') || $img.hasClass('questionflagimage')) {
          return;
        }
        promptImageUrl = src;
        promptImageAlt = String($img.attr('alt') || '').trim();
      });

      const extractCleanQuestionHtml = ($rootNode, { stripImgSrc = '' } = {}) => {
        if (!$rootNode || !$rootNode.length) return '';
        const $clone = $rootNode.clone();
        $clone
          .find(
            'script, style, noscript, iframe, object, embed, form, select, input, textarea, .accesshide, .sr-only, .visually-hidden, .questionflag, a.feedbacktrigger, span.feedbackspan, i.icon, i.fa, i.fa-regular, i.fa-solid, img.icon, img.questionflagimage'
          )
          .remove();
        $clone.find('img').each((_, imgEl) => {
          const $img = $(imgEl);
          const src = String($img.attr('src') || '').trim();
          if (!src || /\/theme\/image\.php\//i.test(src) || (stripImgSrc && src === stripImgSrc)) {
            $img.remove();
          }
        });
        $clone.find('*').each((_, el) => {
          const attribs = el.attribs || {};
          for (const attrName of Object.keys(attribs)) {
            const low = attrName.toLowerCase();
            const val = String(attribs[attrName] || '').trim();
            if (low.startsWith('on') || low === 'srcdoc') {
              $(el).removeAttr(attrName);
            } else if ((low === 'href' || low === 'src') && /^javascript:/i.test(val)) {
              $(el).removeAttr(attrName);
            }
          }
        });
        const htmlOut = String($clone.html() || '').trim();
        if (!htmlOut) return '';
        const hasText = Boolean($clone.text().replace(/\s+/g, '').length);
        const hasMediaOrTable = $clone.find('img, table, hr').length > 0;
        if (!hasText && !hasMediaOrTable) return '';
        return htmlOut;
      };

      const $qtextClean = $('.qtext').clone();
      $qtextClean.find('select, input, textarea').remove();
      const basePrompt = htmlToCleanText($qtextClean.html() || '') || htmlToCleanText(q?.html || '');
      const promptHtml = extractCleanQuestionHtml($qtextClean, { stripImgSrc: promptImageUrl });

      const stripUnwrappedHint = cleanAnswerHint.replace(/^['"]|['"]\.?$/g, '').trim();

      const parseChoiceBlock = () => {
        const options = [];
        const checkedIndices = [];
        const selectedTexts = [];
        $('.answer > div, .answer .r0, .answer .r1, .answer li').each((_, row) => {
          const $row = $(row);
          if ($row.hasClass('qtype_multichoice_clearchoice')) return;
          const inp = $row.find('input[type="radio"], input[type="checkbox"]').first();
          if (!inp.length) return;
          if (String(inp.attr('value') ?? '') === '-1') return;
          const labelClone = $row.clone();
          labelClone.find('input, i.icon, .icon, .answernumber').remove();
          const optText = labelClone.text().replace(/^[a-z0-9][.)]\s+/i, '').replace(/\s+/g, ' ').trim();
          if (!optText || /^clear my choice$/i.test(optText)) return;
          const isChecked = inp.is('[checked]') || inp.attr('checked') !== undefined;
          const isRowCorrect =
            $row.hasClass('correct') ||
            $row.find('.correct, i.fa-check, img[title*="Correct" i]').length > 0;
          options.push(optText);
          if (isChecked) selectedTexts.push(optText);
          if (isRowCorrect || (isChecked && isCorrectState)) {
            checkedIndices.push(options.length - 1);
          }
        });

        let correctIndices = [...new Set(checkedIndices)];
        if (!correctIndices.length && cleanAnswerHint) {
          const hintLower = cleanAnswerHint.toLowerCase();
          options.forEach((opt, idx) => {
            if (opt.toLowerCase() === stripUnwrappedHint.toLowerCase()) correctIndices.push(idx);
          });
          if (!correctIndices.length) {
            const parts = cleanAnswerHint
              .split(/\s*(?:;|,\s+|\n)\s*/)
              .map((s) => s.replace(/^['"]|['"]\.?$/g, '').trim().toLowerCase())
              .filter(Boolean);
            options.forEach((opt, idx) => {
              const oLower = opt.toLowerCase();
              if (parts.some((p) => p === oLower || (oLower.length >= 2 && p.includes(oLower))) || hintLower.includes(oLower)) {
                correctIndices.push(idx);
              }
            });
          }
          correctIndices = [...new Set(correctIndices)];
        }
        return { options, correctIndices, selectedTexts };
      };

      const parseMatchBlock = () => {
        const pairs = [];
        const poolSet = new Set();
        $('table.answer tr').each((_, tr) => {
          const $tr = $(tr);
          const left = $tr.find('td.text').text().replace(/\s+/g, ' ').trim();
          const $opts = $tr.find('select option');
          $opts.each((__, optEl) => {
            const $opt = $(optEl);
            const val = String($opt.attr('value') ?? '');
            const txt = $opt.text().replace(/\s+/g, ' ').trim();
            if (!txt || val === '' || val === '0' || /^choose\.{0,3}$/i.test(txt)) return;
            poolSet.add(txt);
          });
          const selEl = $tr.find('select option[selected]').first();
          const selVal = String(selEl.attr('value') ?? '');
          const selTxt =
            selVal && selVal !== '0' ? selEl.text().replace(/\s+/g, ' ').trim() : '';
          const rowCorrect =
            isFullMark || $tr.hasClass('correct') || $tr.find('.correct, i.fa-check').length > 0;
          if (left) {
            pairs.push({ prompt: left, match: rowCorrect ? selTxt : '' });
          }
        });

        if (cleanAnswerHint) {
          let segs = cleanAnswerHint.split(/[;\n]+/).map((s) => s.trim()).filter(Boolean);
          if (segs.length === 1 && segs[0].includes(',') && /->|→|=/.test(segs[0])) {
            const commaSegs = segs[0].split(/,\s*/).map((s) => s.trim()).filter(Boolean);
            if (commaSegs.every((s) => /->|→|=|:/.test(s))) segs = commaSegs;
          }
          for (const seg of segs) {
            const parts = seg.split(/\s*(?:->|→|–|=|:)\s*/);
            if (parts.length >= 2) {
              const lPart = parts[0].trim();
              const rPart = parts.slice(1).join(': ').trim();
              if (rPart) poolSet.add(rPart);
              const found = pairs.find((p) => p.prompt.toLowerCase().includes(lPart.toLowerCase()));
              if (found) found.match = rPart;
              else pairs.push({ prompt: lPart, match: rPart });
            }
          }
        }

        const knownPairs = pairs.filter((p) => p.prompt && p.match);
        const answerSummary =
          cleanAnswerHint || knownPairs.map((p) => `${p.prompt} → ${p.match}`).join('\n');
        return { pairs: pairs.filter((p) => p.prompt), pool: [...poolSet], answerSummary };
      };

      const parseCtx = { $, slot: q.slot || parsedQuestions.length + 1, aid, rawType, basePrompt, promptHtml, cleanAnswerHint, feedback,
        rightAnswerRaw, isCorrectState, parseChoiceBlock, parseMatchBlock, rawHtml, question: q, extractCleanQuestionHtml, htmlToCleanText };
      // An addon's parser for this Moodle type comes first (Help → Addons); null hands it back to PolyKit.
      const fromAddon = parseWithFirstParser(rawType, parseCtx);
      if (fromAddon) { parsedQuestions.push(fromAddon); continue; }

      if (rawType === 'truefalse') {
        if (!basePrompt) continue;
        const trueInp = $('.answer input[value="1"], .answer input[id*="true" i]').first();
        const falseInp = $('.answer input[value="0"], .answer input[id*="false" i]').first();
        const trueChecked = trueInp.is('[checked]') || trueInp.attr('checked') !== undefined;
        const falseChecked = falseInp.is('[checked]') || falseInp.attr('checked') !== undefined;
        const selectedChoice = trueChecked ? 'True' : falseChecked ? 'False' : '';

        let answer = '';
        if (/^true\b/i.test(stripUnwrappedHint)) answer = 'True';
        else if (/^false\b/i.test(stripUnwrappedHint)) answer = 'False';
        else if (isCorrectState && selectedChoice) answer = selectedChoice;
        else if (isIncorrectState && selectedChoice) answer = selectedChoice === 'True' ? 'False' : 'True';

        const explParts = [];
        if (feedback) explParts.push(feedback);
        if (!answer && selectedChoice) explParts.push(`Your attempt selection: ${selectedChoice}`);
        if (rightAnswerRaw && rightAnswerRaw !== feedback) explParts.push(rightAnswerRaw);

        parsedQuestions.push({
          type: 'truefalse',
          slot: q.slot || parsedQuestions.length + 1,
          prompt: basePrompt,
          ...(promptHtml ? { promptHtml } : {}),
          ...(promptImageUrl ? { promptImageUrl, promptImageAlt } : {}),
          options: ['True', 'False'],
          correctIndices: answer ? [answer === 'False' ? 1 : 0] : [],
          answerText: answer,
          acceptedAnswers: answer ? [answer] : [],
          explanation: explParts.join('\n'),
          source: { kind: 'moodle_quiz', attemptId: aid, moodleType: rawType },
        });
        continue;
      }

      if (rawType === 'description') {
        continue;
      }

      if (rawType === 'multichoice' || rawType === 'multichoiceset' || rawType === 'calculatedmulti') {
        if (!basePrompt) continue;
        const { options, correctIndices, selectedTexts } = parseChoiceBlock();
        const isCheckboxMulti = $('.answer input[type="checkbox"]').length > 0;
        const explParts = [];
        if (feedback) explParts.push(feedback);
        if (!correctIndices.length && selectedTexts.length) {
          explParts.push(`Your attempt selection: ${selectedTexts.join(', ')}`);
        }
        if (rightAnswerRaw && rightAnswerRaw !== feedback) explParts.push(rightAnswerRaw);

        parsedQuestions.push({
          type: options.length ? 'mcq' : 'flashcard',
          slot: q.slot || parsedQuestions.length + 1,
          prompt: basePrompt,
          ...(promptHtml ? { promptHtml } : {}),
          ...(promptImageUrl ? { promptImageUrl, promptImageAlt } : {}),
          options,
          correctIndices,
          multiSelect: isCheckboxMulti || correctIndices.length > 1,
          answerText: cleanAnswerHint || correctIndices.map((i) => options[i]).join(', '),
          explanation: explParts.join('\n'),
          source: { kind: 'moodle_quiz', attemptId: aid, moodleType: rawType },
        });
        continue;
      }

      if (rawType === 'match' || rawType === 'randomsamatch') {
        if (!basePrompt) continue;
        const { pairs, pool, answerSummary } = parseMatchBlock();
        parsedQuestions.push({
          type: pairs.length ? 'match' : 'flashcard',
          slot: q.slot || parsedQuestions.length + 1,
          prompt: basePrompt,
          ...(promptHtml ? { promptHtml } : {}),
          ...(promptImageUrl ? { promptImageUrl, promptImageAlt } : {}),
          pairs,
          options: pool,
          answerText: answerSummary,
          explanation: feedback || rightAnswerRaw,
          source: { kind: 'moodle_quiz', attemptId: aid, moodleType: rawType },
        });
        continue;
      }

      if (rawType === 'shortanswer') {
        if (!basePrompt) continue;
        const typed = String($('.answer input[type="text"], .answer input.form-control').attr('value') || '').trim();
        const ans = cleanAnswerHint || (isCorrectState ? typed : '');
        const explParts = [];
        if (feedback) explParts.push(feedback);
        if (!ans && typed) explParts.push(`Your attempt response: ${typed}`);
        if (rightAnswerRaw && rightAnswerRaw !== feedback) explParts.push(rightAnswerRaw);

        parsedQuestions.push({
          type: 'shortanswer',
          slot: q.slot || parsedQuestions.length + 1,
          prompt: basePrompt,
          ...(promptHtml ? { promptHtml } : {}),
          ...(promptImageUrl ? { promptImageUrl, promptImageAlt } : {}),
          caseSensitive: false,
          answerText: ans,
          acceptedAnswers: ans ? ans.split(/\s*(?:OR|,|;)\s*/i).map((x) => x.trim()).filter(Boolean) : [],
          explanation: explParts.join('\n'),
          source: { kind: 'moodle_quiz', attemptId: aid, moodleType: rawType },
        });
        continue;
      }

      if (rawType === 'numerical' || rawType === 'calculated' || rawType === 'calculatedsimple') {
        if (!basePrompt) continue;
        const typed = String($('.answer input[type="text"], .answer input.form-control').attr('value') || '').trim();
        const rawAnsStr = cleanAnswerHint || (isCorrectState ? typed : '');
        const tolMatch = rawAnsStr.match(/^(.*?)\s*[±+\/-]{1,2}\s*([0-9.]+)\s*(.*)$/);
        const baseAnsPart = tolMatch ? tolMatch[1].trim() : rawAnsStr;
        const tolerance = tolMatch && Number.isFinite(Number(tolMatch[2])) ? Number(tolMatch[2]) : 0;
        const numMatch = baseAnsPart.match(/[-+]?\d+(?:\.\d+)?(?:e[+-]?\d+)?/i);
        const numericAnswer = numMatch && Number.isFinite(Number(numMatch[0])) ? Number(numMatch[0]) : null;
        const trailingUnit = tolMatch
          ? String(tolMatch[3] || '').trim()
          : numMatch
            ? baseAnsPart.slice(baseAnsPart.indexOf(numMatch[0]) + numMatch[0].length).trim()
            : '';

        const explParts = [];
        if (feedback) explParts.push(feedback);
        if (rawAnsStr === '' && typed) explParts.push(`Your attempt response: ${typed}`);
        if (rightAnswerRaw && rightAnswerRaw !== feedback) explParts.push(rightAnswerRaw);

        parsedQuestions.push({
          type: rawType === 'numerical' ? 'numerical' : 'calculated',
          slot: q.slot || parsedQuestions.length + 1,
          prompt: basePrompt,
          ...(promptHtml ? { promptHtml } : {}),
          ...(promptImageUrl ? { promptImageUrl, promptImageAlt } : {}),
          numericAnswer,
          tolerance,
          unit: trailingUnit,
          formula: numericAnswer !== null ? String(numericAnswer) : '',
          variables: [],
          answerText: rawAnsStr || (numericAnswer !== null ? `${numericAnswer}${trailingUnit ? ` ${trailingUnit}` : ''}` : ''),
          explanation: explParts.join('\n'),
          source: { kind: 'moodle_quiz', attemptId: aid, moodleType: rawType },
        });
        continue;
      }

      if (rawType === 'multianswer') {
        const $form = $('.formulation').clone();
        $form.find('input[type="hidden"], h4.accesshide, .visually-hidden, .sr-only, script, .questionflag').remove();
        const blanks = [];
        let blankIdx = 0;

        $form.find('span.subquestion').each((_, spanEl) => {
          blankIdx += 1;
          const $sp = $(spanEl);
          const $trig = $sp.find('a.feedbacktrigger').first();
          const popHtml = String($trig.attr('data-bs-content') || $trig.attr('data-content') || '');
          let blankAns = '';
          if (popHtml) {
            const popText = cheerio
              .load(popHtml.replace(/<br\s*\/?>/gi, '\n'), null, false)
              .text()
              .replace(/[ \t]+/g, ' ');
            const ansM = popText.match(/The correct answer is:\s*([^\r\n]+)/i);
            if (ansM && ansM[1]) {
              blankAns = ansM[1].replace(/\s*Mark\s+[\d.]+\s+out\s+of\s+[\d.]+\s*$/i, '').trim();
            }
          }

          let kind = 'shortanswer';
          const options = [];
          const $sel = $sp.find('select').first();
          if ($sel.length) {
            kind = 'mcq';
            $sel.find('option').each((__, optEl) => {
              const v = String($(optEl).attr('value') ?? '');
              const txt = $(optEl).text().replace(/\s+/g, ' ').trim();
              if (txt && v !== '' && !/^choose\.{0,3}$/i.test(txt)) options.push(txt);
            });
            if (!blankAns && isFullMark) {
              const chosen = $sel.find('option[selected]').first().text().replace(/\s+/g, ' ').trim();
              if (chosen && !/^choose\.{0,3}$/i.test(chosen)) blankAns = chosen;
            }
          } else {
            const $radios = $sp.find('input[type="radio"], input[type="checkbox"]');
            if ($radios.length) {
              kind = 'mcq';
              $sp.find('label').each((__, lbl) => {
                const txt = $(lbl).text().replace(/\s+/g, ' ').trim();
                if (txt) options.push(txt);
              });
            } else {
              const $inp = $sp.find('input[type="text"]').first();
              const typed = String($inp.attr('value') || '').trim();
              if (!blankAns && isFullMark && typed) blankAns = typed;
              if (blankAns && /^[-+]?\d+(?:\.\d+)?$/.test(blankAns) && Number($inp.attr('size') || 99) <= 6) {
                kind = 'numerical';
              }
            }
          }

          blanks.push({
            index: blankIdx,
            kind,
            options,
            answer: blankAns,
            acceptedAnswers: blankAns ? [blankAns] : [],
            tolerance: 0,
          });
          $sp.replaceWith(` {{${blankIdx}}} `);
        });

        const templateHtml = extractCleanQuestionHtml($form, { stripImgSrc: promptImageUrl });
        const template = htmlToCleanText($form.html() || '') || basePrompt;
        if (!template && !blanks.length) continue;
        parsedQuestions.push({
          type: 'cloze',
          slot: q.slot || parsedQuestions.length + 1,
          prompt: template.replace(/\{\{(\d+)\}\}/g, '[Blank $1]'),
          ...(promptHtml ? { promptHtml } : {}),
          ...(promptImageUrl ? { promptImageUrl, promptImageAlt } : {}),
          template,
          ...(templateHtml ? { templateHtml } : {}),
          blanks,
          answerText: blanks.filter((b) => b.answer).map((b) => `[${b.index}] ${b.answer}`).join(' · '),
          explanation: feedback || rightAnswerRaw,
          source: { kind: 'moodle_quiz', attemptId: aid, moodleType: rawType },
        });
        continue;
      }

      if (rawType === 'gapselect' || rawType === 'ddwtos') {
        const $cloze = $('.qtext').clone();
        const gaps = [];
        const choicesMap = new Map();
        const upsertChoice = (text, group = 1, infinite = false) => {
          const clean = String(text || '').trim();
          if (!clean) return;
          const k = `${group}::${clean.toLowerCase()}`;
          if (!choicesMap.has(k)) choicesMap.set(k, { text: clean, group, infinite: Boolean(infinite) });
          else if (infinite) choicesMap.get(k).infinite = true;
        };

        let blankNum = 0;
        if (rawType === 'gapselect') {
          $cloze.find('span.control, select').each((_, el) => {
            const $el = $(el);
            if ($el.is('select') && $el.closest('span.control').length) return;
            blankNum += 1;
            const $sel = $el.is('select') ? $el : $el.find('select').first();
            const cls = `${$el.attr('class') || ''} ${$sel.attr('class') || ''}`;
            const grpM = cls.match(/\bgroup(\d+)\b/);
            const group = grpM ? Number(grpM[1]) : 1;
            let chosenAns = '';
            $sel.find('option').each((__, oEl) => {
              const v = String($(oEl).attr('value') ?? '');
              const t = $(oEl).text().replace(/\s+/g, ' ').trim();
              if (t && v !== '' && v !== '0' && !/^choose\.{0,3}$/i.test(t)) {
                upsertChoice(t, group, false);
                if (isFullMark && ($(oEl).is('[selected]') || $(oEl).attr('selected') !== undefined)) {
                  chosenAns = t;
                }
              }
            });
            const ansFromRight = rawBracketAnswers[blankNum - 1] || '';
            const finalAns = ansFromRight || chosenAns;
            if (finalAns) upsertChoice(finalAns, group, false);
            gaps.push({ index: blankNum, group, answer: finalAns });
            $el.replaceWith(` {{${blankNum}}} `);
          });
        } else {
          // ddwtos
          $('.answercontainer .draghome, .drags .draghome').each((_, d) => {
            const $d = $(d);
            const t = $d.text().replace(/\s+/g, ' ').trim();
            const cls = String($d.attr('class') || '');
            const grpM = cls.match(/\bgroup(\d+)\b/);
            const group = grpM ? Number(grpM[1]) : 1;
            const infinite = /\binfinite\b/.test(cls);
            if (t) upsertChoice(t, group, infinite);
          });

          $cloze.find('span.drop, span[class*="place"]').each((_, el) => {
            blankNum += 1;
            const $el = $(el);
            const cls = String($el.attr('class') || '');
            const grpM = cls.match(/\bgroup(\d+)\b/);
            const group = grpM ? Number(grpM[1]) : 1;
            const val = $el.text().replace(/\s+/g, ' ').trim();
            const ansFromRight = rawBracketAnswers[blankNum - 1] || '';
            const finalAns = ansFromRight || (isFullMark ? val : '');
            if (finalAns) upsertChoice(finalAns, group, false);
            gaps.push({ index: blankNum, group, answer: finalAns });
            $el.replaceWith(` {{${blankNum}}} `);
          });
        }

        $cloze.find('i.icon, i.fa, i.fa-regular, i.fa-solid, span.feedbackspan').remove();
        const templateHtml = extractCleanQuestionHtml($cloze, { stripImgSrc: promptImageUrl });
        const template = htmlToCleanText($cloze.html() || '') || basePrompt;
        if (!template && !gaps.length) continue;
        const choices = [...choicesMap.values()];
        parsedQuestions.push({
          type: rawType,
          slot: q.slot || parsedQuestions.length + 1,
          prompt: template.replace(/\{\{(\d+)\}\}/g, '[Blank $1]'),
          ...(promptHtml ? { promptHtml } : {}),
          ...(promptImageUrl ? { promptImageUrl, promptImageAlt } : {}),
          template,
          ...(templateHtml ? { templateHtml } : {}),
          gaps,
          choices,
          answerText: gaps.some((g) => g.answer)
            ? gaps.map((g) => `[${g.index}] ${g.answer}`).join(' · ')
            : cleanAnswerHint,
          explanation: feedback || rightAnswerRaw,
          source: { kind: 'moodle_quiz', attemptId: aid, moodleType: rawType },
        });
        continue;
      }

      if (rawType === 'ordering') {
        const promptHtml = $('.qtext > .clearfix').first().html() || '';
        const cleanOrderPrompt = htmlToCleanText(promptHtml) || basePrompt;
        if (!cleanOrderPrompt) continue;

        const correctItems = [];
        $('.outcome .rightanswer ol.correctorder li, .rightanswer ol.correctorder li').each((_, li) => {
          const $c = $(li).clone();
          $c.find('i, .icon').remove();
          const t = $c.text().replace(/\s+/g, ' ').trim();
          if (t) correctItems.push(t);
        });

        const displayedItems = [];
        $('ul.sortablelist li [data-itemcontent], ul.sortablelist li, .answer.ordering li').each((_, el) => {
          const $el = $(el);
          if ($el.is('li') && $el.find('[data-itemcontent]').length) return;
          const $c = $el.clone();
          $c.find('i, .icon').remove();
          const t = $c.text().replace(/\s+/g, ' ').trim();
          if (t && !displayedItems.includes(t)) displayedItems.push(t);
        });

        let answerKnown = false;
        let finalItems = [];
        if (correctItems.length) {
          finalItems = correctItems;
          answerKnown = true;
        } else if (isFullMark && displayedItems.length) {
          finalItems = displayedItems;
          answerKnown = true;
        } else if (cleanAnswerHint && !/grading type/i.test(cleanAnswerHint)) {
          finalItems = cleanAnswerHint.split(/\s*(?:;|->|→|\n)\s*/).map((s) => s.trim()).filter(Boolean);
          answerKnown = finalItems.length > 0;
        } else {
          finalItems = displayedItems;
          answerKnown = false;
        }

        const gradingTypeTxt = $('.outcome .gradingtype').text() || '';
        const gradingMode = /relative/i.test(gradingTypeTxt) ? 'relative' : 'absolute';
        parsedQuestions.push({
          type: 'ordering',
          slot: q.slot || parsedQuestions.length + 1,
          prompt: cleanOrderPrompt,
          ...(promptHtml ? { promptHtml } : {}),
          ...(promptImageUrl ? { promptImageUrl, promptImageAlt } : {}),
          items: finalItems,
          gradingMode,
          answerKnown,
          answerText: answerKnown ? finalItems.map((it, i) => `${i + 1}. ${it}`).join('\n') : '',
          explanation: feedback || (!answerKnown ? 'Unrevealed order from Moodle review (click Edit in Study Hub to set correct order).' : rightAnswerRaw),
          source: { kind: 'moodle_quiz', attemptId: aid, moodleType: rawType },
        });
        continue;
      }

      if (rawType === 'ddimageortext') {
        if (!basePrompt) continue;
        const backgroundImageUrl = String(
          $('img.dropbackground, .droparea img, .ddarea img').first().attr('src') || ''
        ).trim();
        const dragItems = [];
        const groupChoiceMap = new Map();
        $('.draghomes .draghome').each((_, el) => {
          const $el = $(el);
          const cls = String($el.attr('class') || '');
          const grpM = cls.match(/\bgroup(\d+)\b/);
          const chM = cls.match(/\bchoice(\d+)\b/);
          const group = grpM ? Number(grpM[1]) : 1;
          const choiceNo = chM ? Number(chM[1]) : dragItems.length + 1;
          const infinite = /\binfinite\b/.test(cls);
          const $img = $el.is('img') ? $el : $el.find('img').first();
          const imgSrc = $img.length ? String($img.attr('src') || '').trim() : '';
          const alt = $img.length ? String($img.attr('alt') || '').trim() : '';
          const txt = ($el.text() || alt || '').replace(/\s+/g, ' ').trim();
          const itemId = `g${group}_c${choiceNo}`;
          if (!groupChoiceMap.has(itemId)) {
            const itemObj = {
              id: itemId,
              text: txt || `Item ${choiceNo}`,
              ...(imgSrc ? { imageUrl: imgSrc } : {}),
              group,
              infinite,
            };
            groupChoiceMap.set(itemId, itemObj);
            dragItems.push(itemObj);
          }
        });

        const amdDrops = parseDdInitPayload('qtype_ddimageortext');
        const dropzones = [];
        if (amdDrops && typeof amdDrops === 'object' && !Array.isArray(amdDrops)) {
          for (const [placeKey, info] of Object.entries(amdDrops)) {
            const no = String(info?.no || placeKey);
            const group = Number(info?.group || 1) || 1;
            const xy = Array.isArray(info?.xy) ? info.xy : [0, 0];
            const pxX = Number(xy[0] || 0);
            const pxY = Number(xy[1] || 0);
            let correctItemId = '';
            const $inp = $(`input.placeinput.place${no}`);
            const chosenChoiceNo = Number($inp.attr('value') || 0);
            if (isFullMark && chosenChoiceNo > 0) {
              const cand = `g${group}_c${chosenChoiceNo}`;
              if (groupChoiceMap.has(cand)) correctItemId = cand;
            }
            dropzones.push({
              id: `zone_${no}`,
              label: String(info?.text || `Drop ${no}`).trim(),
              x: 50,
              y: 50,
              group,
              correctItemId,
              shape: 'rect',
              coords: `px:${pxX},${pxY}`,
            });
          }
        }

        parsedQuestions.push({
          type: 'ddimageortext',
          slot: q.slot || parsedQuestions.length + 1,
          prompt: basePrompt,
          ...(promptHtml ? { promptHtml } : {}),
          ...(backgroundImageUrl ? { backgroundImageUrl } : {}),
          dragItems,
          dropzones,
          answerText: cleanAnswerHint || '',
          explanation: feedback || rightAnswerRaw,
          source: { kind: 'moodle_quiz', attemptId: aid, moodleType: rawType },
        });
        continue;
      }

      if (rawType === 'ddmarker') {
        if (!basePrompt) continue;
        const backgroundImageUrl = String(
          $('img.dropbackground, .droparea img, .ddarea img').first().attr('src') || ''
        ).trim();
        const markers = [];
        const markerByChoice = new Map();
        $('.draghomes span.marker').each((_, el) => {
          const $el = $(el);
          const cls = String($el.attr('class') || '');
          const chM = cls.match(/\bchoice(\d+)\b/);
          const choiceNo = chM ? String(chM[1]) : String(markers.length + 1);
          const dragNoM = cls.match(/\bdragno(\d+)\b/);
          const infinite = /\binfinite\b/.test(cls);
          const count = infinite ? 0 : dragNoM ? Number(dragNoM[1]) : 1;
          const label = $el.find('.markertext').text().replace(/\s+/g, ' ').trim() || `Marker ${choiceNo}`;
          if (!markerByChoice.has(choiceNo)) {
            const mObj = { id: `m${choiceNo}`, label, count };
            markerByChoice.set(choiceNo, mObj);
            markers.push(mObj);
          }
        });

        const amdZones = parseDdInitPayload('qtype_ddmarker');
        const dropzones = [];
        if (Array.isArray(amdZones) && amdZones.length) {
          amdZones.forEach((z, idx) => {
            const markerTxt = String(z?.markertext || z?.text || '').trim();
            const matchedMarker = markers.find((m) => m.label.toLowerCase() === markerTxt.toLowerCase());
            dropzones.push({
              id: `zone_${idx + 1}`,
              label: markerTxt || `Zone ${idx + 1}`,
              x: 50,
              y: 50,
              group: 1,
              markerId: matchedMarker ? matchedMarker.id : '',
              shape: String(z?.shape || 'circle').toLowerCase(),
              coords: `px:${String(z?.coords || '')}`,
            });
          });
        } else if (isFullMark) {
          $('input.choices').each((_, inpEl) => {
            const $inp = $(inpEl);
            const cls = String($inp.attr('class') || '');
            const chM = cls.match(/\bchoice(\d+)\b/);
            const val = String($inp.attr('value') || '').trim();
            if (!chM || !val) return;
            const mObj = markerByChoice.get(String(chM[1]));
            for (const pair of val.split(';').map((s) => s.trim()).filter(Boolean)) {
              dropzones.push({
                id: `zone_${dropzones.length + 1}`,
                label: mObj?.label || `Zone ${dropzones.length + 1}`,
                x: 50,
                y: 50,
                group: 1,
                markerId: mObj ? mObj.id : '',
                shape: 'circle',
                coords: `px:${pair},28`,
              });
            }
          });
        }

        parsedQuestions.push({
          type: 'ddmarker',
          slot: q.slot || parsedQuestions.length + 1,
          prompt: basePrompt,
          ...(promptHtml ? { promptHtml } : {}),
          ...(backgroundImageUrl ? { backgroundImageUrl } : {}),
          markers,
          dropzones,
          answerText: cleanAnswerHint || '',
          explanation: feedback || rightAnswerRaw,
          source: { kind: 'moodle_quiz', attemptId: aid, moodleType: rawType },
        });
        continue;
      }

      if (rawType === 'essay') {
        if (!basePrompt) continue;
        const essayAns =
          htmlToCleanText($('.qtype_essay_response').html() || '') ||
          String($('.answer textarea, .qtype_essay_editor textarea').val() || '').trim() ||
          cleanAnswerHint;
        parsedQuestions.push({
          type: 'essay',
          slot: q.slot || parsedQuestions.length + 1,
          prompt: basePrompt,
          ...(promptHtml ? { promptHtml } : {}),
          ...(promptImageUrl ? { promptImageUrl, promptImageAlt } : {}),
          answerText: essayAns || feedback || 'Open response — compare with tutor rubric/feedback.',
          explanation: feedback || rightAnswerRaw,
          source: { kind: 'moodle_quiz', attemptId: aid, moodleType: rawType },
        });
        continue;
      }

      // Generic DOM fallback for any other Moodle / plugin question type (e.g. stack, matrix, pmatch, kprime)
      if (!basePrompt) continue;
      parsedQuestions.push(parseReviewQuestion(rawType, parseCtx));
    }

    // What each question is worth in the quiz ("maxmark"), so Exam Mode can weigh it the same way.
    const marks = new Map(rawQuestions.map((q, i) => [q?.slot || i + 1, Number(String(q?.maxmark ?? '').replace(',', '.'))]));
    for (const parsed of parsedQuestions) {
      const mark = marks.get(parsed.slot);
      if (mark > 0 && mark !== 1) parsed.weight = mark;
    }

    const result = {
      attempt_id: aid,
      grade: raw?.grade ?? null,
      questions: parsedQuestions,
    };
    this._setCached(key, result);
    return result;
  }

  async getCourseQuizAttemptsSummary(courseId, forceRefresh = false) {
    const cid = Number(courseId);
    const quizzes = await this.getQuizzes([cid], forceRefresh);
    const out = [];
    for (const qz of quizzes || []) {
      let att = { attempts: [], best_grade: null };
      let error = '';
      try {
        att = await this.getQuizAttempts(qz.id, forceRefresh);
      } catch (err) {
        error = String(err?.message || err);
      }
      out.push({
        ...(error ? { error } : {}),
        quiz_id: qz.id,
        name: qz.name,
        course_id: qz.course_id || cid,
        course_shortname: qz.course_shortname || '',
        best_grade: att.best_grade,
        attempts: (att.attempts || []).map((a) => ({
          id: a.id,
          attempt: a.attempt,
          state: a.state,
          sumgrades: a.sumgrades,
          graded: a.sumgrades !== null && a.sumgrades !== undefined,
          timestart_formatted: a.timestart_formatted,
          timefinish_formatted: a.timefinish_formatted,
        })),
      });
    }
    return out;
  }

  async getConversationMessages(conversationId, limitNum = 50, forceRefresh = false) {
    const cid = Number(conversationId);
    const key = `conv_msgs:${cid}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const userid = await this._getUserId();
    const raw = await this.call('core_message_get_conversation_messages', {
      currentuserid: userid,
      convid: cid,
      limitnum: Number(limitNum),
      newest: 1,
    });
    const rawMembers = Array.isArray(raw?.members) ? raw.members : [];
    const memberNameById = new Map();
    for (const mem of rawMembers) {
      if (mem && mem.id !== undefined && mem.fullname) {
        memberNameById.set(Number(mem.id), String(mem.fullname).trim());
      }
    }
    const messages = ((raw && raw.messages) || [])
      .map((m) => ({
        id: m.id,
        useridfrom: m.useridfrom,
        sender_name: memberNameById.get(Number(m.useridfrom)) || '',
        is_self: Number(m.useridfrom) === Number(userid),
        text: htmlToCleanText(m.text || ''),
        timecreated: m.timecreated || 0,
        date_formatted: formatTimestamp(m.timecreated),
      }))
      .sort((a, b) => (a.timecreated || 0) - (b.timecreated || 0));

    const result = {
      id: raw.id || cid,
      current_userid: userid,
      members: rawMembers,
      messages,
    };
    this._setCached(key, result);
    return result;
  }

  async sendConversationMessage(conversationId, text) {
    const cid = Number(conversationId);
    const res = await this.call('core_message_send_messages_to_conversation', {
      conversationid: cid,
      'messages[0][text]': String(text || ''),
      'messages[0][textformat]': 2, // plain text
    });
    this._invalidateCachePrefix([`conv_msgs:${cid}`, 'notifications']);
    return { success: true, sent: Array.isArray(res) ? res[0] : res };
  }

  async sendInstantMessage(touserid, text) {
    const res = await this.call('core_message_send_instant_messages', {
      'messages[0][touserid]': Number(touserid),
      'messages[0][text]': String(text || ''),
      'messages[0][textformat]': 2, // plain text
    });
    const sent = Array.isArray(res) ? res[0] : res;
    if (sent?.errormessage || Number(sent?.msgid) < 0) {
      throw new MoodleError(htmlToCleanText(sent?.errormessage || '') || 'Moodle did not deliver the message.', 'refused');
    }
    this._invalidateCachePrefix(['notifications', 'conv_msgs:']);
    return { success: true, sent };
  }

  async markConversationRead(conversationId) {
    const cid = Number(conversationId);
    const userid = await this._getUserId();
    await this.call('core_message_mark_all_conversation_messages_as_read', {
      userid,
      conversationid: cid,
    });
    this._invalidateCachePrefix([`conv_msgs:${cid}`, 'notifications']);
    return { success: true };
  }

  async markAllNotificationsRead() {
    const userid = await this._getUserId();
    await this.call('core_message_mark_all_notifications_as_read', { useridto: userid });
    this._invalidateCachePrefix(['notifications']);
    return { success: true };
  }

  async getBookContent(courseId, moduleId, forceRefresh = false) {
    const cid = Number(courseId);
    const mid = Number(moduleId);
    const key = `book:${cid}:${mid}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const sections = await this.getCourseContents(cid, forceRefresh);
    const mod = sections.flatMap((s) => s.modules || []).find((m) => Number(m.id) === mid);
    if (!mod) throw new MoodleError('Book module not found in course.');

    const chapterDefs = Array.isArray(mod.book_chapters) ? mod.book_chapters : [];
    if (isStaleRead()) throw new MoodleError('Not in the saved copy.');
    const chapters = await runWithConcurrency(chapterDefs, 3, async (ch) => {
      await this._throttleRequest();
      const res = await this._fetch(this.buildAuthedFileUrl(ch.fileurl), { headers: { 'User-Agent': USER_AGENT } });
      if (!res.ok) throw new MoodleError(`Could not load the chapter "${ch.title}" (HTTP ${res.status}).`);
      return { id: ch.id, title: ch.title, html: this._rewriteHtmlMediaUrls(await res.text(), ch.fileurl) };
    });

    const result = {
      course_id: cid,
      module_id: mid,
      title: mod.name || 'Book',
      chapters,
    };
    this._setCached(key, result);
    return result;
  }

  _getImageCacheFilePath(normalizedUrl) {
    if (!this.configPath) return null;
    const hash = crypto.createHash('sha1').update(normalizedUrl).digest('hex');
    return path.join(path.dirname(this.configPath), 'image_cache', `${hash}.json`);
  }

  async fetchImageAsDataUrl(fileUrl) {
    if (!this.token) throw new MoodleError('Not authenticated with Moodle.');
    const raw = String(fileUrl || '').trim();
    if (!raw || (!raw.startsWith(this.baseUrl) && !raw.includes('pluginfile.php'))) {
      throw new MoodleError('Invalid Moodle image URL.');
    }

    const parsed = new URL(raw);
    if (parsed.pathname.includes('/pluginfile.php/') && !parsed.pathname.includes('/webservice/pluginfile.php/')) {
      parsed.pathname = parsed.pathname.replace('/pluginfile.php/', '/webservice/pluginfile.php/');
    }
    parsed.searchParams.delete('token');
    const normalizedKey = parsed.toString();

    if (!this._imageCache) this._imageCache = new Map();
    if (this._imageCache.has(normalizedKey)) {
      return this._imageCache.get(normalizedKey);
    }

    const diskPath = this._getImageCacheFilePath(normalizedKey);
    if (diskPath) {
      try {
        if (fs.existsSync(diskPath)) {
          const cached = JSON.parse(fs.readFileSync(diskPath, 'utf8'));
          if (cached?.dataUrl && typeof cached.ts === 'number' && Date.now() - cached.ts < IMAGE_DISK_CACHE_TTL_MS) {
            const payload = { dataUrl: cached.dataUrl, mimetype: cached.mimetype || 'image/png' };
            this._imageCache.set(normalizedKey, payload);
            return payload;
          }
        }
      } catch {
        // ignore corrupt cache file
      }
    }

    if (!this._imageInFlight) this._imageInFlight = new Map();
    if (this._imageInFlight.has(normalizedKey)) {
      return this._imageInFlight.get(normalizedKey);
    }

    const reqPromise = (async () => {
      const authed = this.buildAuthedFileUrl(normalizedKey);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      try {
        const res = await fetch(authed, {
          headers: { 'User-Agent': USER_AGENT },
          signal: controller.signal,
        });
        if (!res.ok) throw new MoodleError(`Image HTTP ${res.status}`);
        const contentType = String(res.headers.get('content-type') || 'image/png').split(';')[0].trim();
        if (!contentType.startsWith('image/')) {
          throw new MoodleError('Remote asset is not an image.');
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 8 * 1024 * 1024) {
          throw new MoodleError('Image exceeds 8 MB inline preview limit.');
        }
        const payload = {
          dataUrl: `data:${contentType};base64,${buf.toString('base64')}`,
          mimetype: contentType,
        };
        if (this._imageCache.size >= 150) {
          const firstKey = this._imageCache.keys().next().value;
          if (firstKey) this._imageCache.delete(firstKey);
        }
        this._imageCache.set(normalizedKey, payload);
        if (diskPath) {
          try {
            fs.mkdirSync(path.dirname(diskPath), { recursive: true });
            fs.writeFileSync(diskPath, JSON.stringify({ ts: Date.now(), ...payload }), 'utf8');
          } catch {
            // non-fatal
          }
        }
        return payload;
      } finally {
        clearTimeout(timer);
      }
    })();

    this._imageInFlight.set(normalizedKey, reqPromise);
    try {
      return await reqPromise;
    } finally {
      this._imageInFlight.delete(normalizedKey);
    }
  }
  async getRecentUpdates({ sinceTs = null, forceRefresh = false } = {}) {
    const rawSince = Number(sinceTs);
    const defaultSince = Math.floor(Date.now() / 1000) - 7 * 24 * 3600;
    const since = Number.isFinite(rawSince) && rawSince > 0 ? Math.floor(rawSince) : defaultSince;
    const bucket = Math.floor(since / 900) * 900;
    const cacheKey = sinceTs ? `recent_updates:${bucket}` : 'recent_updates:week';
    const hit = this._getCached(cacheKey, forceRefresh);
    if (hit) return hit;

    const courses = await this.getCourses(forceRefresh);
    const activeCourses = (Array.isArray(courses) ? courses : [])
      .filter((c) => c && c.is_active !== false);

    const updates = [];
    for (const course of activeCourses) {
      const res = await orIfRefused(this.call('core_course_get_updates_since', { courseid: Number(course.id), since }), null);

      const instances = Array.isArray(res?.instances) ? res.instances : [];
      if (!instances.length) continue;

      // The names come from the course contents, which are kept: one call at most, only for a course that changed.
      const sections = await orIfRefused(this.getCourseContents(course.id), null);
      const moduleById = new Map();
      for (const sec of Array.isArray(sections) ? sections : []) {
        for (const mod of sec.modules || []) moduleById.set(Number(mod.id), mod);
      }

      for (const inst of instances) {
        const cmid = Number(inst.id);
        const mod = moduleById.get(cmid);
        // An activity the course page does not show the student has no name to list it by.
        if (!mod && moduleById.size) continue;
        const items = Array.isArray(inst.updates) ? inst.updates : [];
        const newestTime = items.reduce((maxT, u) => Math.max(maxT, Number(u.timeupdated) || 0), 0);
        const kinds = [...new Set(items.map((u) => updateLabel(u.name)).filter(Boolean))];
        updates.push({
          course_id: Number(course.id),
          course_shortname: course.shortname || '',
          course_name: course.fullname || course.shortname || '',
          cmid,
          contextlevel: inst.contextlevel || 'module',
          module_name: mod?.name || 'Course activity',
          modname: mod?.modname || '',
          url: mod?.url || course.url || '',
          kinds: kinds.length ? kinds : ['Updated'],
          timeupdated: newestTime || since,
          timeupdated_formatted: newestTime ? formatTimestamp(newestTime) : 'Recently',
        });
      }
    }

    updates.sort((a, b) => (b.timeupdated || 0) - (a.timeupdated || 0));
    const payload = {
      since,
      checked_at: new Date().toISOString(),
      updates: updates.slice(0, 40),
    };
    this._setCached(cacheKey, payload);
    return payload;
  }

  async getUserBadges(forceRefresh = false) {
    const cacheKey = 'user_badges';
    const hit = this._getCached(cacheKey, forceRefresh);
    if (hit) return hit;

    const userid = await this._getUserId();
    const res = await orIfRefused(this.call('core_badges_get_user_badges', { userid }), null);
    const rawBadges = Array.isArray(res?.badges) ? res.badges : Array.isArray(res) ? res : [];
    const badges = rawBadges.map((b) => ({
      id: Number(b.id || 0),
      name: String(b.name || 'Badge'),
      description: htmlToCleanText(b.description || ''),
      dateissued: Number(b.dateissued || 0),
      dateissued_formatted: b.dateissued ? formatTimestamp(b.dateissued) : '',
      badgeurl: String(b.badgeurl || ''),
      courseid: Number(b.courseid || 0),
    }));
    this._setCached(cacheKey, badges);
    return badges;
  }

  // =========================================================================
  // Moodle Course Activities: Choice, Feedback, Questionnaire,
  // BigBlueButton, H5P, URL
  // =========================================================================

  async getCourseChoices(courseId, forceRefresh = false) {
    const cid = Number(courseId);
    const key = `choices:${cid}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const raw = await this.call('mod_choice_get_choices_by_courses', { 'courseids[0]': cid });
    const choices = (raw?.choices || []).map((c) => ({
      id: Number(c.id),
      cmid: Number(c.coursemodule || 0),
      course: Number(c.course || cid),
      name: decodeHtmlEntities(c.name || 'Choice'),
      intro_html: c.intro || '',
      intro_text: htmlToCleanText(c.intro || ''),
      allowupdate: Boolean(c.allowupdate),
      allowmultiple: Boolean(c.allowmultiple),
      limitanswers: Boolean(c.limitanswers),
      showresults: Number(c.showresults || 0),
      timeopen: Number(c.timeopen || 0),
      timeclose: Number(c.timeclose || 0),
    }));
    this._setCached(key, choices);
    return choices;
  }

  async getChoiceDetail(choiceId, { courseId = null, forceRefresh = false } = {}) {
    const id = Number(choiceId);
    const key = `choice_detail:${id}:${courseId || 0}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const [optsRaw, metaList, resultsRaw] = await Promise.all([
      this.call('mod_choice_get_choice_options', { choiceid: id }),
      courseId ? this.getCourseChoices(courseId, forceRefresh).catch(() => []) : Promise.resolve([]),
      this.call('mod_choice_get_choice_results', { choiceid: id }).catch(() => null),
    ]);

    const meta = (metaList || []).find((c) => Number(c.id) === id) || null;
    const resultById = new Map(((resultsRaw && resultsRaw.options) || []).map((o) => [Number(o.id), o]));
    const options = ((optsRaw && optsRaw.options) || []).map((o) => {
      const resOpt = resultById.get(Number(o.id));
      return {
        id: Number(o.id),
        text: decodeHtmlEntities(o.text || ''),
        maxanswers: Number(o.maxanswers || 0),
        countanswers: Number(o.countanswers ?? resOpt?.numberofuser ?? 0),
        percentageamount: Number(resOpt?.percentageamount ?? 0),
        checked: Boolean(o.checked),
        disabled: Boolean(o.disabled),
      };
    });

    const out = {
      id,
      courseId: meta?.course || (courseId ? Number(courseId) : 0),
      name: meta?.name || 'Choice',
      intro_html: meta?.intro_html || '',
      intro_text: meta?.intro_text || '',
      allowupdate: Boolean(meta?.allowupdate),
      allowmultiple: Boolean(meta?.allowmultiple),
      limitanswers: Boolean(meta?.limitanswers),
      showresults: Number(meta?.showresults ?? 0),
      timeopen: Number(meta?.timeopen || 0),
      timeclose: Number(meta?.timeclose || 0),
      options,
      hasAnswered: options.some((o) => o.checked),
    };
    this._setCached(key, out);
    return out;
  }

  async submitChoiceResponse(choiceId, responses = []) {
    const id = Number(choiceId);
    const list = (Array.isArray(responses) ? responses : [responses])
      .map((r) => Number(r))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (!list.length) throw new MoodleError('Select at least one choice option.');

    const params = { choiceid: id };
    list.forEach((optId, idx) => {
      params[`responses[${idx}]`] = optId;
    });

    const res = await this.call('mod_choice_submit_choice_response', params);
    const refused = warningText(res?.warnings);
    if (refused) throw new MoodleError(refused, 'refused');
    this._invalidateCachePrefix([`choice_detail:${id}:`, 'choices:', 'contents:', 'completion:']);
    return { success: true, choiceid: id, answers: res?.answers || [] };
  }

  async deleteChoiceResponses(choiceId, responses = []) {
    const id = Number(choiceId);
    const params = { choiceid: id };
    const list = (Array.isArray(responses) ? responses : [responses])
      .map((r) => Number(r))
      .filter((n) => Number.isFinite(n) && n > 0);
    list.forEach((respId, idx) => {
      params[`responses[${idx}]`] = respId;
    });

    const refused = warningText((await this.call('mod_choice_delete_choice_responses', params))?.warnings);
    if (refused) throw new MoodleError(refused, 'refused');
    this._invalidateCachePrefix([`choice_detail:${id}:`, 'choices:', 'contents:', 'completion:']);
    return { success: true, choiceid: id };
  }

  _parseFeedbackItem(it) {
    const typ = String(it.typ || '').toLowerCase();
    const pres = String(it.presentation || '');
    const parsed = {
      id: Number(it.id),
      typ,
      name: decodeHtmlEntities(it.name || ''),
      label: decodeHtmlEntities(it.label || ''),
      presentation: pres,
      required: Boolean(it.required),
      position: Number(it.position || 0),
      hasvalue: Boolean(it.hasvalue),
      subtype: 'radio',
      options: [],
    };

    if (typ === 'multichoice') {
      let modePrefix = 'r';
      let body = pres;
      const match = pres.match(/^([rcd])>>>>>(.*)$/s);
      if (match) {
        modePrefix = match[1];
        body = match[2];
      }
      parsed.subtype = modePrefix === 'c' ? 'checkbox' : modePrefix === 'd' ? 'dropdown' : 'radio';
      parsed.options = body
        .split('|')
        .map((opt) => decodeHtmlEntities(opt.replace(/<<<<<.*$/, '').trim()))
        .filter(Boolean)
        .map((label, idx) => ({ value: String(idx + 1), label }));
    } else if (typ === 'multichoicerated') {
      let modePrefix = 'r';
      let body = pres;
      const match = pres.match(/^([rcd])>>>>>(.*)$/s);
      if (match) {
        modePrefix = match[1];
        body = match[2];
      }
      parsed.subtype = modePrefix === 'd' ? 'dropdown' : 'radio';
      parsed.options = body
        .split('|')
        .map((raw) => raw.replace(/<<<<<.*$/, '').trim())
        .filter(Boolean)
        .map((raw, idx) => {
          const parts = raw.split('####');
          if (parts.length >= 2) {
            return { value: String(idx + 1), weight: parts[0].trim(), label: decodeHtmlEntities(parts.slice(1).join('####').trim()) };
          }
          return { value: String(idx + 1), label: decodeHtmlEntities(raw) };
        });
    } else if (typ === 'numeric') {
      const [minVal, maxVal] = pres.split('|');
      parsed.min = minVal !== '' && minVal !== undefined ? Number(minVal) : null;
      parsed.max = maxVal !== '' && maxVal !== undefined ? Number(maxVal) : null;
    } else if (typ === 'label' || typ === 'info') {
      parsed.html = it.presentation || it.name || '';
    }
    return parsed;
  }

  async getCourseFeedbacks(courseId, forceRefresh = false) {
    const cid = Number(courseId);
    const key = `feedbacks:${cid}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const raw = await this.call('mod_feedback_get_feedbacks_by_courses', { 'courseids[0]': cid });
    const feedbacks = (raw?.feedbacks || []).map((f) => ({
      id: Number(f.id),
      cmid: Number(f.coursemodule || 0),
      course: Number(f.course || cid),
      name: decodeHtmlEntities(f.name || 'Feedback'),
      intro_html: f.intro || '',
      intro_text: htmlToCleanText(f.intro || ''),
      anonymous: Number(f.anonymous || 0) === 1,
      multiple_submit: Boolean(f.multiple_submit),
      timeopen: Number(f.timeopen || 0),
      timeclose: Number(f.timeclose || 0),
    }));
    this._setCached(key, feedbacks);
    return feedbacks;
  }

  async getFeedbackDetail(feedbackId, { courseId = null, forceRefresh = false } = {}) {
    const id = Number(feedbackId);
    const key = `feedback_detail:${id}:${courseId || 0}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const [access, itemsRaw, metaList] = await Promise.all([
      this.call('mod_feedback_get_feedback_access_information', { feedbackid: id }),
      this.call('mod_feedback_get_items', { feedbackid: id }),
      courseId ? this.getCourseFeedbacks(courseId, forceRefresh).catch(() => []) : Promise.resolve([]),
    ]);

    const meta = (metaList || []).find((f) => Number(f.id) === id) || null;
    const items = ((itemsRaw && itemsRaw.items) || []).map((it) => this._parseFeedbackItem(it));
    const answerableItems = items.filter((it) => it.hasvalue && it.typ !== 'pagebreak' && it.typ !== 'label');

    const out = {
      id,
      courseId: meta?.course || (courseId ? Number(courseId) : 0),
      name: meta?.name || 'Feedback',
      intro_html: meta?.intro_html || '',
      intro_text: meta?.intro_text || '',
      anonymous: Boolean(access?.isanonymous ?? meta?.anonymous),
      isopen: Boolean(access?.isopen),
      isempty: Boolean(access?.isempty) || answerableItems.length === 0,
      isalreadysubmitted: Boolean(access?.isalreadysubmitted),
      cancomplete: Boolean(access?.cancomplete),
      cansubmit: Boolean(access?.cansubmit),
      items,
      answerableCount: answerableItems.length,
    };
    this._setCached(key, out);
    return out;
  }

  async submitFeedbackResponses(feedbackId, responsesMap = {}) {
    const id = Number(feedbackId);
    await this.call('mod_feedback_launch_feedback', { feedbackid: id }).catch(() => null);

    const itemsRaw = await this.call('mod_feedback_get_items', { feedbackid: id });
    const items = (itemsRaw?.items || []).map((it) => this._parseFeedbackItem(it));

    // Split items into pages by `pagebreak`
    const pages = [[]];
    for (const it of items) {
      if (it.typ === 'pagebreak') pages.push([]);
      else if (it.hasvalue) pages[pages.length - 1].push(it);
    }

    let lastRes = null;
    for (let pageIdx = 0; pageIdx < pages.length; pageIdx += 1) {
      const pageItems = pages[pageIdx];
      const params = {
        feedbackid: id,
        page: pageIdx,
        goprevious: 0,
      };
      let rIdx = 0;
      for (const it of pageItems) {
        const keyBase = `${it.typ}_${it.id}`;
        const rawVal =
          responsesMap[it.id] !== undefined
            ? responsesMap[it.id]
            : responsesMap[String(it.id)] !== undefined
              ? responsesMap[String(it.id)]
              : responsesMap[keyBase];
        if (rawVal === undefined || rawVal === null || rawVal === '') continue;

        if (Array.isArray(rawVal)) {
          rawVal.forEach((v, arrI) => {
            params[`responses[${rIdx}][name]`] = `${keyBase}[${arrI}]`;
            params[`responses[${rIdx}][value]`] = String(v);
            rIdx += 1;
          });
        } else {
          params[`responses[${rIdx}][name]`] = keyBase;
          params[`responses[${rIdx}][value]`] = String(rawVal);
          rIdx += 1;
        }
      }
      lastRes = await this.call('mod_feedback_process_page', params);
    }

    this._invalidateCachePrefix([`feedback_detail:${id}:`, 'feedbacks:', 'contents:', 'completion:']);
    return {
      success: true,
      feedbackid: id,
      completed: Boolean(lastRes?.completed ?? true),
      siteaftersubmit: lastRes?.siteaftersubmit || '',
      warnings: lastRes?.warnings || [],
    };
  }

  async getQuestionnaireDetail(cmid, courseId, { includeQuestions = true, forceRefresh = false } = {}) {
    const cm = Number(cmid);
    const cid = Number(courseId);
    const key = `questionnaire_detail:${cm}:${cid}:${includeQuestions ? 1 : 0}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const overviewRes = await this.call('tool_mobile_get_content', {
      component: 'mod_questionnaire',
      method: 'mobile_view_activity',
      'args[0][name]': 'cmid',
      'args[0][value]': String(cm),
      'args[1][name]': 'courseid',
      'args[1][value]': String(cid),
    });

    const overviewHtml = overviewRes?.templates?.[0]?.html || '';
    const overview = parseQuestionnaireMobileHtml(overviewHtml);

    let respond = { descriptionHtml: '', questions: [], isComplex: false, hasNextPage: false };
    let otherdata = overviewRes?.otherdata || {};

    if (includeQuestions && overview.canRespond) {
      try {
        const respRes = await this.call('tool_mobile_get_content', {
          component: 'mod_questionnaire',
          method: 'mobile_view_activity',
          'args[0][name]': 'cmid',
          'args[0][value]': String(cm),
          'args[1][name]': 'courseid',
          'args[1][value]': String(cid),
          'args[2][name]': 'action',
          'args[2][value]': 'respond',
        });
        const rHtml = respRes?.templates?.[0]?.html || '';
        respond = parseQuestionnaireRespondHtml(rHtml);
        if (respRes?.otherdata) otherdata = respRes.otherdata;
      } catch {
        respond.isComplex = true;
      }
    }

    const out = {
      cmid: cm,
      courseId: cid,
      status: overview.status,
      statusMessage: overview.statusMessage,
      descriptionHtml: overview.descriptionHtml || respond.descriptionHtml || '',
      canRespond: overview.canRespond,
      canViewResponse: overview.canViewResponse,
      questions: respond.questions,
      isComplex: Boolean(respond.isComplex),
      hasNextPage: Boolean(respond.hasNextPage),
      otherdata,
      webUrl: `${this.baseUrl}/mod/questionnaire/view.php?id=${cm}`,
    };
    this._setCached(key, out);
    return out;
  }

  async submitQuestionnaireResponse(questionnaireId, responses = []) {
    const qid = Number(questionnaireId);
    const params = { questionnaireid: qid };
    (Array.isArray(responses) ? responses : []).forEach((r, idx) => {
      if (!r || !r.name) return;
      params[`responses[${idx}][name]`] = String(r.name);
      params[`responses[${idx}][value]`] = String(r.value ?? '');
    });
    const res = await this.call('mod_questionnaire_submit_questionnaire_response', params);
    if (res?.submitted === false) throw new MoodleError(warningText(res.warnings) || 'Moodle did not save the questionnaire. Check the required questions.', 'refused');
    this._invalidateCachePrefix(['questionnaire_detail:', 'contents:', 'completion:']);
    return { success: true, questionnaireid: qid, result: res };
  }

  async getBigBlueButtons(courseIds = null, forceRefresh = false) {
    const normalizedIds = Array.isArray(courseIds)
      ? courseIds.map((id) => Number(id)).filter((n) => Number.isFinite(n) && n > 0)
      : courseIds !== null && courseIds !== undefined && courseIds !== '' && Number.isFinite(Number(courseIds))
        ? [Number(courseIds)]
        : null;
    const key = `bbb_rooms:${(normalizedIds || []).join(',')}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const courses = await orIfRefused(this.getCourses(forceRefresh), []);
    const courseMap = new Map(courses.map((c) => [Number(c.id), c]));
    const targetIds =
      normalizedIds && normalizedIds.length
        ? normalizedIds
        : courses.filter((c) => c.is_active).map((c) => Number(c.id));

    if (!targetIds.length) {
      this._setCached(key, []);
      return [];
    }

    const params = {};
    targetIds.forEach((cid, i) => {
      params[`courseids[${i}]`] = cid;
    });

    const raw = await orIfRefused(this.call('mod_bigbluebuttonbn_get_bigbluebuttonbns_by_courses', params), null);

    const rooms = ((raw && raw.bigbluebuttonbns) || []).map((b) => {
      const c = courseMap.get(Number(b.course)) || {};
      return {
        id: Number(b.id),
        cmid: Number(b.cmid || b.coursemodule || 0),
        course: Number(b.course),
        course_shortname: c.shortname || '',
        course_name: c.fullname || '',
        name: decodeHtmlEntities(b.name || 'Live Class Room'),
        intro_html: b.intro || '',
        intro_text: htmlToCleanText(b.intro || ''),
        openingtime: Number(b.openingtime || 0),
        closingtime: Number(b.closingtime || 0),
        record: Boolean(b.record),
        url: b.cmid || b.coursemodule ? `${this.baseUrl}/mod/bigbluebuttonbn/view.php?id=${b.cmid || b.coursemodule}` : this.baseUrl,
      };
    });
    this._setCached(key, rooms);
    return rooms;
  }

  async getBigBlueButtonMeetingInfo(bigbluebuttonbnId, { cmid = 0, updateCache = false, forceRefresh = false } = {}) {
    const id = Number(bigbluebuttonbnId);
    const key = `bbb_info:${id}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const info = await this.call('mod_bigbluebuttonbn_meeting_info', {
      bigbluebuttonbnid: id,
      ...(updateCache ? { updatecache: 1 } : {}),
    });
    const resolvedCmid = Number(cmid || info?.cmid || 0);
    const canJoinRes = resolvedCmid
      ? await this.call('mod_bigbluebuttonbn_can_join', { cmid: resolvedCmid }).catch(() => null)
      : null;

    const out = {
      id,
      cmid: Number(info?.cmid || 0),
      statusrunning: Boolean(info?.statusrunning),
      statusclosed: Boolean(info?.statusclosed),
      statusopen: Boolean(info?.statusopen ?? !info?.statusclosed),
      canjoin: Boolean(info?.canjoin ?? canJoinRes?.canjoin ?? true),
      participantcount: Number(info?.participantcount || 0),
      moderatorcount: Number(info?.moderatorcount || 0),
      listenercount: Number(info?.listenercount || 0),
      startedat: Number(info?.startedat || 0),
      joinurl: info?.joinurl || '',
      statusmessage: htmlToCleanText(info?.statusmessage || ''),
    };
    this._setCached(key, out);
    return out;
  }

  async getBigBlueButtonJoinUrl(cmid, bigbluebuttonbnId = null) {
    const cm = Number(cmid || 0);
    if (cm) {
      try {
        const res = await this.call('mod_bigbluebuttonbn_get_join_url', { cmid: cm });
        if (res?.join_url) return { success: true, joinUrl: res.join_url };
      } catch {
        // fall through to meeting_info / view.php
      }
    }
    if (bigbluebuttonbnId) {
      try {
        const info = await this.getBigBlueButtonMeetingInfo(bigbluebuttonbnId, { updateCache: true, forceRefresh: true });
        if (info?.joinurl) return { success: true, joinUrl: info.joinurl };
      } catch {
        // fall through
      }
    }
    return {
      success: true,
      joinUrl: cm ? `${this.baseUrl}/mod/bigbluebuttonbn/view.php?id=${cm}` : this.baseUrl,
      fallback: true,
    };
  }

  async getBigBlueButtonRecordings(bigbluebuttonbnId, forceRefresh = false) {
    const id = Number(bigbluebuttonbnId);
    const key = `bbb_recordings:${id}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const raw = await orIfRefused(this.call('mod_bigbluebuttonbn_get_recordings', { bigbluebuttonbnid: id }), null);

    let rows = [];
    if (Array.isArray(raw?.recordings)) {
      rows = raw.recordings;
    } else if (raw?.tabledata?.data) {
      try {
        const parsed = typeof raw.tabledata.data === 'string' ? JSON.parse(raw.tabledata.data) : raw.tabledata.data;
        if (Array.isArray(parsed)) rows = parsed;
      } catch {
        rows = [];
      }
    }

    const recordings = rows.map((r, idx) => {
      const playbacks = [];
      if (Array.isArray(r.playbacks)) {
        for (const p of r.playbacks) {
          if (p?.url) playbacks.push({ type: p.type || 'presentation', label: p.label || p.type || 'Watch', url: p.url });
        }
      } else if (typeof r.playback === 'string' && r.playback) {
        const $p = cheerio.load(r.playback);
        $p('a[href]').each((_, a) => {
          const href = $p(a).attr('href');
          const lbl = $p(a).text().trim() || 'Watch Recording';
          if (href) playbacks.push({ type: 'playback', label: lbl, url: href });
        });
      }
      return {
        id: String(r.id || r.recordingid || idx + 1),
        name: decodeHtmlEntities(htmlToCleanText(r.recording || r.name || `Recording ${idx + 1}`)),
        description: decodeHtmlEntities(htmlToCleanText(r.description || '')),
        date: htmlToCleanText(r.date || (r.starttime ? formatTimestamp(r.starttime) : '')),
        duration: htmlToCleanText(r.duration || ''),
        playbacks,
      };
    });

    this._setCached(key, recordings);
    return recordings;
  }

  async getCourseH5pActivities(courseId, forceRefresh = false) {
    const cid = Number(courseId);
    const key = `h5p_list:${cid}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const raw = await orIfRefused(this.call('mod_h5pactivity_get_h5pactivities_by_courses', { 'courseids[0]': cid }), null);
    const list = (raw?.h5pactivities || []).map((h) => ({
      id: Number(h.id),
      cmid: Number(h.coursemodule || 0),
      course: Number(h.course || cid),
      name: decodeHtmlEntities(h.name || 'Interactive H5P'),
      intro_html: h.intro || '',
      intro_text: htmlToCleanText(h.intro || ''),
      grade: h.grade ?? null,
    }));
    this._setCached(key, list);
    return list;
  }

  async getH5pActivityDetail(h5pId, { courseId = null, forceRefresh = false } = {}) {
    const id = Number(h5pId);
    const key = `h5p_detail:${id}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const [access, attemptsRaw, list] = await Promise.all([
      this.call('mod_h5pactivity_get_h5pactivity_access_information', { h5pactivityid: id }).catch(() => ({})),
      orIfRefused(this.call('mod_h5pactivity_get_user_attempts', { h5pactivityid: id }), { userattempts: [] }),
      courseId ? this.getCourseH5pActivities(courseId, forceRefresh).catch(() => []) : Promise.resolve([]),
    ]);

    const meta = (list || []).find((h) => Number(h.id) === id) || null;
    const attempts = attemptsRaw?.userattempts?.[0]?.attempts || [];
    const out = {
      id,
      courseId: meta?.course || (courseId ? Number(courseId) : 0),
      name: meta?.name || 'Interactive H5P',
      intro_html: meta?.intro_html || '',
      canreviewattempts: Boolean(access?.canreviewattempts),
      cansubmit: Boolean(access?.cansubmit),
      attempts: attempts.map((a) => ({
        id: Number(a.id),
        attempt: Number(a.attempt || 1),
        rawscore: a.rawscore ?? null,
        maxscore: a.maxscore ?? null,
        scaled: a.scaled ?? null,
        completion: a.completion ?? null,
        success: a.success ?? null,
        timemodified: Number(a.timemodified || 0),
        date_formatted: formatTimestamp(a.timemodified),
      })),
    };
    this._setCached(key, out);
    return out;
  }

  async getCourseUrls(courseId, forceRefresh = false) {
    const cid = Number(courseId);
    const key = `urls:${cid}`;
    const hit = this._getCached(key, forceRefresh);
    if (hit) return hit;

    const raw = await this.call('mod_url_get_urls_by_courses', { 'courseids[0]': cid });
    const urls = (raw?.urls || []).map((u) => {
      const externalurl = decodeHtmlEntities(u.externalurl || '');
      return {
        id: Number(u.id),
        cmid: Number(u.coursemodule || 0),
        course: Number(u.course || cid),
        name: decodeHtmlEntities(u.name || 'Link'),
        externalurl,
        intro_html: u.intro || '',
        intro_text: htmlToCleanText(u.intro || ''),
        display: Number(u.display || 0),
        meta: classifyExternalUrl(externalurl, this.baseUrl),
      };
    });
    this._setCached(key, urls);
    return urls;
  }

  async markUrlViewed(urlId) {
    try {
      await this.call('mod_url_view_url', { urlid: Number(urlId) });
      return { success: true };
    } catch {
      return { success: false };
    }
  }
}

const moodleClient = new MoodleClient();

module.exports = {
  MoodleClient,
  MoodleError,
  USER_AGENT,
  moodleClient,
  normalizeMoodleUrl,
  htmlToCleanText,
};
