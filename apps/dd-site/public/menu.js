// Closes the header's Menu on Escape, on a click outside it, and when focus moves away. The Menu itself is a
// <details>, so it opens and closes without this file. Plain script, so pages with no other script stay light.
(() => {
  const menu = document.querySelector("[data-menu]");
  if (!menu) return;
  const closeIfOutside = (event) => {
    if (menu.open && !menu.contains(event.target)) menu.open = false;
  };
  document.addEventListener("click", closeIfOutside);
  document.addEventListener("focusin", closeIfOutside);
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !menu.open) return;
    menu.open = false;
    menu.querySelector("summary").focus();
  });
  // The browser's Back button can restore a page with the Menu still open.
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) menu.open = false;
  });
})();
