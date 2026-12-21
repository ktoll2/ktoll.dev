// Syntax highlighting for post code blocks. Jekyll's Rouge renders each block but leaves
// type names and generic calls plain in C#, so Prism re-highlights the block text in the
// browser. Prism and its language files load from jsDelivr (see _layouts/default.html);
// colors live in assets/css/blog.css under the .token rules.
document.querySelectorAll(".post-content div[class*='language-'] pre code").forEach((code) => {
  const language = /\blanguage-([\w-]+)/.exec(code.closest("div[class*='language-']").className)?.[1];
  // Blocks tagged `text` (or any language not bundled) keep their plain rendering.
  const grammar = language && window.Prism?.languages[language];
  if (!grammar) return;

  code.innerHTML = window.Prism.highlight(code.textContent, grammar, language);
});
