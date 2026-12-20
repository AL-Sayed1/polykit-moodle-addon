'use strict';

// Generic DOM fallback for Moodle / plugin question types without a dedicated parser (e.g. stack, matrix, pmatch,
// kprime). Moved verbatim from MoodleClient.getQuizAttemptReview (Stage R4, move only). Returns one study-card
// object; the caller pushes it. Dedicated parsers register in ./index.js next to this one.
function parseGenericQuestion({
  $,
  slot,
  aid,
  rawType,
  basePrompt,
  promptHtml,
  cleanAnswerHint,
  feedback,
  rightAnswerRaw,
  isCorrectState,
  parseChoiceBlock,
  parseMatchBlock,
}) {
    if ($('.answer input[type="radio"], .answer input[type="checkbox"]').length > 0) {
      const { options, correctIndices } = parseChoiceBlock();
      return {
        type: options.length ? 'mcq' : 'flashcard',
        slot,
        prompt: basePrompt,
        ...(promptHtml ? { promptHtml } : {}),
        options,
        correctIndices,
        answerText: cleanAnswerHint || correctIndices.map((i) => options[i]).join(', '),
        explanation: feedback || rightAnswerRaw,
        source: { kind: 'moodle_quiz', attemptId: aid, moodleType: rawType },
      };
    } else if ($('table.answer select').length > 0) {
      const { pairs, pool, answerSummary } = parseMatchBlock();
      return {
        type: pairs.length ? 'match' : 'flashcard',
        slot,
        prompt: basePrompt,
        ...(promptHtml ? { promptHtml } : {}),
        pairs,
        options: pool,
        answerText: answerSummary,
        explanation: feedback || rightAnswerRaw,
        source: { kind: 'moodle_quiz', attemptId: aid, moodleType: rawType },
      };
    } else if ($('.answer textarea').length > 0) {
      const taVal = String($('.answer textarea').first().val() || '').trim();
      return {
        type: 'essay',
        slot,
        prompt: basePrompt,
        ...(promptHtml ? { promptHtml } : {}),
        answerText: cleanAnswerHint || taVal || feedback,
        explanation: feedback || rightAnswerRaw,
        source: { kind: 'moodle_quiz', attemptId: aid, moodleType: rawType },
      };
    } else if ($('.answer input[type="text"], .answer input.form-control').length > 0) {
      const txtVal = String($('.answer input[type="text"], .answer input.form-control').attr('value') || '').trim();
      const ans = cleanAnswerHint || (isCorrectState ? txtVal : '');
      return {
        type: 'shortanswer',
        slot,
        prompt: basePrompt,
        ...(promptHtml ? { promptHtml } : {}),
        answerText: ans,
        acceptedAnswers: ans ? [ans] : [],
        explanation: feedback || rightAnswerRaw,
        source: { kind: 'moodle_quiz', attemptId: aid, moodleType: rawType },
      };
    } else {
      return {
        type: 'flashcard',
        slot,
        prompt: basePrompt,
        ...(promptHtml ? { promptHtml } : {}),
        answerText: cleanAnswerHint || feedback,
        explanation: feedback || rightAnswerRaw,
        source: { kind: 'moodle_quiz', attemptId: aid, moodleType: rawType },
      };
    }
}

module.exports = { parseGenericQuestion };
