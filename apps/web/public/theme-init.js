// Applies the saved theme before first paint, so the window never flashes the wrong one.
(function () {
  try {
    var saved = localStorage.getItem("cloudless:theme");
    var dark =
      saved === "dark" ||
      (saved !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches);
    if (dark) document.documentElement.classList.add("dark");
  } catch (e) {}
})();
