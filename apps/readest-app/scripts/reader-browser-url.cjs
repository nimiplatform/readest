// Webpack replaces bare import.meta.url with the build machine's file URL.
// In these two browser libraries it supplies ZIP defaults or a Node-only PDF
// fallback. Use the document/worker URL in browser bundles instead.
module.exports = function readerBrowserUrl(source) {
  return source.replaceAll('import.meta.url', 'globalThis.location.href');
};
