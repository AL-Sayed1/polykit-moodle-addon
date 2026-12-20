'use strict';

// Per-qtype quiz-review parsers. A parser receives the same context object as parseGenericQuestion and returns a
// study-card object (or null to fall back to the generic parser).
const { parseGenericQuestion } = require('./generic');

const PARSERS = new Map();

function registerQuestionParser(rawType, parser) {
  if (typeof parser !== 'function') throw new TypeError('registerQuestionParser needs a function');
  PARSERS.set(String(rawType).toLowerCase(), parser);
}

// Parsers an addon registered for a Moodle type: they run before PolyKit's own handling of that type.
const FIRST = new Map();
function registerFirstQuestionParser(rawType, parser, { addonId = '' } = {}) {
  if (typeof parser !== 'function') throw new TypeError('registerFirstQuestionParser needs a function');
  const key = String(rawType).toLowerCase();
  const prev = FIRST.get(key);
  if (prev && prev.addonId !== addonId) {
    throw new Error(`Moodle question parser for "${key}" is already provided${prev.addonId ? ` by "${prev.addonId}"` : ''}`);
  }
  FIRST.set(key, { parser, addonId });
  return () => {
    if (FIRST.get(key)?.parser === parser) FIRST.delete(key);
  };
}
function parseWithFirstParser(rawType, ctx) {
  const entry = FIRST.get(String(rawType || '').toLowerCase());
  const fn = entry ? entry.parser : null;
  const card = fn ? fn(ctx) || null : null;
  return card && typeof card === 'object' ? { source: { kind: 'moodle_quiz', attemptId: ctx.aid, moodleType: ctx.rawType }, ...card } : null;
}

function parseReviewQuestion(rawType, ctx) {
  const custom = PARSERS.get(String(rawType || '').toLowerCase());
  const parsed = custom ? custom(ctx) : null;
  return parsed || parseGenericQuestion(ctx);
}

module.exports = { registerQuestionParser, registerFirstQuestionParser, parseWithFirstParser, parseReviewQuestion, parseGenericQuestion };
