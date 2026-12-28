'use strict';

// What the "The correct answer is: …" text of a quiz review means. Pure.

/** "Correct", but not "Incorrect" or "Partially correct". */
const saysCorrect = (status) => /\bcorrect\b/i.test(status) && !/\b(?:incorrect|partially)\b/i.test(status);

const unquote = (s) => s.replace(/^['"]|['"]\.?$/g, '').trim();

/** Indexes of the options an answer names: "10, 20" is 10 and 20, not the 1 and 2 inside them. */
function namedOptions(options, answer) {
  const named = options.map((o) => o.toLowerCase());
  const pick = (test) => named.map((o, i) => (test(o) ? i : -1)).filter((i) => i >= 0);
  const text = unquote(answer).toLowerCase();
  const same = pick((o) => o === text);
  if (same.length) return same;
  const parts = answer.split(/\s*(?:;|,\s+|\n)\s*/).map((s) => unquote(s).toLowerCase()).filter(Boolean);
  if (parts.every((p) => named.includes(p))) return pick((o) => parts.includes(o));
  return pick((o) => o && answer.toLowerCase().includes(o));
}

/** Moodle names one answer, which may hold "or" and commas (Memory; Paris, France). Some teachers write "TCP OR UDP". */
const acceptedTexts = (answer) => [...new Set([answer, ...answer.split(/\s+OR\s+/)].map((s) => s.trim()).filter(Boolean))];

/** "-9.8 ± 0.1 m/s" → { numericAnswer, tolerance, unit }; the number is null when there is none. */
function readNumberAnswer(text) {
  const within = /^(.+?)\s*(?:±|\+\s*\/?\s*-)\s*([0-9.]+)\s*(.*)$/.exec(text); // never the minus of -9.8 or 1e-3
  const base = (within ? within[1] : text).replace(/−/g, '-').trim();
  const found = /[-+]?\d+(?:[.,]\d+)?(?:e[+-]?\d+)?/i.exec(base);
  const value = found ? Number(found[0].replace(',', '.')) : NaN; // 3,14 in a language that writes it so
  return {
    numericAnswer: Number.isFinite(value) ? value : null,
    tolerance: within && Number.isFinite(Number(within[2])) ? Number(within[2]) : 0,
    unit: (within ? within[3] : found ? base.slice(found.index + found[0].length) : '').trim(),
  };
}

module.exports = { saysCorrect, namedOptions, acceptedTexts, readNumberAnswer };
