(function () {
  "use strict";

  var STORAGE_KEY = "aniflick-cookie-consent";
  var BANNER_ID = "aniflick-cookie-consent";
  var STYLE_ID = "aniflick-cookie-consent-style";

  function readConsent() {
    try {
      return window.localStorage.getItem(STORAGE_KEY);
    } catch (e) {
      return null;
    }
  }

  function writeConsent(value) {
    try {
      window.localStorage.setItem(STORAGE_KEY, value);
    } catch (e) {
      /* Ignore storage errors in private mode or restricted contexts. */
    }
  }

  function injectStyle() {
    try {
      if (document.getElementById(STYLE_ID)) return;
      var style = document.createElement("style");
      style.id = STYLE_ID;
      style.textContent =
        "#" + BANNER_ID + " {" +
          "position: fixed;" +
          "bottom: 0;" +
          "left: 0;" +
          "right: 0;" +
          "z-index: 9500;" +
          "background: #171a23;" +
          "border-top: 1px solid #262a35;" +
          "color: #e8e8e8;" +
          "font-family: Outfit, sans-serif;" +
          "font-size: 13px;" +
          "line-height: 1.45;" +
          "padding: 10px 14px;" +
          "box-sizing: border-box;" +
        "}" +
        "#" + BANNER_ID + " .aniflick-cc-inner {" +
          "display: flex;" +
          "align-items: center;" +
          "justify-content: center;" +
          "max-width: 1100px;" +
          "margin: 0 auto;" +
          "gap: 12px;" +
        "}" +
        "#" + BANNER_ID + " .aniflick-cc-text {" +
          "margin: 0;" +
        "}" +
        "#" + BANNER_ID + " .aniflick-cc-link {" +
          "color: #cae962;" +
          "text-decoration: underline;" +
          "text-underline-offset: 2px;" +
          "white-space: nowrap;" +
        "}" +
        "#" + BANNER_ID + " .aniflick-cc-actions {" +
          "display: flex;" +
          "align-items: center;" +
          "gap: 8px;" +
          "flex-shrink: 0;" +
        "}" +
        "#" + BANNER_ID + " .aniflick-cc-accept {" +
          "background: #cae962;" +
          "color: #0c0d12;" +
          "font-weight: 700;" +
          "font-family: inherit;" +
          "font-size: 13px;" +
          "line-height: 1.3;" +
          "border: none;" +
          "border-radius: 6px;" +
          "padding: 6px 16px;" +
          "cursor: pointer;" +
          "white-space: nowrap;" +
        "}" +
        "#" + BANNER_ID + " .aniflick-cc-dismiss {" +
          "background: transparent;" +
          "color: #9aa0ae;" +
          "border: none;" +
          "border-radius: 6px;" +
          "font-family: inherit;" +
          "font-size: 15px;" +
          "line-height: 1;" +
          "padding: 6px 8px;" +
          "cursor: pointer;" +
        "}" +
        "@media (max-width: 640px) {" +
          "#" + BANNER_ID + " .aniflick-cc-inner {" +
            "flex-direction: column;" +
            "align-items: stretch;" +
            "gap: 10px;" +
          "}" +
          "#" + BANNER_ID + " .aniflick-cc-text {" +
            "text-align: left;" +
          "}" +
          "#" + BANNER_ID + " .aniflick-cc-actions {" +
            "width: 100%;" +
          "}" +
          "#" + BANNER_ID + " .aniflick-cc-accept {" +
            "flex: 1;" +
          "}" +
        "}";
      var target = document.head || document.documentElement;
      if (target) target.appendChild(style);
    } catch (e) {}
  }

  function applyBaseStyles(els) {
    /* Also mirror styles via CSSOM so the banner still renders properly
       under strict Content-Security-Policy (style-src 'self'). */
    var b = els.banner.style;
    b.position = "fixed";
    b.bottom = "0";
    b.left = "0";
    b.right = "0";
    b.zIndex = "9500";
    b.background = "#171a23";
    b.borderTop = "1px solid #262a35";
    b.color = "#e8e8e8";
    b.fontFamily = "Outfit, sans-serif";
    b.fontSize = "13px";
    b.lineHeight = "1.45";
    b.padding = "10px 14px";
    b.boxSizing = "border-box";

    var inner = els.inner.style;
    inner.display = "flex";
    inner.maxWidth = "1100px";
    inner.margin = "0 auto";

    els.text.style.margin = "0";

    var link = els.link.style;
    link.color = "#cae962";
    link.textDecoration = "underline";
    link.textUnderlineOffset = "2px";
    link.whiteSpace = "nowrap";

    var actions = els.actions.style;
    actions.display = "flex";
    actions.alignItems = "center";
    actions.gap = "8px";
    actions.flexShrink = "0";

    var accept = els.accept.style;
    accept.background = "#cae962";
    accept.color = "#0c0d12";
    accept.fontWeight = "700";
    accept.fontFamily = "inherit";
    accept.fontSize = "13px";
    accept.lineHeight = "1.3";
    accept.border = "none";
    accept.borderRadius = "6px";
    accept.padding = "6px 16px";
    accept.cursor = "pointer";
    accept.whiteSpace = "nowrap";

    var dismiss = els.dismiss.style;
    dismiss.background = "transparent";
    dismiss.color = "#9aa0ae";
    dismiss.border = "none";
    dismiss.borderRadius = "6px";
    dismiss.fontFamily = "inherit";
    dismiss.fontSize = "15px";
    dismiss.lineHeight = "1";
    dismiss.padding = "6px 8px";
    dismiss.cursor = "pointer";
  }

  function applyResponsiveLayout(els) {
    var isMobile = false;
    try {
      isMobile = window.matchMedia
        ? window.matchMedia("(max-width: 640px)").matches
        : window.innerWidth <= 640;
    } catch (e) {
      isMobile = false;
    }

    els.link.style.display = isMobile ? "inline-flex" : "";
    els.link.style.alignItems = "center";
    els.link.style.minHeight = isMobile ? "44px" : "";
    els.link.style.paddingInline = isMobile ? "6px" : "";
    if (isMobile) {
      els.inner.style.flexDirection = "column";
      els.inner.style.alignItems = "stretch";
      els.inner.style.justifyContent = "flex-start";
      els.inner.style.gap = "10px";
      els.text.style.textAlign = "left";
      els.actions.style.width = "100%";
      els.accept.style.flex = "1";
    } else {
      els.inner.style.flexDirection = "row";
      els.inner.style.alignItems = "center";
      els.inner.style.justifyContent = "center";
      els.inner.style.gap = "12px";
      els.text.style.textAlign = "";
      els.actions.style.width = "";
      els.accept.style.flex = "";
    }
  }

  function init() {
    try {
      if (!document.body) return;
      if (document.getElementById(BANNER_ID)) return;
      if (readConsent()) return;

      injectStyle();

      var banner = document.createElement("div");
      banner.id = BANNER_ID;
      banner.setAttribute("role", "region");
      banner.setAttribute("aria-label", "Cookie consent");

      var inner = document.createElement("div");
      inner.className = "aniflick-cc-inner";

      var text = document.createElement("p");
      text.className = "aniflick-cc-text";
      text.appendChild(
        document.createTextNode(
          "AniFlick uses cookies to keep you signed in and remember your preferences. "
        )
      );

      var link = document.createElement("a");
      link.className = "aniflick-cc-link";
      link.href = "/privacy";
      link.textContent = "Privacy Policy";
      text.appendChild(link);

      var actions = document.createElement("div");
      actions.className = "aniflick-cc-actions";

      var accept = document.createElement("button");
      accept.type = "button";
      accept.className = "aniflick-cc-accept";
      accept.textContent = "Accept";

      var dismiss = document.createElement("button");
      dismiss.type = "button";
      dismiss.className = "aniflick-cc-dismiss";
      dismiss.setAttribute("aria-label", "Dismiss");
      dismiss.textContent = "\u2715";

      actions.appendChild(accept);
      actions.appendChild(dismiss);
      inner.appendChild(text);
      inner.appendChild(actions);
      banner.appendChild(inner);

      var els = {
        banner: banner,
        inner: inner,
        text: text,
        link: link,
        actions: actions,
        accept: accept,
        dismiss: dismiss,
      };
      applyBaseStyles(els);
      applyResponsiveLayout(els);

      var prevInlinePaddingBottom = document.body.style.paddingBottom || "";
      var basePaddingBottom = 0;
      try {
        basePaddingBottom = parseFloat(window.getComputedStyle(document.body).paddingBottom) || 0;
      } catch (e) {
        basePaddingBottom = 0;
      }

      document.body.appendChild(banner);

      function syncPadding() {
        try {
          if (!banner.parentNode) return;
          applyResponsiveLayout(els);
          var height = banner.offsetHeight || 0;
          document.body.style.paddingBottom = (basePaddingBottom + height) + "px";
        } catch (e) {}
      }

      syncPadding();
      window.addEventListener("resize", syncPadding);

      function closeWith(value) {
        try {
          writeConsent(value);
          window.removeEventListener("resize", syncPadding);
          if (banner.parentNode) banner.parentNode.removeChild(banner);
          document.body.style.paddingBottom = prevInlinePaddingBottom;
        } catch (e) {}
      }

      accept.addEventListener("click", function () {
        closeWith("accepted");
      });
      dismiss.addEventListener("click", function () {
        closeWith("dismissed");
      });
    } catch (e) {}
  }

  try {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", init);
    } else {
      init();
    }
  } catch (e) {}
})();
