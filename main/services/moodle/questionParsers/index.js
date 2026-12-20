'use strict';

// Per-qtype quiz-review parsers. A parser receives the same context object as parseGenericQuestion and returns a
// study-card object (or null to fall back to the generic parser).
const { parseGenericQuestion } = require('./generic');

const PARSERS = new Map();

function registerQuestionParser(rawType, parser) {
  if (typeof parser !== 'function') throw new TypeError('registerQuestionParser needs a function');
  PARSERS.set(String(rawType).toLowerCase(), parser);
}

// A parser another addon registered for a Moodle type (api.study.registerQuestionParser('moodle', …)) runs before
// this addon's own handling of that type. activate() points the lookup at PolyKit's registry.
let addonParser = () => null;
function setAddonParserLookup(lookup) {
  addonParser = typeof lookup === 'function' ? lookup : () => null;
}
function parseWithFirstParser(rawType, ctx) {
  const fn = addonParser(String(rawType || '').toLowerCase());
  const card = fn ? fn(ctx) || null : null;
  return card && typeof card === 'object' ? { source: { kind: 'moodle_quiz', attemptId: ctx.aid, moodleType: ctx.rawType }, ...card } : null;
}

function parseReviewQuestion(rawType, ctx) {
  const custom = PARSERS.get(String(rawType || '').toLowerCase());
  const parsed = custom ? custom(ctx) : null;
  return parsed || parseGenericQuestion(ctx);
}

module.exports = { registerQuestionParser, setAddonParserLookup, parseWithFirstParser, parseReviewQuestion, parseGenericQuestion };
