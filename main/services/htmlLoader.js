'use strict';

// Adapter so MoodleClient can use PolyKit's api.html.parse() (bundled cheerio) without bundling cheerio.
let registeredParser = null;
let registeredFragmentParser = null;
let cachedCheerio = undefined;

function setHtmlParser(fn, fragmentFn = null) {
  registeredParser = typeof fn === 'function' ? fn : null;
  registeredFragmentParser = typeof fragmentFn === 'function' ? fragmentFn : null;
}

function load(html, _opts, _isDocument) {
  const markup = String(html || '');
  if (_isDocument === false && registeredFragmentParser) {
    return registeredFragmentParser(markup);
  }
  if (registeredParser) {
    return registeredParser(markup);
  }
  if (cachedCheerio === undefined) {
    try {
      // Dynamic require keeps bundlers / pkaddon check clean while allowing local dev tests with cheerio.
      const modName = 'cheerio';
      cachedCheerio = require(modName);
    } catch {
      cachedCheerio = null;
    }
  }
  if (cachedCheerio) {
    return cachedCheerio.load(markup, _opts, _isDocument);
  }
  throw new Error('No HTML parser registered. Ensure activate(api) calls setHtmlParser(api.html.parse).');
}

module.exports = { setHtmlParser, load };
