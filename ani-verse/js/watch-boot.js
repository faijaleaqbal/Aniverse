(function () {
  var params = new URLSearchParams(location.search);
  var liveId = parseInt(params.get("live"), 10);
  var slug = (params.get("slug") || params.get("id") || "").trim();
  var ep = parseInt(params.get("ep"), 10) || 1;
  var titlePath = liveId > 0 && Number.isFinite(liveId) ? "/api/live/" + encodeURIComponent(liveId)
                  : slug ? "/api/titles/" + encodeURIComponent(slug) : null;
  if (!titlePath) return;
  var paths = [titlePath];
  if (!(liveId > 0 && Number.isFinite(liveId))) paths.push(titlePath + "/episodes/" + ep);
  window.__zoroPrefetch = window.__zoroPrefetch || {};
  paths.forEach(function (path) {
    var ctl = new AbortController();
    var to = setTimeout(function () { ctl.abort(); }, 10000);
    window.__zoroPrefetch[path] = fetch(path, { credentials: "same-origin", signal: ctl.signal })
      .then(function (r) {
        return r.json().then(function (d) {
          if (path === titlePath) {
            var t = (d && d.title) || null;
            var art = t && (t.banner || t.bannerLocal || t.cover || t.coverLocal);
            if (art) {
              var applyArt = function () {
                var el = document.getElementById("video-cover-overlay");
                if (el) el.style.backgroundImage = "url('" + art + "')";
              };
              if (document.getElementById("video-cover-overlay")) applyArt();
              else document.addEventListener("DOMContentLoaded", applyArt, { once: true });
            }
          }
          return { ok: r.ok, status: r.status, data: d, error: null };
        });
      })
      .catch(function (e) {
        return { ok: false, status: 0, data: null, error: String((e && e.message) || e) };
      })
      .finally(function () { clearTimeout(to); });
  });
})();
