(function () {
  var scriptEl = document.currentScript;
  var mode = scriptEl && scriptEl.getAttribute("data-prefetch");
  var paths = mode === "auth" ? ["/api/auth/me"] : ["/api/auth/me", "/api/titles?limit=18"];

  if (mode === "home") paths.unshift("/api/browse?sort=trending&perPage=8&page=1");
  if (mode === "home") paths = paths.map(path => path.includes("?") ? path + "&home=1" : path);
  if (mode === "schedule") paths.unshift("/api/airing?page=1");
  if (mode === "browse") {
    try {
      var sp = new URLSearchParams(location.search);
      var qVal = (sp.get("q") || "").trim();
      var pageVal = parseInt(sp.get("page"), 10);
      var pageNum = isFinite(pageVal) && pageVal > 0 ? pageVal : 1;
      if (qVal) {
        paths.unshift("/api/search?q=" + encodeURIComponent(qVal) + "&page=" + pageNum + "&grouped=1");
      } else {
        var bqs = new URLSearchParams();
        var sortVal = sp.get("sort") || "trending";
        bqs.set("sort", sortVal);
        ["view", "kind", "genre", "format", "status", "year", "minScore", "maxScore", "season", "tags", "startAfter", "startBefore"].forEach(function (k) {
          var v = sp.get(k);
          if (v) bqs.set(k, v);
        });
        bqs.set("page", String(pageNum));
        paths.unshift("/api/browse?" + bqs.toString());
      }
    } catch (e) {}
  }

  window.__zoroPrefetch = window.__zoroPrefetch || {};
  paths.forEach(function (path) {
    var ctl = new AbortController();
    var to = setTimeout(function () { ctl.abort(); }, 10000);
    window.__zoroPrefetch[path] = fetch(path, { credentials: "same-origin", signal: ctl.signal })
      .then(function (r) {
        clearTimeout(to);
        return r.json().then(function (d) { return { ok: r.ok, status: r.status, data: d, error: null }; });
      })
      .catch(function (e) {
        clearTimeout(to);
        return { ok: false, status: 0, data: null, error: String((e && e.message) || e) };
      });
  });

  try {
    var t = localStorage.getItem("av_theme");
    document.documentElement.setAttribute("data-theme", t === "light" ? "light" : "dark");
  } catch (e) {
    document.documentElement.setAttribute("data-theme", "dark");
  }

  try {
    var lang = localStorage.getItem("aniflick-title-lang");
    document.documentElement.setAttribute("data-title-lang", lang === "jp" ? "jp" : "en");
  } catch (e) {
    document.documentElement.setAttribute("data-title-lang", "en");
  }
})();
