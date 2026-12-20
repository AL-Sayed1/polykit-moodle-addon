'use strict';

// Helpers for normalizing Moodle user grade items from `gradereport_user_get_grade_items`.

function parseNumOrNull(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function parseCourseGrades(raw, course = {}, { htmlToCleanText }) {
  const clean = typeof htmlToCleanText === 'function' ? htmlToCleanText : (s) => String(s || '').trim();
  const ug = (raw?.usergrades || [])[0];
  if (!ug) return null;

  let course_total = null;
  const items = [];

  for (const gi of ug.gradeitems || []) {
    const itemtype = String(gi.itemtype || '');
    const is_category = itemtype === 'category';
    const rawName = gi.itemname || (itemtype === 'course' ? 'Course Total' : is_category ? 'Category Total' : 'Grade Item');
    const grade_min = parseNumOrNull(gi.grademin);
    const grade_max = parseNumOrNull(gi.grademax);
    const weight_raw = parseNumOrNull(gi.weightraw);
    const weight_formatted = clean(String(gi.weightformatted || ''));

    const entry = {
      id: gi.id ?? null,
      cmid: gi.cmid ?? null,
      category_id: gi.categoryid ?? null,
      name: clean(String(rawName)),
      itemtype,
      itemmodule: gi.itemmodule || '',
      is_category,
      grade_raw: parseNumOrNull(gi.graderaw),
      grade_formatted: clean(String(gi.gradeformatted || '-')),
      grade_min: grade_min ?? 0,
      grade_max: grade_max ?? 100,
      percentage: clean(String(gi.percentageformatted || '')),
      weight_raw,
      weight_formatted: weight_formatted === '-' ? '' : weight_formatted,
      range_formatted: clean(String(gi.rangeformatted || '')),
      letter_grade: clean(String(gi.lettergradeformatted || '')),
      average_formatted: clean(String(gi.averageformatted || '')),
      rank: gi.rank ?? null,
      is_overridden: Boolean(gi.gradeisoverridden),
      is_locked: Boolean(gi.locked || gi.gradeislocked),
      date_graded: gi.gradedategraded || 0,
      feedback: clean(gi.feedback || ''),
    };

    if (itemtype === 'course') course_total = entry;
    else if (gi.itemname || is_category) items.push(entry);
  }

  return {
    course_id: course.id,
    course_name: course.fullname,
    course_shortname: course.shortname,
    course_total,
    items,
  };
}

module.exports = { parseCourseGrades };
