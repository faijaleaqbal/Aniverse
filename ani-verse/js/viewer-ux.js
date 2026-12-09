(() => {
  const params = new URLSearchParams(window.location.search);
  const view = (params.get("view") || "").toLowerCase();
  for (const link of document.querySelectorAll("[data-audio-view]")) {
    if (link.dataset.audioView === view || (view === "subbed" && link.dataset.audioView === "all")) {
      link.setAttribute("aria-current", "page");
      link.classList.add("active");
    }
  }

  const episodeList = document.getElementById("viewer-episode-list");
  const mobileAnchor = document.getElementById("viewer-mobile-episode-anchor");
  const desktopAnchor = document.getElementById("viewer-desktop-episode-anchor");
  if (episodeList && mobileAnchor && desktopAnchor && window.matchMedia) {
    const mobile = window.matchMedia("(max-width: 900px)");
    const placeEpisodes = () => {
      const anchor = mobile.matches ? mobileAnchor : desktopAnchor;
      if (anchor.nextElementSibling !== episodeList) anchor.after(episodeList);
    };
    placeEpisodes();
    if (mobile.addEventListener) mobile.addEventListener("change", placeEpisodes);
    else if (mobile.addListener) mobile.addListener(placeEpisodes);
  }

  // Long titles on Detail and Watch remain available without burying the
  // primary action. Short titles get neither a clamp affordance nor a button.
  for (const [id, openLabel] of [
    ["detail-title", "Show full title"],
    ["watch-anime-title-h1", "Show full title"],
    ["detail-alt-titles", "Show other titles"],
  ]) {
    const heading = document.getElementById(id);
    if (!heading || !window.ResizeObserver || !window.MutationObserver) continue;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "viewer-title-toggle";
    button.setAttribute("aria-controls", id);
    button.setAttribute("aria-expanded", "false");
    button.textContent = openLabel;
    button.hidden = true;
    heading.after(button);
    heading.classList.add("viewer-title-preview");

    const sync = () => {
      const lineHeight = parseFloat(getComputedStyle(heading).lineHeight);
      const hasExtraLines = lineHeight > 0 && heading.scrollHeight > Math.ceil(lineHeight * 3) + 1;
      button.hidden = heading.hidden || !hasExtraLines;
      if (!hasExtraLines) {
        heading.classList.remove("is-expanded");
        button.setAttribute("aria-expanded", "false");
        button.textContent = openLabel;
      }
    };
    button.addEventListener("click", () => {
      const expanded = heading.classList.toggle("is-expanded");
      button.setAttribute("aria-expanded", String(expanded));
      button.textContent = expanded ? "Show less" : openLabel;
    });
    new ResizeObserver(sync).observe(heading);
    new MutationObserver(() => {
      heading.classList.remove("is-expanded");
      button.setAttribute("aria-expanded", "false");
      button.textContent = openLabel;
      sync();
    }).observe(heading, { childList: true, subtree: true, characterData: true });
    sync();
  }

  const form = document.getElementById("viewer-report-form");
  if (!form) return;
  const output = document.getElementById("viewer-report-output");
  const status = document.getElementById("viewer-report-status");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const issue = document.getElementById("viewer-issue-type").value;
    if (!issue) return;
    const note = document.getElementById("viewer-report-note").value.trim();
    // Read the current episode after navigation, without copying tracking parameters.
    const url = new URL("/watch", window.location.origin);
    const source = new URLSearchParams(window.location.search);
    for (const key of ["slug", "live", "ep"]) {
      if (source.has(key)) url.searchParams.set(key, source.get(key));
    }
    if (!url.searchParams.has("slug") && !url.searchParams.has("live") && source.has("id")) {
      url.searchParams.set("slug", source.get("id"));
    }
    const title = document.getElementById("watch-anime-title-h1").textContent.trim();
    const episode = document.getElementById("watch-ep-subtitle").textContent.trim();
    const player = document.querySelector("#zoko-server-switcher .server-pill.active");
    const report = [
      "AniFlick playback report", `Issue: ${issue}`, `Title: ${title}`, episode,
      `Player: ${player ? player.textContent.trim() : "Unknown"}`, `Page: ${url.href}`,
      ...(note ? [`Details: ${note}`] : []),
    ].join("\n");
    output.value = report;
    output.hidden = false;
    try {
      await navigator.clipboard.writeText(report);
      status.textContent = "Report copied. Paste it in Discord support; nothing was sent yet.";
    } catch {
      output.focus();
      output.select();
      status.textContent = "Select and copy the report below, then paste it in Discord support.";
    }
  });
})();
