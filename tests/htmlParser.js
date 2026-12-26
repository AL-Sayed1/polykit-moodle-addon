'use strict';

// PolyKit hands the addon its HTML parser. The tests have no packages, so they use this one, which only strips tags.
const { setHtmlParser } = require('../main/services/htmlLoader');

function installTestHtmlParser() {
  setHtmlParser((html) => {
    const raw = String(html || '');
    const stripped = raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    const sel = { text: () => stripped, remove: () => sel, each: () => sel, replaceWith: () => sel };
    const $ = () => sel;
    $.root = () => sel;
    $.text = () => stripped;
    $.html = () => raw;
    return $;
  });
}

module.exports = { installTestHtmlParser };
