const cheerio = require('./htmlLoader');

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
};

/**
 * Decodes common HTML entities returned by Moodle Web Services fields (names, URLs, labels).
 */
function decodeHtmlEntities(str) {
  if (str === null || str === undefined) return '';
  return String(str).replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (full, ent) => {
    const low = String(ent).toLowerCase();
    if (low in NAMED_ENTITIES) return NAMED_ENTITIES[low];
    if (low.startsWith('#x')) {
      const code = parseInt(low.slice(2), 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
    }
    if (low.startsWith('#')) {
      const code = parseInt(low.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
    }
    return full;
  });
}

function cleanText(str) {
  return decodeHtmlEntities(String(str || '').replace(/\s+/g, ' ').trim());
}

function resolveAbsUrl(raw, baseUrl = '') {
  const s = decodeHtmlEntities(String(raw || '').trim());
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (!baseUrl) return s;
  try {
    return new URL(s, String(baseUrl).replace(/\/+$/, '') + '/').toString();
  } catch {
    return s;
  }
}

function looksLikeMoodleLoginPage($) {
  const hasPasswordInput = $('input[type="password"], input[name="password"]').length > 0;
  const hasLoginForm = $('form#login, form[action*="login/index.php"], form[action*="/samlsso"]').length > 0;
  const hasChecklist = $('#checklistouter, .checklist, form[action*="checklist"]').length > 0;
  const hasOublog = $('.oublog, #oublog-posts, .oublog-post, form[action*="oublog"]').length > 0;
  return (hasPasswordInput || hasLoginForm) && !hasChecklist && !hasOublog;
}

/**
 * Parses Moodle `mod_checklist` view HTML into structured checklist items and progress.
 */
function parseChecklistHtml(html, baseUrl = '') {
  const source = String(html || '');
  const $ = cheerio.load(source);
  if (!source.trim() || looksLikeMoodleLoginPage($)) {
    return {
      requiresLogin: true,
      title: '',
      introHtml: '',
      progressPercent: 0,
      requiredPercent: 0,
      sesskey: '',
      cmid: 0,
      checklistId: 0,
      updateUrl: '',
      items: [],
    };
  }

  const title = cleanText($('h1, h2, .page-header-headings h1').first().text());
  const introHtml = ($('.checklist_intro, #intro, .box.generalbox.intro').first().html() || '').trim();
  const sesskey =
    String($('input[name="sesskey"]').first().attr('value') || '').trim() ||
    ((source.match(/["']sesskey["']\s*:\s*["']([^"']+)["']/i) || [])[1] || '');
  const cmid = Number($('input[name="id"]').first().attr('value') || 0) || 0;
  const checklistId = Number($('input[name="checklist"]').first().attr('value') || 0) || 0;
  const formAction = $('form#checklistform, form[action*="checklist"], form').first().attr('action') || '';
  const updateUrl = formAction ? resolveAbsUrl(formAction, baseUrl) : '';

  const items = [];
  const seenIds = new Set();

  // Primary: li.checklistitem / .checklist_item / checklist checkboxes inside #checklistouter or form
  const container = $('#checklistouter, .checklist, form[action*="checklist"]').first();
  const root = container.length ? container : $.root();

  root.find('li, .checklistitem, .checklist-item, tr').each((_, el) => {
    const $el = $(el);
    // Avoid double-matching nested li inside li
    if ($el.find('li').length && !$el.hasClass('checklistitem')) return;

    const $chk = $el.find('input[type="checkbox"][name^="items"], input.checklistitem[type="checkbox"], input[type="checkbox"]').first();
    const isHeading =
      $el.hasClass('checklist-heading') ||
      $el.hasClass('itemheading') ||
      $el.find('.itemheading, .checklist-heading').length > 0;

    if (!$chk.length && !isHeading) return;

    const idMatch = String($chk.attr('name') || $chk.attr('id') || $el.attr('data-itemid') || '').match(/(\d+)/);
    const itemId = idMatch ? Number(idMatch[1]) : items.length + 1;
    const dedupeKey = isHeading ? `h:${cleanText($el.text())}` : `i:${itemId}`;
    if (seenIds.has(dedupeKey)) return;
    seenIds.add(dedupeKey);

    const $clone = $el.clone();
    $clone.find('input, script, style, .checklist_progress, .itemteacher').remove();
    const dueEl = $clone.find('.checklist-itemdue, .itemdue, .due, time').first();
    const dueDate = cleanText(dueEl.text());
    if (dueEl.length) dueEl.remove();

    const linkEl = $clone.find('a[href]').first();
    const linkUrl = linkEl.length ? resolveAbsUrl(linkEl.attr('href'), baseUrl) : '';
    const text = cleanText($clone.text());
    if (!text) return;

    const teacherImg = $el.find('.itemteacher img, img.teachercheck, [data-teachermark]').first();
    const teacherMark = cleanText(teacherImg.attr('alt') || teacherImg.attr('title') || $el.find('.itemteacher').text());

    items.push({
      id: itemId,
      text,
      isHeading: Boolean(isHeading && !$chk.length),
      checked: Boolean($chk.prop('checked') || $chk.attr('checked') !== undefined || $el.hasClass('itemchecked')),
      disabled: Boolean($chk.prop('disabled') || $chk.attr('disabled') !== undefined),
      optional: $el.hasClass('itemoptional') || /optional/i.test(text),
      dueDate,
      linkUrl,
      teacherMark,
    });
  });

  const checkable = items.filter((it) => !it.isHeading);
  const checkedCount = checkable.filter((it) => it.checked).length;
  const computedPct = checkable.length ? Math.round((checkedCount / checkable.length) * 100) : 0;

  const pctText = cleanText($('.checklist_progress_percent, .checklist_percentcomplete').first().text());
  const pctMatch = pctText.match(/(\d+(?:\.\d+)?)\s*%/);
  const progressPercent = pctMatch ? Math.round(Number(pctMatch[1])) : computedPct;

  const reqText = cleanText($('.checklist_progress_required, .checklist_percentrequired').first().text());
  const reqMatch = reqText.match(/(\d+(?:\.\d+)?)\s*%/);
  const requiredPercent = reqMatch ? Math.round(Number(reqMatch[1])) : progressPercent;

  return {
    requiresLogin: false,
    title,
    introHtml,
    progressPercent,
    requiredPercent,
    checkedCount,
    totalCount: checkable.length,
    sesskey,
    cmid,
    checklistId,
    updateUrl,
    items,
  };
}

/**
 * Parses Moodle `mod_oublog` view HTML into structured blog posts and metadata.
 */
function parseOublogHtml(html, baseUrl = '') {
  const source = String(html || '');
  const $ = cheerio.load(source);
  if (!source.trim() || looksLikeMoodleLoginPage($)) {
    return {
      requiresLogin: true,
      title: '',
      introHtml: '',
      canAddPost: false,
      addPostUrl: '',
      posts: [],
    };
  }

  const title = cleanText($('h1, h2, .page-header-headings h1').first().text());
  const introHtml = ($('#oublog-intro, .oublog-intro, #intro').first().html() || '').trim();

  const addLink = $('a[href*="editpost.php"], form[action*="editpost.php"]').first();
  let addPostUrl = '';
  if (addLink.length) {
    addPostUrl = resolveAbsUrl(addLink.attr('href') || addLink.attr('action'), baseUrl);
  }

  const posts = [];
  $('.oublog-post, article.oublog-post, [id^="post"]').each((idx, el) => {
    const $post = $(el);
    // Skip comment blocks nested inside posts
    if ($post.hasClass('oublog-comment') || $post.closest('.oublog-comments').length) return;

    const idAttr = String($post.attr('id') || '').match(/(\d+)/);
    const postTitle = cleanText(
      $post.find('.oublog-title, h3.oublog-title, h3, h4').first().text()
    );
    const author = cleanText(
      $post.find('.oublog-postedby a, .oublog-postedby, .oublog-author, .author').first().text()
    ).replace(/^by\s+/i, '');
    const date = cleanText(
      $post.find('.oublog-postdate, .oublog-date, time, .date').first().text()
    );

    const $bodyEl = $post.find('.oublog-post-content, .oublog-content, .no-overflow').first();
    const bodyHtml = ($bodyEl.html() || '').trim();
    const bodyText = cleanText($bodyEl.text());
    if (!postTitle && !bodyText) return;

    const commentsText = cleanText($post.find('.oublog-post-comments, .oublog-commentcount, a[href*="viewpost.php"]').last().text());
    const cmMatch = commentsText.match(/(\d+)\s*comment/i);
    const commentsCount = cmMatch ? Number(cmMatch[1]) : 0;

    const postLink = $post.find('.oublog-title a[href], a[href*="viewpost.php"]').first().attr('href');
    const postUrl = postLink ? resolveAbsUrl(postLink, baseUrl) : '';

    const attachments = [];
    $post.find('.oublog-post-attachments a[href], .attachments a[href]').each((_, aEl) => {
      const href = resolveAbsUrl($(aEl).attr('href'), baseUrl);
      const name = cleanText($(aEl).text()) || 'Attachment';
      if (href) attachments.push({ name, url: href });
    });

    posts.push({
      id: idAttr ? Number(idAttr[1]) : idx + 1,
      title: postTitle || `Entry ${idx + 1}`,
      author,
      date,
      bodyHtml,
      bodyText,
      commentsCount,
      attachments,
      postUrl,
    });
  });

  return {
    requiresLogin: false,
    title,
    introHtml,
    canAddPost: Boolean(addPostUrl),
    addPostUrl,
    posts,
  };
}

/**
 * Parses `tool_mobile_get_content` overview HTML for `mod_questionnaire`.
 */
function parseQuestionnaireMobileHtml(html) {
  const source = String(html || '');
  const $ = cheerio.load(source);
  const descAttr = $('core-course-module-description').attr('description') || '';
  const descriptionHtml = decodeHtmlEntities(descAttr).trim();

  const cardText = cleanText($('ion-card-content, ion-card').text());
  const canRespond =
    /action\s*:\s*['"]respond['"]/i.test(source) ||
    $('button[core-site-plugins-new-content]').length > 0;
  const canViewResponse = /action\s*:\s*['"]myreport['"]|yourresponse|view.*response/i.test(source);
  const isClosed = /\bclosed\b|no longer available|not open/i.test(cardText) && !canRespond;
  const isSubmitted = /\bsubmitted\b|already responded|thank you for completing/i.test(cardText) && !canRespond;

  let status = 'open';
  if (isClosed) status = 'closed';
  else if (isSubmitted) status = 'submitted';
  else if (/resumesurvey|resume/i.test(source)) status = 'resume';

  return {
    status,
    statusMessage: cardText,
    descriptionHtml,
    canRespond,
    canViewResponse,
  };
}

/**
 * Parses `tool_mobile_get_content` respond HTML (`action=respond`) for `mod_questionnaire`.
 */
function parseQuestionnaireRespondHtml(html) {
  const source = String(html || '');
  const $ = cheerio.load(source);
  const descAttr = $('core-course-module-description').attr('description') || '';
  const descriptionHtml = decodeHtmlEntities(descAttr).trim();

  const questions = [];
  let isComplex = false;

  const cards = $('ion-card').toArray();
  for (let i = 0; i < cards.length; i += 1) {
    const $card = $(cards[i]);
    const header = $card.find('ion-list-header').first();
    const promptAttr = header.find('core-format-text').attr('text') || '';
    const promptHtml = decodeHtmlEntities(promptAttr).trim() || cleanText(header.text());
    const promptText = cleanText(cheerio.load(promptHtml).text());
    const badgeNum = cleanText(header.find('ion-badge[color="dark"]').first().text()) || String(i + 1);
    const required = header.find('ion-badge[color="danger"]').length > 0 || /required/i.test(header.text());

    // Skip navigation-only cards (Next/Previous/Submit buttons)
    const hasInputs =
      $card.find('ion-radio-group, ion-radio, ion-checkbox, ion-input, ion-textarea, ion-select, ion-datetime, table').length > 0;
    if (!hasInputs) continue;

    // Rate scales / grids / date pickers / dependency trees are marked complex for safe WebView sheet handling
    if ($card.find('ion-datetime, table, .questionnaire-rate, [ng-switch*="rate"]').length > 0) {
      isComplex = true;
      questions.push({
        id: i + 1,
        num: badgeNum,
        promptHtml,
        promptText: promptText || `Question ${badgeNum}`,
        required,
        type: 'complex',
        fieldName: '',
        options: [],
      });
      continue;
    }

    const radioGroup = $card.find('ion-radio-group').first();
    const checkboxes = $card.find('ion-checkbox');
    const selectEl = $card.find('ion-select').first();
    const textareaEl = $card.find('ion-textarea').first();
    const inputEl = $card.find('ion-input').first();

    const extractModelName = ($el) => {
      const ngModel = String($el.attr('[(ngmodel)]') || $el.attr('[(ngModel)]') || $el.attr('name') || '');
      const m = ngModel.match(/CONTENT_OTHERDATA\.([a-zA-Z0-9_[\]]+)/);
      return m ? m[1] : ngModel;
    };

    if (radioGroup.length) {
      const fieldName = extractModelName(radioGroup);
      const options = [];
      radioGroup.find('ion-item').each((_, item) => {
        const label = cleanText($(item).find('ion-label').text() || $(item).text());
        const val = $(item).find('ion-radio').attr('value') ?? label;
        if (label) options.push({ label, value: String(val) });
      });
      questions.push({
        id: i + 1,
        num: badgeNum,
        promptHtml,
        promptText: promptText || `Question ${badgeNum}`,
        required,
        type: 'radio',
        fieldName,
        options,
      });
    } else if (checkboxes.length) {
      const options = [];
      checkboxes.each((_, chk) => {
        const $chk = $(chk);
        const $item = $chk.closest('ion-item');
        const label = cleanText($item.find('ion-label').text() || $item.text());
        const fname = extractModelName($chk);
        options.push({ label: label || fname, value: fname, fieldName: fname });
      });
      questions.push({
        id: i + 1,
        num: badgeNum,
        promptHtml,
        promptText: promptText || `Question ${badgeNum}`,
        required,
        type: 'checkbox',
        fieldName: options[0]?.fieldName || '',
        options,
      });
    } else if (selectEl.length) {
      const fieldName = extractModelName(selectEl);
      const options = [];
      selectEl.find('ion-select-option, ion-option').each((_, opt) => {
        const label = cleanText($(opt).text());
        const val = $(opt).attr('value') ?? label;
        if (label) options.push({ label, value: String(val) });
      });
      questions.push({
        id: i + 1,
        num: badgeNum,
        promptHtml,
        promptText: promptText || `Question ${badgeNum}`,
        required,
        type: 'dropdown',
        fieldName,
        options,
      });
    } else if (textareaEl.length) {
      questions.push({
        id: i + 1,
        num: badgeNum,
        promptHtml,
        promptText: promptText || `Question ${badgeNum}`,
        required,
        type: 'textarea',
        fieldName: extractModelName(textareaEl),
        options: [],
      });
    } else if (inputEl.length) {
      const inputType = String(inputEl.attr('type') || 'text').toLowerCase();
      questions.push({
        id: i + 1,
        num: badgeNum,
        promptHtml,
        promptText: promptText || `Question ${badgeNum}`,
        required,
        type: inputType === 'number' ? 'numeric' : 'text',
        fieldName: extractModelName(inputEl),
        options: [],
      });
    } else {
      isComplex = true;
    }
  }

  const hasNextPage = /Next\s*Page|nextpage/i.test(source);
  if (!questions.length || hasNextPage) {
    isComplex = true;
  }

  return {
    descriptionHtml,
    questions,
    isComplex,
    hasNextPage,
  };
}

/**
 * Classifies an external or Moodle URL module for Rich URL Preview Cards.
 */
function classifyExternalUrl(rawUrl, moodleBaseUrl = '') {
  const url = decodeHtmlEntities(String(rawUrl || '').trim());
  if (!url) {
    return { url: '', host: '', displayPath: '', category: 'web', label: 'External Link', icon: '↗', internalMod: null };
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { url, host: '', displayPath: url, category: 'web', label: 'External Link', icon: '↗', internalMod: null };
  }

  const host = parsed.hostname.replace(/^www\./i, '');
  const pathPart = `${parsed.pathname}${parsed.search}`.replace(/\/+$/, '');
  const displayPath = pathPart && pathPart !== '/' ? pathPart : '';

  let moodleHost = '';
  try {
    if (moodleBaseUrl) moodleHost = new URL(moodleBaseUrl).hostname.replace(/^www\./i, '');
  } catch {
    moodleHost = '';
  }

  if (moodleHost && host === moodleHost) {
    const modMatch = parsed.pathname.match(/\/mod\/(book|page|resource|assign|quiz|forum|folder|url)\/view\.php/i);
    const cmid = Number(parsed.searchParams.get('id') || 0) || 0;
    const chapterid = Number(parsed.searchParams.get('chapterid') || 0) || 0;
    return {
      url,
      host,
      displayPath,
      category: 'moodle',
      label: modMatch ? `Moodle ${modMatch[1].charAt(0).toUpperCase() + modMatch[1].slice(1)}` : 'Moodle Link',
      icon: '🎓',
      internalMod: modMatch && cmid ? { modname: modMatch[1].toLowerCase(), cmid, chapterid } : null,
    };
  }

  if (/youtube\.com|youtu\.be|vimeo\.com|loom\.com|panopto/i.test(host)) {
    return { url, host, displayPath, category: 'youtube', label: 'Video Lecture', icon: '▶', internalMod: null };
  }
  if (/zoom\.us|teams\.microsoft\.com|meet\.google\.com|webex\.com|bigbluebutton/i.test(host)) {
    return { url, host, displayPath, category: 'meeting', label: 'Live Meeting', icon: '📹', internalMod: null };
  }
  if (/github\.com|gitlab\.com|bitbucket\.org|codepen\.io|replit\.com|jsfiddle\.net|colab\.research\.google\.com/i.test(host)) {
    return { url, host, displayPath, category: 'code', label: 'Code & Lab', icon: '</>', internalMod: null };
  }
  if (/claude\.ai|chatgpt\.com|chat\.openai\.com|gemini\.google\.com|perplexity\.ai/i.test(host)) {
    return { url, host, displayPath, category: 'ai', label: 'Interactive AI', icon: '✦', internalMod: null };
  }
  if (/docs\.google\.com|drive\.google\.com|sharepoint\.com|onedrive\.live\.com|notion\.so|figma\.com|canva\.com/i.test(host) || /\.pdf($|\?)/i.test(url)) {
    return { url, host, displayPath, category: 'doc', label: 'Shared Document', icon: '📄', internalMod: null };
  }

  return { url, host, displayPath, category: 'web', label: host || 'External Link', icon: '↗', internalMod: null };
}

/**
 * Parses Vimeo (including unlisted privacy hashes) and YouTube URLs into clean embed metadata.
 */
function parseVideoEmbedUrl(rawUrl) {
  const url = decodeHtmlEntities(String(rawUrl || '').trim());
  if (!url || !/^https?:\/\//i.test(url)) return null;
  if (/\.(mp4|webm|ogg|mov|m4v)(\?|$)/i.test(url)) return null;

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
  const pathParts = parsed.pathname.split('/').filter(Boolean);

  if (host === 'vimeo.com') {
    // Handles /1060225544/a40122d4b4 or /1060225544 or /channels/.../1060225544
    const idIdx = pathParts.findIndex((seg) => /^\d{6,}$/.test(seg));
    if (idIdx >= 0) {
      const id = pathParts[idIdx];
      const nextSeg = pathParts[idIdx + 1] || '';
      const hash = /^[a-f0-9]{6,}$/i.test(nextSeg) ? nextSeg : parsed.searchParams.get('h') || '';
      const embedUrl = hash
        ? `https://player.vimeo.com/video/${id}?h=${encodeURIComponent(hash)}&dnt=1`
        : `https://player.vimeo.com/video/${id}?dnt=1`;
      return { provider: 'vimeo', label: 'Vimeo', id, hash, embedUrl, watchUrl: url };
    }
  }

  if (host === 'player.vimeo.com' && pathParts[0] === 'video' && /^\d{6,}$/.test(pathParts[1] || '')) {
    const id = pathParts[1];
    const hash = parsed.searchParams.get('h') || '';
    const embedUrl = hash
      ? `https://player.vimeo.com/video/${id}?h=${encodeURIComponent(hash)}&dnt=1`
      : `https://player.vimeo.com/video/${id}?dnt=1`;
    return { provider: 'vimeo', label: 'Vimeo', id, hash, embedUrl, watchUrl: url };
  }

  if (host === 'youtu.be' && pathParts[0]) {
    const id = pathParts[0].replace(/[^A-Za-z0-9_-]/g, '');
    if (id) {
      return {
        provider: 'youtube',
        label: 'YouTube',
        id,
        hash: '',
        embedUrl: `https://www.youtube-nocookie.com/embed/${id}?rel=0`,
        watchUrl: url,
      };
    }
  }

  if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'youtube-nocookie.com') {
    let id = '';
    if (parsed.pathname === '/watch') {
      id = parsed.searchParams.get('v') || '';
    } else if (pathParts[0] === 'embed' || pathParts[0] === 'shorts' || pathParts[0] === 'live') {
      id = pathParts[1] || '';
    }
    id = id.replace(/[^A-Za-z0-9_-]/g, '');
    if (id) {
      return {
        provider: 'youtube',
        label: 'YouTube',
        id,
        hash: '',
        embedUrl: `https://www.youtube-nocookie.com/embed/${id}?rel=0`,
        watchUrl: url,
      };
    }
  }

  return null;
}

module.exports = {
  decodeHtmlEntities,
  parseChecklistHtml,
  parseOublogHtml,
  parseQuestionnaireMobileHtml,
  parseQuestionnaireRespondHtml,
  classifyExternalUrl,
  parseVideoEmbedUrl,
};
