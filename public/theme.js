/* Runs before first paint so the page never flashes the wrong theme. */
(function () {
  var t = "light";
  try {
    var saved = localStorage.getItem("theme");
    if (saved === "dark" || saved === "light") t = saved;
  } catch (e) {}
  document.documentElement.setAttribute("data-theme", t);
})();
