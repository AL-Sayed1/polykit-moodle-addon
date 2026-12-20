'use strict';

// The "Build Question Bank from Quizzes" picker: lists a course's quiz attempts and turns the chosen reviews into
// Study Hub cards through the content API.

const IMAGE_NAMES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg' };

/** Stores one question picture and returns its reference and data URL, or null with the reason in `problems`. */
async function keepImage(api, client, url, problems) {
  try {
    const dataUrl = /^data:image\//i.test(url) ? url : (await client.fetchImageAsDataUrl(url))?.dataUrl;
    const match = /^data:([^;,]+);base64,(.*)$/s.exec(String(dataUrl || ''));
    if (!match) throw new Error('not a picture');
    const bytes = Buffer.from(match[2], 'base64');
    const saved = await api.attachments.add({ name: `quiz.${IMAGE_NAMES[match[1].toLowerCase()] || 'png'}`, bytes, target: 'deck' });
    return { ref: saved.ref, dataUrl };
  } catch (err) {
    problems.push(String(err?.message || err));
    return null;
  }
}

/** A reviewed question with its pictures stored in the deck media instead of pointing at Moodle. */
async function withImages(api, client, question, problems) {
  const card = { ...question };
  const { promptImageUrl, backgroundImageUrl } = card;
  delete card.promptImageUrl;
  delete card.backgroundImageUrl;
  if (promptImageUrl) {
    const image = await keepImage(api, client, promptImageUrl, problems);
    if (image) card.promptImage = image.ref;
  }
  if (backgroundImageUrl) {
    const image = await keepImage(api, client, backgroundImageUrl, problems);
    // The data URL (not the reference) lets PolyKit measure the picture and place zones given in pixels.
    if (image) card.backgroundImage = image.dataUrl;
  }
  if (Array.isArray(card.dragItems)) {
    const items = [];
    for (const item of card.dragItems) {
      const next = { ...item };
      const { imageUrl } = next;
      delete next.imageUrl;
      if (imageUrl) {
        const image = await keepImage(api, client, imageUrl, problems);
        if (image) next.image = image.ref;
      }
      items.push(next);
    }
    card.dragItems = items;
  }
  return card;
}

function register(api, client) {
  const signedOut = { success: false, message: 'Connect Moodle first (Settings → Accounts).' };

  api.ipc.handle('quizSources', async (courseId, force = false) => {
    if (!client.isAuthenticated) return { ...signedOut, quizzes: [] };
    const id = Number(courseId);
    if (!Number.isInteger(id) || id <= 0) return { success: false, message: 'Choose a course first.', quizzes: [] };
    try {
      return { success: true, quizzes: await client.getCourseQuizAttemptsSummary(id, Boolean(force)) };
    } catch (err) {
      api.log.warn(`quiz list failed: ${err?.message || err}`);
      return { success: false, message: err?.message || 'Moodle did not return the quizzes of this course.', quizzes: [] };
    }
  });

  api.ipc.handle('importQuizAttempts', async (payload = {}) => {
    if (!client.isAuthenticated) return signedOut;
    const selections = Array.isArray(payload.selections) ? payload.selections : [];
    if (!selections.length) return { success: false, message: 'Select at least one quiz attempt to import.' };
    const cards = [];
    const errors = [];
    const imageProblems = [];
    try {
      for (const sel of selections) {
        const attemptId = Number(sel?.attemptId);
        if (!Number.isInteger(attemptId) || attemptId <= 0) continue;
        try {
          const review = await client.getQuizAttemptReview(attemptId, false, { attemptState: sel.state || '' });
          for (const question of review?.questions || []) {
            const card = await withImages(api, client, question, imageProblems);
            cards.push({
              ...card,
              source: {
                ...(card.source || { kind: 'moodle_quiz' }),
                quizId: Number(sel.quizId) || null,
                quizName: String(sel.quizName || 'Moodle Quiz'),
                attemptId,
                attemptNumber: Number(sel.attemptNumber) || null,
              },
            });
          }
        } catch (err) {
          errors.push(`Attempt #${attemptId}: ${err?.message || 'Moodle does not allow reviewing this attempt.'}`);
        }
      }
      if (!cards.length) {
        return { success: false, message: errors[0] || 'The chosen attempts have no questions that can become cards.', errors };
      }
      const code = String(payload.courseCode || 'GENERAL');
      const merged = await api.decks.importCards({
        deckId: payload.createNew ? undefined : payload.targetDeckId || undefined,
        createNew: Boolean(payload.createNew),
        title: String(payload.title || `${code} Quiz Question Bank`),
        courseCode: code,
        tags: ['quiz-bank'],
        description: `Moodle quiz bank for ${code}`,
        dedupe: payload.dedupe !== false,
        cards,
      });
      if (imageProblems.length) api.log.warn(`quiz import: ${imageProblems.length} picture(s) not saved: ${imageProblems[0]}`);
      return {
        success: true,
        deck: { id: merged.deck.id, title: merged.deck.title },
        added: merged.added,
        updated: merged.updated,
        skippedDuplicates: merged.skippedDuplicates,
        total: merged.total,
        errors,
        missingImages: imageProblems.length,
      };
    } catch (err) {
      api.log.warn(`quiz import failed: ${err?.message || err}`);
      return { success: false, message: err?.message || 'Quiz import failed.', errors };
    }
  });
}

module.exports = { register };
