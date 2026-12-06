// Applies the saved light or dark mode before the app renders. A file, not
// an inline script, so the Content-Security-Policy can be script-src 'self'
// (public/_headers, DESIGN §17).
(() => {
  let mode = "light";
  try {
    mode = localStorage.getItem("theme") || "light";
  } catch {
    // Storage can be blocked; light mode then.
  }
  document.documentElement.setAttribute("data-mode", mode);
  document.documentElement.style.colorScheme = mode;
})();
