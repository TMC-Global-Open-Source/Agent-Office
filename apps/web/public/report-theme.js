(() => {
  const param = new URLSearchParams(window.location.search).get("scoutTheme");
  let saved;
  try {
    saved = JSON.parse(window.localStorage.getItem("agent-office-display") || "null")?.state?.theme;
  } catch (error) {
    console.warn("Could not read the saved display theme.", error);
  }
  const preference = param === "dark" || param === "light" ? param : saved;
  const theme =
    preference === "dark" || preference === "light"
      ? preference
      : window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
  document.documentElement.setAttribute("data-theme", theme);
})();
