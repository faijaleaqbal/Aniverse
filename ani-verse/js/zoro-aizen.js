(function () {
  "use strict";

  document.addEventListener(
    "keydown",
    (e) => {
      const mod = e.ctrlKey || e.metaKey; // Ctrl on Windows/Linux, Cmd on Mac
      const key = e.key || "";
      const isDevToolsKey =
        key === "F12" ||
        e.keyCode === 123 || // F12 fallback
        (mod &&
          e.shiftKey &&
          (key === "I" || key === "i" || key === "J" || key === "j" || key === "C" || key === "c")) ||
        (mod && (key === "U" || key === "u")); // View source
      if (isDevToolsKey) {
        e.preventDefault();
        e.stopPropagation();
        return false;
      }
    },
    true
  );

  document.addEventListener("contextmenu", (e) => e.preventDefault(), true);

  // Docked-DevTools detector (desktop only). On touch devices the
  // browser's own UI (address bar, bottom toolbar) makes
  // outerHeight - innerHeight routinely exceed 160px with no DevTools
  // open — a false positive on mobile Brave — and a docked DevTools
  // panel does not exist on mobile, so the check is skipped there.
  const isTouchDevice =
    "ontouchstart" in window ||
    navigator.maxTouchPoints > 0 ||
    window.matchMedia("(pointer: coarse)").matches;
  if (!isTouchDevice) {
    let devtoolsHits = 0;
    const devtoolsCheck = setInterval(() => {
      const widthGap = window.outerWidth - window.innerWidth;
      const heightGap = window.outerHeight - window.innerHeight;
      if (widthGap > 160 || heightGap > 160) {
        devtoolsHits += 1;
        if (devtoolsHits >= 2) {
          clearInterval(devtoolsCheck);
          document.body.innerHTML =
            '<div style="display:flex;align-items:center;justify-content:center;min-height:100vh;background:#0b0b0f;color:#e5e5e5;font-family:sans-serif;text-align:center;padding:24px;"><div><h1 style="font-size:22px;margin:0 0 8px;">DevTools is disabled on AniFlick</h1><p style="margin:0;opacity:.7;">Please close DevTools and reload the page to continue watching.</p></div></div>';
        }
      } else {
        devtoolsHits = 0;
      }
    }, 1000);
  }

  let currentUser = null;
  let confirmedAge = false;
  let accountListPublic = false;
  let signingOut = false;
  function accountStorageKey(key) {
    return currentUser ? `${key}:account:${currentUser.id}` : key;
  }
  async function signOut() {
    const res = await api("/api/auth/logout", { method: "POST" });
    if (!res.ok) {
      showToast("Could not sign out. Please retry.", "!");
      return false;
    }
    signingOut = true;
    try {
      for (const key of ["av_zoko_progress", "av_guest_watchlist", "av_reminders", "av_cw_hint"]) {
        localStorage.removeItem(accountStorageKey(key));
        localStorage.removeItem(key);
      }
      localStorage.setItem("av_auth_changed", String(Date.now()));
    } catch {}
    window.location.replace("/home");
    return true;
  }
  window.addEventListener("storage", event => {
    if (event.key === "av_auth_changed") window.location.reload();
  });
  window.addEventListener("pageshow", event => {
    if (event.persisted) window.location.reload();
  });
  let authReadyPromise = null;

  /* Guest-comment Turnstile: the public comment form gets the same bot
     check as login/register. Signed-in users are already authenticated,
     so the widget only ever renders for guests. */
  let commentTurnstileEnabled = false;
  let commentTurnstileSiteKey = "";
  let commentTurnstileApiLoaded = false;
  let commentTurnstileLoading = false;
  let commentTurnstileWidget = null;

  function renderCommentTurnstile() {
    const slot = document.getElementById("zoro-comment-turnstile");
    if (!slot) return;
    if (currentUser || !commentTurnstileEnabled || !commentTurnstileApiLoaded) {
      slot.hidden = true;
      return;
    }
    if (!window.turnstile || typeof window.turnstile.render !== "function") return;
    slot.hidden = false;
    if (commentTurnstileWidget == null) {
      try {
        commentTurnstileWidget = window.turnstile.render(slot, {
          sitekey: commentTurnstileSiteKey,
          theme: "dark",
        });
      } catch (e) {}
    } else if (typeof window.turnstile.reset === "function") {
      try {
        window.turnstile.reset(commentTurnstileWidget);
      } catch (e) {}
    }
  }

  function resetCommentTurnstile() {
    if (window.turnstile && typeof window.turnstile.reset === "function" && commentTurnstileWidget != null) {
      try {
        window.turnstile.reset(commentTurnstileWidget);
      } catch (e) {}
    }
  }

  async function loadCommentTurnstile() {
    if (commentTurnstileLoading || commentTurnstileApiLoaded) return;
    const slot = document.getElementById("zoro-comment-turnstile");
    if (!slot) return;
    commentTurnstileLoading = true;
    try {
      const res = await fetch("/api/auth/turnstile-key", { credentials: "same-origin" });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (!data || !data.enabled || !data.siteKey) return;
      commentTurnstileEnabled = true;
      commentTurnstileSiteKey = data.siteKey;
      const script = document.createElement("script");
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.async = true;
      script.defer = true;
      script.onload = () => {
        commentTurnstileApiLoaded = true;
        renderCommentTurnstile();
      };
      document.head.appendChild(script);
    } catch (e) {
      /* Guests fall back to the server's 403 message at submit time. */
    }
  }

  function visibleUserEmail(email) {
    const raw = String(email || "").trim();
    if (!raw || raw.endsWith("@aniflick.invalid")) return "";
    return raw;
  }

  function escapeHtml(str) {
    if (str == null) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  const LS_TITLE_LANG_KEY = "aniflick-title-lang";
  const CANONICAL_ORIGIN = "https://aniflick.duckdns.org";
  const titleLangListeners = new Set();
  let titleLangSave = Promise.resolve();

  function getTitleLang() {
    if (currentUser) return document.documentElement?.getAttribute("data-title-lang") === "jp" ? "jp" : "en";
    try {
      const stored = localStorage.getItem(LS_TITLE_LANG_KEY);
      if (stored === "jp" || stored === "en") return stored;
    } catch {}
    const attr =
      document.documentElement && typeof document.documentElement.getAttribute === "function"
        ? document.documentElement.getAttribute("data-title-lang")
        : null;
    return attr === "jp" ? "jp" : "en";
  }

  function titleEnOf(t) {
    if (!t || typeof t !== "object") return "";
    return String(
      t.englishTitle || t.name || t.realTitle || t.titleName || t.romajiTitle || t.nativeTitle || ""
    ).trim();
  }

  function titleJpOf(t) {
    if (!t || typeof t !== "object") return "";
    return String(
      t.romajiTitle || t.nativeTitle || t.name || t.englishTitle || t.titleName || ""
    ).trim();
  }

  function displayTitleName(t, lang = getTitleLang()) {
    if (!t || typeof t !== "object") return "";
    return (lang === "jp" ? titleJpOf(t) : titleEnOf(t)) || "Unknown title";
  }

  function titleDataAttrs(t) {
    const en = titleEnOf(t) || "Unknown title";
    const jp = titleJpOf(t) || en;
    return `data-title-en="${escapeHtml(en)}" data-title-jp="${escapeHtml(jp)}"`;
  }

  function setTitleDataAttributes(el, t) {
    if (!el || !t || typeof t !== "object") return;
    const en = titleEnOf(t) || "Unknown title";
    const jp = titleJpOf(t) || en;
    el.setAttribute("data-title-en", en);
    el.setAttribute("data-title-jp", jp);
  }

  function syncTitleLangButtons(lang) {
    const toggle = document.getElementById("title-lang-toggle");
    if (!toggle || typeof toggle.querySelectorAll !== "function") return;
    toggle.querySelectorAll(".title-lang-btn").forEach((btn) => {
      const active = btn.dataset && btn.dataset.lang === lang;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  function applyTitleLang(lang) {
    const next = lang === "jp" ? "jp" : "en";
    if (!currentUser) {
      try { localStorage.setItem(LS_TITLE_LANG_KEY, next); } catch {}
    }
    if (document.documentElement && typeof document.documentElement.setAttribute === "function") {
      document.documentElement.setAttribute("data-title-lang", next);
    }
    syncTitleLangButtons(next);
    /* Alt text follows the same toggle: a JP-mode card whose name is Japanese
       must not keep an English alt attribute (screen readers and the browser's
       broken-image label both read it). */
    document.querySelectorAll("[data-alt-en][data-alt-jp]").forEach((el) => {
      const value = next === "jp" ? el.getAttribute("data-alt-jp") : el.getAttribute("data-alt-en");
      if (value) el.setAttribute("alt", value);
    });
    document.querySelectorAll("[data-title-en][data-title-jp]").forEach((el) => {
      const value = next === "jp" ? el.getAttribute("data-title-jp") : el.getAttribute("data-title-en");
      if (!value) return;
      if (el.hasAttribute("data-search-query")) {
        el.innerHTML = highlightSearchMatch(value, el.getAttribute("data-search-query") || "");
      } else {
        el.textContent = value;
      }
      if (el.hasAttribute("title")) el.setAttribute("title", value);
    });
    titleLangListeners.forEach((fn) => {
      try { fn(next); } catch {}
    });
    return next;
  }

  function initTitleLangToggle() {
    const current = getTitleLang();
    if (document.documentElement && typeof document.documentElement.setAttribute === "function") {
      document.documentElement.setAttribute("data-title-lang", current);
    }
    const toggle = document.getElementById("title-lang-toggle");
    if (!toggle) return;
    syncTitleLangButtons(current);
    if (toggle.dataset && toggle.dataset.bound === "true") return;
    if (toggle.dataset) toggle.dataset.bound = "true";
    toggle.querySelectorAll(".title-lang-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = btn.dataset && btn.dataset.lang === "jp" ? "jp" : "en";
        if (target === getTitleLang()) return;
        applyTitleLang(target);
        if (currentUser) {
          titleLangSave = titleLangSave.then(() => api("/api/settings", {
            method: "POST", body: { title_lang: target },
          }));
        }
      });
    });
  }

  async function goToRandomAnime() {
    const res = await api("/api/titles?limit=50");
    if (res.ok && res.data && Array.isArray(res.data.titles) && res.data.titles.length > 0) {
      const rand = res.data.titles[Math.floor(Math.random() * res.data.titles.length)];
      window.location.href = `/${watchHref(rand.slug, 1)}`;
    }
  }

  const SHARE_ICONS = {
    share:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>',
    telegram:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M9.78 18.65l.28-4.23 7.68-6.92c.34-.31-.07-.46-.52-.19L7.74 13.3 3.64 12c-.88-.25-.89-.86.2-1.3l15.97-6.16c.73-.33 1.43.18 1.15 1.3l-2.72 12.81c-.19.91-.74 1.13-1.5.71L12.6 16.3l-1.99 1.93c-.23.23-.42.42-.83.42z"/></svg>',
    x:
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>',
    facebook:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M22 12c0-5.523-4.477-10-10-10S2 6.477 2 12c0 4.991 3.657 9.128 8.438 9.878v-6.987h-2.54V12h2.54V9.797c0-2.506 1.492-3.89 3.777-3.89 1.094 0 2.238.195 2.238.195v2.46h-1.26c-1.243 0-1.63.771-1.63 1.562V12h2.773l-.443 2.89h-2.33v6.988C18.343 21.128 22 16.991 22 12z"/></svg>',
    reddit:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm5.8 11.33c.02.16.03.33.03.5 0 2.55-2.97 4.62-6.63 4.62s-6.63-2.07-6.63-4.62c0-.17.01-.34.04-.5a1.52 1.52 0 0 1-.61-1.22 1.53 1.53 0 0 1 2.61-1.08 7.5 7.5 0 0 1 4.13-1.31l.78-3.66a.33.33 0 0 1 .39-.25l2.58.55a1.08 1.08 0 0 1 2.02.45 1.08 1.08 0 0 1-1.08 1.08 1.08 1.08 0 0 1-1.05-.83l-2.31-.49-.7 3.29a7.44 7.44 0 0 1 4.07 1.31 1.53 1.53 0 0 1 2.61 1.08c0 .5-.24.94-.61 1.22zM9.25 13.5a1.05 1.05 0 1 0 0-2.1 1.05 1.05 0 0 0 0 2.1zm5.5 0a1.05 1.05 0 1 0 0-2.1 1.05 1.05 0 0 0 0 2.1zm-5.22 2.24a.36.36 0 0 0 0 .51c.7.7 1.75.95 2.47.95s1.77-.25 2.47-.95a.36.36 0 1 0-.51-.51c-.55.55-1.36.74-1.96.74s-1.41-.19-1.96-.74a.36.36 0 0 0-.51 0z"/></svg>',
  };

  async function copyTextToClipboard(text) {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {}
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = typeof document.execCommand === "function" ? document.execCommand("copy") : false;
      if (typeof ta.remove === "function") ta.remove();
      else if (ta.parentNode) ta.parentNode.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }

  function renderShareBar(container, { heading, subtext, url, text, title }) {
    if (!container) return;
    const shareUrl = String(url || CANONICAL_ORIGIN);
    const shareText = String(text || "AniFlick");
    const shareTitle = String(title || shareText);
    const encUrl = encodeURIComponent(shareUrl);
    const encText = encodeURIComponent(shareText);

    const links = [
      {
        cls: "share-btn-telegram",
        label: "Telegram",
        icon: SHARE_ICONS.telegram,
        href: `https://t.me/share/url?url=${encUrl}&text=${encText}`,
      },
      {
        cls: "share-btn-x",
        label: "X",
        icon: SHARE_ICONS.x,
        href: `https://twitter.com/intent/tweet?url=${encUrl}&text=${encText}`,
      },
      {
        cls: "share-btn-facebook",
        label: "Facebook",
        icon: SHARE_ICONS.facebook,
        href: `https://www.facebook.com/sharer/sharer.php?u=${encUrl}`,
      },
      {
        cls: "share-btn-reddit",
        label: "Reddit",
        icon: SHARE_ICONS.reddit,
        href: `https://www.reddit.com/submit?url=${encUrl}&title=${encText}`,
      },
    ];

    container.innerHTML = `
      <div class="share-bar-card">
        <div class="share-bar-info">
          <div class="share-bar-heading">${SHARE_ICONS.share}<span>${escapeHtml(heading)}</span></div>
          <div class="share-bar-sub">${escapeHtml(subtext)}</div>
        </div>
        <div class="share-bar-actions">
          ${links
            .map(
              (item) =>
                `<a class="share-btn ${item.cls}" href="${escapeHtml(item.href)}" target="_blank" rel="noopener noreferrer" aria-label="Share on ${escapeHtml(item.label)}">${item.icon}<span>${escapeHtml(item.label)}</span></a>`
            )
            .join("")}
          <button class="share-btn share-btn-native" type="button" aria-label="Share link">${SHARE_ICONS.share}<span>Share</span></button>
        </div>
      </div>
    `;
    container.hidden = false;

    const nativeBtn = container.querySelector(".share-btn-native");
    if (nativeBtn) {
      nativeBtn.addEventListener("click", async () => {
        if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
          try {
            await navigator.share({ title: shareTitle, text: shareText, url: shareUrl });
            return;
          } catch (err) {
            if (err && err.name === "AbortError") return;
          }
        }
        const copied = await copyTextToClipboard(shareUrl);
        showToast(copied ? "Link copied to clipboard" : shareUrl, copied ? "✓" : "!");
      });
    }
  }

  function initHomeShareBar() {
    const el = document.getElementById("home-share-bar");
    if (!el) return;
    renderShareBar(el, {
      heading: "Share AniFlick",
      subtext: "Share AniFlick with your friends",
      url: CANONICAL_ORIGIN,
      text: "Watch anime online free on AniFlick",
      title: "AniFlick",
    });
  }

  const WATCHLIST_STATUS_LABELS = {
    watching: "Watching",
    on_hold: "On-Hold",
    plan_to_watch: "Plan to Watch",
    dropped: "Dropped",
    completed: "Completed",
  };
  const WATCHLIST_CHECK_ICON =
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';

  function watchlistStatusLabel(status) {
    return WATCHLIST_STATUS_LABELS[status] || "Watching";
  }

  /* __COMMENT_TEXT_LOGIC_START__ */

  function normalizeAvatarTone(tone) {
    const n = Number(tone);
    return Number.isInteger(n) && n >= 1 && n <= 12 ? n : 1;
  }

  function avatarToneClass(tone) {
    return `avatar-tone-${normalizeAvatarTone(tone)}`;
  }

  const ANIME_AVATAR_SPECS = [
    { bg: "#1E293B", aura: "#CADF51", hair: "#1B2234", hi: "#475569", skin: "#FDE2C8", shadow: "#F3C39D", eye: "#A3E635", collar: "#0F172A", trim: "#CADF51", hairStyle: "spiky", eyeStyle: "sharp", mouth: "smirk", acc: "headphones", accA: "#CADF51", accB: "#334155" },
    { bg: "#0F2942", aura: "#38BDF8", hair: "#DCE8F7", hi: "#FFFFFF", skin: "#FCE5D8", shadow: "#EABFB0", eye: "#38BDF8", collar: "#1E3A5F", trim: "#7DD3FC", hairStyle: "bob", eyeStyle: "bright", mouth: "smile", acc: "star_pin", accA: "#FACC15", accB: "#FEF08A" },
    { bg: "#261844", aura: "#A78BFA", hair: "#7C3AED", hi: "#C4B5FD", skin: "#FCDFD3", shadow: "#E8B7A7", eye: "#C084FC", collar: "#1E1B4B", trim: "#F472B6", hairStyle: "twintail", eyeStyle: "wink", mouth: "cheer", acc: "cat_ears", accA: "#7C3AED", accB: "#F472B6" },
    { bg: "#0D332B", aura: "#34D399", hair: "#16302B", hi: "#2D6A5B", skin: "#E8B996", shadow: "#CE966E", eye: "#34D399", collar: "#114232", trim: "#6EE7B7", hairStyle: "wavy", eyeStyle: "gentle", mouth: "smile", acc: "glasses", accA: "#E2E8F0", accB: "#A7F3D0" },
    { bg: "#3B230A", aura: "#FBBF24", hair: "#EA580C", hi: "#FB923C", skin: "#DDA87A", shadow: "#BE8454", eye: "#F59E0B", collar: "#1F2937", trim: "#FBBF24", hairStyle: "tousled", eyeStyle: "sharp", mouth: "cheer", acc: "cap", accA: "#1F2937", accB: "#FBBF24" },
    { bg: "#3B1810", aura: "#F97316", hair: "#5C2D1E", hi: "#9A523B", skin: "#FBD7C4", shadow: "#E5AF96", eye: "#FB7185", collar: "#2A1817", trim: "#FB7185", hairStyle: "hime", eyeStyle: "bright", mouth: "smile", acc: "bow", accA: "#F43F5E", accB: "#FDA4AF" },
    { bg: "#3D162E", aura: "#F472B6", hair: "#F472B6", hi: "#FBCFE8", skin: "#FFE4DC", shadow: "#F0BCC0", eye: "#EC4899", collar: "#2E1025", trim: "#F9A8D4", hairStyle: "braid_bob", eyeStyle: "bright", mouth: "cheer", acc: "bunny_ribbon", accA: "#FDF2F8", accB: "#EC4899" },
    { bg: "#131D3B", aura: "#60A5FA", hair: "#1E3A8A", hi: "#3B82F6", skin: "#F9DEC9", shadow: "#E0B99C", eye: "#FACC15", collar: "#111827", trim: "#EF4444", hairStyle: "windswept", eyeStyle: "cool", mouth: "calm", acc: "kitsune_mask", accA: "#F8FAFC", accB: "#EF4444" },
    { bg: "#331118", aura: "#EF4444", hair: "#E2E8F0", hi: "#FFFFFF", skin: "#C68B63", shadow: "#A46B46", eye: "#EF4444", collar: "#18181B", trim: "#DC2626", hairStyle: "messy", eyeStyle: "sharp", mouth: "smirk", acc: "headband", accA: "#991B1B", accB: "#FCA5A5" },
    { bg: "#0D2B33", aura: "#2DD4BF", hair: "#0F766E", hi: "#2DD4BF", skin: "#8D5534", shadow: "#6E3E22", eye: "#2DD4BF", collar: "#0F172A", trim: "#FDE047", hairStyle: "flowing", eyeStyle: "gentle", mouth: "smile", acc: "crescent", accA: "#FDE047", accB: "#FEF9C3" },
    { bg: "#2B220A", aura: "#FACC15", hair: "#EAB308", hi: "#FEF08A", skin: "#FAD9C1", shadow: "#DFB293", eye: "#3B82F6", collar: "#1E293B", trim: "#38BDF8", hairStyle: "sidepart", eyeStyle: "bright", mouth: "smirk", acc: "goggles", accA: "#334155", accB: "#38BDF8" },
    { bg: "#321127", aura: "#E879F9", hair: "#9D174D", hi: "#F472B6", skin: "#A56947", shadow: "#854F31", eye: "#E879F9", collar: "#1F2937", trim: "#F472B6", hairStyle: "undercut", eyeStyle: "cool", mouth: "calm", acc: "beanie", accA: "#1F2937", accB: "#F472B6" }
  ];

  function buildStaticAnimeAvatarSvg(p) {
    const backHair = {
      spiky: `<path d="M20 52 L14 34 L25 32 L28 16 L44 20 L54 12 L64 21 L77 18 L76 34 L86 38 L78 54 Z" fill="${p.hair}"/>`,
      bob: `<path d="M22 46 C20 20 80 20 78 46 L81 74 C72 78 65 76 62 72 L38 72 C35 76 28 78 19 74 Z" fill="${p.hair}"/>`,
      twintail: `<path d="M24 44 C22 18 78 18 76 44 Z M18 36 C9 44 10 68 18 82 C25 74 26 56 26 42 Z M82 36 C91 44 90 68 82 82 C75 74 74 56 74 42 Z" fill="${p.hair}"/>`,
      wavy: `<path d="M22 48 C18 18 82 18 78 48 C83 62 78 78 72 86 L28 86 C22 78 17 62 22 48 Z" fill="${p.hair}"/>`,
      tousled: `<path d="M22 50 C20 22 80 22 78 50 L74 62 L26 62 Z" fill="${p.hair}"/>`,
      hime: `<path d="M22 44 C22 18 78 18 78 44 L80 90 L20 90 Z" fill="${p.hair}"/>`,
      braid_bob: `<path d="M22 48 C22 20 78 20 78 48 L76 68 L24 68 Z M21 56 C16 66 17 78 22 84 C26 78 27 66 26 56 Z M79 56 C84 66 83 78 78 84 C74 78 73 66 74 56 Z" fill="${p.hair}"/>`,
      windswept: `<path d="M16 48 L24 22 L46 16 L72 20 L86 36 L76 54 L24 56 Z" fill="${p.hair}"/>`,
      messy: `<path d="M18 48 L16 32 L28 24 L36 14 L52 18 L66 14 L75 26 L84 36 L78 52 Z" fill="${p.hair}"/>`,
      flowing: `<path d="M20 46 C18 16 82 16 80 46 C86 64 82 84 74 92 L26 92 C18 84 14 64 20 46 Z" fill="${p.hair}"/>`,
      sidepart: `<path d="M23 48 C22 20 78 20 78 48 L75 64 L25 64 Z" fill="${p.hair}"/>`,
      undercut: `<path d="M25 46 C24 20 76 20 75 46 L72 58 L28 58 Z" fill="${p.hair}"/>`
    }[p.hairStyle];

    const bangs = {
      spiky: `<path d="M25 42 C25 22 75 22 75 42 L68 35 L60 47 L52 34 L43 49 L35 35 Z" fill="${p.hair}"/><path d="M36 27 Q50 23 64 27" stroke="${p.hi}" stroke-width="2" fill="none" stroke-linecap="round" opacity="0.65"/>`,
      bob: `<path d="M25 43 C25 22 75 22 75 43 C69 40 64 41 60 44 L54 35 L47 45 L40 36 L33 44 Z" fill="${p.hair}"/><path d="M34 29 Q50 26 66 29" stroke="${p.hi}" stroke-width="2.2" fill="none" stroke-linecap="round" opacity="0.75"/>`,
      twintail: `<path d="M26 42 C26 21 74 21 74 42 L65 36 L58 46 L50 35 L42 46 L35 36 Z" fill="${p.hair}"/><path d="M36 28 Q50 25 64 28" stroke="${p.hi}" stroke-width="2" fill="none" stroke-linecap="round" opacity="0.7"/>`,
      wavy: `<path d="M25 44 C26 20 74 20 75 44 C68 37 59 35 51 44 C43 34 33 36 25 44 Z" fill="${p.hair}"/><path d="M35 28 Q50 24 65 28" stroke="${p.hi}" stroke-width="2" fill="none" stroke-linecap="round" opacity="0.55"/>`,
      tousled: `<path d="M25 43 C26 22 74 22 75 43 L67 36 L61 46 L50 34 L40 46 L33 37 Z" fill="${p.hair}"/>`,
      hime: `<path d="M24 62 L24 38 C26 21 74 21 76 38 L76 62 L70 58 L70 39 L30 39 L30 58 Z" fill="${p.hair}"/><path d="M36 28 Q50 25 64 28" stroke="${p.hi}" stroke-width="2" fill="none" stroke-linecap="round" opacity="0.5"/>`,
      braid_bob: `<path d="M26 42 C27 21 73 21 74 42 L64 38 L55 45 L49 36 L41 45 L34 38 Z" fill="${p.hair}"/><path d="M35 28 Q50 25 65 28" stroke="${p.hi}" stroke-width="2.2" fill="none" stroke-linecap="round" opacity="0.75"/>`,
      windswept: `<path d="M24 42 C26 20 76 20 76 42 C66 33 56 34 45 46 L40 34 L28 44 Z" fill="${p.hair}"/><path d="M38 26 Q54 24 68 30" stroke="${p.hi}" stroke-width="2" fill="none" stroke-linecap="round" opacity="0.6"/>`,
      messy: `<path d="M24 44 L31 24 L42 36 L52 21 L60 39 L69 25 L76 44 L66 37 L58 47 L49 36 L39 48 L32 37 Z" fill="${p.hair}"/>`,
      flowing: `<path d="M25 43 C27 20 73 20 75 43 C66 35 58 34 50 42 C42 34 34 35 25 43 Z" fill="${p.hair}"/><path d="M35 27 Q50 24 65 27" stroke="${p.hi}" stroke-width="2" fill="none" stroke-linecap="round" opacity="0.6"/>`,
      sidepart: `<path d="M25 44 C26 21 74 21 75 44 C64 33 48 30 33 43 L28 36 Z" fill="${p.hair}"/><path d="M38 27 Q54 24 67 29" stroke="${p.hi}" stroke-width="2" fill="none" stroke-linecap="round" opacity="0.7"/>`,
      undercut: `<path d="M26 40 C28 21 72 21 74 40 L63 34 L53 43 L44 33 L33 42 Z" fill="${p.hair}"/><path d="M37 27 Q52 24 64 28" stroke="${p.hi}" stroke-width="2" fill="none" stroke-linecap="round" opacity="0.6"/>`
    }[p.hairStyle];

    const leftEye = `<ellipse cx="40" cy="49" rx="5" ry="5.8" fill="#FFFFFF"/><ellipse cx="40.5" cy="49.5" rx="4" ry="4.8" fill="${p.eye}"/><circle cx="40.5" cy="49.5" r="2.2" fill="#0F172A"/><circle cx="38.8" cy="47.4" r="1.6" fill="#FFFFFF"/><circle cx="42" cy="51.6" r="0.8" fill="#FFFFFF"/><path d="M34 45 Q40 41.5 46 45" stroke="#141824" stroke-width="2.4" fill="none" stroke-linecap="round"/>`;
    const rightEyeOpen = `<ellipse cx="60" cy="49" rx="5" ry="5.8" fill="#FFFFFF"/><ellipse cx="59.5" cy="49.5" rx="4" ry="4.8" fill="${p.eye}"/><circle cx="59.5" cy="49.5" r="2.2" fill="#0F172A"/><circle cx="57.8" cy="47.4" r="1.6" fill="#FFFFFF"/><circle cx="61" cy="51.6" r="0.8" fill="#FFFFFF"/><path d="M54 45 Q60 41.5 66 45" stroke="#141824" stroke-width="2.4" fill="none" stroke-linecap="round"/>`;
    const rightEyeWink = `<path d="M54.5 49.5 Q60 44.5 65.5 49.5" stroke="#141824" stroke-width="2.6" fill="none" stroke-linecap="round"/>`;
    const coolOverlay = p.eyeStyle === "cool"
      ? `<path d="M34 44 L46 46 L46 48 L34 47 Z M54 46 L66 44 L66 47 L54 48 Z" fill="${p.shadow}" opacity="0.55"/>`
      : "";
    const brows = p.eyeStyle === "sharp"
      ? `<path d="M34 41 L46 43 M54 43 L66 41" stroke="#141824" stroke-width="1.9" stroke-linecap="round"/>`
      : `<path d="M34 41.5 Q40 39.5 45.5 41.5 M54.5 41.5 Q60 39.5 66 41.5" stroke="#141824" stroke-width="1.6" fill="none" stroke-linecap="round"/>`;
    const eyes = `${leftEye}${p.eyeStyle === "wink" ? rightEyeWink : rightEyeOpen}${coolOverlay}${brows}`;

    const mouth = {
      smile: `<path d="M44.5 63 Q50 67 55.5 63" stroke="#9A3412" stroke-width="2" fill="none" stroke-linecap="round"/>`,
      cheer: `<path d="M44 62 Q50 69 56 62 Z" fill="#991B1B"/><path d="M46.5 65.5 Q50 67.5 53.5 65.5" fill="#FB7185"/>`,
      smirk: `<path d="M45 64 Q51 65 56 61.5" stroke="#9A3412" stroke-width="2" fill="none" stroke-linecap="round"/>`,
      calm: `<path d="M46 64 L54 63.5" stroke="#9A3412" stroke-width="1.9" fill="none" stroke-linecap="round"/>`
    }[p.mouth];

    const accessory = {
      headphones: `<path d="M23 48 C23 21 77 21 77 48" stroke="${p.accB}" stroke-width="4.5" fill="none"/><rect x="17" y="42" width="8" height="17" rx="4" fill="${p.accB}" stroke="${p.accA}" stroke-width="1.8"/><rect x="75" y="42" width="8" height="17" rx="4" fill="${p.accB}" stroke="${p.accA}" stroke-width="1.8"/>`,
      star_pin: `<polygon points="68,26 70,31 75,31 71,34 72.5,39 68,36 63.5,39 65,34 61,31 66,31" fill="${p.accA}" stroke="#1E293B" stroke-width="1"/>`,
      cat_ears: `<path d="M25 32 L21 12 L38 22 Z" fill="${p.accA}"/><path d="M26 28 L24 17 L34 23 Z" fill="${p.accB}"/><path d="M75 32 L79 12 L62 22 Z" fill="${p.accA}"/><path d="M74 28 L76 17 L66 23 Z" fill="${p.accB}"/>`,
      glasses: `<circle cx="40" cy="49" r="7.5" fill="${p.accB}" fill-opacity="0.18" stroke="${p.accA}" stroke-width="2"/><circle cx="60" cy="49" r="7.5" fill="${p.accB}" fill-opacity="0.18" stroke="${p.accA}" stroke-width="2"/><line x1="47.5" y1="49" x2="52.5" y2="49" stroke="${p.accA}" stroke-width="2"/>`,
      cap: `<path d="M23 34 C25 14 75 14 77 34 Z" fill="${p.accA}"/><path d="M22 33 Q52 28 84 35 Q68 38 42 36 Z" fill="${p.accB}"/><rect x="61" y="55" width="7" height="3.2" rx="1.2" fill="#FEF3C7" transform="rotate(-14 64 56)"/>`,
      bow: `<path d="M68 25 L58 20 L60 31 Z M68 25 L79 21 L76 32 Z" fill="${p.accA}"/><circle cx="68" cy="26" r="3" fill="${p.accB}"/>`,
      bunny_ribbon: `<path d="M35 24 C30 10 40 10 42 23 Z M65 24 C70 10 60 10 58 23 Z" fill="${p.accA}" stroke="${p.accB}" stroke-width="1.5"/>`,
      kitsune_mask: `<path d="M62 15 L68 5 L74 16 L84 12 L81 24 C80 31 74 35 67 34 C61 32 59 23 62 15 Z" fill="${p.accA}" stroke="#1E293B" stroke-width="1.2"/><path d="M65 22 L70 24 M74 25 L79 23" stroke="${p.accB}" stroke-width="2" stroke-linecap="round"/><path d="M66 13 L68 9 L71 14" fill="${p.accB}"/>`,
      headband: `<path d="M24 34 Q50 28 76 34 L75 40 Q50 34 25 40 Z" fill="${p.accA}"/><rect x="42" y="31" width="16" height="6" rx="2" fill="#E2E8F0" stroke="${p.accB}" stroke-width="1.2"/>`,
      crescent: `<path d="M70 18 A7 7 0 1 0 77 28 A5.5 5.5 0 1 1 70 18 Z" fill="${p.accA}" stroke="#0F172A" stroke-width="0.9"/>`,
      goggles: `<path d="M24 29 L76 29" stroke="${p.accA}" stroke-width="3"/><rect x="30" y="22" width="16" height="11" rx="4" fill="${p.accB}" stroke="${p.accA}" stroke-width="2.2"/><rect x="54" y="22" width="16" height="11" rx="4" fill="${p.accB}" stroke="${p.accA}" stroke-width="2.2"/>`,
      beanie: `<path d="M23 34 C25 11 75 11 77 34 Z" fill="${p.accA}"/><path d="M22 31 Q50 26 78 31 L77 37 Q50 32 23 37 Z" fill="${p.accB}"/><circle cx="72" cy="54" r="2.2" fill="${p.accB}"/>`
    }[p.acc];

    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100%" height="100%" aria-hidden="true" focusable="false"><circle cx="50" cy="50" r="50" fill="${p.bg}"/><circle cx="50" cy="46" r="36" fill="${p.aura}" opacity="0.28"/><circle cx="19" cy="24" r="2" fill="${p.aura}" opacity="0.6"/><circle cx="82" cy="28" r="1.6" fill="${p.aura}" opacity="0.55"/>${backHair}<path d="M22 100 C24 80 35 74 50 74 C65 74 76 80 78 100 Z" fill="${p.collar}"/><path d="M39 74 L50 88 L61 74 Z" fill="#F8FAFC"/><path d="M39 74 L50 88 L61 74" stroke="${p.trim}" stroke-width="2.5" fill="none" stroke-linejoin="round"/><rect x="43" y="65" width="14" height="14" rx="5" fill="${p.shadow}"/><circle cx="27" cy="51" r="4.5" fill="${p.skin}"/><circle cx="73" cy="51" r="4.5" fill="${p.skin}"/><path d="M28 42 C28 24 72 24 72 42 C72 58 62 71 50 73 C38 71 28 58 28 42 Z" fill="${p.skin}"/><ellipse cx="35" cy="56" rx="4" ry="2.2" fill="#FB7185" opacity="0.32"/><ellipse cx="65" cy="56" rx="4" ry="2.2" fill="#FB7185" opacity="0.32"/>${eyes}<path d="M49.2 55.5 L50.8 57.5" stroke="${p.shadow}" stroke-width="1.6" stroke-linecap="round"/>${mouth}${bangs}${accessory}</svg>`;
  }

  const ANIME_AVATAR_SVGS = ANIME_AVATAR_SPECS.map(buildStaticAnimeAvatarSvg);

  function animeAvatarSvg(tone) {
    return ANIME_AVATAR_SVGS[normalizeAvatarTone(tone) - 1];
  }

  function decodeHtml(value) {
    if (value == null) return "";
    return String(value)
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&");
  }

  function buildCommentNode(c) {
    const wrap = document.createElement("div");
    wrap.className = "single-comment";

    const name = decodeHtml(c && c.user_name) || "";
    const body = decodeHtml(c && c.content) || "";

    const tone = normalizeAvatarTone(c && c.avatar_tone);
    const avatar = document.createElement("div");
    avatar.className = `user-comment-avatar ${avatarToneClass(tone)}`;
    if (typeof avatar.setAttribute === "function") {
      avatar.setAttribute("aria-hidden", "true");
    }
    avatar.innerHTML = animeAvatarSvg(tone);

    const main = document.createElement("div");
    main.style.flex = "1";

    const head = document.createElement("div");
    const nameEl = document.createElement("span");
    nameEl.className = "comment-user-name";
    nameEl.textContent = name || "User";
    head.appendChild(nameEl);

    if (c && c.is_guest) {
      const badge = document.createElement("span");
      badge.className = "badge-mini-guest";
      badge.textContent = "Guest";
      head.appendChild(badge);
    }

    const dateEl = document.createElement("span");
    dateEl.className = "comment-date";
    dateEl.textContent = new Date(c.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    head.appendChild(dateEl);

    const textEl = document.createElement("div");
    textEl.className = "comment-body-text";
    textEl.textContent = body;

    main.appendChild(head);
    main.appendChild(textEl);
    wrap.appendChild(avatar);
    wrap.appendChild(main);
    return wrap;
  }
  /* __COMMENT_TEXT_LOGIC_END__ */

  /* __AUTONEXT_LOGIC_START__ */
  
  function autoNextAction({ server, currentEp, totalEps, autonext, continuation }) {
    if (server === "backup") return { action: "none" };
    if (server === "animegg") return { action: "none" };
    if (server === "vidstream3") return { action: "none" };
    if (!autonext) return { action: "none" };
    const total = Number(totalEps) || 0;
    const current = Number(currentEp) || 0;
    if (total <= 0) return { action: "none" };
    if (current >= total) {
      
      if (continuation && continuation.live) {
        return { action: "continue", live: continuation.live, name: continuation.name || "" };
      }
      return { action: "completed" };
    }
    return { action: "next", nextEp: current + 1 };
  }
  /* __AUTONEXT_LOGIC_END__ */

  /* __POSTER_LOGIC_START__ */
  const COVER_FALLBACK = "/img/banner.jpg";
  
  const LIVE_POSTER_FALLBACK = "/img/banner.jpg";

  function localAssetFor(t, dir) {
    const slug = t && t.slug;
    return slug ? `/img/${dir}/${slug}.jpg` : "";
  }

  /* Catalog rows store RELATIVE cover paths ("img/covers/x.jpg"). On a nested
     route (a detail page, the watch page) that resolves against the wrong
     directory and the poster renders blank — the blank Naruto poster in the
     search dropdown. Anchor every relative asset at the site root. */
  function absAssetPath(src) {
    const s = String(src == null ? "" : src).trim();
    if (!s) return "";
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i.test(s)) return s;
    return "/" + s.replace(/^\.?\//, "");
  }

  function coverOf(t) {
    if (!t) return COVER_FALLBACK;
    const known = t.cover || t.coverLocal;
    return absAssetPath(known) || localAssetFor(t, "covers") || COVER_FALLBACK;
  }

  function livePosterAttrs(eager = false) {
    return `${eager ? 'fetchpriority="high" ' : ""}referrerpolicy="no-referrer" data-fallback-src="${LIVE_POSTER_FALLBACK}"`;
  }

  function preloadPosters(list, limit = 6) {
    if (typeof Image === "undefined" || !Array.isArray(list)) return;
    list.slice(0, limit).forEach((t) => {
      const src = coverOf(t);
      if (!src || src === COVER_FALLBACK) return;
      const img = new Image();
      img.referrerPolicy = "no-referrer";
      img.src = src;
    });
  }

  function bannerOf(t) {
    if (!t) return COVER_FALLBACK;
    const known = t.banner || t.bannerLocal || t.cover || t.coverLocal;
    return absAssetPath(known) || localAssetFor(t, "banners") || COVER_FALLBACK;
  }
  /* __POSTER_LOGIC_END__ */
  if (typeof document !== "undefined") {
    document.addEventListener(
      "error",
      (e) => {
        const img = e.target;
        if (!img || img.tagName !== "IMG") return;
        const fallback = img.getAttribute("data-fallback-src");
        if (!fallback) return;
        img.removeAttribute("data-fallback-src");
        img.src = fallback;
      },
      true
    );
  }
  
  function truncateWords(text, max = 200) {
    const t = String(text || "").trim();
    if (t.length <= max) return t;
    const cut = t.slice(0, max);
    const lastSpace = cut.lastIndexOf(" ");
    const base = lastSpace > 40 ? cut.slice(0, lastSpace) : cut;
    return base.replace(/[\s.,;:!?-]+$/, "") + "…";
  }

  function isUpcoming(t) {
    return t?.status === "NOT_YET_RELEASED";
  }

  function upcomingLabel(t) {
    const date = t.nextAiringEpisode?.airingAt;
    const release = date ? formatAiringDate(date) : liveAiredDisplay(t).replace(/ –$/, "");
    return "Upcoming · " + (release === "—" ? "Release date TBA" : release);
  }

  function subCount(t) {
    if (isUpcoming(t) || t?.status === "CANCELLED") return null;
    const next = t?.nextAiringEpisode;
    const aired = next?.episode > 0 ? next.episode - (next.airingAt > Date.now() / 1000 ? 1 : 0) : null;
    const n = Number(t?.subEpisodes ?? aired ?? t?.episodes);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  /* -------------------------------------------------------------------------
     ONE source of truth for the audio badges (SUB / DUB / Hindi).
     Card, detail, watch, schedule, search dropdown and Continue Watching all
     read this model, so the same title can no longer say "SUB 28" on the card
     and "SUB 28 · DUB 27" nowhere, or count episodes on a MOVIE.
     Rules:
       - upcoming / cancelled → no badges at all (nothing has aired).
       - MOVIE  → plain "SUB" / "DUB", never "SUB 1".
       - series → "SUB n"; "DUB n" from verified per-episode probes, "DUB" when
         only availability is known, and "DUB n/m" when the probe count is
         lower than the sub count so the gap is stated instead of looking like
         a bug.
       - a Dub confirmed by THIS visitor's own player probe counts as verified
         availability (dubProbeKnown), so a title that offers a Dub in the
         player shows the DUB badge instead of nothing.
     ---------------------------------------------------------------------- */
  const LS_DUB_PROBE_KEY = "av_dub_probe";

  function readDubProbes() {
    try {
      const raw = localStorage.getItem(LS_DUB_PROBE_KEY);
      const map = raw ? JSON.parse(raw) : {};
      return map && typeof map === "object" ? map : {};
    } catch {
      return {};
    }
  }

  function dubProbeKeyOf(t) {
    if (!t) return "";
    if (t.malId != null) return `mal:${Number(t.malId)}`;
    if (t.anilistId != null) return `anilist:${Number(t.anilistId)}`;
    return "";
  }

  /* Called by the watch page once a probe CONFIRMS an English dub. */
  function rememberDubProbe(t, available) {
    const key = dubProbeKeyOf(t);
    if (!key || available !== true) return;
    try {
      const map = readDubProbes();
      map[key] = 1;
      localStorage.setItem(LS_DUB_PROBE_KEY, JSON.stringify(map));
    } catch {}
  }

  function dubProbeKnown(t) {
    const key = dubProbeKeyOf(t);
    return !!(key && readDubProbes()[key]);
  }

  /* Is there ANY evidence this title has an English dub? Used before an
     automatic Dub load: requesting a track that does not exist leaves the
     embedded player on a frozen frame (the "shuffled onto a title and it hangs"
     report), so an unverified title falls back to Sub instead. */
  function titleHasVerifiedDub(t) {
    if (!t || typeof t !== "object") return false;
    if (Number(t.dubCount) > 0) return true;
    if (t.dubAvailable === true) return true;
    return dubProbeKnown(t);
  }

  function audioBadgeState(t) {
    if (!t || typeof t !== "object") return { sub: null, dub: null, note: "" };
    if (isUpcoming(t) || t.status === "CANCELLED") return { sub: null, dub: null, note: "" };
    const isFilm =
      String(t.kind || "").toLowerCase() === "film" ||
      String(t.format || "").toUpperCase() === "MOVIE";
    const subN = subCount(t);
    const dubN = Number(t.dubCount) > 0 ? Number(t.dubCount) : 0;
    const dubKnown = dubN > 0 || t.dubAvailable === true || dubProbeKnown(t);

    const sub = subN == null ? null : (isFilm ? "plain" : subN);
    let dub = null;
    let note = "";
    if (dubKnown) {
      if (isFilm || dubN <= 0) dub = "plain";
      else if (subN != null && dubN < subN) dub = `${dubN}/${subN}`;
      else dub = dubN;
      if (!isFilm && dubN > 0 && subN != null && dubN < subN) {
        note = `${dubN} of ${subN} episodes confirmed with an English dub`;
      }
    }
    return { sub, dub, note };
  }

  function audioBadgeText(kind, value) {
    if (value == null) return "";
    return `${kind}${typeof value === "number" || typeof value === "string" && value.includes("/") ? " " + value : ""}`;
  }

  /* Detail-style badges (big pill). */
  function audioBadges(t) {
    const state = audioBadgeState(t);
    const out = [];
    if (state.sub !== null) {
      out.push(`<span class="badge badge-sub">${audioBadgeText("SUB", state.sub)}</span>`);
    }
    if (state.dub !== null) {
      out.push(
        `<span class="badge badge-dub"${state.note ? ` title="${escapeHtml(state.note)}"` : ""}>${audioBadgeText("DUB", state.dub)}</span>`
      );
    }
    return out.join("");
  }
  function subBadge(t) {
    const value = audioBadgeState(t).sub;
    return value == null ? "" : `<span class="badge-mini-sub">${audioBadgeText("SUB", value)}</span>`;
  }
  function dubBadge(t) {
    const state = audioBadgeState(t);
    if (state.dub == null) return "";
    return `<span class="badge-mini-dub"${state.note ? ` title="${escapeHtml(state.note)}"` : ""}>${audioBadgeText("DUB", state.dub)}</span>`;
  }
  function detailHref(slug) {
    return `/anime/${encodeURIComponent(slug)}`;
  }
  function watchHref(slug, ep) {
    return `watch?slug=${encodeURIComponent(slug)}&ep=${encodeURIComponent(ep == null ? 1 : ep)}`;
  }
  
  function parseTagList(value) {
    const parts = String(value == null ? "" : value)
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    return Array.from(new Set(parts));
  }

  function scoreLabel(t) {
    return t && t.score != null ? (t.score / 10).toFixed(1) : null;
  }
  function statusLabel(s) {
    if (!s) return "Unknown";
    const map = { FINISHED: "Finished", RELEASING: "Airing", NOT_YET_RELEASED: "Upcoming", CANCELLED: "Cancelled", HIATUS: "Hiatus" };
    return map[s] || s;
  }

  /* ONE duration format for every surface — Continue Watching, the player
     clock, resume notices and detail/Watch CTAs. Before this, the same
     position read "01:30" on the player and "1:30" in Continue Watching, and
     anything past an hour rendered as "106:31" instead of "1:46:31". */
  function formatDuration(seconds) {
    const sec = Math.floor(Math.max(0, Number(seconds) || 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  /* Put the page heading and the filter row back at the top of the viewport on
     every page change. Measured on the CURRENT layout, before the results are
     replaced — measuring after the swap (the old behaviour) landed the viewer
     mid-page with the heading scrolled out of sight. */
  function scrollBrowseResultsToTop() {
    const anchor =
      document.getElementById("browse-heading") ||
      document.getElementById("live-filter-row") ||
      document.getElementById("zoro-main-grid") ||
      document.getElementById("az-grid");
    if (!anchor || typeof anchor.getBoundingClientRect !== "function") return;
    const box = anchor.getBoundingClientRect();
    const target = Math.max(0, box.top + window.scrollY - 84);
    try {
      window.scrollTo({ top: target, behavior: "auto" });
    } catch {
      window.scrollTo(0, target);
    }
  }

  const API_TIMEOUT_MS = 10000;

  function prefetchStore() {
    return window.__zoroPrefetch || null;
  }

  async function api(path, options = {}, attempt = 0) {
    if (/^\/home\/?$/.test(window.location.pathname) && /^\/api\/(titles|browse|airing|search)\?/.test(path) && !path.includes("home=1")) path += "&home=1";
    if (/^\/home\/?$/.test(window.location.pathname) && path === "/api/progress/continue") path += "?home=1";
    options.headers = options.headers || {};
    if (options.method && !["GET", "HEAD", "OPTIONS"].includes(options.method.toUpperCase())) options.headers["X-AniFlick-Request"] = "1";
    if (options.body && typeof options.body === "object") {
      options.headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(options.body);
    }
    options.credentials = "same-origin";

    const store = prefetchStore();
    if (!options.body && store && store[path]) {
      const pending = store[path];
      delete store[path];
      const pre = await pending;
      if (pre && pre.ok) return pre;
      
    }

    const timeoutMs =
      Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : API_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(path, Object.assign({}, options, { signal: controller.signal }));
      const data = await res.json().catch(() => null);
      const isGet = !options.body && (!options.method || String(options.method).toUpperCase() === "GET");
      if (attempt === 0 && isGet && res.status >= 500 && res.status < 600) {
        clearTimeout(timer);
        await new Promise((r) => setTimeout(r, 250));
        return api(path, options, 1);
      }
      return { ok: res.ok, status: res.status, data, error: null };
    } catch (err) {
      const timedOut = !!err && err.name === "AbortError";
      if (attempt === 0 && !options.body) {
        clearTimeout(timer);
        return api(path, options, 1);
      }
      console.error("API error:", err);
      return {
        ok: false,
        status: 0,
        data: null,
        error: timedOut ? "Request timed out" : String((err && err.message) || err),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  const inflightTitles = new Map();

  function fetchTitles(limit) {
    const key = String(limit);
    if (!inflightTitles.has(key)) {
      const promise = api(`/api/titles?limit=${limit}`);
      inflightTitles.set(key, promise);
      promise.then((res) => {
        if (!res.ok && inflightTitles.get(key) === promise) inflightTitles.delete(key);
      });
    }
    return inflightTitles.get(key);
  }

  const LIVE_BUSY_MESSAGE = "Service is busy — try again in a moment.";
  const LIVE_LIBRARY_MESSAGE = "Showing your library — live catalog is busy.";
  const LIVE_PAGE_SIZE = 12;

  /* Pre-fetch fallback only — live genres come from GET /api/genres. */
  const ANILIST_GENRES = [
    "Action", "Adventure", "Comedy", "Drama", "Ecchi", "Fantasy", "Horror",
    "Mahou Shoujo", "Mecha", "Music", "Mystery", "Romance", "Sci-Fi",
    "Slice of Life", "Sports", "Supernatural", "Thriller",
  ];

  const SORT_LABELS = {
    trending: "Trending",
    popular: "Most Popular",
    top: "Top Rated",
    newest: "Newest",
    
    az: "Name A-Z",
    name: "Name A-Z",
    episodes: "Most Episodes",
    updated: "Recently Updated",
    favourites: "Most Favourited",
    completed: "Latest Completed",
  };

  const BROWSE_TAGS = [
    "Isekai", "CGDCT", "Mahou Shoujo", "Mecha", "Sports", "Supernatural",
    "Thriller", "Vampire", "Military", "Parody", "Space", "Josei",
    "Seinen", "Shounen", "Shoujo", "Time Travel", "Super Power",
    "Strategy Game", "Team Sports", "Urban Fantasy",
  ];

  /* __BROWSE_YEAR_LOGIC_START__ */
  const BROWSE_YEAR_MIN = 1960;

  function browseYearRange(now) {
    const ref = now || new Date();
    const current = ref.getFullYear();
    const years = [];
    for (let y = current + 1; y >= BROWSE_YEAR_MIN; y--) years.push(y);
    return years;
  }
  /* __BROWSE_YEAR_LOGIC_END__ */

  const GENRE_ALIASES = {
    life: "Slice of Life",
    "slice of life": "Slice of Life",
    "slice-of-life": "Slice of Life",
    "sci-fi": "Sci-Fi",
    "science fiction": "Sci-Fi",
    "mahou shoujo": "Mahou Shoujo",
  };

  function canonicalGenreName(name) {
    const raw = String(name || "").trim();
    if (!raw) return "";
    return GENRE_ALIASES[raw.toLowerCase()] || raw;
  }

  function liveDetailHref(t) {
    if (!t) return "browse";
    if (t.catalogSlug) return detailHref(t.catalogSlug);
    if (t.anilistId != null) return `detail?live=${encodeURIComponent(t.anilistId)}`;
    return "browse";
  }

  function liveWatchHref(t, ep) {
    if (!t || t.anilistId == null) return "browse";
    return `watch?live=${encodeURIComponent(t.anilistId)}&ep=${encodeURIComponent(ep == null ? 1 : ep)}`;
  }

  function eighteenBadge(t) {
    return t && t.is18plus ? `<span class="badge-mini-18">18+</span>` : "";
  }

  /* __HINDI_PLAYER_LOGIC_START__ */
  const VIDSTREAM3_SERVER_ID = "vidstream3";
  const NXSHA_SERVER_ID = "nxsha"; // Legacy preference value.
  const HINDI_FAILURES = "av_hindi_failed_episodes";

  function isHindiServer(server) {
    return server === VIDSTREAM3_SERVER_ID || server === NXSHA_SERVER_ID;
  }

  function hasHindiPlayers(t) {
    return !isUpcoming(t) && !t?.hindiUnmapped &&
      (Array.isArray(t?.hindiRanges) || Number(t?.tmdbId) > 0);
  }

  function getHindiSource(t, epNum) {
    if (!hasHindiPlayers(t)) return null;
    const episode = Math.max(1, Math.floor(Number(epNum)) || 1);
    if (t.hindiRanges) {
      const range = t.hindiRanges.find(([first, last]) => episode >= first && episode <= last);
      if (!range) return null;
      const [first, , tmdbId, season, start] = range;
      return { tmdbId, season, episode: start + episode - first, movie: season === null };
    }
    return {
      tmdbId: Number(t.tmdbId),
      season: Number(t.tmdbSeason ?? 1),
      episode: episode + (Number(t.tmdbEpisodeOffset) || 0),
      movie: t.tmdbMovie === true,
    };
  }

  function hindiEpisodeKey(t, epNum) {
    const source = getHindiSource(t, epNum);
    if (!source) return null;
    return source.movie ? String(source.tmdbId) : `${source.tmdbId}:${source.season}-${source.episode}`;
  }

  function hindiFailed(t, epNum, record = false) {
    try {
      const failed = JSON.parse(sessionStorage.getItem(HINDI_FAILURES) || "{}");
      const key = hindiEpisodeKey(t, epNum);
      if (!key) return false;
      if (record) {
        failed[key] = Date.now();
        sessionStorage.setItem(HINDI_FAILURES, JSON.stringify(failed));
      }
      return Date.now() - Number(failed[key]) < 180000;
    } catch { return false; }
  }

  function isHindiBadgeAllowed(t) {
    return isHindiConfirmedAvailable(t);
  }

  function isHindiConfirmedAvailable(t) {
    return hasHindiPlayers(t) && t.hindiAvailable === true && !hindiFailed(t, t.hindiVerifiedEpisode || 1);
  }

  function hindiBadgeLabel(t) {
    return Number(t.hindiVerifiedEpisode) > 1 ? `Hindi · Ep ${Number(t.hindiVerifiedEpisode)}` : "Hindi";
  }

  function multiAudioBadge(t) {
    return isHindiBadgeAllowed(t) ? `<span class="badge-mini-multi-audio">${hindiBadgeLabel(t)}</span>` : "";
  }

  function multiAudioInlineBadge(t) {
    return isHindiBadgeAllowed(t) ? `<span class="badge-mini-multi-audio-inline">${hindiBadgeLabel(t)}</span>` : "";
  }

  function multiAudioDetailBadge(t) {
    return isHindiBadgeAllowed(t) ? `<span class="badge badge-multi-audio">${hindiBadgeLabel(t)}</span>` : "";
  }

  function getVidstream3ApiPath(t, epNum) {
    const source = getHindiSource(t, epNum);
    if (!source) return null;
    const { tmdbId, season, episode, movie } = source;
    const key = movie ? `movie=1&tmdbId=${tmdbId}` : `tmdbId=${tmdbId}&season=${season}&episode=${episode}`;
    return "/api/hindi/vidstream3?" + key + "&anilistId=" + encodeURIComponent(t.anilistId || "") + "&titleEpisode=" + encodeURIComponent(epNum);
  }

  /* __HINDI_PLAYER_LOGIC_END__ */

  function liveFormatLabel(t) {
    if (!t || !t.format) return "TV";
    const map = {
      TV: "TV",
      TV_SHORT: "TV Short",
      MOVIE: "Movie",
      OVA: "OVA",
      ONA: "ONA",
      SPECIAL: "Special",
      MUSIC: "Music",
    };
    return map[t.format] || t.format;
  }

  function liveStatusLabel(t) {
    if (!t) return "Unknown";
    const map = {
      FINISHED: "Finished", RELEASING: "Airing", NOT_YET_RELEASED: "Upcoming",
      CANCELLED: "Cancelled", HIATUS: "Hiatus",
    };
    return map[t.status] || t.status || "Unknown";
  }

  const LS_REMINDERS_KEY = "av_reminders";
  const BELL_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>`;
  function readReminders() {
    try {
      const raw = localStorage.getItem(accountStorageKey(LS_REMINDERS_KEY));
      const list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list.filter((r) => r && r.slug && r.name) : [];
    } catch { return []; }
  }
  function writeReminders(list) {
    try { localStorage.setItem(accountStorageKey(LS_REMINDERS_KEY), JSON.stringify(list)); } catch {}
  }
  function isReminded(slug) {
    return readReminders().some((r) => r.slug === slug);
  }
  
  function toggleReminder(slug, name) {
    const list = readReminders();
    const i = list.findIndex((r) => r.slug === slug);
    if (i >= 0) { list.splice(i, 1); writeReminders(list); return false; }
    list.push({ slug, name });
    writeReminders(list);
    return true;
  }
  
  function reminderWatchHref(key) {
    if (typeof key === "string" && key.startsWith("live-")) {
      const id = key.slice("live-".length);
      return `watch?live=${encodeURIComponent(id)}&ep=1`;
    }
    return watchHref(key, 1);
  }
  
  function titleNeedsReminder(status) {
    return status === "RELEASING" || status === "NOT_YET_RELEASED";
  }
  
  function wireDetailRemindButton(btn, key, name) {
    if (!btn) return;
    const paint = () => {
      const set = isReminded(key);
      btn.classList.toggle("is-set", set);
      btn.innerHTML = set ? "✓ Alert Set" : `${BELL_SVG} Remind Me`;
    };
    btn.hidden = false;
    paint();
    btn.addEventListener("click", () => {
      const added = toggleReminder(key, name);
      paint();
      showToast(added
        ? `Reminder saved for ${name} — see Your Reminders on the Schedule page.`
        : `Reminder removed for ${name}`);
    });
  }

  function timeSinceLabel(unixSeconds) {
    const ts = Number(unixSeconds);
    if (!Number.isFinite(ts) || ts <= 0) return "";
    const diff = Math.floor(Date.now() / 1000) - ts;
    if (diff < 0) return "";
    if (diff < 60) return "Just aired";
    const minutes = Math.floor(diff / 60);
    if (minutes < 60) return `${Math.max(1, minutes)}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    return `${days}d ago`;
  }

  function formatAiringDate(unixSeconds) {
    const ts = Number(unixSeconds);
    if (!Number.isFinite(ts) || ts <= 0) return "";
    try {
      return new Date(ts * 1000).toLocaleDateString(undefined, {
        year: "numeric", month: "short", day: "numeric",
      });
    } catch {
      return "";
    }
  }

  function renderRecommendationCard(o, opts = {}) {
    if (!o) return "";
    const isCatalog = !!o.slug;
    const href = isCatalog ? detailHref(o.slug) : liveDetailHref(o);
    const cover = coverOf(o);
    const typeLabel = isCatalog ? (o.kind || "Series") : liveFormatLabel(o);
    const name = displayTitleName(o);
    
    const yearPart = o.year != null ? ` • <span>${escapeHtml(String(o.year))}</span>` : "";
    return `
      <div class="zoro-card" ${isCatalog ? `data-slug="${escapeHtml(o.slug)}"` : `data-anilist-id="${escapeHtml(o.anilistId)}"`}>
        <a class="zoro-card-poster" href="${href}">
          <img src="${escapeHtml(cover)}" alt="${escapeHtml(name)}" loading="${opts.eager ? "eager" : "lazy"}" decoding="async" ${livePosterAttrs(!!opts.eager)}>
          <div class="zoro-play-overlay"><div class="zoro-play-circle">▶</div></div>
          ${multiAudioBadge(o)}
          <div class="zoro-poster-badges">
            <div class="badges-left">${subBadge(o)}${dubBadge(o)}${isCatalog ? "" : eighteenBadge(o)}</div>
          </div>
        </a>
        <div class="zoro-card-info">
          <a class="zoro-card-title" href="${href}" ${titleDataAttrs(o)}>${escapeHtml(name)}</a>
          <div class="zoro-card-submeta"><span>${escapeHtml(typeLabel)}</span>${yearPart}</div>
        </div>
      </div>`;
  }

  /* Card year: AniList has no year at all for some unreleased titles
     (startDate.year and seasonYear both null) — show just the format
     instead of a "—" placeholder. */
  function cardYearPart(t) {
    /* AniList live rows carry seasonYear, not year. Cards rendered from the
       "Newest" sort showed no year at all because only `year` was read. */
    if (!t) return "";
    const raw = t.year ?? t.seasonYear ?? (t.startDate && t.startDate.year);
    const year = Number(raw);
    if (!Number.isFinite(year) || year < 1800 || year > 2200) return "";
    return ` • <span>${escapeHtml(String(Math.floor(year)))}</span>`;
  }

  function fillRecommendations(items, limit = 6) {
    const wrap = document.getElementById("detail-recommendations");
    if (!wrap) return;
    const section = wrap.closest("section");
    const recs = (Array.isArray(items) ? items : []).filter(Boolean).slice(0, limit);
    if (!recs.length) {
      wrap.innerHTML = "";
      if (section) section.hidden = true;
      return;
    }
    wrap.innerHTML = recs.map((o, i) => renderRecommendationCard(o, { eager: i < 6 })).join("");
    if (section) section.hidden = false;
  }

  function sameGenreRecommendations(titles, currentSlug, genres) {
    const myGenres = new Set((genres || []).map((g) => String(g).toLowerCase()));
    return (Array.isArray(titles) ? titles : [])
      .filter((o) => o && o.slug && o.slug !== currentSlug && !o.isAdult)
      .map((o) => ({ o, shared: (o.genres || []).filter((g) => myGenres.has(String(g).toLowerCase())).length }))
      .filter((x) => x.shared > 0)
      .sort((a, b) => b.shared - a.shared || (b.o.score || 0) - (a.o.score || 0))
      .map((x) => x.o);
  }

  function renderLiveCard(t, opts = {}) {
    if (!t) return "";
    
    const isCatalog = !!(t && t.slug);
    const href = opts.href || (isCatalog ? detailHref(t.slug) : liveDetailHref(t));
    const cover = coverOf(t);
    const score = scoreLabel(t);
    const typeLabel = isCatalog ? (t.kind || "Series") : liveFormatLabel(t);
    const name = displayTitleName(t);
    const altEn = escapeHtml(titleEnOf(t) || name);
    const altJp = escapeHtml(titleJpOf(t) || name);
    return `
      <div class="zoro-card" data-anilist-id="${escapeHtml(t.anilistId)}" data-title="${escapeHtml(name)}">
        <a class="zoro-card-poster" href="${href}">
          <img src="${escapeHtml(cover)}" alt="${escapeHtml(name)}" data-alt-en="${altEn}" data-alt-jp="${altJp}" loading="${opts.eager ? "eager" : "lazy"}" decoding="async" ${livePosterAttrs(!!opts.eager)}>
          ${isUpcoming(t) ? "" : '<div class="zoro-play-overlay"><div class="zoro-play-circle">▶</div></div>'}
          ${multiAudioBadge(t)}
          <div class="zoro-poster-badges">
            <div class="badges-left">
              ${subBadge(t)}
              ${dubBadge(t)}
              ${eighteenBadge(t)}
            </div>
          </div>
        </a>
        <div class="zoro-card-info">
          <span class="zoro-card-title" title="${escapeHtml(name)}" ${titleDataAttrs(t)}>${escapeHtml(name)}</span>
          <div class="zoro-card-submeta">
            <span>${escapeHtml(typeLabel)}</span>${cardYearPart(t)}${score ? ` • <span class="text-zoro-lime">★ ${score}</span>` : ""}
          </div>
          ${isUpcoming(t) ? `<div class="zoro-card-submeta">${escapeHtml(upcomingLabel(t))}</div>` : opts.submeta ? `<div class="zoro-card-submeta live-ep-time">${opts.submeta}</div>` : ""}
        </div>
      </div>
    `;
  }

  /* __SEARCH_RANKING_LOGIC_START__ */
  const SEARCH_RANK_STOPWORDS = new Set([
    "a", "an", "the", "in", "on", "of", "to", "and", "or", "for", "with",
    "is", "at", "by", "from", "no", "wa", "ga", "wo", "ni", "season",
  ]);

  const SEARCH_GENRE_CANONICAL = {
    action: "Action",
    adventure: "Adventure",
    comedy: "Comedy",
    drama: "Drama",
    ecchi: "Ecchi",
    fantasy: "Fantasy",
    horror: "Horror",
    "mahou shoujo": "Mahou Shoujo",
    mecha: "Mecha",
    music: "Music",
    mystery: "Mystery",
    romance: "Romance",
    "sci-fi": "Sci-Fi",
    "science fiction": "Sci-Fi",
    "slice of life": "Slice of Life",
    "slice-of-life": "Slice of Life",
    life: "Slice of Life",
    sports: "Sports",
    supernatural: "Supernatural",
    thriller: "Thriller",
  };

  function normalizeSearchText(text) {
    return String(text || "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  }

  function tokenizeSearchText(text) {
    const norm = normalizeSearchText(text);
    return norm ? norm.split(/\s+/).filter(Boolean) : [];
  }

  function significantQueryTokens(query) {
    const all = tokenizeSearchText(query);
    const sig = [];
    for (const w of all) {
      if (!SEARCH_RANK_STOPWORDS.has(w) && !sig.includes(w)) sig.push(w);
    }
    return sig.length ? sig : Array.from(new Set(all));
  }

  function searchTitleCandidates(t) {
    if (!t || typeof t !== "object") return [];
    const rawTitle = t.title && typeof t.title === "object" ? t.title : {};
    const fields = [
      t.name,
      t.englishTitle,
      t.romajiTitle,
      t.nativeTitle,
      t.realTitle,
      t.english,
      t.romaji,
      t.native,
      rawTitle.english,
      rawTitle.romaji,
      rawTitle.native,
    ];
    const out = [];
    const seen = new Set();
    for (const f of fields) {
      if (typeof f === "string") {
        const s = f.trim();
        if (s && !seen.has(s)) {
          seen.add(s);
          out.push(s);
        }
      }
    }
    return out;
  }

  function extractSearchItemYear(item) {
    if (!item || typeof item !== "object") return 0;
    const raw = item.year ?? item.seasonYear ?? (item.startDate && item.startDate.year);
    const y = Number(raw);
    return Number.isFinite(y) && y > 1800 && y < 2200 ? Math.floor(y) : 0;
  }

  function searchMatchTier(t, query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return 0;
    let best = 0;
    for (const candidate of searchTitleCandidates(t)) {
      const lower = candidate.toLowerCase();
      if (lower === q) return 3;
      if (lower.startsWith(q)) best = Math.max(best, 2);
      else if (lower.includes(q)) best = Math.max(best, 1);
    }
    return best;
  }

  function scoreSearchCandidate(candidate, qRawLower, qNorm, qSigTokens, qAllTokens) {
    const candLower = candidate.toLowerCase().trim();
    const candNorm = normalizeSearchText(candidate);

    if (candLower === qRawLower) return 10000;
    if (qNorm && candNorm === qNorm) return 9500;

    let best = 0;
    if (candLower.startsWith(qRawLower)) {
      const nextCh = candLower[qRawLower.length];
      const boundary = !nextCh || /[\s:;\-–—/(\[]/.test(nextCh);
      best = Math.max(best, boundary ? 7400 : 7000);
    } else if (qNorm && candNorm.startsWith(qNorm)) {
      const nextCh = candNorm[qNorm.length];
      const boundary = !nextCh || nextCh === " ";
      best = Math.max(best, boundary ? 7200 : 6900);
    }
    if (best >= 6900) return best;

    if (qNorm && (` ${candNorm} `).includes(` ${qNorm} `)) {
      best = Math.max(best, 4800);
    } else if (candLower.includes(qRawLower)) {
      best = Math.max(best, 4400);
    } else if (qNorm && candNorm.includes(qNorm)) {
      best = Math.max(best, 4300);
    }

    const candTokens = tokenizeSearchText(candidate);
    const tokensToScore = qSigTokens.length ? qSigTokens : qAllTokens;
    if (tokensToScore.length && candTokens.length) {
      let exactHits = 0;
      let strongHits = 0;
      let weightSum = 0;
      for (const qt of tokensToScore) {
        let tokBest = 0;
        for (const ct of candTokens) {
          if (ct === qt) {
            tokBest = 1;
            break;
          }
          if (ct.startsWith(qt) || (qt.length >= 3 && ct.length >= 3 && qt.startsWith(ct))) {
            if (tokBest < 0.85) tokBest = 0.85;
          } else if (qt.length >= 3 && ct.includes(qt)) {
            if (tokBest < 0.5) tokBest = 0.5;
          }
        }
        if (tokBest === 1) exactHits++;
        if (tokBest >= 0.85) strongHits++;
        weightSum += tokBest;
      }
      if (strongHits === tokensToScore.length) {
        best = Math.max(best, exactHits === tokensToScore.length ? 4200 : 4000);
      } else if (weightSum > 0) {
        const partial = 1000 + Math.round((weightSum / tokensToScore.length) * 2000);
        best = Math.max(best, partial);
      }
    }
    return best;
  }

  function searchSecondaryBoost(item, refYear) {
    const itemYear = extractSearchItemYear(item);
    const status = String((item && item.status) || "").toUpperCase();
    let recencyBoost = 0;
    if (itemYear) {
      const diff = refYear - itemYear;
      if (itemYear > refYear) {
        recencyBoost = Math.max(10, 45 - (itemYear - refYear - 1) * 15);
      } else if (diff === 0 && status === "NOT_YET_RELEASED") {
        recencyBoost = 50;
      } else if (diff >= 0) {
        recencyBoost = Math.round(120 * Math.max(0, 1 - diff / 6));
      }
    }
    const pop = Number(item && item.popularity);
    const popBoost = Number.isFinite(pop) && pop > 0
      ? Math.min(25, Math.round(Math.log10(pop + 1) * 4))
      : 0;
    const statusBoost = status === "RELEASING" ? 25 : 0;
    return recencyBoost + popBoost + statusBoost;
  }

  function rankSearchResults(items, query, nowYear) {
    if (!Array.isArray(items) || items.length <= 1) return Array.isArray(items) ? items.slice() : [];
    const qRawLower = String(query || "").trim().toLowerCase();
    if (!qRawLower) return items.slice();

    const refYear = Number.isFinite(Number(nowYear))
      ? Math.floor(Number(nowYear))
      : new Date().getFullYear();
    const qNorm = normalizeSearchText(qRawLower);
    const qAllTokens = tokenizeSearchText(qRawLower);
    const qSigTokens = significantQueryTokens(qRawLower);

    return items
      .map((item, idx) => {
        const candidates = searchTitleCandidates(item);
        let matchScore = 0;
        for (const cand of candidates) {
          const s = scoreSearchCandidate(cand, qRawLower, qNorm, qSigTokens, qAllTokens);
          if (s > matchScore) matchScore = s;
        }
        const boost = matchScore > 0 ? searchSecondaryBoost(item, refYear) : 0;
        const year = extractSearchItemYear(item);
        const popRaw = Number(item && item.popularity);
        const popularity = Number.isFinite(popRaw) && popRaw > 0 ? popRaw : 0;
        return { item, idx, score: matchScore + boost, year, popularity };
      })
      .sort((a, b) =>
        b.score - a.score ||
        b.year - a.year ||
        b.popularity - a.popularity ||
        a.idx - b.idx
      )
      .map((entry) => entry.item);
  }

  function relatedSearchTerms(items, query) {
    if (!Array.isArray(items) || !items.length) return [];
    const qLower = String(query || "").trim().toLowerCase();
    const qNorm = normalizeSearchText(qLower);
    const counts = new Map();
    for (const item of items.slice(0, 24)) {
      if (!item || typeof item !== "object") continue;
      const rawGenres = (Array.isArray(item.anilistGenres) && item.anilistGenres.length)
        ? item.anilistGenres
        : (Array.isArray(item.genres) ? item.genres : []);
      const seenForItem = new Set();
      for (const raw of rawGenres) {
        if (typeof raw !== "string") continue;
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const lower = trimmed.toLowerCase();
        if (lower === "hentai" || lower === "isekai") continue;
        const label = SEARCH_GENRE_CANONICAL[lower] || (trimmed.charAt(0).toUpperCase() + trimmed.slice(1));
        const key = label.toLowerCase();
        if (key === qLower || (qNorm && normalizeSearchText(label) === qNorm)) continue;
        if (seenForItem.has(key)) continue;
        seenForItem.add(key);
        const hit = counts.get(key);
        if (hit) hit.count += 1;
        else counts.set(key, { label, count: 1 });
      }
    }
    return Array.from(counts.values())
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
      .slice(0, 6)
      .map((entry) => entry.label);
  }

  function highlightSearchMatch(text, query) {
    const raw = String(text == null ? "" : text);
    const q = String(query || "").trim();
    if (!q || !raw) return escapeHtml(raw);
    const lowerRaw = raw.toLowerCase();
    const lowerQ = q.toLowerCase();
    let pos = 0;
    let hit = lowerRaw.indexOf(lowerQ, pos);
    if (hit < 0) return escapeHtml(raw);
    let out = "";
    while (hit >= 0) {
      if (hit > pos) out += escapeHtml(raw.slice(pos, hit));
      out += `<mark>${escapeHtml(raw.slice(hit, hit + lowerQ.length))}</mark>`;
      pos = hit + lowerQ.length;
      hit = lowerRaw.indexOf(lowerQ, pos);
    }
    if (pos < raw.length) out += escapeHtml(raw.slice(pos));
    return out;
  }
  /* __SEARCH_RANKING_LOGIC_END__ */

  function searchRowHtml(t, href, query = "") {
    const isLive = !!(t && t.live);
    const formatLabel = isLive ? liveFormatLabel(t) : (t && t.kind) || "Series";
    const epLabel = isUpcoming(t) ? upcomingLabel(t) : subCount(t) ? `EP ${subCount(t)}` : "ONGOING";
    const badgeBits = `${subBadge(t)}${dubBadge(t)}${multiAudioInlineBadge(t)}`;
    const metaBits = [];
    if (t && t.year) metaBits.push(`<span>${escapeHtml(String(t.year))}</span>`);
    metaBits.push(`<span>${escapeHtml(formatLabel)}</span>`);
    metaBits.push(`<span class="text-zoro-sub">${escapeHtml(epLabel)}</span>`);
    if (badgeBits) metaBits.push(`<span class="search-result-badges">${badgeBits}</span>`);
    const meta = metaBits.join(" • ");
    const name = displayTitleName(t);
    /* Alt text follows the EN/JP toggle like every other poster. */
    const altEn = escapeHtml(titleEnOf(t) || name);
    const altJp = escapeHtml(titleJpOf(t) || name);
    return `
      <a class="search-result-item" href="${href}" role="option" aria-selected="false">
        <img class="search-result-thumb" src="${escapeHtml(coverOf(t))}" alt="${escapeHtml(name)}" data-alt-en="${altEn}" data-alt-jp="${altJp}" loading="eager" decoding="async" ${livePosterAttrs(true)}>
        <div class="search-result-info">
          <div class="search-result-title"><span class="search-result-title-text" ${titleDataAttrs(t)} data-search-query="${escapeHtml(query)}">${highlightSearchMatch(name, query)}</span>${t && t.is18plus ? ' <span class="badge-mini-18">18+</span>' : ""}</div>
          <div class="search-result-meta">${meta}</div>
        </div>
      </a>`;
  }

  function renderLiveNotice(message, kind) {
    const wrap = document.getElementById("browse-notice");
    if (!wrap) return;
    if (!message) {
      wrap.innerHTML = "";
      return;
    }
    wrap.innerHTML = `
      <div class="zoro-live-notice${kind === "busy" ? " is-busy" : ""}">
        <span>⚠</span>
        <strong>${escapeHtml(kind === "busy" ? "Service is busy" : "Library mode")}</strong>
        <span>${escapeHtml(message)}</span>
      </div>`;
  }

  let contentReadyDispatched = false;

  function markContentReady() {
    if (contentReadyDispatched) return;
    contentReadyDispatched = true;
    window.dispatchEvent(new CustomEvent("zoro:contentReady"));
  }

  function initAizenIntro(force = false) {
    if (!force || window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
      return;
    }
    const overlay = document.createElement("div");
    overlay.className = "aizen-intro-overlay";
    overlay.innerHTML = `
      <div class="aizen-shutter-top"></div>
      <div class="aizen-shutter-bottom"></div>
      <div class="aizen-kanji-bg aizen-kanji-left">アニメ</div>
      <div class="aizen-kanji-bg aizen-kanji-right">起動</div>
      <div class="aizen-intro-content">
        <h1 class="aizen-glitch-title" data-text="ANI_VERSE">ANI_VERSE</h1>
        <div class="aizen-progress-track">
          <div class="aizen-progress-bar" id="aizen-bar"></div>
        </div>
        <div class="aizen-intro-meta">
          <span id="aizen-status-text">INITIALIZING RESOURCES... 0%</span>
          <span class="drawer-engine-tag">ZORO UI × AIZEN CINEMATIC ENGINE • TAP TO SKIP</span>
        </div>
      </div>
    `;

    document.body.appendChild(overlay);

    let progress = 0;
    let timer = null;
    let maxCapTimer = null;
    let readyTimer = null;
    let finished = false;
    const startedAt = Date.now();
    const bar = overlay.querySelector("#aizen-bar");
    const statusText = overlay.querySelector("#aizen-status-text");

    function onContentReady() {
      const elapsed = Date.now() - startedAt;
      if (elapsed >= 350) {
        finish();
      } else {
        readyTimer = setTimeout(finish, 350 - elapsed);
      }
    }

    function onKeySkip(e) {
      if (e.key === "Escape" || e.key === "Enter" || e.key === " ") {
        finish();
      }
    }

    function finish() {
      if (finished) return;
      finished = true;
      if (timer) clearInterval(timer);
      if (maxCapTimer) clearTimeout(maxCapTimer);
      if (readyTimer) clearTimeout(readyTimer);
      window.removeEventListener("zoro:contentReady", onContentReady);
      document.removeEventListener("keydown", onKeySkip);
      overlay.classList.add("is-exiting");
      try {
        localStorage.setItem("aizen_intro_seen", "true");
        sessionStorage.setItem("aizen_intro_seen", "true");
      } catch (e) {
        // ignore storage access errors
      }

      setTimeout(() => overlay.remove(), 400);
    }

    window.addEventListener("zoro:contentReady", onContentReady);
    document.addEventListener("keydown", onKeySkip);

    // Hard cap so the intro never delays interactivity past ~0.9s
    maxCapTimer = setTimeout(finish, 900);

    timer = setInterval(() => {
      progress += Math.floor(Math.random() * 14) + 12;

      if (progress >= 100 || Date.now() - startedAt > 750) {
        progress = 100;
        clearInterval(timer);
        bar.style.width = "100%";
        statusText.textContent = "SYSTEM READY • 100%";

        readyTimer = setTimeout(finish, 180);
      } else {
        bar.style.width = `${progress}%`;
        statusText.textContent = `INITIALIZING RESOURCES... ${progress}%`;
      }
    }, 45);

    // Allow immediate skip on first tap/click
    overlay.addEventListener("pointerdown", finish, { passive: true });
    overlay.addEventListener("click", finish);
  }

  function showToast(message, icon = "✓", duration = 2000) {
    let container = document.querySelector(".aizen-toast-container");
    if (!container) {
      container = document.createElement("div");
      container.className = "aizen-toast-container";
      document.body.appendChild(container);
    }

    const toast = document.createElement("div");
    toast.className = "aizen-toast";
    
    toast.innerHTML = `
      <div class="aizen-toast-icon">${escapeHtml(icon)}</div>
      <span>${escapeHtml(message)}</span>
    `;

    container.appendChild(toast);

    setTimeout(() => {
      toast.classList.add("toast-leave");
      setTimeout(() => toast.remove(), 260);
    }, duration);
  }

  function clearPlayerToasts() {
    document.querySelectorAll(".aizen-toast-container, #zoro-toasts").forEach((c) => {
      c.innerHTML = "";
    });
  }

  const LS_THEME_KEY = "av_theme";

  function currentTheme() {
    return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    const btn = document.getElementById("btn-theme-toggle");
    if (btn) btn.setAttribute("aria-pressed", theme === "light" ? "true" : "false");
    const drawerBtn = document.getElementById("drawer-theme-toggle");
    if (drawerBtn) {
      drawerBtn.setAttribute("aria-pressed", theme === "light" ? "true" : "false");
      drawerBtn.textContent = theme === "light" ? "Dark Mode" : "Light Mode";
    }
  }

  function initThemeToggle() {
    const btn = document.getElementById("btn-theme-toggle");
    if (!btn) return;
    applyTheme(currentTheme());
    btn.addEventListener("click", () => {
      const next = currentTheme() === "light" ? "dark" : "light";
      applyTheme(next);
      try { localStorage.setItem(LS_THEME_KEY, next); } catch {}
      showToast(next === "light" ? "Light theme" : "Dark theme");
    });
  }

  function initMobileDrawer() {
    const toggleBtns = document.querySelectorAll(".menu-toggle-btn");
    if (!toggleBtns.length) return;

    let backdrop = document.querySelector(".mobile-nav-backdrop");
    
    let drawerTrigger = null;
    const setDrawer = (open, trigger = null) => {
      if (!backdrop) return;
      backdrop.classList.toggle("is-open", open);
      document.body.classList.toggle("drawer-open", open);
      toggleBtns.forEach((button) => button.setAttribute("aria-expanded", String(open)));
      if (open) {
        drawerTrigger = trigger || document.activeElement;
        backdrop.querySelector(".mobile-drawer-close")?.focus({ preventScroll: true });
      } else {
        drawerTrigger?.focus({ preventScroll: true });
        drawerTrigger = null;
      }
    };
    if (!backdrop) {
      backdrop = document.createElement("div");
      backdrop.className = "mobile-nav-backdrop";
      backdrop.innerHTML = `
        <div class="mobile-nav-drawer" id="site-navigation-drawer" role="dialog" aria-modal="true" aria-label="Navigation menu">
          <div class="mobile-drawer-header">
            <a class="zoro-brand" href="/home">
              <img class="aniflick-logo-img" src="/images/aniflick-logo.png?v=2" alt="AniFlick">
            </a>
            <button class="mobile-drawer-close" type="button" aria-label="Close Menu">&times;</button>
          </div>
          <nav class="mobile-drawer-links">
            <a class="mobile-drawer-link" href="/home">Home</a>
            <a class="mobile-drawer-link" href="browse">Browse Catalog</a>
            <a class="mobile-drawer-link" href="genres">All Genres</a>
            <a class="mobile-drawer-link" href="schedule">Broadcast Schedule</a>
            <a class="mobile-drawer-link" href="browse?view=all">All Anime</a>
            <a class="mobile-drawer-link" href="browse?view=dubbed">Dubbed</a>
            <a class="mobile-drawer-link" href="browse?view=movie">Movies</a>
            <a class="mobile-drawer-link" href="browse?view=ona">ONAs</a>
            <a class="mobile-drawer-link" href="browse?view=special">Specials</a>
            <a class="mobile-drawer-link" href="browse?genre=action">Action Anime</a>
            <a class="mobile-drawer-link" href="browse?genre=fantasy&tags=isekai">Fantasy & Isekai</a>
            <a class="mobile-drawer-link" href="browse?view=top-airing&sort=newest">Top Airing</a>
            <a class="mobile-drawer-link" href="browse?view=top-upcoming&sort=popular">Top Upcoming</a>
            <a class="mobile-drawer-link" href="az-list">A-Z List</a>
            <a class="mobile-drawer-link" href="/login">Sign In</a>
          </nav>
          <div class="mobile-drawer-account" id="mobile-drawer-account" hidden></div>
          <div class="mobile-drawer-actions">
            <button class="mobile-drawer-action" id="drawer-search-trigger" type="button">Search Anime</button>
            <button class="mobile-drawer-action" id="drawer-random-anime" type="button">Random Anime</button>
            <button class="mobile-drawer-action" id="drawer-theme-toggle" type="button" aria-pressed="false">Light Mode</button>
          </div>
        </div>
      `;
      document.body.appendChild(backdrop);

      const closeBtn = backdrop.querySelector(".mobile-drawer-close");
      if (closeBtn) closeBtn.addEventListener("click", () => setDrawer(false));
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) setDrawer(false);
      });

      const drawerSearchBtn = backdrop.querySelector("#drawer-search-trigger");
      if (drawerSearchBtn) {
        drawerSearchBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          setDrawer(false);
          const header = document.querySelector(".zoro-header");
          const input = document.getElementById("zoro-search-input");
          const mobileSearchBtn = document.getElementById("btn-mobile-search");
          if (mobileSearchBtn?.getClientRects().length && !header?.classList.contains("mobile-search-open")) {
            mobileSearchBtn.click();
          } else {
            input?.focus();
          }
        });
      }

      const drawerRandomBtn = backdrop.querySelector("#drawer-random-anime");
      if (drawerRandomBtn) {
        drawerRandomBtn.addEventListener("click", () => {
          setDrawer(false);
          goToRandomAnime();
        });
      }

      const drawerThemeBtn = backdrop.querySelector("#drawer-theme-toggle");
      if (drawerThemeBtn) {
        applyTheme(currentTheme());
        drawerThemeBtn.addEventListener("click", () => {
          const headerTheme = document.getElementById("btn-theme-toggle");
          if (headerTheme) headerTheme.click();
        });
      }
      
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && backdrop.classList.contains("is-open")) {
          e.preventDefault();
          setDrawer(false);
        }
        if (e.key !== "Tab" || !backdrop.classList.contains("is-open")) return;
        const drawer = backdrop.querySelector(".mobile-nav-drawer");
        const controls = Array.from(drawer.querySelectorAll("a[href], button:not([disabled])"))
          .filter((element) => element.getClientRects().length > 0);
        if (!controls.length) return;
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (!drawer.contains(document.activeElement) ||
            (e.shiftKey ? document.activeElement === first : document.activeElement === last)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        }
      });
    }

    if (typeof updateMobileDrawerUser === "function") {
      updateMobileDrawerUser();
    }

    toggleBtns.forEach((btn) => {
      btn.setAttribute("aria-controls", "site-navigation-drawer");
      btn.setAttribute("aria-expanded", "false");
      btn.addEventListener("click", () => {
        
        setDrawer(!backdrop.classList.contains("is-open"), btn);
      });
    });
  }

  function renderAuthModal() {
    if (document.querySelector(".aizen-modal-backdrop")) return;

    const modal = document.createElement("div");
    modal.className = "aizen-modal-backdrop";
    modal.innerHTML = `
      <div class="aizen-modal-card" role="dialog" aria-modal="true">
        <button class="modal-close-cross" type="button" aria-label="Close">&times;</button>
        <div class="modal-tabs">
          <button class="modal-tab-btn active" type="button" data-tab="login">Sign In</button>
          <button class="modal-tab-btn" type="button" data-tab="register">Create Account</button>
        </div>
        <div id="modal-error-msg" class="modal-error-msg"></div>
        <form id="zoro-auth-form">
          <div class="input-field-group is-hidden" id="group-auth-name">
            <label for="reg-name">Display Name</label>
            <input id="reg-name" name="name" type="text" placeholder="e.g. ZoroFan99">
          </div>
          <div class="input-field-group">
            <label for="reg-email">Email Address</label>
            <input id="reg-email" name="email" type="email" placeholder="Your email address" required>
          </div>
          <div class="input-field-group">
            <label for="reg-password">Password</label>
            <input id="reg-password" name="password" type="password" placeholder="At least 12 characters" required>
          </div>
          <button class="forgot-password-link" id="btn-forgot-password" type="button">Forgot password?</button>
          <button class="btn-zoro-primary btn-modal-submit" id="btn-auth-submit" type="submit">Sign In</button>
        </form>
        <div id="zoro-forgot-view" class="is-hidden">
          <h3 class="forgot-view-title">Reset your password</h3>
          <p class="forgot-view-desc">Enter the email address for your account and we'll send you a link to set a new password.</p>
          <div id="forgot-msg" class="forgot-msg"></div>
          <form id="zoro-forgot-form">
            <div class="input-field-group">
              <label for="forgot-email">Email Address</label>
              <input id="forgot-email" name="email" type="email" placeholder="Your email address" required>
            </div>
            <button class="btn-zoro-primary btn-modal-submit" id="btn-forgot-submit" type="submit">Send reset link</button>
          </form>
          <button class="forgot-password-link btn-forgot-back" id="btn-forgot-back" type="button">&larr; Back to sign in</button>
        </div>
        <div id="zoro-social-block" class="is-hidden">
          <div class="social-login-divider"><span>or continue with</span></div>
          <div id="zoro-social-logins" class="social-login-list"></div>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    renderSocialLogins(modal.querySelector("#zoro-social-block"), modal.querySelector("#zoro-social-logins"));

    let activeTab = "login";
    const form = modal.querySelector("#zoro-auth-form");
    const nameGroup = modal.querySelector("#group-auth-name");
    const submitBtn = modal.querySelector("#btn-auth-submit");
    const errorBox = modal.querySelector("#modal-error-msg");
    const tabBtns = modal.querySelectorAll(".modal-tab-btn");
    const closeBtn = modal.querySelector(".modal-close-cross");
    const tabsRow = modal.querySelector(".modal-tabs");
    const socialBlock = modal.querySelector("#zoro-social-block");
    const forgotLink = modal.querySelector("#btn-forgot-password");
    const forgotView = modal.querySelector("#zoro-forgot-view");
    const forgotForm = modal.querySelector("#zoro-forgot-form");
    const forgotMsg = modal.querySelector("#forgot-msg");
    const forgotBack = modal.querySelector("#btn-forgot-back");
    const forgotSubmit = modal.querySelector("#btn-forgot-submit");

    function showForgotView(show) {
      forgotView.style.display = show ? "block" : "none";
      form.style.display = show ? "none" : "";
      tabsRow.style.display = show ? "none" : "";
      socialBlock.style.display =
        show || !(socialProvidersCache && socialProvidersCache.length) ? "none" : "block";
      errorBox.style.display = "none";
      if (!show) forgotMsg.style.display = "none";
    }

    function setTab(tab) {
      activeTab = tab;
      showForgotView(false);
      errorBox.style.display = "none";
      tabBtns.forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
      forgotLink.style.display = tab === "login" ? "" : "none";
      if (tab === "login") {
        nameGroup.style.display = "none";
        submitBtn.textContent = "Sign In";
      } else {
        nameGroup.style.display = "flex";
        submitBtn.textContent = "Create Account";
      }
    }

    tabBtns.forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));
    closeBtn.addEventListener("click", () => modal.classList.remove("is-active"));
    modal.addEventListener("click", (e) => {
      if (e.target === modal) modal.classList.remove("is-active");
    });
    forgotLink.addEventListener("click", () => showForgotView(true));
    forgotBack.addEventListener("click", () => showForgotView(false));

    forgotForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      forgotMsg.style.display = "none";
      forgotSubmit.disabled = true;
      const res = await api("/api/auth/forgot-password", {
        method: "POST",
        body: { email: forgotForm.email.value.trim() },
      });
      forgotSubmit.disabled = false;
      
      forgotMsg.textContent =
        (res.data && (res.data.message || (res.data.error && res.data.error.message))) ||
        "If an account exists for that email, a reset link has been sent.";
      if (res.ok) {
        forgotMsg.style.background = "rgba(202,233,98,0.12)";
        forgotMsg.style.borderColor = "#cae962";
        forgotMsg.style.color = "#d9f99d";
      } else {
        forgotMsg.style.background = "rgba(255,80,80,0.15)";
        forgotMsg.style.borderColor = "#ff5050";
        forgotMsg.style.color = "#ff8080";
      }
      forgotMsg.style.display = "block";
    });

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      errorBox.style.display = "none";
      submitBtn.disabled = true;

      const endpoint = activeTab === "login" ? "/api/auth/login" : "/api/auth/register";
      const payload = {
        email: form.email.value.trim(),
        password: form.password.value,
      };
      if (activeTab === "register") {
        payload.name = form.name.value.trim();
      }

      const res = await api(endpoint, { method: "POST", body: payload });
      submitBtn.disabled = false;

      if (res.ok && res.data.user) {
        currentUser = res.data.user;
        modal.classList.remove("is-active");
        updateHeaderUser();
        window.dispatchEvent(new CustomEvent("zoro:auth", { detail: currentUser }));
      } else {
        errorBox.textContent = (res.data && res.data.error && res.data.error.message) || "Authentication failed.";
        errorBox.style.display = "block";
      }
    });
  }

  function openAuthModal(tab = "login") {
    const currentPath = window.location.pathname + window.location.search;
    const params = new URLSearchParams();
    if (currentPath && currentPath !== "/" && !currentPath.startsWith("/login")) {
      params.set("next", currentPath);
    }
    if (tab === "register") {
      params.set("mode", "register");
    }
    const qs = params.toString();
    window.location.assign(qs ? `/login?${qs}` : "/login");
  }

  let socialProvidersCache = null;

  /* Logo-only OAuth buttons: inline SVG per provider (no external images,
     no visible text). aria-label keeps the button accessible. Unknown
     provider ids fall back to a first-letter monogram, still logo-only. */
  const PROVIDER_LOGOS = {
    google:
      '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">' +
      '<path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"/>' +
      '<path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09C3.26 21.3 7.31 24 12 24z"/>' +
      '<path fill="#FBBC05" d="M5.27 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.98-3.09z"/>' +
      '<path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.98 3.09C6.22 6.86 8.87 4.75 12 4.75z"/>' +
      "</svg>",
    discord:
      '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">' +
      '<path fill="#fff" d="M20.317 4.37a19.79 19.79 0 0 0-4.885 1.515.074.074 0 0 0-.079.037c-.21.375-.444.865-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.475 17.933a.08.08 0 0 0 .032.031 19.98 19.98 0 0 0 5.593 1.534.077.077 0 0 0 .084-.045c.406-.652.773-1.348 1.098-2.075a.077.077 0 0 0-.026-.092 16.3 16.3 0 0 1-1.378-.659.077.077 0 0 1-.006-.13c.093-.072.186-.147.276-.221a.077.077 0 0 1 .086-.01 19.2 19.2 0 0 0 16.437 0 .077.077 0 0 1 .086.01c.09.074.183.149.276.221a.077.077 0 0 1-.006.13 16.5 16.5 0 0 1-1.378.659.077.077 0 0 0-.025.092c.325.727.692 1.423 1.098 2.075a.077.077 0 0 0 .084.044 19.97 19.97 0 0 0 5.588-1.534.08.08 0 0 0 .032-.032c.498-5.044-.838-9.422-3.557-13.524a.07.07 0 0 0-.032-.027ZM8.02 15.331c-1.183 0-2.157-1.086-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.095 2.157 2.419 0 1.333-.956 2.419-2.157 2.419Zm7.975 0c-1.183 0-2.157-1.086-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.095 2.157 2.419 0 1.333-.946 2.419-2.157 2.419Z"/>' +
      "</svg>",
    anilist:
      '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">' +
      '<path fill="#fff" fill-rule="evenodd" d="M12 2.8 20.5 21.2h-3.6l-1.6-3.9H8.7l-1.6 3.9H3.5L12 2.8Zm-2.5 11.4h5l-2.5-6-2.5 6Z"/>' +
      "</svg>",
    mal:
      '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">' +
      '<text x="12" y="17.5" text-anchor="middle" font-family="Outfit, Arial, sans-serif" font-size="15" font-weight="800" fill="#fff">M</text>' +
      "</svg>",
  };

  function providerLogoSvg(p) {
    const id = String(p.id || "").toLowerCase();
    if (PROVIDER_LOGOS[id]) return PROVIDER_LOGOS[id];
    const initial = escapeHtml(String(p.name || p.id || "?").charAt(0).toUpperCase());
    return (
      '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">' +
      '<text x="12" y="17.5" text-anchor="middle" font-family="Outfit, Arial, sans-serif" font-size="15" font-weight="800" fill="#fff">' +
      initial +
      "</text></svg>"
    );
  }

  async function renderSocialLogins(block, list) {
    if (!block || !list) return;
    if (socialProvidersCache === null) {
      const res = await api("/api/auth/providers");
      socialProvidersCache =
        res.ok && res.data && Array.isArray(res.data.providers) ? res.data.providers : [];
    }
    if (!socialProvidersCache.length) return; /* Block stays hidden. */
    const next = encodeURIComponent(window.location.pathname + window.location.search);
    list.innerHTML = socialProvidersCache
      .map(
        (p) =>
          `<a class="btn-social btn-social-${escapeHtml(p.id)}" href="/auth/${encodeURIComponent(p.id)}?next=${next}" aria-label="Continue with ${escapeHtml(p.name)}" title="Continue with ${escapeHtml(p.name)}">${providerLogoSvg(p)}</a>`
      )
      .join("");
    block.style.display = "block";
  }

  function updateMobileDrawerUser() {
    const acctEl = document.getElementById("mobile-drawer-account");
    if (!acctEl) return;
    if (!currentUser) {
      acctEl.hidden = true;
      acctEl.innerHTML = "";
      return;
    }
    const safeName = escapeHtml(currentUser.name || "User");
    acctEl.innerHTML = `
      <div class="mobile-drawer-account-user">${safeName}</div>
      <a class="mobile-drawer-link" href="/profile">Profile</a>
      <a class="mobile-drawer-link" href="/profile#continue">Continue Watching</a>
      <a class="mobile-drawer-link" href="/profile#watchlist">Watch List</a>
      <a class="mobile-drawer-link" href="/profile#history">History</a>
      <a class="mobile-drawer-link" href="/settings">Settings</a>
      <button type="button" class="mobile-drawer-link mobile-drawer-logout" id="drawer-logout-btn">Log Out</button>
    `;
    acctEl.hidden = false;

    const closeDrawer = () => {
      const backdrop = document.querySelector(".mobile-nav-backdrop");
      if (backdrop) backdrop.classList.remove("is-open");
      document.body.classList.remove("drawer-open");
    };

    acctEl.querySelectorAll("a.mobile-drawer-link").forEach((link) => {
      link.addEventListener("click", closeDrawer);
    });

    const drawerLogoutBtn = acctEl.querySelector("#drawer-logout-btn");
    if (drawerLogoutBtn) {
      drawerLogoutBtn.addEventListener("click", async () => {
        drawerLogoutBtn.disabled = true;
        closeDrawer();
        if (!await signOut()) drawerLogoutBtn.disabled = false;
      });
    }
  }

  function updateHeaderUser() {
    const slot = document.getElementById("header-user-slot");
    document.querySelectorAll('.header-nav a[href="/login"], .mobile-drawer-links a[href="/login"]').forEach((a) => {
      a.hidden = Boolean(currentUser);
    });
    updateMobileDrawerUser();
    if (!slot) return;
    let listLink = slot.parentElement?.querySelector("[data-guest-list]");
    if (!listLink) {
      listLink = document.createElement("a");
      listLink.className = "nav-link";
      listLink.href = "/my-list";
      listLink.dataset.guestList = "";
      listLink.textContent = "My List";
      if (location.pathname === "/my-list") {
        listLink.classList.add("active");
        listLink.setAttribute("aria-current", "page");
      }
      slot.before(listLink);
    }
    listLink.hidden = Boolean(currentUser);
    slot.removeAttribute("aria-busy");

    if (currentUser) {
      const toneCls = avatarToneClass(currentUser.avatarTone);
      const avatarSvg = animeAvatarSvg(currentUser.avatarTone);
      const safeName = escapeHtml(currentUser.name || "User");
      const safeEmail = escapeHtml(visibleUserEmail(currentUser.email));

      slot.innerHTML = `
        <button class="user-badge-btn" id="btn-user-profile" type="button" aria-haspopup="true" aria-expanded="false" aria-label="User Profile Menu">
          <span class="user-avatar-circle ${toneCls}" aria-hidden="true">${avatarSvg}</span>
          <span>${safeName}</span>
          <span class="user-caret">▼</span>
        </button>
        <div class="user-dropdown-menu" id="user-dropdown-menu" role="menu">
          <div class="user-dropdown-header">
            <div class="user-dropdown-name">${safeName}</div>
            ${safeEmail ? `<div class="user-dropdown-email">${safeEmail}</div>` : ""}
          </div>
          <div class="user-dropdown-divider"></div>
          <a href="/profile" class="user-dropdown-item" id="menu-item-profile" role="menuitem">
            <span class="user-dropdown-icon" aria-hidden="true">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
            </span>
            <span>Profile</span>
          </a>
          <a href="/profile#watchlist" class="user-dropdown-item" id="menu-item-mylist" role="menuitem">
            <span class="user-dropdown-icon" aria-hidden="true">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/></svg>
            </span>
            <span>My List</span>
          </a>
          <a href="/settings" class="user-dropdown-item" id="menu-item-settings" role="menuitem">
            <span class="user-dropdown-icon" aria-hidden="true">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
            </span>
            <span>Settings</span>
          </a>
          <div class="user-dropdown-divider"></div>
          <button type="button" class="user-dropdown-item user-dropdown-logout" id="menu-item-logout" role="menuitem">
            <span class="user-dropdown-icon" aria-hidden="true">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
            </span>
            <span>Log Out</span>
          </button>
        </div>
      `;

      const btnProfile = slot.querySelector("#btn-user-profile");
      const dropdown = slot.querySelector("#user-dropdown-menu");

      function openMenu() {
        if (!dropdown || !btnProfile) return;
        const header = document.querySelector(".zoro-header");
        if (header) header.classList.remove("mobile-search-open");
        const mobileSearchBtn = document.getElementById("btn-mobile-search");
        if (mobileSearchBtn) mobileSearchBtn.setAttribute("aria-expanded", "false");
        const searchDropdown = document.getElementById("zoro-search-dropdown");
        if (searchDropdown) searchDropdown.classList.remove("is-open");
        const drawerBackdrop = document.querySelector(".mobile-nav-backdrop");
        if (drawerBackdrop) drawerBackdrop.classList.remove("is-open");
        document.body.classList.remove("drawer-open");
        dropdown.classList.add("is-open");
        btnProfile.setAttribute("aria-expanded", "true");
      }

      function closeMenu() {
        if (!dropdown || !btnProfile) return;
        dropdown.classList.remove("is-open");
        btnProfile.setAttribute("aria-expanded", "false");
      }

      function toggleMenu(e) {
        if (e) e.stopPropagation();
        if (dropdown && dropdown.classList.contains("is-open")) {
          closeMenu();
        } else {
          openMenu();
        }
      }

      if (btnProfile) btnProfile.addEventListener("click", toggleMenu);

      const profileItem = slot.querySelector("#menu-item-profile");
      if (profileItem) {
        profileItem.addEventListener("click", () => {
          closeMenu();
        });
      }

      const myListBtn = slot.querySelector("#menu-item-mylist");
      if (myListBtn) {
        myListBtn.addEventListener("click", () => {
          closeMenu();
        });
      }

      const settingsItem = slot.querySelector("#menu-item-settings");
      if (settingsItem) {
        settingsItem.addEventListener("click", () => {
          closeMenu();
        });
      }

      const logoutBtn = slot.querySelector("#menu-item-logout");
      if (logoutBtn) {
        logoutBtn.addEventListener("click", async (e) => {
          e.preventDefault();
          closeMenu();
          await signOut();
        });
      }

      // Close on outside click
      const handleOutsideClick = (e) => {
        if (!slot.contains(e.target)) {
          closeMenu();
        }
      };
      // Close on Escape
      const handleEscape = (e) => {
        if (e.key === "Escape") {
          closeMenu();
        }
      };

      if (slot._outsideHandler) document.removeEventListener("click", slot._outsideHandler);
      if (slot._escapeHandler) document.removeEventListener("keydown", slot._escapeHandler);
      slot._outsideHandler = handleOutsideClick;
      slot._escapeHandler = handleEscape;
      document.addEventListener("click", handleOutsideClick);
      document.addEventListener("keydown", handleEscape);
    } else {
      if (slot._outsideHandler) document.removeEventListener("click", slot._outsideHandler);
      if (slot._escapeHandler) document.removeEventListener("keydown", slot._escapeHandler);
      const currentPath = window.location.pathname + window.location.search;
      const loginHref = currentPath && currentPath !== "/" && !currentPath.startsWith("/login")
        ? `/login?next=${encodeURIComponent(currentPath)}`
        : "/login";
      slot.innerHTML = `
        <a class="btn-zoro-primary btn-signin-link" id="btn-open-signin" href="${loginHref}">Sign In</a>
      `;
    }
  }

  async function checkAuthSession() {
    const res = await api("/api/auth/me");
    confirmedAge = res.data?.ageConfirmed === true;
    accountListPublic = res.data?.watchlistPublic === true;
    if (res.ok && res.data && res.data.user) {
      currentUser = res.data.user;
      if (res.data.passwordUpgradeRequired) showToast("Your current password needs an upgrade. Choose a unique passphrase in Profile.", "!", 6500);
      if (res.data.titleLang === "en" || res.data.titleLang === "jp") applyTitleLang(res.data.titleLang);
    } else {
      currentUser = null;
    }
    updateHeaderUser();
    return res;
  }

  // Shared type-ahead for the site header search.
  function attachLiveSearch(input, dropdown, options = {}) {
    const form = options.form || null;
    let debounceTimer = null;
    let searchToken = 0;
    let activeIndex = -1;

    dropdown.setAttribute("role", "listbox");

    function getResultItems() {
      return Array.from(dropdown.querySelectorAll(".search-result-item"));
    }

    function setActiveItem(nextIdx) {
      const items = getResultItems();
      items.forEach((el) => {
        el.classList.remove("is-active");
        el.setAttribute("aria-selected", "false");
      });
      if (!items.length || nextIdx < 0) {
        activeIndex = -1;
        return;
      }
      const wrapped = ((nextIdx % items.length) + items.length) % items.length;
      activeIndex = wrapped;
      const activeEl = items[activeIndex];
      activeEl.classList.add("is-active");
      activeEl.setAttribute("aria-selected", "true");
      if (typeof activeEl.scrollIntoView === "function") {
        activeEl.scrollIntoView({ block: "nearest" });
      }
    }

    function closeDropdown() {
      ++searchToken;
      clearTimeout(debounceTimer);
      dropdown.classList.remove("is-open");
      dropdown.innerHTML = "";
      activeIndex = -1;
    }

    input.addEventListener("input", () => {
      const q = input.value.trim();
      closeDropdown();

      if (!q) return;

      if (q.length < 2) {
        dropdown.innerHTML = `<div class="search-dropdown-msg">Type at least 2 characters</div>`;
        dropdown.classList.add("is-open");
        return;
      }

      dropdown.innerHTML = `<div class="search-dropdown-msg">Searching…</div>`;
      dropdown.classList.add("is-open");

      const token = ++searchToken;
      /* 500ms, not 300ms: each unique query costs one AniList call against a
         budget shared by the whole site, so a slower debounce lets a whole
         title be typed before any request goes out. */
      debounceTimer = setTimeout(() => runSearch(q, token), 500);
    });

    function relatedChipsHtml(terms) {
      if (!terms || !terms.length) return "";
      return `<div class="search-related-row" aria-label="Related genres"><span class="search-related-label">Related</span><div class="search-related-chips">${terms.map((term) => `<a class="search-related-chip" href="browse?genre=${encodeURIComponent(term)}">${escapeHtml(term)}</a>`).join("")}</div></div>`;
    }

    function wireRetryButton() {
      const retryBtn = dropdown.querySelector(".search-retry-btn");
      if (!retryBtn) return;
      retryBtn.addEventListener("click", (e) => {
        /* The click replaces the dropdown's HTML, detaching this button
           before the event reaches the document-level outside-click handler;
           without stopPropagation that handler would close the freshly
           reopened search. */
        e.preventDefault();
        e.stopPropagation();
        const next = input.value.trim();
        if (next.length < 2) return;
        dropdown.innerHTML = `<div class="search-dropdown-msg">Searching…</div>`;
        dropdown.classList.add("is-open");
        runSearch(next, ++searchToken);
      });
    }

    function showSearchBusy(retryAfterMs) {
      const wait = Number(retryAfterMs) > 0
        ? ` Try again in about ${Math.ceil(Number(retryAfterMs) / 1000)}s.`
        : "";
      dropdown.innerHTML = `<div class="search-dropdown-msg search-dropdown-busy">Live search is busy right now.${wait} <button type="button" class="search-retry-btn">Retry</button></div>`;
      wireRetryButton();
      activeIndex = -1;
      dropdown.classList.add("is-open");
    }

    async function runSearch(q, token) {
      const res = await api(`/api/search?q=${encodeURIComponent(q)}&page=1&grouped=1`);

      if (token !== searchToken) return;

      const rawLocal = (res.ok && res.data && Array.isArray(res.data.local)) ? res.data.local : [];
      const rawMore = (res.ok && res.data && Array.isArray(res.data.results)) ? res.data.results : [];
      const liveAvailable = !!(res.ok && res.data && res.data.liveAvailable !== false);

      /* Degraded mode: the live catalog is busy/rate-limited. Show any library
         matches with an honest note; if there are none, offer Retry instead of
         the misleading "No anime found". */
      if (!res.ok || !liveAvailable) {
        let localTitles = rankSearchResults(rawLocal, q).slice(0, 4);
        if (!localTitles.length) {
          const localRes = await api(`/api/titles?q=${encodeURIComponent(q)}&limit=6`);
          if (token !== searchToken) return;
          const rawFallback = (localRes.ok && localRes.data && Array.isArray(localRes.data.titles))
            ? localRes.data.titles : [];
          localTitles = rankSearchResults(rawFallback, q).slice(0, 4);
        }
        if (localTitles.length) {
          dropdown.innerHTML =
            `<div class="search-dropdown-busy">Live results are temporarily unavailable — showing library matches. <button type="button" class="search-retry-btn">Retry</button></div>` +
            localTitles.map((t) => searchRowHtml(t, detailHref(t.slug), q)).join("") +
            relatedChipsHtml(relatedSearchTerms(localTitles, q));
          wireRetryButton();
          activeIndex = -1;
          dropdown.classList.add("is-open");
          return;
        }
        showSearchBusy(res.ok && res.data ? res.data.retryAfterMs : 0);
        return;
      }

      const local = rankSearchResults(rawLocal, q).slice(0, 4);
      const more = rankSearchResults(rawMore, q).slice(0, 6);
      const apiRelated = (res.data && Array.isArray(res.data.related))
        ? res.data.related.filter((g) => typeof g === "string" && g.trim()).slice(0, 6)
        : null;
      const relatedGenres = (apiRelated && apiRelated.length)
        ? apiRelated
        : relatedSearchTerms([...local, ...more], q);

      if (!local.length && !more.length) {
        dropdown.innerHTML = `<div class="search-dropdown-msg search-dropdown-empty">No anime found for "${escapeHtml(q)}"</div>`;
        activeIndex = -1;
        dropdown.classList.add("is-open");
        return;
      }

      dropdown.innerHTML =
        (local.length
          ? `<div class="search-group-label">On AniFlick</div>` + local.map((t) => searchRowHtml(t, detailHref(t.slug), q)).join("")
          : "") +
        (more.length
          ? `<div class="search-group-label">More results</div>` + more.map((t) => searchRowHtml(t, liveDetailHref(t), q)).join("")
          : "") +
        relatedChipsHtml(relatedGenres);
      activeIndex = -1;
      dropdown.classList.add("is-open");
    }

    // Close dropdown on outside click
    document.addEventListener("click", (e) => {
      if (input.contains(e.target) || dropdown.contains(e.target)) return;
      closeDropdown();
      if (typeof options.onOutsideClick === "function") options.onOutsideClick(e);
    });

    function submitSearch() {
      const q = input.value.trim();
      if (!q) return;
      closeDropdown();
      if (typeof options.onSubmit === "function") options.onSubmit(q);
    }

    input.addEventListener("keydown", (e) => {
      const isOpen = dropdown.classList.contains("is-open");
      const items = isOpen ? getResultItems() : [];
      if (e.key === "ArrowDown") {
        if (!items.length) return;
        e.preventDefault();
        setActiveItem(activeIndex < 0 ? 0 : activeIndex + 1);
      } else if (e.key === "ArrowUp") {
        if (!items.length) return;
        e.preventDefault();
        setActiveItem(activeIndex < 0 ? items.length - 1 : activeIndex - 1);
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (isOpen && activeIndex >= 0 && items[activeIndex]) {
          const href = items[activeIndex].getAttribute("href");
          if (href) {
            window.location.href = href;
            return;
          }
        }
        submitSearch();
      } else if (e.key === "Escape") {
        closeDropdown();
        input.value = "";
        input.blur();
        if (typeof options.onEscape === "function") options.onEscape();
      }
    });

    // Submit on search button click
    const searchBtn = options.button || (input.parentElement ? input.parentElement.querySelector(".search-btn") : null);
    if (searchBtn) {
      searchBtn.addEventListener("click", (e) => {
        e.preventDefault();
        submitSearch();
      });
    }

    if (form) {
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        submitSearch();
      });
    }

    return { closeDropdown, submitSearch };
  }

  function initSearch() {
    const input = document.getElementById("zoro-search-input");
    const dropdown = document.getElementById("zoro-search-dropdown");
    if (!input || !dropdown) return;

    const header = document.querySelector(".zoro-header");
    const headerActions = header ? header.querySelector(".header-actions") : null;
    const searchWrapper = input.closest(".search-wrapper");
    let mobileSearchBtn = document.getElementById("btn-mobile-search");
    let headerSearch = null;

    if (header && headerActions && !mobileSearchBtn) {
      mobileSearchBtn = document.createElement("button");
      mobileSearchBtn.type = "button";
      mobileSearchBtn.id = "btn-mobile-search";
      mobileSearchBtn.className = "icon-action-btn mobile-search-toggle";
      mobileSearchBtn.setAttribute("aria-label", "Toggle Search");
      mobileSearchBtn.setAttribute("aria-expanded", "false");
      if (searchWrapper?.id) mobileSearchBtn.setAttribute("aria-controls", searchWrapper.id);
      mobileSearchBtn.innerHTML =
        '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>';
      const userSlot = document.getElementById("header-user-slot");
      if (userSlot && userSlot.parentElement === headerActions) {
        headerActions.insertBefore(mobileSearchBtn, userSlot);
      } else {
        headerActions.appendChild(mobileSearchBtn);
      }

      mobileSearchBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const nextOpen = !header.classList.contains("mobile-search-open");
        header.classList.toggle("mobile-search-open", nextOpen);
        mobileSearchBtn.setAttribute("aria-expanded", nextOpen ? "true" : "false");
        if (nextOpen) {
          input.focus();
        } else {
          if (headerSearch) headerSearch.closeDropdown();
          closeMobileSearch();
        }
      });
    }

    function closeMobileSearch() {
      if (header) header.classList.remove("mobile-search-open");
      if (mobileSearchBtn) mobileSearchBtn.setAttribute("aria-expanded", "false");
    }

    headerSearch = attachLiveSearch(input, dropdown, {
      form: input.form,
      onOutsideClick: (e) => {
        if (
          searchWrapper &&
          !searchWrapper.contains(e.target) &&
          (!mobileSearchBtn || !mobileSearchBtn.contains(e.target))
        ) {
          closeMobileSearch();
        }
      },
      onEscape: () => {
        const wasOpen = header?.classList.contains("mobile-search-open");
        closeMobileSearch();
        if (wasOpen) mobileSearchBtn?.focus();
      },
      onSubmit: (q) => {
        const isBrowsePage = window.location.pathname.endsWith("browse") || window.location.pathname.endsWith("/browse");
        if (isBrowsePage) {
          const url = new URL(window.location);
          url.searchParams.set("q", q);
          window.history.replaceState({}, "", url.toString());
          if (typeof window.__onSearchLiveFilter === "function") {
            window.__onSearchLiveFilter(q);
          }
        } else {
          window.location.href = `/browse?q=${encodeURIComponent(q)}`;
        }
      },
    });
  }

  async function initSpotlightSlider() {
    const sliderContainer = document.getElementById("spotlight-slider-container");
    if (!sliderContainer) return;

    let currentSlide = 0;
    let rendered = false;
    const pendingDirs = [];
    let autoInterval = null;
    let drainTimer = null;

    function applyBackdrop(slide) {
      if (!slide || slide.dataset.backdropLoaded === "true") return;
      const poster = slide.dataset.poster;
      if (!poster) return;
      slide.dataset.backdropLoaded = "true";
      const backdrop = slide.querySelector(".spotlight-backdrop");
      if (backdrop && backdrop.tagName !== "IMG") backdrop.style.backgroundImage = `url('${poster}')`;
    }

    function goToSlide(n) {
      const slides = sliderContainer.querySelectorAll(".spotlight-slide");
      if (!slides.length) return;
      currentSlide = ((n % slides.length) + slides.length) % slides.length;
      slides.forEach((slide, index) => {
        slide.classList.toggle("is-active", index === currentSlide);
        slide.inert = index !== currentSlide;
      });
      applyBackdrop(slides[currentSlide]);
    }

    const carousel = sliderContainer.closest(".spotlight-hero") || sliderContainer;
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const playToggle = document.getElementById("spotlight-rotation");
    let wantsRotation = !reduceMotion?.matches;
    function startAutoRotate() {
      clearInterval(autoInterval);
      if (!wantsRotation || document.hidden || carousel.matches(":hover") ||
          carousel.contains(document.activeElement) || sliderContainer.children.length < 2) return;
      autoInterval = setInterval(() => goToSlide(currentSlide + 1), 6000);
    }
    function syncRotationButton() {
      if (playToggle) playToggle.textContent = wantsRotation ? "Pause slides" : "Play slides";
      startAutoRotate();
    }
    playToggle?.addEventListener("click", () => {
      wantsRotation = !wantsRotation;
      syncRotationButton();
    });
    reduceMotion?.addEventListener?.("change", (event) => {
      if (event.matches) {
        wantsRotation = false;
        syncRotationButton();
      }
    });
    document.addEventListener("visibilitychange", startAutoRotate);
    carousel.addEventListener("mouseenter", startAutoRotate);
    carousel.addEventListener("mouseleave", startAutoRotate);
    carousel.addEventListener("focusin", startAutoRotate);
    carousel.addEventListener("focusout", () => setTimeout(startAutoRotate, 0));
    function manualGoTo(n) {
      goToSlide(n);
      startAutoRotate();
    }

    function drainPending() {
      drainTimer = null;
      if (!pendingDirs.length) return;
      manualGoTo(currentSlide + pendingDirs.shift());
      if (pendingDirs.length) drainTimer = setTimeout(drainPending, 150);
    }
    function onArrow(dir) {
      if (!rendered) {
        pendingDirs.push(dir);
        return;
      }
      manualGoTo(currentSlide + dir);
    }
    const prevBtn = document.getElementById("spotlight-prev");
    const nextBtn = document.getElementById("spotlight-next");
    if (prevBtn) prevBtn.addEventListener("click", () => onArrow(-1));
    if (nextBtn) nextBtn.addEventListener("click", () => onArrow(1));
    let titles = [];
    const liveRes = await api("/api/browse?sort=trending&perPage=8&page=1");
    if (liveRes.ok && liveRes.data && Array.isArray(liveRes.data.results) && liveRes.data.results.length > 0) {
      titles = liveRes.data.results.slice(0, 8);
    } else {
      const fallbackRes = await fetchTitles(18);
      if (fallbackRes.ok && fallbackRes.data && Array.isArray(fallbackRes.data.titles) && fallbackRes.data.titles.length > 0) {
        titles = fallbackRes.data.titles;
      }
    }
    if (!titles.length) {
      rendered = true;
      const staticSlide = sliderContainer.querySelector(".spotlight-slide");
      if (staticSlide) {
        staticSlide.removeAttribute("aria-busy");
        const rankEl = staticSlide.querySelector(".spotlight-rank");
        const titleEl = staticSlide.querySelector(".spotlight-title");
        const descEl = staticSlide.querySelector(".spotlight-desc");
        if (rankEl) rankEl.textContent = "Spotlight";
        if (titleEl) titleEl.textContent = "Featured Anime";
        if (descEl) descEl.textContent = "Trending spotlight is temporarily unavailable. Browse the catalog below.";
      }
      applyBackdrop(staticSlide);
      startAutoRotate();
      if (pendingDirs.length) drainTimer = setTimeout(drainPending, 150);
      return;
    }

    sliderContainer.innerHTML = titles
      .map((t, idx) => {
        const slug = t.slug || t.catalogSlug || null;
        const dHref = slug ? detailHref(slug) : liveDetailHref(t);
        const wHref = slug ? watchHref(slug, 1) : liveWatchHref(t, 1);
        const typeLabel = slug && t.kind ? t.kind : liveFormatLabel(t);
        const metaBits = [t.year, t.runtimeMin ? `${t.runtimeMin}m` : null].filter(Boolean).join(" • ");
        const name = displayTitleName(t);
        return `
        <div class="spotlight-slide ${idx === 0 ? "is-active" : ""}" data-index="${idx}" data-poster="${escapeHtml(bannerOf(t))}">
          ${idx === 0
            ? `<img class="spotlight-backdrop" src="${escapeHtml(bannerOf(t))}" alt="" fetchpriority="high" width="1280" height="720" ${livePosterAttrs(true)}>`
            : '<div class="spotlight-backdrop spotlight-backdrop-default"></div>'}
          <div class="spotlight-overlay"></div>
          <div class="spotlight-content">
            <span class="spotlight-rank">🔥 #${idx + 1} Spotlight</span>
            <h2 class="spotlight-title"><a class="spotlight-title-link" href="${dHref}" ${titleDataAttrs(t)}>${escapeHtml(name)}</a></h2>
            <div class="spotlight-badges">
              ${audioBadges(t)}
              ${multiAudioDetailBadge(t)}
              ${eighteenBadge(t)}
              <span class="badge badge-type">${escapeHtml(typeLabel)}</span>
              <span class="badge badge-hd">HD</span>
              ${metaBits ? `<span class="spotlight-runtime-meta">${escapeHtml(metaBits)}</span>` : ""}
            </div>
            <p class="spotlight-desc">${escapeHtml(truncateWords(t.synopsis || t.tagline || "", 200))}</p>
            <div class="spotlight-actions">
              ${isUpcoming(t) ? `<span>${escapeHtml(upcomingLabel(t))}</span>` : `<a class="btn-watch-now" href="${wHref}">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5z"/></svg>
                Watch Now
              </a>`}
              <a class="btn-detail" href="${dHref}">+ Detail</a>
            </div>
          </div>
        </div>
      `;
      })
      .join("");

    currentSlide = 0;
    rendered = true;
    goToSlide(0);
    if (playToggle) playToggle.hidden = titles.length < 2;
    syncRotationButton();
    
    if (pendingDirs.length) drainTimer = setTimeout(drainPending, 150);
  }

  let continueRailRequest = 0;
  function viewerCanResume(position, duration) {
    const d = Number(duration) > 0 ? Number(duration) : 1440;
    return Number(position) >= 5 && Number(position) < d - 20 && Number(position) / d < 0.90;
  }

  function viewerResumeEpisode(key, remote, maxEpisodes) {
    function valid(ep, position, duration) {
      return Number.isSafeInteger(ep) && ep > 0 && (!maxEpisodes || ep <= maxEpisodes)
        && viewerCanResume(position, duration);
    }
    if (remote && valid(Number(remote.episode_num), remote.position_sec, remote.duration_sec)) return Number(remote.episode_num);
    try {
      const entries = JSON.parse(localStorage.getItem(accountStorageKey("av_zoko_progress")) || "{}");
      const prefix = key + ":";
      return Object.entries(entries).filter(([id, record]) => id.startsWith(prefix) && record
          && valid(Number(id.slice(prefix.length)), record.t, record.d))
        .sort(([, a], [, b]) => (Number(b.at) || 0) - (Number(a.at) || 0))
        .map(([id]) => Number(id.slice(prefix.length)))[0] || null;
    } catch {
      return null;
    }
  }

  function viewerSetWatchCta(link, episode, href, resume) {
    link.href = href;
    const label = document.getElementById("viewer-detail-cta");
    if (label) label.textContent = `${resume ? "Resume" : "Watch"} Episode ${episode}`;
  }

  /* Continue Watching used to appear out of nowhere AFTER the rail below it had
     painted, pushing the whole page down ~230px. A returning viewer (the only
     one who can have a rail) now gets placeholder cards at the reserved height,
     so the real cards drop into the same space. */
  const LS_CW_HINT_KEY = "av_cw_hint";

  function continueWatchingExpected() {
    try {
      return localStorage.getItem(LS_CW_HINT_KEY) === "1";
    } catch {
      return false;
    }
  }

  function markContinueWatchingExpected() {
    try {
      localStorage.setItem(LS_CW_HINT_KEY, "1");
    } catch {}
  }

  function renderContinueWatchingSkeleton(section, row) {
    if (!section || !row || !continueWatchingExpected()) return;
    if (row.querySelector(".zoro-card")) return;
    row.innerHTML = Array.from({ length: 6 }, () => `
      <div class="zoro-card continue-card-skeleton" aria-hidden="true">
        <div class="zoro-card-poster skeleton-shimmer"></div>
        <div class="zoro-card-info">
          <div class="skeleton-line skeleton-shimmer skeleton-w-85"></div>
          <div class="skeleton-line skeleton-shimmer skeleton-w-55"></div>
        </div>
      </div>`).join("");
    section.hidden = false;
    section.style.display = "";
  }

  async function initContinueWatchingRail() {
    const section = document.getElementById("continue-watching-section");
    if (!section) return;
    const row = document.getElementById("continue-watching-row");
    if (!row) return;
    renderContinueWatchingSkeleton(section, row);

    const ticket = ++continueRailRequest;
    function formatSec(s) {
      /* Delegates to the ONE shared formatter (0:25 / 1:46:31). */
      return formatDuration(s);
    }
    function escapeText(str) {
      if (!str) return "";
      return String(str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }
    function buildItemResumeHref(item) {
      const ep = Number(item.episodeNum) || 1;
      const t = Math.floor(Number(item.positionSec) || 0);
      const tParam = t >= 5 ? `&t=${t}` : "";
      if (item.liveId) {
        return `watch?live=${encodeURIComponent(item.liveId)}&ep=${encodeURIComponent(ep)}${tParam}`;
      }
      return `watch?slug=${encodeURIComponent(item.slug)}&ep=${encodeURIComponent(ep)}${tParam}`;
    }
    function dedupeContinueItems(items) {
      if (!Array.isArray(items) || items.length <= 1) return Array.isArray(items) ? items : [];
      const pickBetter = (a, b) => {
        const aTime = Number(a.updatedAt) || 0;
        const bTime = Number(b.updatedAt) || 0;
        if (bTime !== aTime) return bTime > aTime ? b : a;
        const aEp = Number(a.episodeNum) || 0;
        const bEp = Number(b.episodeNum) || 0;
        if (bEp !== aEp) return bEp > aEp ? b : a;
        const aPos = Number(a.positionSec) || 0;
        const bPos = Number(b.positionSec) || 0;
        if (bPos !== aPos) return bPos > aPos ? b : a;
        return b.slug && !a.slug ? b : a;
      };
      const identityOf = (item) => {
        const ani = Number(item && item.anilistId);
        if (ani > 0) return `anilist:${ani}`;
        const live = Number(item && item.liveId);
        if (live > 0) return `anilist:${live}`;
        const mal = Number(item && item.malId);
        if (mal > 0) return `mal:${mal}`;
        if (item && item.slug) return `slug:${String(item.slug).trim().toLowerCase()}`;
        return `title:${String((item && item.titleName) || "").trim().toLowerCase()}`;
      };
      const titleEpOf = (item) => {
        const name = String((item && item.titleName) || "").trim().toLowerCase();
        if (!name) return "";
        return `${name}::${Number(item && item.episodeNum) || 1}`;
      };
      const result = [];
      const byId = new Map();
      const byTitleEp = new Map();
      for (const item of items) {
        if (!item) continue;
        const idKey = identityOf(item);
        const teKey = titleEpOf(item);
        let idx = byId.get(idKey);
        if (idx === undefined && teKey) idx = byTitleEp.get(teKey);
        if (idx === undefined) {
          idx = result.length;
          result.push(item);
          byId.set(idKey, idx);
          if (teKey) byTitleEp.set(teKey, idx);
        } else {
          const winner = pickBetter(result[idx], item);
          if (item.progressKeys) winner.progressKeys = [...(result[idx].progressKeys || []), ...item.progressKeys];
          result[idx] = winner;
          byId.set(idKey, idx);
          byId.set(identityOf(winner), idx);
          if (teKey) byTitleEp.set(teKey, idx);
        }
      }
      return result;
    }

    const viewAll = document.getElementById("continue-view-all");
    const all = section.dataset.viewAll === "true";
    const clear = document.getElementById("continue-clear");
    if (viewAll && currentUser) viewAll.href = "/profile#continue";
    if (clear) clear.onclick = () => {
      removeGuestProgress();
      initContinueWatchingRail();
    };

    function renderContinueItems(rawItems) {
      const unique = dedupeContinueItems(rawItems);
      const items = all ? unique : unique.slice(0, 12);
      if (clear) clear.hidden = Boolean(currentUser) || !items.length;
      row.innerHTML = items
        .map((item, index) => {
          const poster = item.cover || COVER_FALLBACK;
          /* EN/JP aware: the rail follows the same title-language toggle as
             every other shelf, and the poster alt text follows it too. */
          const nameEn = titleEnOf(item) || item.slug || `Anime #${item.liveId || ""}`;
          const nameJp = titleJpOf(item) || nameEn;
          const safeEn = escapeText(nameEn);
          const safeJp = escapeText(nameJp);
          const safeName = getTitleLang() === "jp" ? safeJp : safeEn;
          const epNum = item.episodeNum || 1;
          const detailLink = item.liveId
            ? `detail?live=${encodeURIComponent(item.liveId)}`
            : detailHref(item.slug);
          const resumeHref = buildItemResumeHref(item);
          const posSec = Math.floor(Number(item.positionSec) || 0);
          const durSec = Math.floor(Number(item.durationSec) || 0);
          const pct = Math.min(100, Math.max(0, typeof item.percent === "number"
            ? item.percent
            : (durSec > 0 ? Math.round((posSec / durSec) * 100) : 0)));
          const timeLabel = durSec > 0 ? `${formatSec(posSec)} / ${formatSec(durSec)}` : `${formatSec(posSec)} (${pct}%)`;

          return `
            <div class="zoro-card" data-slug="${escapeText(item.slug || `live-${item.liveId}`)}">
              <a class="zoro-card-poster" href="${detailLink}">
                <img src="${poster}" alt="${safeName}" data-alt-en="${safeEn}" data-alt-jp="${safeJp}" loading="lazy" decoding="async" fetchpriority="low" ${livePosterAttrs()}>
                <div class="zoro-play-overlay">
                  <div class="zoro-play-circle">▶</div>
                </div>
                ${multiAudioBadge(item)}
                <div class="zoro-poster-badges">
                  <div class="badges-left">
                    ${subCount(item) ? subBadge(item) : ""}
                  </div>
                </div>
              </a>
              <div class="zoro-card-info">
                <a class="zoro-card-title" href="${detailLink}" title="${safeName}" data-title-en="${safeEn}" data-title-jp="${safeJp}">${safeName}</a>
                <div class="zoro-card-submeta continue-card-submeta">
                  <span>Ep ${epNum}</span> • <span>${timeLabel}</span>
                </div>
                <div class="progress-track-zoro continue-progress-track" title="${timeLabel} (${pct}%)">
                  <div class="progress-fill-zoro" data-progress="${pct}"></div>
                </div>
                <a class="btn-zoro-primary btn-continue-resume" href="${resumeHref}">
                  ▶ Resume
                </a>
                ${item.progressKeys ? `<button type="button" class="btn-zoro-secondary" data-remove-progress="${index}" aria-label="Remove ${safeName} from Continue Watching">Remove</button>` : ""}
              </div>
            </div>
          `;
        })
        .join("");

      row.querySelectorAll("[data-remove-progress]").forEach((button) => {
        button.onclick = () => {
          removeGuestProgress([items[Number(button.dataset.removeProgress)]]);
          initContinueWatchingRail();
        };
      });
      row.querySelectorAll(".progress-fill-zoro[data-progress]").forEach((el) => {
        el.style.width = `${el.dataset.progress}%`;
      });

      section.hidden = false;
      section.style.display = "";
    }

    if (!currentUser) {
      let localItems = [];
      try {
        const entries = JSON.parse(localStorage.getItem(accountStorageKey("av_zoko_progress")) || "{}");
        const byKey = new Map();
        for (const [entryKey, record] of Object.entries(entries)) {
          if (!/^[-a-z0-9]+:[1-9]\d*$/i.test(entryKey) || !record || !viewerCanResume(record.t, record.d)) continue;
          const idx = entryKey.lastIndexOf(":");
          const key = entryKey.slice(0, idx);
          const epNum = Number(entryKey.slice(idx + 1));
          const prev = byKey.get(key);
          if (!prev || (Number(record.at) || 0) > prev.updatedAt) {
            const live = key.match(/^live-([1-9]\d*)$/);
            const dur = Number(record.d) > 0 ? Number(record.d) : 1440;
            const pos = Number(record.t) || 0;
            byKey.set(key, {
              slug: live ? null : key,
              progressKeys: [key],
              liveId: live ? live[1] : null,
              anilistId: Number(record.anilistId) > 0 ? Number(record.anilistId) : (live ? Number(live[1]) : null),
              malId: Number(record.malId) > 0 ? Number(record.malId) : null,
              titleName: record.title || null,
              episodeNum: epNum,
              positionSec: pos,
              durationSec: dur,
              percent: Math.min(100, Math.round((pos / dur) * 100)),
              updatedAt: Number(record.at) || 0,
              cover: record.cover || null,
            });
          }
        }
        localItems = Array.from(byKey.values()).sort((a, b) => b.updatedAt - a.updatedAt);
      } catch { /* Local progress can be unavailable in private browsing. */ }

      if (localItems.length === 0) {
        section.hidden = !all;
        section.style.display = all ? "" : "none";
        row.innerHTML = all ? "<p>No episodes in Continue Watching.</p>" : "";
        if (clear) clear.hidden = true;
        return;
      }

      // Hydrate missing metadata (e.g. legacy localStorage entries without title/cover/anilistId)
      const missing = localItems.filter((it) => !confirmedAge || !it.titleName || !it.cover || (localItems.length > 1 && !it.anilistId && !it.liveId));
      if (missing.length > 0) {
        await Promise.all(missing.map(async (it) => {
          try {
            const url = it.liveId
              ? `/api/live/${encodeURIComponent(it.liveId)}`
              : `/api/titles/${encodeURIComponent(it.slug)}`;
            const res = await api(url);
            if (res.ok && res.data && res.data.title) {
              const t = res.data.title;
              it.ageAllowed = t.is18plus !== true;
              it.titleName = it.titleName || displayTitleName(t);
              it.cover = it.cover || t.cover || t.coverLocal || t.banner || t.bannerLocal || null;
              if (!it.anilistId && Number(t.anilistId) > 0) it.anilistId = Number(t.anilistId);
              if (!it.malId && Number(t.malId) > 0) it.malId = Number(t.malId);
            }
          } catch {}
        }));
        if (ticket !== continueRailRequest) return;
      }

      renderContinueItems(confirmedAge ? localItems : localItems.filter(item => item.ageAllowed === true));
      return;
    }

    try {
      const res = await api("/api/progress/continue");
      if (ticket !== continueRailRequest) return;
      if (!res.ok || !res.data || !Array.isArray(res.data.items) || res.data.items.length === 0) {
        section.hidden = true;
        section.style.display = "none";
        row.innerHTML = "";
        return;
      }

      renderContinueItems(res.data.items);
    } catch (err) {
      if (ticket !== continueRailRequest) return;
      console.error("Failed to load continue watching rail:", err);
      section.hidden = true;
      section.style.display = "none";
    }
  }

  window.addEventListener("zoro:auth", () => {
    initContinueWatchingRail();
  });

  async function initHomeCatalogColumns() {
    const airingList = document.getElementById("col-airing-list");
    const popularList = document.getElementById("col-popular-list");
    const favoriteList = document.getElementById("col-favorite-list");
    const completedList = document.getElementById("col-completed-list");

    for (const list of [airingList, popularList, favoriteList, completedList]) {
      if (list && !list.querySelector(".col-item")) {
        list.innerHTML = Array.from({ length: 5 }, () => `
          <div class="col-item col-item-skeleton" aria-hidden="true">
            <div class="col-thumb skeleton-shimmer"></div>
            <div class="col-item-details">
              <div class="skeleton-line skeleton-shimmer skeleton-w-90"></div>
              <div class="skeleton-line skeleton-shimmer skeleton-w-55"></div>
            </div>
          </div>
        `).join("");
      }
    }

    const res = await fetchTitles(18);
    if (!res.ok || !res.data || !res.data.titles) return;
    const allTitles = res.data.titles;

    function renderColItems(container, items) {
      if (!container) return;
      container.innerHTML = items.map((t) => {
        const name = displayTitleName(t);
        return `
        <a class="col-item" href="${detailHref(t.slug)}">
          <img class="col-thumb" src="${escapeHtml(coverOf(t))}" alt="${escapeHtml(name)}" loading="lazy" decoding="async" fetchpriority="low" ${livePosterAttrs()}>
          <div class="col-item-details">
            <div class="col-item-title" title="${escapeHtml(name)}" ${titleDataAttrs(t)}>${escapeHtml(name)}</div>
            <div class="col-item-meta">
              ${subBadge(t)}
              ${dubBadge(t)}
              ${multiAudioInlineBadge(t)}
            </div>
          </div>
        </a>
      `;
      }).join("");
    }

    renderColItems(airingList, allTitles.slice(0, 5));
    renderColItems(popularList, allTitles.slice(5, 10));
    renderColItems(favoriteList, allTitles.slice(10, 15));
    renderColItems(completedList, allTitles.slice(3, 8));
  }

  const TOP_TEN_TABS = [
    { sort: "trending", label: "Trending" },
    { sort: "popular", label: "Most Popular" },
    { sort: "top", label: "Top Rated" },
  ];

  async function initTopTenTabs() {
    const rail = document.getElementById("top10-rail");
    if (!rail) return;
    const tabsWrap = document.getElementById("top10-tabs");
    let activeSort = TOP_TEN_TABS[0].sort;

    rail.innerHTML = Array.from({ length: 7 }, () => `
      <div class="trending-item trending-item-skeleton" aria-hidden="true">
        <div class="trending-poster-wrap skeleton-shimmer"></div>
      </div>
    `).join("");

    function renderTabs() {
      if (!tabsWrap) return;
      tabsWrap.innerHTML = TOP_TEN_TABS.map((tab) =>
        `<button class="top10-tab${tab.sort === activeSort ? " active" : ""}" type="button" aria-controls="top10-rail" aria-pressed="${tab.sort === activeSort}" data-sort="${tab.sort}">${escapeHtml(tab.label)}</button>`
      ).join("");
    }
    renderTabs();

    if (tabsWrap && tabsWrap.dataset.bound !== "true") {
      tabsWrap.dataset.bound = "true";
      tabsWrap.addEventListener("click", (e) => {
        const btn = e.target.closest(".top10-tab");
        if (!btn || btn.dataset.sort === activeSort) return;
        activeSort = btn.dataset.sort;
        for (const option of tabsWrap.querySelectorAll("button")) {
          option.classList.toggle("active", option === btn);
          option.setAttribute("aria-pressed", String(option === btn));
        }
        load();
      });
    }

    const prev = document.getElementById("top10-prev");
    const next = document.getElementById("top10-next");
    const scrollBy = (dirCards) => {
      const items = Array.from(rail.querySelectorAll(".trending-item"));
      if (!items.length) return;
      const railRect = rail.getBoundingClientRect();
      const gap = parseFloat(getComputedStyle(rail).columnGap) || 20;
      const step = items[0].getBoundingClientRect().width + gap;
      const visibleCount = Math.max(1, Math.round(railRect.width / step));
      const lastStartIdx = Math.max(0, items.length - visibleCount);
      const idx = Math.round(rail.scrollLeft / step);
      const targetIdx = Math.min(lastStartIdx, Math.max(0, idx + dirCards));
      let target;
      if (targetIdx >= lastStartIdx && items.length > visibleCount) {
        const lastRect = items[items.length - 1].getBoundingClientRect();
        target = rail.scrollLeft + (lastRect.right - railRect.right);
      } else {
        const cardRect = items[targetIdx].getBoundingClientRect();
        target = rail.scrollLeft + (cardRect.left - railRect.left);
      }
      rail.scrollTo({ left: Math.max(0, target), behavior: "instant" });
    };
    if (prev && prev.dataset.bound !== "true") {
      prev.dataset.bound = "true";
      prev.addEventListener("click", () => scrollBy(-2));
    }
    if (next && next.dataset.bound !== "true") {
      next.dataset.bound = "true";
      next.addEventListener("click", () => scrollBy(2));
    }

    async function load() {
      rail.innerHTML = Array.from({ length: 7 }, () => `
        <div class="trending-item trending-item-skeleton" aria-hidden="true">
          <div class="trending-poster-wrap skeleton-shimmer"></div>
        </div>
      `).join("");
      const tab = TOP_TEN_TABS.find((t) => t.sort === activeSort) || TOP_TEN_TABS[0];
      const res = await api(`/api/browse?sort=${encodeURIComponent(tab.sort)}&perPage=10&page=1`);
      if (!res.ok || !res.data || !Array.isArray(res.data.results) || !res.data.results.length) {
        const section = rail.closest("section");
        if (section) section.hidden = true;
        rail.innerHTML = "";
        return;
      }
      rail.innerHTML = res.data.results.slice(0, 10).map((t, i) => {
        const name = displayTitleName(t);
        return `
        <a class="trending-item" href="${liveDetailHref(t)}">
          <div class="trending-poster-wrap">
            <img src="${escapeHtml(coverOf(t))}" alt="${escapeHtml(name)}" loading="${i < 5 ? "eager" : "lazy"}" decoding="async" ${livePosterAttrs(i < 5)}>
            ${multiAudioBadge(t)}
            <div class="trending-rank-num">${(i + 1 < 10 ? "0" : "") + (i + 1)}</div>
            <div class="trending-info-overlay">
              <div class="trending-anime-title" ${titleDataAttrs(t)}>${escapeHtml(name)}</div>
              <div class="col-item-submeta trending-card-meta">
                ${subCount(t) ? `<span class="text-zoro-sub">SUB ${subCount(t)}</span>` : ""}${t.year ? `<span>${escapeHtml(String(t.year))}</span>` : ""}
              </div>
            </div>
          </div>
        </a>
      `;
      }).join("");
      markContentReady();
    }

    await load();
  }

  let tooltipEl = null;
  let activeHoverSlug = null;

  function createHoverTooltip() {
    if (tooltipEl) return tooltipEl;
    tooltipEl = document.createElement("div");
    tooltipEl.className = "zoro-tooltip";
    document.body.appendChild(tooltipEl);
    return tooltipEl;
  }

  function hideHoverTooltip() {
    activeHoverSlug = null;
    if (tooltipEl) {
      tooltipEl.classList.remove("is-visible");
      tooltipEl.style.display = "none";
    }
  }

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".zoro-card") && !e.target.closest(".zoro-tooltip")) {
      hideHoverTooltip();
    }
  });
  window.addEventListener("scroll", hideHoverTooltip, { passive: true });

  async function initMainCatalogGrid() {
    const grid = document.getElementById("zoro-main-grid");
    if (!grid) return;

    const isBrowse = window.location.pathname.endsWith("browse") || window.location.pathname.endsWith("/browse");
    const PAGE_SIZE = 12;

    if (isBrowse) {
      initLiveBrowse();
      return;
    }

    if (!grid.querySelector(".zoro-card")) {
      grid.innerHTML = Array.from({ length: 12 }, () => `
        <div class="zoro-card zoro-card-skeleton" aria-hidden="true">
          <div class="zoro-card-poster skeleton-shimmer"></div>
          <div class="zoro-card-info">
            <div class="skeleton-line skeleton-shimmer skeleton-w-85"></div>
            <div class="skeleton-line skeleton-shimmer skeleton-w-55"></div>
          </div>
        </div>
      `).join("");
    }

    const urlParams = new URLSearchParams(window.location.search);
    const initialGenre = urlParams.get("genre");
    const initialQ = urlParams.get("q");
    const initialSort = urlParams.get("sort");
    const initialKind = (urlParams.get("kind") || "").toLowerCase();
    
    const initialView = (urlParams.get("view") || "").toLowerCase();

    const chipsWrap = document.getElementById("genre-chips-container");
    const sortSelect = document.getElementById("catalog-sort-select");
    const headingEl = document.getElementById("browse-heading");
    const subheadingEl = document.getElementById("browse-subheading");
    const paginationWrap = document.getElementById("catalog-pagination");

    let currentGenre = (initialGenre || "all").toLowerCase();
    let currentSearch = (initialQ || "").trim();
    let currentSort = ["popularity", "newest", "az"].includes(initialSort) ? initialSort : "popularity";
    let currentKind = initialKind === "film" ? "film" : "";
    let currentView = initialView === "top-airing" ? "top-airing" : "";
    let currentPage = 1;

    if (sortSelect) sortSelect.value = currentSort;

    const searchInput = document.getElementById("zoro-search-input");
    if (searchInput && initialQ) searchInput.value = initialQ;

    function browseMode() {
      if (currentSearch) return "search";
      if (currentKind === "film") return "movies";
      if (currentView === "top-airing") return "topairing";
      return "browse";
    }

    function setActiveNav() {
      if (!isBrowse) return;
      const mode = browseMode();
      const wantHref =
        mode === "movies" ? "browse?kind=film" :
        mode === "topairing" ? "browse?view=top-airing&sort=newest" :
        "browse";
      document.querySelectorAll(".header-nav .nav-link").forEach((a) => {
        a.classList.toggle("active", a.getAttribute("href") === wantHref);
      });
    }

    function updateHeading(count) {
      if (!headingEl) return;
      const mode = browseMode();
      
      const genreFiltered = currentGenre && currentGenre !== "all";
      if (mode === "search") {
        const countPart = count == null ? "" : ` (${count} ${count === 1 ? "result" : "results"})`;
        
        headingEl.innerHTML = `<span>Results for '<span class="accent">${escapeHtml(currentSearch)}</span>'${countPart}</span>`;
        if (subheadingEl) subheadingEl.textContent = "Refine with the genre filters below, or clear the search to see the full shelf.";
      } else if (genreFiltered) {
        const label = genreLabel(currentGenre);
        const countPart = count == null ? "" : ` (${count} ${count === 1 ? "title" : "titles"})`;
        headingEl.innerHTML = `<span>${escapeHtml(label)}<span class="accent">${countPart}</span></span>`;
        if (subheadingEl) subheadingEl.textContent = "Filtered by genre — pick another chip or All to see the full shelf.";
      } else if (mode === "movies") {
        headingEl.innerHTML = "Movies";
        if (subheadingEl) subheadingEl.textContent = "Every film in the catalog — feature-length titles ready to stream.";
      } else if (mode === "topairing") {
        headingEl.innerHTML = `Top <span class="accent">Airing</span>`;
        if (subheadingEl) subheadingEl.textContent = "The currently airing shelf — newest releases first by default; sort however you like.";
      } else {
        headingEl.innerHTML = `Explore <span class="accent">Anime Shelf</span>`;
        if (subheadingEl) subheadingEl.textContent = "Filter by genre, sort by popularity or release date.";
      }
      setActiveNav();
    }
    
    updateHeading(null);

    if (chipsWrap) {
      const gRes = await api("/api/genres");
      const list = gRes.ok && gRes.data && Array.isArray(gRes.data.allGenres) ? gRes.data.allGenres : null;
      if (list && list.length) {
        const keys = list.map((g) => String(g).toLowerCase()).sort((a, b) => a.localeCompare(b));
        chipsWrap.innerHTML =
          `<button class="genre-chip-zoro active" data-genre="all" type="button" aria-pressed="true">All</button>` +
          keys
            .map((k) => {
              const label = (GENRE_META[k] && GENRE_META[k].label) || k.charAt(0).toUpperCase() + k.slice(1);
              return `<button class="genre-chip-zoro" data-genre="${encodeURIComponent(k)}" type="button" aria-pressed="false">${escapeHtml(label)}</button>`;
            })
            .join("");
        if (currentGenre !== "all") {
          const match = chipsWrap.querySelector(`[data-genre="${currentGenre}"]`);
          if (match) {
            chipsWrap.querySelectorAll(".genre-chip-zoro").forEach((c) => {
              c.classList.remove("active");
              c.setAttribute("aria-pressed", "false");
            });
            match.classList.add("active");
            match.setAttribute("aria-pressed", "true");
          }
        }
      }
    }

    const res = await fetchTitles(18);
    if (!res.ok || !res.data || !res.data.titles) return;

    const titles = res.data.titles;

    function filteredList() {
      let list = titles.slice();

      if (currentSearch) {
        const qLower = currentSearch.toLowerCase();
        list = list.filter(
          (t) =>
            t.name.toLowerCase().includes(qLower) ||
            (t.romajiTitle && t.romajiTitle.toLowerCase().includes(qLower)) ||
            (t.nativeTitle && t.nativeTitle.toLowerCase().includes(qLower))
        );
      }

      // 2. Filter by kind (Movies nav = films only)
      if (currentKind === "film") {
        list = list.filter((t) => (t.kind || "").toLowerCase() === "film");
      }

      // 3. Filter by genre
      if (currentGenre && currentGenre !== "all") {
        list = list.filter(
          (t) => t.genres && t.genres.some((g) => g.toLowerCase() === currentGenre)
        );
      }

      if (currentSort === "newest") {
        list.sort((a, b) => (b.year || 0) - (a.year || 0) || (b.created_at || 0) - (a.created_at || 0));
      } else if (currentSort === "az") {
        list.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
      } else if (currentSort === "popularity") {
        
      }

      return list;
    }

    function renderPagination(totalItems) {
      if (!paginationWrap) return;
      const totalPages = Math.ceil(totalItems / PAGE_SIZE);
      if (!isBrowse || totalPages <= 1) {
        paginationWrap.hidden = true;
        paginationWrap.innerHTML = "";
        return;
      }
      if (currentPage > totalPages) currentPage = totalPages;
      let html = `<button class="page-btn" type="button" data-page="${currentPage - 1}"${currentPage === 1 ? " disabled" : ""} aria-label="Previous page">‹ Prev</button>`;
      for (let p = 1; p <= totalPages; p++) {
        html += `<button class="page-btn${p === currentPage ? " active" : ""}" type="button" data-page="${p}"${p === currentPage ? ' aria-current="page"' : ""}>${p}</button>`;
      }
      html += `<button class="page-btn" type="button" data-page="${currentPage + 1}"${currentPage === totalPages ? " disabled" : ""} aria-label="Next page">Next ›</button>`;
      paginationWrap.innerHTML = html;
      paginationWrap.hidden = false;
    }

    function renderCards(list) {
      hideHoverTooltip();
      const mainEl = grid.closest("main");
      updateHeading(list.length);
      if (!list.length) {
        grid.innerHTML = `
          <div class="zoro-empty-state" id="zoro-empty-state">
            <div class="zoro-empty-state-icon">
              <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="11" cy="11" r="8"></circle>
                <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
              </svg>
            </div>
            <h3 class="zoro-empty-state-title">No Anime Found</h3>
            <p class="zoro-empty-state-msg">We couldn't find any results${currentSearch ? ` for "<span class="accent-query">${escapeHtml(currentSearch)}</span>"` : ""}. Try another title or genre, or return to the full catalog.</p>
            <a href="browse" class="empty-state-browse-link">Back to Browse</a>
          </div>
        `;
        
        if (mainEl) mainEl.classList.add("grid-is-empty");
        renderPagination(0);
        markContentReady();
        return;
      }

      if (mainEl) mainEl.classList.remove("grid-is-empty");
      const totalPages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
      if (currentPage > totalPages) currentPage = totalPages;
      const pageItems = isBrowse
        ? list.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE)
        : list;
      grid.innerHTML = pageItems.map((t) => {
        
        const cardHref = isBrowse || isUpcoming(t) ? detailHref(t.slug) : watchHref(t.slug, t.episodes || 1);
        const name = displayTitleName(t);
        return `
        <div class="zoro-card" data-slug="${t.slug}" data-genres="${t.genres ? t.genres.join(" ") : ""}" data-title="${escapeHtml(name)}">
          <a class="zoro-card-poster" href="${cardHref}">
            <img src="${escapeHtml(coverOf(t))}" alt="${escapeHtml(name)}" width="180" height="252" loading="lazy" decoding="async" fetchpriority="low" ${livePosterAttrs()}>
            <div class="zoro-play-overlay">
              <div class="zoro-play-circle">▶</div>
            </div>
            ${multiAudioBadge(t)}
            <div class="zoro-poster-badges">
              <div class="badges-left">
                ${subBadge(t)}
                ${dubBadge(t)}
              </div>
            </div>
          </a>
          <div class="zoro-card-info">
            <span class="zoro-card-title" title="${escapeHtml(name)}" ${titleDataAttrs(t)}>${escapeHtml(name)}</span>
            <div class="zoro-card-submeta">
              <span>${escapeHtml(t.kind)}</span> • <span>${t.runtimeMin}m</span>
            </div>
          </div>
        </div>
      `;
      }).join("");

      attachTooltipListeners();
      renderPagination(list.length);
      
      markContentReady();
    }

    function applyFilterAndSort() {
      currentPage = 1;
      renderCards(filteredList());
    }

    applyFilterAndSort();

    // Genre filter chips (dismiss preview on change)
    if (chipsWrap) {
      chipsWrap.addEventListener("click", (e) => {
        const chip = e.target.closest(".genre-chip-zoro");
        if (!chip) return;
        chipsWrap.querySelectorAll(".genre-chip-zoro").forEach((c) => {
          c.classList.remove("active");
          c.setAttribute("aria-pressed", "false");
        });
        chip.classList.add("active");
        chip.setAttribute("aria-pressed", "true");
        currentGenre = (chip.dataset.genre || "all").toLowerCase();
        applyFilterAndSort();
      });
    }

    // Sort dropdown change
    if (sortSelect) {
      sortSelect.addEventListener("change", () => {
        currentSort = sortSelect.value;
        applyFilterAndSort();
      });
    }

    if (paginationWrap) {
      paginationWrap.addEventListener("click", (e) => {
        const btn = e.target.closest(".page-btn");
        if (!btn || btn.disabled) return;
        const p = Number(btn.dataset.page);
        if (!Number.isFinite(p) || p === currentPage) return;
        currentPage = p;
        renderCards(filteredList());
        
        const top = grid.getBoundingClientRect().top + window.scrollY - 90;
        window.scrollTo({ top: Math.max(0, top), behavior: "instant" });
      });
    }

    if (isBrowse) {
      window.__onSearchLiveFilter = (q) => {
        currentSearch = (q || "").trim();
        applyFilterAndSort();
      };
    }
  }

  /* __BROWSE_LABEL_LOGIC_START__ */
  const ANILIST_TOTAL_CAP = 5000;

  function browseCountLabel(pageInfo, count, searchMode) {
    const rawTotal = pageInfo?.total != null && Number.isFinite(Number(pageInfo.total)) ? Number(pageInfo.total) : null;
    if (rawTotal == null) {
      return count != null && searchMode ? `${count} ${count === 1 ? "title" : "titles"}` : "";
    }
    
    return !pageInfo.exact && rawTotal >= ANILIST_TOTAL_CAP
      ? `5,000+ ${rawTotal === 1 ? "title" : "titles"}`
      : `${rawTotal.toLocaleString()} ${rawTotal === 1 ? "title" : "titles"}`;
  }

  function browsePaginationBounds(hasFilter, pageInfo, current) {
    const bounded = pageInfo?.accessibleLastPage != null && pageInfo.lastPage == null;
    const last = bounded ? current + Number(Boolean(pageInfo.hasNextPage)) : Number(pageInfo?.lastPage) || current;
    return { bounded, last };
  }
  /* __BROWSE_LABEL_LOGIC_END__ */

  async function initLiveBrowse() {
    const grid = document.getElementById("zoro-main-grid");
    if (!grid) return;

    const chipsWrap = document.getElementById("genre-chips-container");
    const sortSelect = document.getElementById("catalog-sort-select");
    const formatSelect = document.getElementById("browse-format-select");
    const statusSelect = document.getElementById("browse-status-select");
    const yearSelect = document.getElementById("browse-year-select");
    const filterRow = document.getElementById("live-filter-row");
    const headingEl = document.getElementById("browse-heading");
    const subheadingEl = document.getElementById("browse-subheading");
    const paginationWrap = document.getElementById("catalog-pagination");
    const searchInput = document.getElementById("zoro-search-input");

    /* Phase 2 full-filter controls. */
    const filtersPanel = document.getElementById("filters-panel");
    const filtersToggle = document.getElementById("filters-toggle");
    const filtersBody = document.getElementById("filters-panel-body");
    const scoreSelect = document.getElementById("browse-score-select");
    const seasonSelect = document.getElementById("browse-season-select");
    const startYearSelect = document.getElementById("browse-start-year");
    const endYearSelect = document.getElementById("browse-end-year");
    const tagChipsWrap = document.getElementById("browse-tag-chips");
    const filtersApply = document.getElementById("filters-apply");
    const filtersReset = document.getElementById("filters-reset");
    const activeFiltersBar = document.getElementById("active-filters-bar");
    const activeFilterChipsEl = document.getElementById("active-filter-chips");
    const resultCountEl = document.getElementById("browse-result-count");
    const filtersClearAll = document.getElementById("filters-clear-all");
    const relatedSearchBar = document.getElementById("related-search-bar");

    const params = new URLSearchParams(window.location.search);
    const audio = (params.get("audio") || "").toLowerCase();
    const view = audio === "dub" ? "dubbed" : (params.get("view") || "").toLowerCase();
    const viewIsEnglishSub = audio === "sub";
    const selectedAudio = viewIsEnglishSub ? "english-sub" : view;
    document.querySelectorAll("[data-audio-view]").forEach((link) => {
      if (link.dataset.audioView === selectedAudio) {
        link.classList.add("active");
        link.setAttribute("aria-current", "page");
      }
    });
    const kind = (params.get("kind") || "").toLowerCase();
    
    const viewIsTopAiring = view === "top-airing";
    const viewIsTopUpcoming = view === "top-upcoming";
    
    const viewIsAll = view === "all" || view === "subbed";
    const viewIsDubbed = view === "dubbed";
    const viewIsHindiDubbed = view === "hindi-dubbed";
    const VIEW_FORMAT = { movie: "MOVIE", ona: "ONA", special: "SPECIAL", tv: "TV" };
    const VIEW_LABEL = { movie: "Movies", ona: "ONAs", special: "Specials", tv: "TV" };
    const FORMAT_LABELS = { TV: "TV", MOVIE: "Movie", OVA: "OVA", ONA: "ONA", SPECIAL: "Special" };
    const STATUS_LABELS = { RELEASING: "Airing", FINISHED: "Finished", NOT_YET_RELEASED: "Upcoming", HIATUS: "Hiatus", CANCELLED: "Cancelled" };
    const SEASON_LABELS = { WINTER: "Winter", SPRING: "Spring", SUMMER: "Summer", FALL: "Fall" };
    const viewFormat = VIEW_FORMAT[view] || "";
    const viewIsMovie = view === "movie" || kind === "film";

    const rawGenreParam = canonicalGenreName(params.get("genre") || "");
    const initialTags = parseTagList(params.get("tags"));
    let initialGenre = rawGenreParam;
    if (initialGenre.toLowerCase() === "isekai") {
      if (!initialTags.some((t) => t.toLowerCase() === "isekai")) initialTags.push("Isekai");
      initialGenre = "";
    }
    const explicitSortParam = params.get("sort");
    let sortExplicitlyChosen = Boolean(explicitSortParam && SORT_LABELS[explicitSortParam]);

    const state = {
      q: (params.get("q") || "").trim(),
      sort: explicitSortParam || "trending",
      genre: initialGenre,
      format: params.get("format") || viewFormat || (kind === "film" ? "MOVIE" : ""),
      status: params.get("status") || (viewIsTopAiring ? "RELEASING" : viewIsTopUpcoming ? "NOT_YET_RELEASED" : ""),
      year: params.get("year") || "",
      
      minScore: params.get("minScore") || "",
      maxScore: params.get("maxScore") || "",
      season: (params.get("season") || "").toUpperCase(),
      tags: initialTags,
      startAfter: params.get("startAfter") || "",
      startBefore: params.get("startBefore") || "",
      page: (() => {
        const p = Number(params.get("page"));
        return Number.isFinite(p) && p > 0 ? Math.floor(p) : 1;
      })(),
    };
    if (!SORT_LABELS[state.sort]) state.sort = "trending";
    if (!["WINTER", "SPRING", "SUMMER", "FALL"].includes(state.season)) state.season = "";

    function defaultSortForState() {
      return "trending";
    }

    function isSearch() { return !!state.q; }
    if (searchInput && state.q) searchInput.value = state.q;

    function renderGridSkeleton() {
      /* Reserve the height of the results being replaced. Without it the grid
         collapses to the skeleton's height, the document gets shorter than the
         current scroll offset and the browser clamps the view upward — the
         "page jumps and the heading disappears" report. */
      const previousHeight = grid.offsetHeight;
      if (previousHeight > 0) grid.style.minHeight = `${previousHeight}px`;
      grid.innerHTML = Array.from({ length: LIVE_PAGE_SIZE }, () => `
        <div class="zoro-card zoro-card-skeleton" aria-hidden="true">
          <div class="zoro-card-poster skeleton-shimmer"></div>
          <div class="zoro-card-info">
            <div class="skeleton-line skeleton-shimmer skeleton-w-85"></div>
            <div class="skeleton-line skeleton-shimmer skeleton-w-55"></div>
          </div>
        </div>`).join("");
    }
    const hasInitialCards = !!grid.querySelector(".zoro-card");
    if (hasInitialCards) markContentReady();

    let chipGenres = ANILIST_GENRES;
    function renderChips() {
      if (!chipsWrap) return;
      chipsWrap.innerHTML =
        `<button class="genre-chip-zoro${state.genre ? "" : " active"}" data-genre="" type="button" aria-pressed="${state.genre ? "false" : "true"}">All</button>` +
        chipGenres.map((g) => {
          const active = state.genre && state.genre.toLowerCase() === g.toLowerCase();
          return `<button class="genre-chip-zoro${active ? " active" : ""}" data-genre="${encodeURIComponent(g)}" type="button" aria-pressed="${active ? "true" : "false"}">${escapeHtml(g)}</button>`;
        }).join("");
    }
    renderChips();
    api("/api/genres").then((res) => {
      const list = res && res.ok && res.data && Array.isArray(res.data.allGenres) ? res.data.allGenres : null;
      if (!list || !list.length) return;
      chipGenres = list;
      renderChips();
    }).catch(() => {});

    function renderYears() {
      if (!yearSelect) return;
      let html = `<option value="">All years</option>`;
      for (const y of browseYearRange()) {
        html += `<option value="${y}">${y}</option>`;
      }
      yearSelect.innerHTML = html;
      yearSelect.value = state.year || "";
    }

    function renderFilterOptions() {
      const years = browseYearRange();
      const yearOptions = (sel, current) => {
        if (!sel) return;
        sel.innerHTML = `<option value="">${sel === startYearSelect ? "Any start" : "Any end"}</option>` +
          years.map((y) => `<option value="${y}">${y}</option>`).join("");
        sel.value = current || "";
      };
      yearOptions(startYearSelect, state.startAfter);
      yearOptions(endYearSelect, state.startBefore);
      if (scoreSelect) scoreSelect.value = state.minScore || "";
      if (seasonSelect) seasonSelect.value = state.season || "";
    }

    function renderTagChips() {
      if (!tagChipsWrap) return;
      tagChipsWrap.innerHTML = BROWSE_TAGS.map((tag) => {
        const active = state.tags.some((t) => t.toLowerCase() === tag.toLowerCase());
        return `<button class="filter-tag-chip${active ? " active" : ""}" type="button" data-tag="${escapeHtml(tag)}" aria-pressed="${active ? "true" : "false"}">${escapeHtml(tag)}</button>`;
      }).join("");
    }

    function syncFilterUI() {
      renderFilterOptions();
      renderTagChips();
    }

    function setFiltersOpen(open) {
      if (!filtersPanel || !filtersBody || !filtersToggle) return;
      filtersPanel.classList.toggle("is-open", open);
      filtersBody.hidden = !open;
      filtersToggle.setAttribute("aria-expanded", open ? "true" : "false");
    }

    function hasPhase2Filters() {
      return !!(state.minScore || state.maxScore || state.season || state.tags.length || state.startAfter || state.startBefore);
    }

    function applyFilters() {
      if (scoreSelect) state.minScore = scoreSelect.value || "";
      if (seasonSelect) state.season = seasonSelect.value || "";
      if (startYearSelect) state.startAfter = startYearSelect.value || "";
      if (endYearSelect) state.startBefore = endYearSelect.value || "";
      state.page = 1;
      updateUrl();
      load();
    }

    function resetFilters() {
      state.minScore = "";
      state.maxScore = "";
      state.season = "";
      state.tags = [];
      state.startAfter = "";
      state.startBefore = "";
      if (scoreSelect) scoreSelect.value = "";
      if (seasonSelect) seasonSelect.value = "";
      if (startYearSelect) startYearSelect.value = "";
      if (endYearSelect) endYearSelect.value = "";
      renderTagChips();
      state.page = 1;
      updateUrl();
      load();
    }


    let lastCountLabel = "";
    function buildActiveFilterChips() {
      const list = [];
      if (state.q) list.push({ key: "q", label: `Search: "${state.q}"` });
      if (state.genre) list.push({ key: "genre", label: `Genre: ${state.genre}` });
      if (state.format) {
        const fmtKey = String(state.format).toUpperCase();
        list.push({ key: "format", label: `Format: ${FORMAT_LABELS[fmtKey] || state.format}` });
      }
      if (state.status) {
        const stKey = String(state.status).toUpperCase();
        list.push({ key: "status", label: `Status: ${STATUS_LABELS[stKey] || state.status}` });
      }
      if (state.year) list.push({ key: "year", label: `Year: ${state.year}` });
      if (state.season) {
        list.push({ key: "season", label: `Season: ${SEASON_LABELS[state.season] || state.season}` });
      }
      if (state.minScore || state.maxScore) {
        let scoreLabel;
        if (state.minScore && state.maxScore) scoreLabel = `Score: ${state.minScore}–${state.maxScore}`;
        else if (state.minScore) scoreLabel = `Score: ${state.minScore}+`;
        else scoreLabel = `Score: ≤ ${state.maxScore}`;
        list.push({ key: "score", label: scoreLabel });
      }
      for (const tag of state.tags) {
        list.push({ key: "tag", value: tag, label: `Tag: ${tag}` });
      }
      if (state.startAfter || state.startBefore) {
        list.push({
          key: "range",
          label: `Years: ${state.startAfter || "Any"} – ${state.startBefore || "Any"}`,
        });
      }
      return list;
    }

    function renderActiveFilters(countLabel) {
      if (countLabel !== undefined) lastCountLabel = countLabel || "";
      if (!activeFiltersBar) return;
      const chips = buildActiveFilterChips();
      if (activeFilterChipsEl) {
        activeFilterChipsEl.innerHTML = chips.map((chip) => `
          <span class="active-filter-chip">
            <span class="active-filter-chip-label">${escapeHtml(chip.label)}</span>
            <button class="active-filter-chip-remove" type="button" data-filter-key="${escapeHtml(chip.key)}"${chip.value != null ? ` data-filter-value="${escapeHtml(chip.value)}"` : ""} aria-label="Remove ${escapeHtml(chip.label)} filter">×</button>
          </span>`).join("");
      }
      if (resultCountEl) {
        resultCountEl.textContent = lastCountLabel;
        resultCountEl.hidden = !lastCountLabel;
      }
      if (filtersClearAll) {
        filtersClearAll.hidden = chips.length === 0;
      }
      activeFiltersBar.hidden = chips.length === 0 && !lastCountLabel;
    }

    function renderRelatedSearchBar(terms) {
      if (!relatedSearchBar) return;
      if (!Array.isArray(terms) || !terms.length) {
        relatedSearchBar.hidden = true;
        relatedSearchBar.innerHTML = "";
        return;
      }
      relatedSearchBar.innerHTML =
        `<span class="related-search-label">Related genres</span>` +
        `<div class="related-search-chips">${terms.map((term) => `<a class="related-search-chip" href="browse?genre=${encodeURIComponent(term)}">${escapeHtml(term)}</a>`).join("")}</div>`;
      relatedSearchBar.hidden = false;
    }

    function clearSingleFilter(key, value) {
      if (key === "q") {
        state.q = "";
        if (searchInput) searchInput.value = "";
        if (filterRow) filterRow.hidden = false;
        if (filtersPanel) filtersPanel.hidden = false;
      } else if (key === "genre") {
        state.genre = "";
        renderChips();
        if (!sortExplicitlyChosen) {
          state.sort = defaultSortForState();
          if (sortSelect) sortSelect.value = state.sort;
        }
      } else if (key === "format") {
        state.format = "";
        if (formatSelect) formatSelect.value = "";
      } else if (key === "status") {
        state.status = "";
        if (statusSelect) statusSelect.value = "";
      } else if (key === "year") {
        state.year = "";
        syncYearUI();
      } else if (key === "season") {
        state.season = "";
        if (seasonSelect) seasonSelect.value = "";
      } else if (key === "score") {
        state.minScore = "";
        state.maxScore = "";
        if (scoreSelect) scoreSelect.value = "";
      } else if (key === "tag") {
        const target = String(value || "").toLowerCase();
        state.tags = state.tags.filter((t) => t.toLowerCase() !== target);
        renderTagChips();
      } else if (key === "range") {
        state.startAfter = "";
        state.startBefore = "";
        if (startYearSelect) startYearSelect.value = "";
        if (endYearSelect) endYearSelect.value = "";
      }
      state.page = 1;
      renderActiveFilters();
      updateUrl();
      load();
    }

    function clearAllFilters() {
      state.q = "";
      state.genre = "";
      state.format = "";
      state.status = "";
      state.year = "";
      state.season = "";
      state.minScore = "";
      state.maxScore = "";
      state.tags = [];
      state.startAfter = "";
      state.startBefore = "";
      state.page = 1;
      if (!sortExplicitlyChosen) {
        state.sort = defaultSortForState();
      }
      if (searchInput) searchInput.value = "";
      if (filterRow) filterRow.hidden = false;
      if (filtersPanel) filtersPanel.hidden = false;
      renderChips();
      if (sortSelect) sortSelect.value = state.sort;
      if (formatSelect) formatSelect.value = "";
      if (statusSelect) statusSelect.value = "";
      syncYearUI();
      syncFilterUI();
      renderRelatedSearchBar([]);
      renderActiveFilters("");
      updateUrl();
      load();
    }

    function syncYearUI() {
      if (yearSelect) yearSelect.value = state.year || "";
    }

    function updateUrl() {
      const p = new URLSearchParams();
      if (state.q) p.set("q", state.q);
      if (state.sort !== defaultSortForState() || sortExplicitlyChosen) p.set("sort", state.sort);
      if (state.genre) p.set("genre", state.genre);
      if (state.format) p.set("format", state.format);
      if (state.status) p.set("status", state.status);
      if (state.year) p.set("year", state.year);
      
      if (state.minScore) p.set("minScore", state.minScore);
      if (state.maxScore) p.set("maxScore", state.maxScore);
      if (state.season) p.set("season", state.season);
      if (state.tags.length) p.set("tags", state.tags.join(","));
      if (state.startAfter) p.set("startAfter", state.startAfter);
      if (state.startBefore) p.set("startBefore", state.startBefore);
      if (state.page > 1) p.set("page", String(state.page));
      if (audio) p.set("audio", audio);
      else if (view) p.set("view", view);
      if (kind) p.set("kind", kind);
      const qs = p.toString();
      window.history.replaceState({}, "", `browse${qs ? `?${qs}` : ""}`);
    }

    function updateHeading(count, pageInfo) {
      const countLabel = browseCountLabel(pageInfo, count, isSearch());
      renderActiveFilters(countLabel);
      if (!headingEl) return;

      if (isSearch()) {
        const countPart = countLabel ? ` (${countLabel})` : "";
        headingEl.innerHTML = `<span>Results for '<span class="accent">${escapeHtml(state.q)}</span>'${countPart}</span>`;
        if (subheadingEl) {
          subheadingEl.textContent = "Searching the full catalog — your curated shelf comes first.";
        }
        return;
      }

      const chips = [];
      if (state.genre) chips.push(state.genre);
      if (state.format) chips.push(state.format === "MOVIE" ? "Movies" : state.format);
      if (state.status) chips.push(state.status === "RELEASING" ? "Airing" : state.status === "FINISHED" ? "Finished" : state.status);
      if (state.year) chips.push(state.year);
      
      if (state.minScore) chips.push(`${state.minScore}+ score`);
      if (state.maxScore) chips.push(`≤ ${state.maxScore} score`);
      if (state.season) chips.push(state.season.charAt(0) + state.season.slice(1).toLowerCase());
      if (state.tags.length) chips.push(state.tags.join(", "));
      if (state.startAfter || state.startBefore) {
        chips.push(`${state.startAfter || "…"} – ${state.startBefore || "…"}`);
      }

      let title;
      if (viewIsTopAiring) {
        title = `Top <span class="accent">Airing</span>`;
      } else if (viewIsTopUpcoming) {
        title = `Top <span class="accent">Upcoming</span>`;
      } else if (viewIsAll) {
        title = `All Anime <span class="accent">· ${escapeHtml(SORT_LABELS[state.sort] || "Trending")}</span>`;
      } else if (viewIsHindiDubbed) {
        title = `Hindi <span class="accent">Dub</span>`;
      } else if (viewIsEnglishSub) {
        title = "English Sub";
      } else if (viewIsDubbed) {
        title = `English Dub <span class="accent">· ${escapeHtml(SORT_LABELS[state.sort] || "Trending")}</span>`;
      } else if (viewIsMovie) {
        /* "Movies ·" with a dangling separator when the sort had no label —
           the trailing dot was the bug, so the separator only renders with a
           sort name after it. */
        const movieSort = SORT_LABELS[state.sort] || "";
        title = movieSort
          ? `Movies <span class="accent">· ${escapeHtml(movieSort)}</span>`
          : `Movies`;
      } else if (viewFormat) {
        title = `${escapeHtml(VIEW_LABEL[view] || state.format)} <span class="accent">· ${escapeHtml(SORT_LABELS[state.sort] || "Trending")}</span>`;
      } else if (chips.length) {
        title = `${escapeHtml(chips[0])} <span class="accent">· ${escapeHtml(SORT_LABELS[state.sort] || "Trending")}</span>`;
      } else {
        title = `Explore <span class="accent">Anime Shelf</span>`;
      }
      const countPart = countLabel ? ` <span class="accent">(${escapeHtml(countLabel)})</span>` : "";
      headingEl.innerHTML = `<span>${title}${countPart}</span>`;

      if (subheadingEl) {
        if (viewIsAll) {
          subheadingEl.textContent = "Trending titles across the full catalog. No subtitle-availability filter is applied.";
        } else if (viewIsEnglishSub) {
          subheadingEl.textContent = "Curated titles with tracked subtitled episodes.";
        } else if (viewIsDubbed || viewIsHindiDubbed) {
          subheadingEl.textContent = "Showing AniFlick catalog titles with verified dub availability.";
        } else {
          const bits = [];
          if (chips.length > 1) bits.push(chips.slice(1).join(" · "));
          bits.push("The full AniList catalog — filters update live.");
          subheadingEl.textContent = bits.join(" · ");
        }
      }
    }

    function updateViewNote(pageInfo) {
      const note = document.getElementById("browse-view-note");
      if (!note) return;
      let text = "";
      if (pageInfo?.accessibleLastPage && pageInfo.lastPage == null) {
        const limit = "Browse shows up to " + pageInfo.accessibleLastPage + " pages. Refine your filters for more results.";
        text = pageInfo.total == null ? "Total unavailable. " + limit : limit;
      }
      if (pageInfo?.countedAt) {
        const date = new Date(pageInfo.countedAt + "T00:00:00Z").toLocaleDateString(undefined, { dateStyle: "medium", timeZone: "UTC" });
        text = ["AniList matches counted " + date + ". AniFlick excludes titles that fail its content filters.", text].filter(Boolean).join(" ");
      }
      else if (viewIsAll) text = "Showing the full catalog; no subtitle-availability filter is applied.";
      else if (viewIsHindiDubbed) {
        const total = pageInfo?.total != null && Number.isFinite(Number(pageInfo.total)) ? Number(pageInfo.total) : null;
        text = total != null
          ? `Showing ${total.toLocaleString()} tracked catalog ${total === 1 ? "title" : "titles"} with verified Hindi audio. Hindi dub availability is limited to tracked catalog titles and varies by episode.`
          : "Hindi audio tracked in AniFlick’s catalog; availability is limited to tracked titles and varies by episode.";
      }
      else if (viewIsDubbed) text = "English dub is verified for catalog titles only.";
      if (!text) {
        note.hidden = true;
        note.textContent = "";
        return;
      }
      note.textContent = text;
      note.hidden = false;
    }
    updateViewNote(null);

    function renderPagination(pageInfo) {
      /* The results are on screen again — release the height the skeleton
         reserved. */
      if (grid) grid.style.minHeight = "";
      if (!paginationWrap) return;
      const current = (pageInfo && Number(pageInfo.currentPage)) || state.page;
      const hasFilter = !!(state.genre || state.format || state.status || state.year || hasPhase2Filters());
      
      const { bounded, last } = browsePaginationBounds(hasFilter, pageInfo, current);
      if (!pageInfo || !pageInfo.hasNextPage && current >= last) {
        if (current <= 1) {
          paginationWrap.hidden = true;
          paginationWrap.innerHTML = "";
          return;
        }
      }
      const pages = [];
      const push = (p) => pages.push(p);
      push(1);
      const from = Math.max(2, current - 2);
      const to = Math.min(last - 1, current + 2);
      if (from > 2) push("…");
      for (let p = from; p <= to; p++) push(p);
      if (to < last - 1) push("…");
      if (last > 1) push(last);

      let html = `<button class="page-btn" type="button" data-page="${current - 1}"${current === 1 ? " disabled" : ""} aria-label="Previous page">‹ Prev</button>`;
      for (const p of pages) {
        if (p === "…") {
          html += `<span class="page-btn page-btn-static">…</span>`;
        } else {
          html += `<button class="page-btn${p === current ? " active" : ""}" type="button" data-page="${p}"${p === current ? ' aria-current="page"' : ""}>${p}</button>`;
        }
      }
      html += `<button class="page-btn" type="button" data-page="${current + 1}"${current >= last ? " disabled" : ""} aria-label="Next page">Next ›</button>`;
      
      if (bounded) {
        html += `<span class="page-btn page-btn-static" aria-live="polite">Page ${current}</span>`;
      } else if (last > 1) {
        html += `<span class="page-btn page-btn-static" aria-live="polite">Page ${current} of ${last}</span>`;
      }
      paginationWrap.innerHTML = html;
      paginationWrap.hidden = false;
    }

    function renderBrowseError(limited) {
      renderLiveNotice(null);
      grid.style.minHeight = "";
      grid.innerHTML = `<div class="zoro-empty-state">
        <h3 class="zoro-empty-state-title">${limited ? "Page outside the browsing limit" : "Catalogue temporarily unavailable"}</h3>
        <p class="zoro-empty-state-msg">${limited ? "Return to page 1 or refine your filters." : "Your filters are saved. Try loading the results again."}</p>
        <button class="btn-zoro-primary" id="browse-retry" type="button">${limited ? "Return to page 1" : "Retry"}</button>
      </div>`;
      document.getElementById("browse-retry").onclick = () => {
        if (limited) {
          state.page = 1;
          updateUrl();
        }
        load();
      };
      if (paginationWrap) {
        paginationWrap.hidden = true;
        paginationWrap.replaceChildren();
      }
      markContentReady();
    }

    /* Search error state: the live catalog didn't answer, so the search
       never ran — show that honestly with a Retry, never library titles. */
    function renderSearchError() {
      renderLiveNotice("Search couldn't reach the live catalog — try again.", "busy");
      grid.style.minHeight = "";
      grid.innerHTML = `
        <div class="zoro-empty-state">
          <h3 class="zoro-empty-state-title">Search is unavailable right now</h3>
          <p class="zoro-empty-state-msg">The live catalog didn't answer for "<span class="accent-query">${escapeHtml(state.q)}</span>". Your search wasn't run — try again in a moment.</p>
          <button class="btn-zoro-primary" id="search-retry-btn" type="button">Try search again</button>
        </div>`;
      const retryBtn = document.getElementById("search-retry-btn");
      if (retryBtn) retryBtn.addEventListener("click", () => load());
      if (paginationWrap) {
        paginationWrap.hidden = true;
        paginationWrap.innerHTML = "";
      }
      markContentReady();
    }

    function renderEmptyState() {
      grid.innerHTML = `
        <div class="zoro-empty-state" id="zoro-empty-state">
          <div class="zoro-empty-state-icon">
            <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="11" cy="11" r="8"></circle>
              <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
            </svg>
          </div>
          <h3 class="zoro-empty-state-title">${isSearch() ? `No anime found for '${escapeHtml(state.q)}'` : "No Anime Found"}</h3>
          <p class="zoro-empty-state-msg">We couldn't find any results${isSearch() ? ` for "<span class="accent-query">${escapeHtml(state.q)}</span>"` : ""}. Try another title or genre, or return to the full shelf.</p>
          <a href="browse" class="empty-state-browse-link">Back to Browse</a>
        </div>`;
      if (paginationWrap) {
        paginationWrap.hidden = true;
        paginationWrap.innerHTML = "";
      }
      markContentReady();
    }

    /* ---- the main load ---- */
    let loadToken = 0;
    async function load() {
      const token = ++loadToken;
      
      if (!hasInitialCards || token > 1) renderGridSkeleton();
      renderRelatedSearchBar([]);
      updateHeading(null, null);
      let path;
      if (isSearch()) {
        path = `/api/search?q=${encodeURIComponent(state.q)}&page=${state.page}&grouped=1`;
      } else {
        const qs = new URLSearchParams();
        qs.set("sort", state.sort);
        
        if (audio) qs.set("audio", audio);
        else if (view) qs.set("view", view);
        if (kind) qs.set("kind", kind);
        if (state.genre) qs.set("genre", state.genre);
        if (state.format) qs.set("format", state.format);
        if (state.status) qs.set("status", state.status);
        if (state.year) qs.set("year", state.year);
        
        if (state.minScore) qs.set("minScore", state.minScore);
        if (state.maxScore) qs.set("maxScore", state.maxScore);
        if (state.season) qs.set("season", state.season);
        if (state.tags.length) qs.set("tags", state.tags.join(","));
        if (state.startAfter) qs.set("startAfter", state.startAfter);
        if (state.startBefore) qs.set("startBefore", state.startBefore);
        qs.set("page", String(state.page));
        path = `/api/browse?${qs.toString()}`;
      }

      const res = await api(path);
      if (token !== loadToken) return;

      if (!res.ok) {
        if (isSearch()) {
          renderSearchError();
          updateHeading(null, null);
          return;
        }
        renderBrowseError(res.data?.error === "page_limit");
        updateHeading(null, null);
        return;
      }

      renderLiveNotice(null);
      const data = res.data || {};
      const pageInfo = data.pageInfo || {};

      if (isSearch()) {
        const rawLocal = Array.isArray(data.local) ? data.local : [];
        const rawMore = Array.isArray(data.results) ? data.results : [];
        const local = rankSearchResults(rawLocal, state.q);
        const more = rankSearchResults(rawMore, state.q);
        /* Degraded mode (user order 2026-11-29): the live catalog was busy
           and the server answered from the local catalog instead
           (liveAvailable: false). Show those matches with a busy notice —
           never a dead error when the library has the title. */
        const liveAvailable = data.liveAvailable !== false;

        const filtered = state.genre
          ? more.filter((t) => (t.genres || []).some((g) => g.toLowerCase() === state.genre.toLowerCase()))
          : more;

        if (!local.length && !filtered.length) {
          renderRelatedSearchBar([]);
          if (!liveAvailable) {
            renderSearchError();
            updateHeading(null, null);
            return;
          }
          renderEmptyState();
          updateHeading(0, pageInfo);
          return;
        }

        const apiRelated = Array.isArray(data.related)
          ? data.related.filter((g) => typeof g === "string" && g.trim()).slice(0, 6)
          : null;
        const relatedGenres = (apiRelated && apiRelated.length)
          ? apiRelated
          : relatedSearchTerms([...local, ...filtered], state.q);
        renderRelatedSearchBar(relatedGenres);
        
        const total = Number.isFinite(Number(pageInfo.total)) ? Number(pageInfo.total) : filtered.length;
        const availableTotal = total;
        grid.innerHTML =
          (local.length
            ? `<div class="live-result-group"><div class="live-result-group-title">On <span class="accent">AniFlick</span><span class="live-result-group-count">${local.length} curated</span></div><div class="cards-grid-zoro" id="live-local-grid">${local.map((t) => {
              const name = displayTitleName(t);
              return `
              <div class="zoro-card" data-slug="${escapeHtml(t.slug)}" data-title="${escapeHtml(name)}">
                <a class="zoro-card-poster" href="${detailHref(t.slug)}">
                  <img src="${escapeHtml(coverOf(t))}" alt="${escapeHtml(name)}" loading="eager" decoding="async" ${livePosterAttrs(true)}>
                  <div class="zoro-play-overlay"><div class="zoro-play-circle">▶</div></div>
                  ${multiAudioBadge(t)}
                  <div class="zoro-poster-badges">
                    <div class="badges-left">${subBadge(t)}${dubBadge(t)}</div>
                  </div>
                </a>
                <div class="zoro-card-info">
                  <span class="zoro-card-title" title="${escapeHtml(name)}" ${titleDataAttrs(t)}>${escapeHtml(name)}</span>
                  <div class="zoro-card-submeta"><span>${escapeHtml(t.kind || "Series")}</span>${cardYearPart(t)}</div>
                </div>
              </div>`;
            }).join("")}</div></div>`
            : "") +
          (filtered.length
            ? `<div class="live-result-group"><div class="live-result-group-title">More <span class="accent">results</span><span class="live-result-group-count">${filtered.length} of ${availableTotal}</span></div><div class="cards-grid-zoro">${filtered.map((t, i) => renderLiveCard(t, { eager: i < 6 })).join("")}</div></div>`
            : "");
        preloadPosters([...local, ...filtered], 6);
        updateHeading(local.length + filtered.length, pageInfo);
        renderPagination(pageInfo);
        attachTooltipListeners();
        markContentReady();
        if (!liveAvailable) {
          renderLiveNotice("Showing library matches only — the live catalog didn't answer. Try again in a moment.", "busy");
        }
        return;
      }
      const results = Array.isArray(data.results) ? data.results : [];
      renderRelatedSearchBar([]);
      if (!results.length) {
        renderEmptyState();
        updateHeading(0, pageInfo);
        return;
      }
      grid.innerHTML = results.map((t, i) => renderLiveCard(t, { eager: i < 6 })).join("");
      preloadPosters(results, 6);
      updateViewNote(pageInfo);
      updateHeading(results.length, pageInfo);
      renderPagination(pageInfo);
      markContentReady();
    }

    /* ---- filters ---- */
    function setSort(value) {
      sortExplicitlyChosen = true;
      state.sort = SORT_LABELS[value] ? value : "trending";
      state.page = 1;
      updateUrl();
      load();
    }

    if (chipsWrap) {
      chipsWrap.addEventListener("click", (e) => {
        const chip = e.target.closest(".genre-chip-zoro");
        if (!chip) return;
        chipsWrap.querySelectorAll(".genre-chip-zoro").forEach((c) => {
          c.classList.remove("active");
          c.setAttribute("aria-pressed", "false");
        });
        chip.classList.add("active");
        chip.setAttribute("aria-pressed", "true");
        state.genre = decodeURIComponent(chip.dataset.genre || "");
        if (!sortExplicitlyChosen) {
          state.sort = defaultSortForState();
          if (sortSelect) sortSelect.value = state.sort;
        }
        state.page = 1;
        updateUrl();
        load();
      });
    }

    if (sortSelect) {
      sortSelect.value = state.sort;
      sortSelect.addEventListener("change", () => setSort(sortSelect.value));
    }
    if (formatSelect) {
      formatSelect.value = state.format || "";
      formatSelect.addEventListener("change", () => {
        state.format = formatSelect.value || "";
        state.page = 1;
        updateUrl();
        load();
      });
    }
    if (statusSelect) {
      statusSelect.value = state.status || "";
      statusSelect.addEventListener("change", () => {
        state.status = statusSelect.value || "";
        state.page = 1;
        updateUrl();
        load();
      });
    }
    if (yearSelect) {
      yearSelect.addEventListener("change", () => {
        state.year = yearSelect.value || "";
        state.page = 1;
        syncYearUI();
        updateUrl();
        load();
      });
    }
    
    if (paginationWrap) {
      paginationWrap.addEventListener("click", (e) => {
        const btn = e.target.closest(".page-btn");
        if (!btn || btn.disabled) return;
        const p = Number(btn.dataset.page);
        if (!Number.isFinite(p) || p === state.page) return;
        state.page = p;
        updateUrl();
        scrollBrowseResultsToTop();
        load();
      });
    }

    /* ---- Phase 2 filter panel ---- */
    if (filtersToggle) {
      filtersToggle.addEventListener("click", () => {
        setFiltersOpen(filtersBody ? filtersBody.hidden : false);
      });
    }
    if (tagChipsWrap) {
      
      tagChipsWrap.addEventListener("click", (e) => {
        const chip = e.target.closest(".filter-tag-chip");
        if (!chip) return;
        const tag = chip.dataset.tag;
        const idx = state.tags.findIndex((t) => t.toLowerCase() === tag.toLowerCase());
        if (idx >= 0) state.tags.splice(idx, 1);
        else state.tags.push(tag);
        const isActive = idx < 0;
        chip.classList.toggle("active", isActive);
        chip.setAttribute("aria-pressed", isActive ? "true" : "false");
      });
    }
    if (filtersApply) filtersApply.addEventListener("click", applyFilters);
    if (filtersReset) filtersReset.addEventListener("click", resetFilters);
    if (activeFilterChipsEl) {
      activeFilterChipsEl.addEventListener("click", (e) => {
        const btn = e.target.closest(".active-filter-chip-remove");
        if (!btn) return;
        clearSingleFilter(btn.dataset.filterKey || "", btn.dataset.filterValue || "");
      });
    }
    if (filtersClearAll) filtersClearAll.addEventListener("click", clearAllFilters);

    window.__onSearchLiveFilter = (q) => {
      state.q = (q || "").trim();
      state.page = 1;
      if (searchInput) searchInput.value = state.q;
      
      if (filterRow) filterRow.hidden = isSearch();
      if (filtersPanel) filtersPanel.hidden = isSearch();
      updateUrl();
      load();
    };

    renderChips();
    renderYears();
    syncFilterUI();
    setFiltersOpen(hasPhase2Filters());
    syncYearUI();
    if (filterRow) filterRow.hidden = isSearch();
    if (filtersPanel) filtersPanel.hidden = isSearch();
    updateHeading(null, null);
    await load();
  }

  /* __LIVE_DETAIL_LOGIC_START__ */
  const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  function liveDateParts(date) {
    if (!date) return null;
    const y = Number(date.year);
    const m = Number(date.month);
    const d = Number(date.day);
    if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return null;
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    return { y, m, d };
  }

  function liveAiredRange(start, end) {
    const s = liveDateParts(start);
    const e = liveDateParts(end);
    if (!s && !e) return "";
    const fmt = (p) => `${MONTH_SHORT[p.m - 1]} ${p.d}`;
    if (s && e) {
      if (s.y === e.y) {
        if (s.m === e.m && s.d === e.d) return `${fmt(s)}, ${s.y}`;
        return `${fmt(s)} – ${fmt(e)}, ${s.y}`;
      }
      return `${fmt(s)}, ${s.y} – ${fmt(e)}, ${e.y}`;
    }
    if (s) return `${fmt(s)}, ${s.y} –`;
    return `– ${fmt(e)}, ${e.y}`;
  }

  function liveAiredDisplay(t) {
    if (!t) return "TBA";
    const range = liveAiredRange(t.startDate, t.endDate);
    if (range) return range;
    const s = t.startDate;
    if (s && Number.isFinite(Number(s.year))) {
      const y = Number(s.year);
      const m = Number(s.month);
      if (Number.isFinite(m) && m >= 1 && m <= 12) return `${MONTH_SHORT[m - 1]} ${y}`;
      return String(y);
    }
    if (t.status === "NOT_YET_RELEASED") return "TBA";
    return t.year ? String(t.year) : "TBA";
  }

  function liveSeasonLabel(season) {
    const map = { WINTER: "Winter", SPRING: "Spring", SUMMER: "Summer", FALL: "Fall" };
    return map[String(season || "").toUpperCase()] || null;
  }

  const MORE_SEASONS_TYPES = new Set(["SEQUEL", "PREQUEL"]);
  const RELATED_ANIME_TYPES = new Set(["ADAPTATION", "SIDE_STORY", "SPIN_OFF", "SUMMARY", "CHARACTER", "OTHER"]);

  function liveRelationLabel(type) {
    return String(type || "").toLowerCase().replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  }

  function liveMoreSeasons(relations) {
    return (Array.isArray(relations) ? relations : [])
      .filter((r) => r && MORE_SEASONS_TYPES.has(String(r.relationType || "").toUpperCase()));
  }

  function liveRelatedAnime(relations) {
    return (Array.isArray(relations) ? relations : [])
      .filter((r) => r && RELATED_ANIME_TYPES.has(String(r.relationType || "").toUpperCase()));
  }

  function liveCharacters(characters) {
    return (Array.isArray(characters) ? characters : []).slice(0, 6);
  }
  /* __LIVE_DETAIL_LOGIC_END__ */

  async function initAzList() {
    const grid = document.getElementById("az-grid");
    if (!grid) return;

    const bar = document.getElementById("az-bar");
    const headingEl = document.getElementById("az-heading");
    const subheadingEl = document.getElementById("az-subheading");
    const paginationWrap = document.getElementById("az-pagination");

    const LETTERS = ["0-9", ...Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i))];

    const params = new URLSearchParams(window.location.search);
    const state = {
      letter: normalizeAzLetterParam(params.get("letter")) || "all",
      page: (() => {
        const p = Number(params.get("page"));
        return Number.isFinite(p) && p > 0 ? Math.floor(p) : 1;
      })(),
    };

    /* ---- letter bar ---- */
    function renderBar() {
      if (!bar) return;
      bar.innerHTML = ["all", ...LETTERS].map(letter => {
        const active = state.letter === letter;
        const href = letter === "all" ? "/az-list" : "/az-list?letter=" + letter;
        return `<a class="az-chip${active ? " active" : ""}" href="${href}" data-letter="${letter}"${active ? ' aria-current="page"' : ''}>${letter === "all" ? "All" : letter}</a>`;
      }).join("");
    }

    function normalizeAzLetterParam(value) {
      const raw = String(value == null ? "all" : value).trim().toLowerCase();
      if (!raw || raw === "all") return "all";
      if (raw === "0-9" || raw === "09" || raw === "digit" || raw === "digits") return "0-9";
      if (/^[a-z]$/.test(raw)) return raw.toUpperCase();
      return null;
    }

    function updateUrl() {
      const p = new URLSearchParams();
      if (state.letter !== "all") p.set("letter", state.letter);
      if (state.page > 1) p.set("page", String(state.page));
      const qs = p.toString();
      window.history.replaceState({}, "", `az-list${qs ? `?${qs}` : ""}`);
    }

    function renderSkeleton() {
      grid.innerHTML = Array.from({ length: LIVE_PAGE_SIZE }, () => `
        <div class="zoro-card zoro-card-skeleton" aria-hidden="true">
          <div class="zoro-card-poster skeleton-shimmer"></div>
          <div class="zoro-card-info">
            <div class="skeleton-line skeleton-shimmer skeleton-w-85"></div>
            <div class="skeleton-line skeleton-shimmer skeleton-w-55"></div>
          </div>
        </div>`).join("");
    }

    function updateHeading(pageInfo) {
      if (!headingEl) return;
      const total = pageInfo?.total != null && Number.isFinite(Number(pageInfo.total)) ? Number(pageInfo.total) : null;
      const capped = !!(pageInfo && pageInfo.capped);
      const countPart = total == null ? "" : ` <span class="accent">(${total.toLocaleString()}${capped ? "+" : ""} ${total === 1 && !capped ? "title" : "titles"})</span>`;
      const label = state.letter === "all" ? "A-Z <span class=\"accent\">Anime List</span>"
        : `${escapeHtml(state.letter)} <span class=\"accent\">Anime</span>`;
      headingEl.innerHTML = `<span>${label}${countPart}</span>`;
      if (subheadingEl) {
        subheadingEl.textContent = state.letter === "all"
          ? "The whole live catalog, sorted by title."
          : `Titles whose name starts with “${state.letter}”.`;
      }
    }

    function renderPagination(pageInfo) {
      if (!paginationWrap) return;
      if (!pageInfo) {
        paginationWrap.hidden = true;
        paginationWrap.innerHTML = "";
        return;
      }
      const current = (pageInfo && Number(pageInfo.currentPage)) || state.page;
      const last = (pageInfo && Number(pageInfo.lastPage)) || 1;
      if (last <= 1 && !(pageInfo && pageInfo.hasNextPage)) {
        paginationWrap.hidden = true;
        paginationWrap.innerHTML = "";
        return;
      }
      const pages = [];
      pages.push(1);
      const from = Math.max(2, current - 2);
      const to = Math.min(last - 1, current + 2);
      if (from > 2) pages.push("…");
      for (let p = from; p <= to; p++) pages.push(p);
      if (to < last - 1) pages.push("…");
      if (last > 1) pages.push(last);

      let html = `<button class="page-btn" type="button" data-page="${current - 1}"${current === 1 ? " disabled" : ""} aria-label="Previous page">‹ Prev</button>`;
      for (const p of pages) {
        if (p === "…") {
          html += `<span class="page-btn page-btn-static">…</span>`;
        } else {
          html += `<button class="page-btn${p === current ? " active" : ""}" type="button" data-page="${p}"${p === current ? ' aria-current="page"' : ""}>${p}</button>`;
        }
      }
      html += `<button class="page-btn" type="button" data-page="${current + 1}"${current >= last ? " disabled" : ""} aria-label="Next page">Next ›</button>`;
      if (last > 1) {
        html += `<span class="page-btn page-btn-static" aria-live="polite">Page ${current} of ${last}</span>`;
      }
      paginationWrap.innerHTML = html;
      paginationWrap.hidden = false;
    }

    function renderEmpty() {
      grid.innerHTML = `
        <div class="zoro-empty-state">
          <div class="zoro-empty-state-icon">
            <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="11" cy="11" r="8"></circle>
              <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
            </svg>
          </div>
          <h3 class="zoro-empty-state-title">No Anime Found</h3>
          <p class="zoro-empty-state-msg">We couldn't find any titles for “${escapeHtml(state.letter)}”. Try another letter.</p>
          <a href="az-list" class="empty-state-browse-link">Back to A-Z List</a>
        </div>`;
      if (paginationWrap) {
        paginationWrap.hidden = true;
        paginationWrap.innerHTML = "";
      }
    }

    async function renderLibraryFallback(token, letter) {
      const res = await fetchTitles(18);
      if (token !== loadToken) return;
      renderLiveNotice(LIVE_LIBRARY_MESSAGE, "library");
      const allTitles = (res.ok && res.data && Array.isArray(res.data.titles)) ? res.data.titles : [];
      const sortName = (title) => String(title.romajiTitle || title.name || "").trim();
      const titles = allTitles.filter((title) => {
        const name = sortName(title);
        return letter === "all" || (letter === "0-9" ? /^\d/.test(name) : name.toUpperCase().startsWith(letter));
      }).sort((left, right) => sortName(left).localeCompare(sortName(right)));
      if (allTitles.length && !titles.length) {
        renderEmpty();
        return;
      }
      if (!titles.length) {
        grid.innerHTML = `<div class="zoro-empty-state"><h3 class="zoro-empty-state-title">Nothing to show</h3><p class="zoro-empty-state-msg">The catalog could not be reached right now. Please try again in a moment.</p></div>`;
        return;
      }
      grid.innerHTML = titles.map((t) => {
        const name = displayTitleName(t);
        return `
        <div class="zoro-card" data-slug="${escapeHtml(t.slug)}" data-title="${escapeHtml(name)}">
          <a class="zoro-card-poster" href="${detailHref(t.slug)}">
            <img src="${escapeHtml(coverOf(t))}" alt="${escapeHtml(name)}" loading="lazy" decoding="async" ${livePosterAttrs()}>
            <div class="zoro-play-overlay"><div class="zoro-play-circle">▶</div></div>
            ${multiAudioBadge(t)}
            <div class="zoro-poster-badges">
              <div class="badges-left">${subBadge(t)}${dubBadge(t)}</div>
            </div>
          </a>
          <div class="zoro-card-info">
            <span class="zoro-card-title" title="${escapeHtml(name)}" ${titleDataAttrs(t)}>${escapeHtml(name)}</span>
            <div class="zoro-card-submeta"><span>${escapeHtml(t.kind || "Series")}</span>${cardYearPart(t)}</div>
          </div>
        </div>`;
      }).join("");
      if (paginationWrap) {
        paginationWrap.hidden = true;
        paginationWrap.innerHTML = "";
      }
      markContentReady();
    }

    let loadToken = 0;
    async function load() {
      const token = ++loadToken;
      renderSkeleton();
      updateHeading(null);
      
      if (paginationWrap) {
        paginationWrap.hidden = true;
        paginationWrap.innerHTML = "";
      }
      
      const path = state.letter === "all"
        ? `/api/browse?sort=az&page=${state.page}`
        : `/api/az?letter=${encodeURIComponent(state.letter)}&page=${state.page}`;
      const res = await api(path);
      if (token !== loadToken) return;

      if (!res.ok) {
        await renderLibraryFallback(token, state.letter);
        return;
      }

      renderLiveNotice(null);
      const data = res.data || {};
      const pageInfo = data.pageInfo || {};
      const results = Array.isArray(data.results) ? data.results : [];
      if (!results.length) {
        renderEmpty();
        updateHeading(pageInfo);
        return;
      }

      grid.innerHTML = results.map((t) => renderLiveCard(t)).join("");
      updateHeading(pageInfo);
      renderPagination(pageInfo);
      markContentReady();
    }

    if (bar) {
      bar.addEventListener("click", (e) => {
        const chip = e.target.closest(".az-chip");
        if (!chip || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
        e.preventDefault();
        const letter = normalizeAzLetterParam(chip.dataset.letter);
        if (!letter || letter === state.letter) return;
        state.letter = letter;
        state.page = 1;
        renderBar();
        bar.querySelector('[aria-current="page"]')?.focus();
        updateUrl();
        load();
      });
    }

    if (paginationWrap) {
      paginationWrap.addEventListener("click", (e) => {
        const btn = e.target.closest(".page-btn");
        if (!btn || btn.disabled) return;
        const p = Number(btn.dataset.page);
        if (!Number.isFinite(p) || p === state.page) return;
        state.page = p;
        updateUrl();
        scrollBrowseResultsToTop();
        load();
      });
    }

    renderBar();
    updateHeading(null);
    await load();
  }

  async function initLiveRails() {
    const rails = [
      { id: "live-top-airing-grid", path: "/api/browse?sort=popular&status=RELEASING&page=1", mode: "browse" },
      { id: "live-top-upcoming-grid", path: "/api/browse?sort=popular&status=NOT_YET_RELEASED&page=1", mode: "browse" },
      { id: "live-trending-grid", path: "/api/browse?sort=trending&page=1", mode: "browse" },
      { id: "live-top-rated-grid", path: "/api/browse?sort=top&page=1", mode: "browse" },
      
      { id: "live-new-on-grid", path: "/api/browse?sort=newest&page=1", mode: "browse" },
      { id: "live-latest-episodes-grid", path: "/api/airing?page=1&mode=recent", mode: "airing" },
      { id: "live-most-favorite-grid", path: "/api/browse?sort=favourites&page=1", mode: "browse" },
      { id: "live-latest-completed-grid", path: "/api/browse?sort=completed&status=FINISHED&page=1", mode: "browse" },
    ];

    async function loadRail(rail) {
      const el = document.getElementById(rail.id);
      if (!el) return;
      const section = el.closest("section");
      const res = await api(rail.path);
      if (!res.ok || !res.data || !Array.isArray(res.data.results)) {
        if (section) section.hidden = true;
        el.innerHTML = "";
        return;
      }
      const results = res.data.results;
      if (!results.length) {
        if (section) section.hidden = true;
        el.innerHTML = "";
        return;
      }

      if (rail.mode === "airing") {
        const airedRows = results.filter((row) => row.airingAt <= Date.now() / 1000 && !isUpcoming(row.media));
        if (section) section.hidden = airedRows.length === 0;
        el.innerHTML = airedRows.map((row) => {
          const media = row.media || {};
          const aired = timeSinceLabel(row.airingAt);
          return renderLiveCard(media, {
            href: liveWatchHref(media, row.episode),
            submeta: `Ep ${row.episode}${aired ? ` · ${aired}` : ""}`,
          });
        }).join("");
      } else {
        el.innerHTML = results.map((t) => renderLiveCard(t)).join("");
      }
    }

    /* Skeletons first, then ALL rails fetch in parallel (user order
       2026-11-29: fast load). The old sequential loop made a cold
       homepage pay ~6 x one AniList round-trip, one after another. */
    for (const rail of rails) {
      const el = document.getElementById(rail.id);
      if (!el) continue;
      el.innerHTML = Array.from({ length: 12 }, () => `
        <div class="zoro-card zoro-card-skeleton" aria-hidden="true">
          <div class="zoro-card-poster skeleton-shimmer"></div>
          <div class="zoro-card-info">
            <div class="skeleton-line skeleton-shimmer skeleton-w-85"></div>
            <div class="skeleton-line skeleton-shimmer skeleton-w-55"></div>
          </div>
        </div>`).join("");
    }
    await Promise.all(rails.map(loadRail));
  }

  function attachTooltipListeners() {
    const tip = createHoverTooltip();
    const cards = document.querySelectorAll(".zoro-card");

    cards.forEach((card) => {
      
      if (!card.dataset.slug) return;
      card.addEventListener("mouseenter", async (e) => {
        const slug = card.dataset.slug;
        activeHoverSlug = slug;

        const res = await api(`/api/titles/${encodeURIComponent(slug)}`);
        
        if (activeHoverSlug !== slug || !card.matches(":hover")) return;
        if (!res.ok || !res.data) return;

        const t = res.data.title;
        const rating = scoreLabel(t);
        tip.innerHTML = `
          <div class="tooltip-title">${escapeHtml(displayTitleName(t))}</div>
          <div class="tooltip-rating">${rating ? `★ ${rating} <span class="tooltip-rating-meta">(AniList)</span>` : `<span class="tooltip-rating-meta">Not yet rated</span>`}</div>
          <div class="tooltip-synopsis">${escapeHtml(t.synopsis || t.tagline)}</div>
          <div class="tooltip-meta-rows">
            <span><strong>Type:</strong> ${escapeHtml(t.kind)}</span>
            <span><strong>Studio:</strong> ${escapeHtml(t.studio)}</span>
            <span><strong>Genres:</strong> ${t.genres ? t.genres.map((g) => escapeHtml(genreLabel(g))).join(", ") : "Action"}</span>
          </div>
          ${isUpcoming(t) ? `<span>${escapeHtml(upcomingLabel(t))}</span>` : `<a class="btn-zoro-primary btn-tooltip-watch" href="${watchHref(t.slug, 1)}">▶ Watch Now</a>`}
        `;

        const rect = card.getBoundingClientRect();
        let left = rect.right + 12;
        if (left + 330 > window.innerWidth) {
          left = rect.left - 332;
        }
        if (left < 10) left = 10;

        const minTop = window.scrollY + 76;
        let top = Math.max(rect.top + window.scrollY, minTop);

        tip.style.left = `${left}px`;
        tip.style.top = `${top}px`;
        tip.style.display = "block";
        tip.classList.add("is-visible");
      });

      card.addEventListener("mouseleave", () => {
        hideHoverTooltip();
      });
    });
  }

  const GENRE_META = {
    action: { icon: "⚔️", kanji: "戦闘", label: "Action", desc: "High-octane sword fights, jujutsu martial arts, ninja battles, and intense physical confrontations." },
    adventure: { icon: "🗺️", kanji: "冒険", label: "Adventure", desc: "Grand voyages, uncharted lands, pirate crews, and journeys beyond the horizon." },
    fantasy: { icon: "✨", kanji: "幻想", label: "Fantasy", desc: "Elven journeys, mystical spells, ancient dungeons, and mythical realms beyond ordinary human time." },
    supernatural: { icon: "👁️", kanji: "怪異", label: "Supernatural", desc: "Spirits, cursed energy, exorcisms, and dark folklore hidden behind the veneer of modern Tokyo." },
    romance: { icon: "🌸", kanji: "恋愛", label: "Romance", desc: "Heartwarming confessions, rooftop encounters, unspoken feelings, and winter train stations." },
    drama: { icon: "🎭", kanji: "演劇", label: "Drama", desc: "Emotional human journeys, moral dilemmas, personal sacrifices, and complex character growth." },
    sports: { icon: "⚽", kanji: "競技", label: "Sports", desc: "High-stakes tournaments, ego-fueled rivalries, and the relentless pursuit of perfection." },
    comedy: { icon: "🤣", kanji: "喜劇", label: "Comedy", desc: "Secret agents playing house, chaotic mind games, hilarious misunderstandings, and witty banter." },
    mecha: { icon: "🤖", kanji: "機甲", label: "Mecha", desc: "Bio-mechanical armor, orbital warfare, cybernetic cockpits, and machines forged to survive the stars." },
    horror: { icon: "🩸", kanji: "恐怖", label: "Horror", desc: "Abandoned subway lines, psychological time slips, body horror, and midnight supernatural dread." },
    music: { icon: "🎸", kanji: "音楽", label: "Music", desc: "Basement guitar riffs, bedroom beatmakers, midnight diner jams, and soul-stirring concert climaxes." },
    mystery: { icon: "🔍", kanji: "謎解", label: "Mystery", desc: "Time loop paradoxes, cold case crimes, cryptic disappearance notices, and cerebral deductions." },
    life: { icon: "🍜", kanji: "日常", label: "Slice of Life", desc: "Cozy noodle bars after hours, quiet afternoon walks, nostalgic memories, and everyday companionship." },
    /* The five AniList genres that used to fall through to the generic
       "Explore this curated shelf of titles." placeholder every card showed. */
    ecchi: { icon: "💋", kanji: "微熱", label: "Ecchi", desc: "Suggestive comedy and fan service in otherwise mainstream stories — mature themes, marked 18+." },
    "mahou shoujo": { icon: "🪄", kanji: "魔法少女", label: "Mahou Shoujo", desc: "Transforming heroines, talking mascots, and sparkling magic in the fight against the dark." },
    psychological: { icon: "🧠", kanji: "心理", label: "Psychological", desc: "Mind games, unreliable narrators, and stories that turn the pressure inward instead of outward." },
    "sci-fi": { icon: "🛰️", kanji: "科学", label: "Sci-Fi", desc: "Cybernetic cities, generation ships, AI ethics, and futures that extrapolate today's science." },
    thriller: { icon: "🔪", kanji: "緊張", label: "Thriller", desc: "Cat-and-mouse chases, ticking clocks, and stakes that tighten with every episode." },
  };

  const GENRE_LABELS = {
    action: "Action", adventure: "Adventure", comedy: "Comedy", drama: "Drama",
    ecchi: "Ecchi", fantasy: "Fantasy", horror: "Horror", "mahou shoujo": "Mahou Shoujo",
    mecha: "Mecha", music: "Music", mystery: "Mystery", psychological: "Psychological",
    romance: "Romance", "sci-fi": "Sci-Fi", "slice of life": "Slice of Life",
    sports: "Sports", supernatural: "Supernatural", thriller: "Thriller",
  };

  function genreLabel(g) {
    const k = String(g || "").toLowerCase();
    return (GENRE_META[k] && GENRE_META[k].label) || GENRE_LABELS[k] || k.charAt(0).toUpperCase() + k.slice(1);
  }

  async function initGenresPage() {
    const grid = document.querySelector(".genres-shelf-grid");
    if (!grid) return;

    function renderSkeleton() {
      grid.innerHTML = Array.from({ length: 6 }, () => `
        <div class="genre-shelf-card genre-shelf-skeleton" aria-hidden="true">
          <div class="skeleton-line skeleton-shimmer skeleton-w-60-tall"></div>
          <div class="skeleton-line skeleton-shimmer skeleton-w-90"></div>
          <div class="skeleton-line skeleton-shimmer skeleton-w-75"></div>
        </div>`).join("");
    }

    function renderError() {
      grid.innerHTML = `
        <div class="zoro-empty-state" style="grid-column: 1 / -1;">
          <h3 class="zoro-empty-state-title">Genres temporarily unavailable</h3>
          <p class="zoro-empty-state-msg">We couldn't load the live genre list right now. Please try again in a moment.</p>
          <button type="button" class="btn-zoro-primary" id="genres-retry-btn">Try Again</button>
        </div>`;
      const retryBtn = document.getElementById("genres-retry-btn");
      if (retryBtn) retryBtn.addEventListener("click", () => loadGenres());
      markContentReady();
    }

    async function loadGenres() {
      if (!grid.querySelector(".genre-shelf-skeleton")) renderSkeleton();
      const res = await api("/api/genres");
      if (!res.ok || !res.data) {
        renderError();
        return;
      }
      const all = Array.isArray(res.data.allGenres) ? res.data.allGenres : [];
      const keys = Array.from(new Set(all.map((g) => canonicalGenreName(g)).filter(Boolean))).sort((a, b) => a.localeCompare(b));

      if (!keys.length) {
        renderError();
        return;
      }

      grid.innerHTML = keys
        .map((rawKey) => {
          const key = canonicalGenreName(rawKey);
          const lower = key.toLowerCase();
          const meta = GENRE_META[lower] || (lower === "slice of life" ? GENRE_META.life : null) || {
            icon: "🎬",
            kanji: "棚",
            label: genreLabel(key),
            desc: "Explore this curated shelf of titles.",
          };
          return `
            <a class="genre-shelf-card" href="browse?genre=${encodeURIComponent(key)}" data-genre="${escapeHtml(key)}">
              <div class="genre-card-watermark">${meta.kanji}</div>
              <div class="genre-card-top">
                <div class="genre-card-icon-pill">${meta.icon}</div>
              </div>
              <div>
                <div class="genre-card-title">
                  ${escapeHtml(meta.label)} <span class="genre-card-kanji-sub">/ ${meta.kanji}</span>
                </div>
                <p class="genre-card-desc">${escapeHtml(meta.desc)}</p>
              </div>
              <div class="genre-card-footer">
                <span>Explore ${escapeHtml(meta.label)} Shelf</span>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 12h14M12 5l7 7-7 7"/></svg>
              </div>
            </a>
          `;
        })
        .join("");

      const renderedCount = grid.querySelectorAll(".genre-shelf-card").length;
      const heroAccent = document.querySelector(".genres-hero-header h1 .accent");
      if (heroAccent) heroAccent.textContent = `${renderedCount} Genre Shelves`;
      markContentReady();
    }

    await loadGenres();
  }

  let activeEpisode = 1;
  let reloadComments = null;

  async function initWatchPage() {
    const watchStage = document.getElementById("zoro-video-stage");
    if (!watchStage) return;
    await authReadyPromise;

    const params = new URLSearchParams(window.location.search);
    
    const currentSlug = (params.get("slug") || params.get("id") || "").trim();
    let currentEp = parseInt(params.get("ep"), 10) || 1;

    const liveParam = params.get("live");
    const liveId = liveParam ? parseInt(liveParam, 10) : null;
    const isLive = !!liveId && Number.isFinite(liveId) && liveId > 0;
    const progressKey = isLive ? `live-${liveId}` : currentSlug;
    
    let liveAiredCount = 0;
    let liveEpisodesUnknown = false;
    
    let currentTrack = "sub";
    let preferredTrack = "sub";
    
    let loadInFlight = false;

    /* __PLAYER_IFRAME_SANDBOX_START__ */
    /* SECURITY (audit B1): NO allow-same-origin on the shared literal.
       With allow-scripts + allow-same-origin a compromised/malicious
       player could self-navigate to an AniFlick URL, regain our origin,
       remove its own sandbox and reach the parent DOM. Without it the
       player runs in an opaque origin: it can still play video (scripts,
       forms, presentation) but cannot read cookies, storage or the parent
       page. Zoko requires its own origin for playback.
       All providers are now sandboxed; the watch CSP excludes AniFlick from frame-src.
       Existing provider-specific compatibility exceptions:
       - nxsha gets allow-same-origin — its Next.js app must call its
         own API from JS and the API sends no Access-Control-Allow-Origin
         header, so from an opaque origin the fetch is CORS-blocked and the
         player never loads ("This page couldn't load", verified 4x in a
         real browser).
       - backup (TVplus) gets allow-same-origin for the same reason: its
         embed loads FlixCloud (flixcloud.cc), whose ES module scripts are
         fetched in CORS mode. From an opaque origin those fail with
         "Origin null is not allowed by Access-Control-Allow-Origin" and
         the player stays stuck on "Initializing secure pipeline…".
       Every other server keeps the B1 literal. */
    const PLAYER_IFRAME_SANDBOX = "allow-scripts allow-forms allow-presentation";

    const PLAYER_IFRAME_SANDBOX_BY_SERVER = {
      zoko: "allow-scripts allow-same-origin allow-forms allow-presentation",
      backup: "allow-scripts allow-same-origin allow-forms allow-presentation",
      megaplay: PLAYER_IFRAME_SANDBOX,
      animegg: PLAYER_IFRAME_SANDBOX,
      vidstream3: PLAYER_IFRAME_SANDBOX,
      nxsha: "allow-scripts allow-same-origin allow-forms allow-presentation",
    };
    /* __PLAYER_IFRAME_SANDBOX_END__ */
    let iframe = document.getElementById("zoko-embed-frame");
    let playerConsent = false;
    
    function applyIframeSandbox(server) {
      if (!iframe) return;
      const value = Object.prototype.hasOwnProperty.call(PLAYER_IFRAME_SANDBOX_BY_SERVER, server)
        ? PLAYER_IFRAME_SANDBOX_BY_SERVER[server]
        : PLAYER_IFRAME_SANDBOX;
      iframe.setAttribute("sandbox", value);
    }
    const coverOverlay = document.getElementById("video-cover-overlay");
    const spinner = document.getElementById("zoko-player-spinner");
    const spinnerTextEl = document.getElementById("zoko-spinner-text");
    const spinnerSubEl = document.getElementById("zoko-spinner-sub");
    let spinnerProgressTimer = null;
    let spinnerShownAt = 0;

    function updateSpinnerProgressText() {
      if (!spinner || spinner.hidden) return;
      const elapsed = Math.floor((Date.now() - spinnerShownAt) / 1000);
      if (spinnerTextEl) {
        if (elapsed < 3) spinnerTextEl.textContent = "Connecting to player…";
        else if (elapsed < 7) spinnerTextEl.textContent = `Loading video stream… (${elapsed}s)`;
        else if (elapsed < 12) spinnerTextEl.textContent = `Buffering stream… (${elapsed}s)`;
        else spinnerTextEl.textContent = `Still connecting… (${elapsed}s)`;
      }
      if (spinnerSubEl) {
        if (elapsed < 3) spinnerSubEl.textContent = "Preparing stream & audio tracks";
        else if (elapsed < 7) spinnerSubEl.textContent = "Establishing connection to player";
        else if (elapsed < 12) spinnerSubEl.textContent = "Taking a moment — you can switch Server/Player below";
        else spinnerSubEl.textContent = "Trying backup readiness — or switch Server/Player below";
      }
    }

    if (spinner && typeof MutationObserver !== "undefined") {
      const syncSpinnerTimer = () => {
        if (!spinner.hidden) {
          if (!spinnerProgressTimer) {
            spinnerShownAt = Date.now();
            updateSpinnerProgressText();
            spinnerProgressTimer = setInterval(updateSpinnerProgressText, 1000);
          }
        } else if (spinnerProgressTimer) {
          clearInterval(spinnerProgressTimer);
          spinnerProgressTimer = null;
        }
      };
      new MutationObserver(syncSpinnerTimer).observe(spinner, { attributes: true, attributeFilter: ["hidden"] });
    }

    function updateWatchBreadcrumbAndTrailer(t) {
      if (!t) return;
      syncDetailWatchActiveNav(t);
      const crumb = document.getElementById("watch-breadcrumb-type");
      if (crumb) {
        const fmt = String(t.format || "").toUpperCase();
        const kind = String(t.kind || "").toLowerCase();
        if (fmt === "MOVIE" || kind === "film") {
          crumb.textContent = "Movie";
          crumb.setAttribute("href", "browse?view=movie");
        } else if (fmt === "OVA" || kind === "ova") {
          crumb.textContent = "OVA";
          crumb.setAttribute("href", "browse?format=OVA");
        } else if (fmt === "ONA" || kind === "ona") {
          crumb.textContent = "ONA";
          crumb.setAttribute("href", "browse?view=ona");
        } else if (fmt === "SPECIAL" || kind === "special") {
          crumb.textContent = "Special";
          crumb.setAttribute("href", "browse?view=special");
        } else {
          crumb.textContent = "Series";
          crumb.setAttribute("href", "browse");
        }
      }
      const trailerBtn = document.getElementById("watch-trailer-btn");
      if (trailerBtn) {
        if (validTrailer(t.trailer)) {
          wireTrailerButton(trailerBtn, t.trailer);
        } else if (t.anilistId && !isLive) {
          trailerBtn.hidden = true;
          api(`/api/live/${encodeURIComponent(t.anilistId)}`, { timeoutMs: 5000 }).then((r) => {
            if (r.ok && r.data && r.data.title && validTrailer(r.data.title.trailer)) {
              wireTrailerButton(trailerBtn, r.data.title.trailer);
            }
          }).catch(() => {});
        } else {
          trailerBtn.hidden = true;
        }
      }
    }
    const overlay = document.getElementById("zoko-player-overlay");
    const overlayTitle = document.getElementById("zoko-overlay-title");
    const overlayText = document.getElementById("zoko-overlay-text");
    const resumeNote = document.getElementById("zoko-resume-note");
    const playerWrap = document.getElementById("player-wrap");
    const playPauseBtn = document.getElementById("btn-player-playpause");
    const progressFill = document.getElementById("video-progress-fill");
    const timeText = document.getElementById("video-time-text");

    const epGrid = document.getElementById("zoro-episodes-grid");
    const epSubtitle = document.getElementById("watch-ep-subtitle");
    const animeTitle = document.getElementById("watch-anime-title");
    const animeTitleH1 = document.getElementById("watch-anime-title-h1");
    const animeDesc = document.getElementById("watch-anime-desc");
    const dataError = document.getElementById("watch-data-error");
    const dataErrorText = document.getElementById("watch-data-error-text");
    const dataErrorRetry = document.getElementById("watch-data-error-retry");
    const rangeTabs = document.querySelector(".ep-range-tabs");

    let titleData = null;
    let episodesList = [];
    let currentPosition = 0;
    let switchProgressFloor = 0;
    let duration = 1440;
    
    let durationIsReal = false;
    
    let playerEp = null;
    let playerReady = false;
    let isPaused = true;
    let lastProgressSync = 0;
    let lastLocalSave = 0;
    
    let resumeNoteTimer = null;
    let resumeNoteArmOnPlay = false;
    let resumeNoteShownForLoad = false;
    let resumeTimeForLoad = 0;
    /* True only when THIS load actually asked the player to resume from a
       stored position. The "Resumed from" note is allowed to appear solely on
       that evidence — see the position-inference guards in the player event
       handlers. */
    let resumeIntentThisLoad = false;
    let loadStartedAt = 0;
    let skippedThisLoad = false;
    let seekCommandThisLoad = false;
    let pendingSeekTarget = 0;
    let pendingSeekAttempts = 0;
    let pendingSeekSetAt = 0;
    let initialUrlResumeTime = parseInt(params.get("t"), 10);
    if (!Number.isFinite(initialUrlResumeTime) || initialUrlResumeTime < 5) initialUrlResumeTime = 0;

    // LocalStorage keys
    const LS_SETTINGS_KEY = "av_zoko_settings";

    // Player settings (persisted)
    let playerSettings = {
      autoplay: true,
      autoskip: true,
      autonext: true,
    };
    try {
      const saved = localStorage.getItem(LS_SETTINGS_KEY);
      if (saved) playerSettings = Object.assign(playerSettings, JSON.parse(saved));
    } catch {}

    const LS_PROGRESS_KEY = "av_zoko_progress";

    const LS_TRACK_KEY = "av_zoko_track";
    function readPreferredTrack() {
      try {
        const v = localStorage.getItem(LS_TRACK_KEY);
        return v === "dub" || v === "hsub" ? v : "sub";
      } catch {
        return "sub";
      }
    }
    function writePreferredTrack(track) {
      try {
        localStorage.setItem(LS_TRACK_KEY, track);
      } catch {}
    }
    
    preferredTrack = readPreferredTrack();

    const SS_SERVER_KEY = "av_player_server";
    const SS_SERVER_MAP_KEY = "av_player_server_by_title";
    // Carry the Hindi audio preference between titles.
    const LS_HINDI_PREF_KEY = "av_hindi_pref";
    const BACKUP_ORIGIN = "https://embed.animetvplus.site";
    const MEGAPLAY_ORIGIN = "https://megaplay.buzz";
    
    const ANIMEGG_SERVER_ID = "animegg";
    function isValidServerName(s) {
      return s === "zoko" || s === "backup" || s === ANIMEGG_SERVER_ID || isHindiServer(s);
    }
    function readTitleServer(key) {
      if (!key) return null;
      try {
        const map = JSON.parse(sessionStorage.getItem(SS_SERVER_MAP_KEY) || "{}");
        const s = map[key];
        return isValidServerName(s) ? s : null;
      } catch {
        return null;
      }
    }
    function writeTitleServer(key, server) {
      if (!key) return;
      try {
        sessionStorage.removeItem(SS_SERVER_KEY);
        const map = JSON.parse(sessionStorage.getItem(SS_SERVER_MAP_KEY) || "{}");
        if (!server || server === "zoko") delete map[key];
        else map[key] = server;
        sessionStorage.setItem(SS_SERVER_MAP_KEY, JSON.stringify(map));
      } catch {}
    }

    function readHindiPreference() {
      try { return localStorage.getItem(LS_HINDI_PREF_KEY) === "1"; } catch { return false; }
    }
    function writeHindiPreference(on) {
      try {
        if (on) localStorage.setItem(LS_HINDI_PREF_KEY, "1");
        else localStorage.removeItem(LS_HINDI_PREF_KEY);
      } catch {}
    }

    function pickHindiServerForTitle() {
      return hasHindiPlayers(titleData) && !hindiFailed(titleData, currentEp) ? VIDSTREAM3_SERVER_ID : null;
    }

    /* Apply the global Hindi preference after the title loads, before the
       first episode. Returns a notice to show, or null. */
    function applyHindiPreferenceOnStart() {
      if (!readHindiPreference()) return null;
      const target = pickHindiServerForTitle();
      if (!target) {
        if (activeServer !== "zoko") {
          activeServer = "zoko";
          writeTitleServer(progressKey, "zoko");
          applyIframeSandbox("zoko");
        }
        applyServerUI();
        preferredTrack = "sub";
        return "Hindi couldn’t start for this episode. Switched to Sub.";
      }
      if (activeServer === target) return null;
      activeServer = target;
      writeTitleServer(progressKey, target);
      applyIframeSandbox(target);
      applyServerUI();
      return null;
    }

    let activeServer = "zoko";
    try { sessionStorage.removeItem(SS_SERVER_KEY); } catch {}
    const storedTitleServer = readTitleServer(progressKey);
    if (storedTitleServer && storedTitleServer !== "zoko") {
      activeServer = storedTitleServer;
    }
    const playerHook = params.get("player");
    if (playerHook === "backup" || playerHook === ANIMEGG_SERVER_ID || isHindiServer(playerHook)) {
      activeServer = playerHook;
      writeTitleServer(progressKey, playerHook);
    }
    
    applyIframeSandbox(activeServer);
    
    let megaPlayTrack = null;
    let megaPlayFrameLoaded = false;

    let animeggState = "unknown";
    let animeggFailTimer = null;
    const ANIMEGG_NO_PLAY_TIMEOUT_MS = 20000;

    const ANIMEGG_ENABLED = false;

    function animeggAniListId() {
      if (isLive) return liveId || null;
      return (titleData && titleData.anilistId) || null;
    }

    async function probeAnimegg(epNum) {
      const id = animeggAniListId();
      if (!ANIMEGG_ENABLED || !id) return null;
      try {
        const res = await api(`/api/animegg/${encodeURIComponent(id)}/${encodeURIComponent(epNum)}`, { timeoutMs: 45000 });
        const d = res && res.data;
        return d && d.available ? (d.embedUrl || d.url || null) : null;
      } catch {
        return null;
      }
    }

    let vidstream3State = "unknown";
    let hindiProbedKey = "";
    let hindiProbePromise = null;

    function ensureVidstream3Probed(epNum) {
      const path = getVidstream3ApiPath(titleData, epNum);
      if (!path || hindiFailed(titleData, epNum)) {
        hindiProbedKey = "";
        vidstream3State = "unavailable";
        return Promise.resolve(null);
      }
      if (path !== hindiProbedKey) {
        hindiProbedKey = path;
        vidstream3State = epNum === 1 && isHindiConfirmedAvailable(titleData) ? "available" : "unknown";
        hindiProbePromise = api(path, { timeoutMs: 5800 }).then((res) => {
          const stream = res.ok && res.data?.available === true ? res.data.stream : null;
          if (hindiProbedKey === path) {
            vidstream3State = stream ? "available" : "unavailable";
            applyServerUI();
          }
          return stream;
        });
        applyServerUI();
      }
      return hindiProbePromise;
    }

    const BACKUP_ID_EXCEPTIONS = {
      
      "encore-one-more": { route: "anilist", id: 125367 },
      
      "paper-cranes-at-dawn": { route: "mal", id: 28851 },
      
      "the-quiet-ward": { route: "mal", id: 31043 },
      
    };

    const TITLE_CONTINUATIONS = {
      "corner-store-hours": { live: 142838, name: "SPY x FAMILY Cour 2", short: "Cour 2" },
    };
    function titleContinuation() {
      if (isLive) return null;
      return (currentSlug && TITLE_CONTINUATIONS[currentSlug]) || null;
    }

    function getBackupEmbedUrl(epNum, startTime, restart) {
      
      const ex = isLive ? null : BACKUP_ID_EXCEPTIONS[currentSlug];
      let route, id;
      if (ex) {
        route = ex.route;
        id = ex.id;
      } else {
        
        if (titleData && titleData.malId) {
          route = "mal";
          id = titleData.malId;
        } else if (titleData && titleData.anilistId) {
          route = "anilist";
          id = titleData.anilistId;
        } else {
          return null;
        }
      }
      
      let url = `${BACKUP_ORIGIN}/home/embed/${route}/${id}/${epNum}?accent=cae962`;
      
      let t = Math.floor(startTime || 0);
      if (restart) t = 1;
      if (t >= 1 && t <= 86400) url += `&t=${t}`;
      return url;
    }

    function getMegaPlayEmbedUrl(epNum, track) {
      const lang = track === "dub" ? "dub" : "sub";
      if (titleData && titleData.malId) {
        return `${MEGAPLAY_ORIGIN}/stream/mal/${titleData.malId}/${epNum}/${lang}`;
      }
      
      if (titleData && titleData.anilistId) {
        return `${MEGAPLAY_ORIGIN}/stream/ani/${titleData.anilistId}/${epNum}/${lang}`;
      }
      return null;
    }

    const ZOKO_NO_READY_TIMEOUT_MS = 20000;
    
    const ZOKO_NO_PLAY_AFTER_READY_MS = 30000;
    
    const ZOKO_NO_PLAYBACK_DEADLINE_MS = 45000;
    const ZOKO_PROBE_ABORT_MS = 20000;
    const BACKUP_NO_READY_TIMEOUT_MS = 45000;
    const HINDI_NO_LOAD_TIMEOUT_MS = 8500;
    
    const MEGAPLAY_NO_PLAY_TIMEOUT_MS = 12000;
    let loadToken = 0;
    let secondaryProbeTimer = null;
    let zokoFailTimer = null;
    let zokoNoPlayTimer = null; // backstop: ready fired but playback never started
    let zokoNoPlaybackTimer = null; // load-start deadline: no playback evidence at all
    let playbackEvidenceForLoad = false; // play / first time event with cur > 0
    let backupFailTimer = null;
    let megaplayFailTimer = null;
    let hindiFailTimer = null;
    let fallbackOfferVisible = false;

    const SWITCH_SETTLE_TIMEOUT_MS = 20000;
    let settleWatchdog = null;   // watchdog timer for the current switch
    let settleAttempt = 0;       // 0 = first load, 1 = after one rebuild
    let playerSettled = false;   // became true on ready/play/time/error/offer
    let probeController = null;  
    let switchBusy = false;      // one accepted switch at a time
    let pendingSwitchWatchdog = false; // consumed by the switch's load

    function clearPlayerTimersAndProbes() {
      if (secondaryProbeTimer !== null) { clearTimeout(secondaryProbeTimer); secondaryProbeTimer = null; }
      if (zokoFailTimer) { clearTimeout(zokoFailTimer); zokoFailTimer = null; }
      if (zokoNoPlayTimer) { clearTimeout(zokoNoPlayTimer); zokoNoPlayTimer = null; }
      if (zokoNoPlaybackTimer) { clearTimeout(zokoNoPlaybackTimer); zokoNoPlaybackTimer = null; }
      if (backupFailTimer) { clearTimeout(backupFailTimer); backupFailTimer = null; }
      if (megaplayFailTimer) { clearTimeout(megaplayFailTimer); megaplayFailTimer = null; }
      if (animeggFailTimer) { clearTimeout(animeggFailTimer); animeggFailTimer = null; }
      if (hindiFailTimer) { clearTimeout(hindiFailTimer); hindiFailTimer = null; }
      if (settleWatchdog) { clearTimeout(settleWatchdog); settleWatchdog = null; }
      if (probeController) {
        try { probeController.abort(); } catch {}
        probeController = null;
      }
    }

    function markPlayerSettled() {
      playerSettled = true;
      switchBusy = false;
      if (settleWatchdog) { clearTimeout(settleWatchdog); settleWatchdog = null; }
    }

    function rebuildIframe() {
      if (!playerConsent) return;
      const fresh = document.createElement("iframe");
      fresh.id = "zoko-embed-frame";
      fresh.className = "player-stage-video";
      fresh.title = "Third-party player";
      fresh.setAttribute("allow", "fullscreen; autoplay");
      fresh.setAttribute("referrerpolicy", "no-referrer");
      fresh.setAttribute("allowfullscreen", "");
      fresh.setAttribute("webkitallowfullscreen", "");
      fresh.setAttribute("mozallowfullscreen", "");
      
      const sandboxForFresh = Object.prototype.hasOwnProperty.call(PLAYER_IFRAME_SANDBOX_BY_SERVER, activeServer)
        ? PLAYER_IFRAME_SANDBOX_BY_SERVER[activeServer]
        : PLAYER_IFRAME_SANDBOX;
      fresh.setAttribute("sandbox", sandboxForFresh);
      if (iframe && iframe.parentNode) iframe.parentNode.replaceChild(fresh, iframe);
      else coverOverlay.before(fresh);
      iframe = fresh;
      bindIframeListeners();
    }

    function armSettleWatchdog(token, server, attempt) {
      if (settleWatchdog) { clearTimeout(settleWatchdog); settleWatchdog = null; }
      playerSettled = false;
      settleWatchdog = setTimeout(() => {
        settleWatchdog = null;
        if (token !== loadToken || playerSettled) return;
        if (attempt === 0) {
          
          settleAttempt = 1;
          switchBusy = false;
          rebuildIframe();
          loadEpisode(currentEp, null, false, Math.floor(currentPosition || 0), { skipScroll: true });
          armSettleWatchdog(loadToken, server, 1);
          return;
        }
        
        settleAttempt = 0;
        switchBusy = false;
        if (spinner) spinner.hidden = true;
        if (coverOverlay) coverOverlay.style.display = "none";
        if (server === "backup") {
          if (!fallbackFromUnavailableServer("TVplus player isn't responding — playing on Zoko instead.")) {
            showBackupNote("TVplus player isn't responding.");
          }
        } else if (server === "megaplay") {
          if (!fallbackFromUnavailableServer("MegaPlay isn't responding — playing on Zoko instead.")) {
            showMegaPlayFailureOffer("MegaPlay isn't responding.");
          }
        } else if (server === ANIMEGG_SERVER_ID) {
          if (!fallbackFromUnavailableServer("The animegg player isn't responding — playing Sub instead.")) {
            showAnimeggFailureOffer("The animegg player isn't responding.");
          }
        } else if (isHindiServer(server)) {
          if (!fallbackFromUnavailableServer("Hindi couldn’t start for this episode. Switched to Sub.")) {
            showHindiFailureOffer("Hindi couldn’t start for this episode.");
          }
        } else fallbackToBackup("Main player isn't responding — switched to TVplus player.");
      }, SWITCH_SETTLE_TIMEOUT_MS);
    }

    let lastZokoErrorAt = 0;
    const ZOKO_RECOVERY_GUARD_MS = 2000;
    
    let lastMegaPlayErrorAt = 0;
    const MEGAPLAY_RECOVERY_GUARD_MS = 2000;
    const fallbackNote = document.getElementById("zoko-fallback-note");
    const serverSwitcher = document.getElementById("zoko-server-switcher");

    function hideFallbackNote() {
      fallbackOfferVisible = false;
      if (fallbackNote) {
        fallbackNote.hidden = true;
        fallbackNote.innerHTML = "";
      }
    }

    function showFallbackOffer() {
      if (!fallbackNote || activeServer !== "zoko") return;
      const alternativeAvailable = !!getBackupEmbedUrl(currentEp, 0, true);
      fallbackOfferVisible = true;
      fallbackNote.innerHTML = `
        <span class="zoko-fallback-text">Main player isn't responding.</span>
        ${alternativeAvailable ? '<button class="btn-zoro-primary" id="fallback-try-btn" type="button">Try another player</button>' : '<button class="genre-chip-zoro" id="fallback-try-btn" type="button">Retry</button>'}
        <button class="fallback-dismiss" id="fallback-dismiss-btn" type="button" aria-label="Dismiss notice">✕</button>`;
      fallbackNote.hidden = false;
      const tryBtn = fallbackNote.querySelector("#fallback-try-btn");
      if (tryBtn) tryBtn.addEventListener("click", () => alternativeAvailable ? switchServer("backup") : loadEpisode(currentEp));
      const dismissBtn = fallbackNote.querySelector("#fallback-dismiss-btn");
      if (dismissBtn) dismissBtn.addEventListener("click", hideFallbackNote);
    }

    function fallbackToBackup(noticeMessage) {
      if (activeServer !== "zoko") return false;
      const tvp = getBackupEmbedUrl(currentEp, Math.floor(currentPosition || 0), false);
      if (!tvp) {
        if (spinner) spinner.hidden = true;
        if (coverOverlay) coverOverlay.style.display = "none";
        showFallbackOffer();
        return false;
      }
      if (overlay) overlay.hidden = true;
      switchServer("backup", false);
      showBackupNote(noticeMessage || "Main player isn't responding — switched to TVplus player.");
      return true;
    }

    function showFallbackNotice(message) {
      if (!fallbackNote) return;
      fallbackOfferVisible = false;
      fallbackNote.innerHTML = `
        <span class="zoko-fallback-text">${escapeHtml(message)}</span>
        <button class="fallback-dismiss" id="fallback-dismiss-btn" type="button" aria-label="Dismiss notice">✕</button>`;
      fallbackNote.hidden = false;
      const dismissBtn = fallbackNote.querySelector("#fallback-dismiss-btn");
      if (dismissBtn) dismissBtn.addEventListener("click", hideFallbackNote);
    }

    function pickWorkingFallbackServer(excludeServer) {
      if (excludeServer !== "zoko" && titleData && (titleData.malId)) {
        return "zoko";
      }
      if (excludeServer !== "backup" && getBackupEmbedUrl(currentEp, Math.floor(currentPosition || 0), false)) {
        return "backup";
      }
      return null;
    }

    function fallbackFromUnavailableServer(noticeMessage) {
      const fromServer = activeServer;
      if (isHindiServer(fromServer)) {
        hindiFailed(titleData, currentEp, true);
        vidstream3State = "unavailable";
        preferredTrack = "sub";
      }
      const nextServer = pickWorkingFallbackServer(fromServer);
      if (!nextServer) return false;
      if (overlay) overlay.hidden = true;
      switchServer(nextServer, false);
      const msg = noticeMessage || (isHindiServer(fromServer)
        ? "Hindi couldn’t start for this episode. Switched to Sub."
        : "Selected player is not available — switched to a working player.");
      if (nextServer === "backup") showBackupNote(msg);
      else showFallbackNotice(msg);
      showToast(msg, "!", 4500);
      return true;
    }

    function showBackupNote(message) {
      if (!fallbackNote) return;
      fallbackOfferVisible = false;
      fallbackNote.innerHTML = `
        <span class="zoko-fallback-text">${escapeHtml(message)}</span>
        <button class="btn-zoro-primary" id="fallback-back-btn" type="button">Back to Zoko</button>
        <button class="fallback-dismiss" id="fallback-dismiss-btn" type="button" aria-label="Dismiss notice">✕</button>`;
      fallbackNote.hidden = false;
      const backBtn = fallbackNote.querySelector("#fallback-back-btn");
      if (backBtn) backBtn.addEventListener("click", () => switchServer("zoko"));
      const dismissBtn = fallbackNote.querySelector("#fallback-dismiss-btn");
      if (dismissBtn) dismissBtn.addEventListener("click", hideFallbackNote);
    }

    function showMegaPlayFailureOffer(message) {
      if (!fallbackNote || activeServer !== "megaplay") return;
      fallbackOfferVisible = true;
      fallbackNote.innerHTML = `
        <span class="zoko-fallback-text">${escapeHtml(message)}</span>
        <button class="btn-zoro-primary" id="fallback-try-btn" type="button">Try Zoko player</button>
        <button class="fallback-dismiss" id="fallback-dismiss-btn" type="button" aria-label="Dismiss notice">✕</button>`;
      fallbackNote.hidden = false;
      const tryBtn = fallbackNote.querySelector("#fallback-try-btn");
      if (tryBtn) tryBtn.addEventListener("click", () => switchServer("zoko"));
      const dismissBtn = fallbackNote.querySelector("#fallback-dismiss-btn");
      if (dismissBtn) dismissBtn.addEventListener("click", hideFallbackNote);
    }

    function showAnimeggFailureOffer(message) {
      if (!fallbackNote || activeServer !== ANIMEGG_SERVER_ID) return;
      fallbackOfferVisible = true;
      fallbackNote.innerHTML = `
        <span class="zoko-fallback-text">${escapeHtml(message)}</span>
        <button class="btn-zoro-primary" id="fallback-try-btn" type="button">Try Zoko player</button>
        <button class="fallback-dismiss" id="fallback-dismiss-btn" type="button" aria-label="Dismiss notice">✕</button>`;
      fallbackNote.hidden = false;
      const tryBtn = fallbackNote.querySelector("#fallback-try-btn");
      if (tryBtn) tryBtn.addEventListener("click", () => switchServer("zoko"));
      const dismissBtn = fallbackNote.querySelector("#fallback-dismiss-btn");
      if (dismissBtn) dismissBtn.addEventListener("click", hideFallbackNote);
    }

    function showAnimeggUnavailableNote(message) {
      if (!fallbackNote || activeServer !== ANIMEGG_SERVER_ID) return;
      fallbackOfferVisible = false;
      fallbackNote.innerHTML = `
        <span class="zoko-fallback-text">${escapeHtml(message)}</span>
        <button class="btn-zoro-primary" id="fallback-back-btn" type="button">Back to Zoko</button>
        <button class="fallback-dismiss" id="fallback-dismiss-btn" type="button" aria-label="Dismiss notice">✕</button>`;
      fallbackNote.hidden = false;
      const backBtn = fallbackNote.querySelector("#fallback-back-btn");
      if (backBtn) backBtn.addEventListener("click", () => switchServer("zoko"));
      const dismissBtn = fallbackNote.querySelector("#fallback-dismiss-btn");
      if (dismissBtn) dismissBtn.addEventListener("click", hideFallbackNote);
    }

    function showHindiFailureOffer(message) {
      if (!fallbackNote || !isHindiServer(activeServer)) return;
      fallbackOfferVisible = false;
      fallbackNote.innerHTML = `
        <span class="zoko-fallback-text">${escapeHtml(message)}</span>
        <button class="btn-zoro-primary" id="fallback-back-btn" type="button">Back to Zoko</button>
        <button class="fallback-dismiss" id="fallback-dismiss-btn" type="button" aria-label="Dismiss notice">✕</button>`;
      fallbackNote.hidden = false;
      const backBtn = fallbackNote.querySelector("#fallback-back-btn");
      if (backBtn) backBtn.addEventListener("click", () => switchServer("zoko"));
      const dismissBtn = fallbackNote.querySelector("#fallback-dismiss-btn");
      if (dismissBtn) dismissBtn.addEventListener("click", hideFallbackNote);
    }

    function armZokoFailureDetection(streamUrl, token) {
      if (zokoFailTimer) clearTimeout(zokoFailTimer);
      zokoFailTimer = setTimeout(() => {
        zokoFailTimer = null;
        if (token !== loadToken || activeServer !== "zoko" || playerReady) return;
        
        markPlayerSettled();
        fallbackToBackup("Main player isn't responding — switched to TVplus player.");
      }, ZOKO_NO_READY_TIMEOUT_MS);
      
      if (zokoNoPlaybackTimer) clearTimeout(zokoNoPlaybackTimer);
      zokoNoPlaybackTimer = setTimeout(() => {
        zokoNoPlaybackTimer = null;
        if (token !== loadToken || activeServer !== "zoko" || playbackEvidenceForLoad) return;
        markPlayerSettled();
        if (zokoNoPlayTimer) { clearTimeout(zokoNoPlayTimer); zokoNoPlayTimer = null; }
        fallbackToBackup("Main player isn't responding — switched to TVplus player.");
      }, ZOKO_NO_PLAYBACK_DEADLINE_MS);
      
      if (probeController) {
        try { probeController.abort(); } catch {}
      }
      const ctl = new AbortController();
      probeController = ctl;
      const abortTimer = setTimeout(() => ctl.abort(), ZOKO_PROBE_ABORT_MS);
      fetch(streamUrl, { mode: "no-cors", credentials: "omit", cache: "no-store", signal: ctl.signal })
        .then(() => {
          clearTimeout(abortTimer);
          if (probeController === ctl) probeController = null;
        })
        .catch((err) => {
          clearTimeout(abortTimer);
          if (probeController === ctl) probeController = null;
          if (err && err.name === "AbortError") return; // slow != failed
          if (token !== loadToken || activeServer !== "zoko" || playerReady) return;
          fallbackToBackup("Main player isn't responding — switched to TVplus player.");
        });
    }

    function armBackupFailureDetection(token) {
      if (backupFailTimer) clearTimeout(backupFailTimer);
      backupFailTimer = setTimeout(() => {
        backupFailTimer = null;
        if (token !== loadToken || activeServer !== "backup" || playerReady) return;
        
        markPlayerSettled();
        if (spinner) spinner.hidden = true;
        if (coverOverlay) coverOverlay.style.display = "none";
        showBackupNote("TVplus player isn't responding.");
      }, BACKUP_NO_READY_TIMEOUT_MS);
    }

    function armMegaPlayFailureDetection(token) {
      if (megaplayFailTimer) clearTimeout(megaplayFailTimer);
      megaplayFailTimer = setTimeout(() => {
        megaplayFailTimer = null;
        if (token !== loadToken || activeServer !== "megaplay" || playerReady) return;
        
        markPlayerSettled();
        if (spinner) spinner.hidden = true;
        if (coverOverlay) coverOverlay.style.display = "none";
        showMegaPlayFailureOffer("MegaPlay isn't responding.");
      }, MEGAPLAY_NO_PLAY_TIMEOUT_MS);
    }

    function armAnimeggFailureDetection(token) {
      if (animeggFailTimer) clearTimeout(animeggFailTimer);
      animeggFailTimer = setTimeout(() => {
        animeggFailTimer = null;
        if (token !== loadToken || activeServer !== ANIMEGG_SERVER_ID) return;
        markPlayerSettled();
        if (spinner) spinner.hidden = true;
        if (coverOverlay) coverOverlay.style.display = "none";
        showAnimeggFailureOffer("The animegg player isn't responding.");
      }, ANIMEGG_NO_PLAY_TIMEOUT_MS);
    }

    let hindiVideo = null;
    let hindiHls = null;

    function closeHindiVideo() {
      if (!hindiVideo) return;
      const video = hindiVideo;
      hindiVideo = null;
      hindiHls?.destroy();
      hindiHls = null;
      video.remove();
      video.removeAttribute("src");
      video.load();
      if (iframe) iframe.hidden = false;
    }

    function failHindi(token) {
      if (token !== loadToken || !isHindiServer(activeServer)) return;
      if (spinner) spinner.hidden = true;
      if (coverOverlay) coverOverlay.style.display = "none";
      if (!fallbackFromUnavailableServer()) {
        markPlayerSettled();
        closeHindiVideo();
        applyServerUI();
        showHindiFailureOffer("Hindi couldn’t start for this episode.");
      }
    }

    function armHindiFailureDetection(token) {
      clearTimeout(hindiFailTimer);
      hindiFailTimer = setTimeout(() => failHindi(token), HINDI_NO_LOAD_TIMEOUT_MS);
    }

    function playHindi(stream, token, resumeTime, autoplay) {
      const video = document.createElement("video");
      hindiVideo = video;
      video.className = "player-stage-video";
      video.controls = true;
      video.playsInline = true;
      video.preload = "auto";
      video.setAttribute("aria-label", "Hindi video player");
      iframe.hidden = true;
      iframe.after(video);
      const active = () => hindiVideo === video && token === loadToken;
      video.addEventListener("loadedmetadata", () => {
        if (active() && resumeTime < video.duration - 5) video.currentTime = resumeTime;
      });
      video.addEventListener("canplay", () => {
        if (!active()) return;
        clearTimeout(hindiFailTimer);
        markPlayerSettled();
        playerReady = true;
        playerEp = currentEp;
        if (spinner) spinner.hidden = true;
        if (coverOverlay) coverOverlay.style.display = "none";
      });
      video.addEventListener("timeupdate", () => {
        if (!active() || !playerReady || video.seeking) return;
        currentPosition = video.currentTime;
        duration = video.duration;
        if (Date.now() - lastProgressSync >= 10000) {
          lastProgressSync = Date.now();
          flushProgress();
        }
      });
      video.addEventListener("waiting", () => {
        if (active() && playerReady && !video.paused) armHindiFailureDetection(token);
      });
      video.addEventListener("pause", () => {
        if (active() && playerReady) {
          clearTimeout(hindiFailTimer);
          flushProgress();
        }
      });
      video.addEventListener("error", () => {
        if (active()) failHindi(token);
      });
      if (stream.type === "hls" && window.Hls?.isSupported()) {
        hindiHls = new window.Hls({ enableWorker: false });
        /* Quality: start on the best level at or below 1080p instead of the
           ABR default (hls.js starts low and creeps up, so the first minute
           looked like a 480p stream even when 1080p existed). ABR stays
           enabled afterwards — only the STARTING level is pinned. */
        hindiHls.on(window.Hls.Events.MANIFEST_PARSED, (_event, data) => {
          if (!active()) return;
          const levels = Array.isArray(data && data.levels) ? data.levels : [];
          if (!levels.length) return;
          const CAP_HEIGHT = 1080;
          let bestIdx = -1;
          let bestHeight = 0;
          levels.forEach((level, idx) => {
            const height = Number(level && level.height) || 0;
            if (height > 0 && height <= CAP_HEIGHT && height > bestHeight) {
              bestHeight = height;
              bestIdx = idx;
            }
          });
          if (bestIdx >= 0 && bestHeight > 480) hindiHls.startLevel = bestIdx;
        });
        /* Captions: prefer the first declared subtitle track when the stream
           ships one, so a Sub episode does not open with captions off. */
        video.addEventListener("loadedmetadata", () => {
          if (!active()) return;
          try {
            const tracks = Array.from(video.textTracks || []);
            const wanted = tracks.find((track) => track.kind === "subtitles" || track.kind === "captions");
            if (wanted) wanted.mode = "showing";
          } catch {}
        });
        hindiHls.on(window.Hls.Events.ERROR, (_event, error) => {
          if (active() && error.fatal) failHindi(token);
        });
        hindiHls.loadSource(stream.url);
        hindiHls.attachMedia(video);
      } else {
        video.src = stream.url;
      }
      if (autoplay) video.play().catch(() => {});
    }

    function switchServer(server, explicit = true) {
      if (server !== "zoko" && server !== "backup" && server !== ANIMEGG_SERVER_ID && !isHindiServer(server)) return;
      if (isHindiServer(server) && !hasHindiPlayers(titleData)) return;
      if (server === VIDSTREAM3_SERVER_ID && vidstream3State === "unavailable") return;
      if (server === NXSHA_SERVER_ID) server = VIDSTREAM3_SERVER_ID;
      if (server === activeServer) return;
      
      /* Server choice is remembered per title, but the Hindi choice is a
         global preference: a Hindi player sticks with you across titles, and
         an explicit non-Hindi choice clears it. Automatic fallbacks don't
         clear it — they shouldn't undo the user's preference. */
      if (isHindiServer(server)) writeHindiPreference(true);
      else if (explicit && (server === "zoko" || server === "backup" || server === ANIMEGG_SERVER_ID || server === "megaplay")) {
        writeHindiPreference(false);
      }
      
      loadToken++;
      loadInFlight = false;
      switchBusy = false;
      settleAttempt = 0;
      const pos = getSwitchPosition();
      switchProgressFloor = pos;
      flushProgress(false);
      activeServer = server;
      
      applyIframeSandbox(server);
      // Replace the iframe element before navigating so changing sandbox state
      // takes effect on a clean browsing context rather than a reused frame.
      rebuildIframe();
      writeTitleServer(progressKey, server);
      closeHindiVideo();
      clearPlayerTimersAndProbes();
      hideResumeNote();
      playerReady = false;
      playerEp = null;
      megaPlayFrameLoaded = false;
      lastZokoErrorAt = 0;
      lastMegaPlayErrorAt = 0;
      playerSettled = false;
      
      clearPlayerToasts();
      applyServerUI();
      
      hideFallbackNote();
      pendingSwitchWatchdog = true;
      loadEpisode(currentEp, null, false, pos, { skipScroll: true, autoplay: true });
    }

    function updateWatchBadges() {
      const badgesEl = document.getElementById("watch-anime-badges");
      if (!badgesEl || !titleData) return;
      const showMultiAudio = vidstream3State === "available" && !hindiFailed(titleData, currentEp);
      /* Episode-level dub evidence from the player probe is folded into the ONE
         badge model, so the watch page and the cards can never disagree. */
      const probedDub = dubAvailability.get(Number(currentEp)) === true;
      if (probedDub) rememberDubProbe(titleData, true);
      const badgeParts = [
        audioBadges(titleData),
        showMultiAudio ? `<span class="badge badge-multi-audio">Hindi</span>` : "",
        titleData.is18plus ? `<span class="badge badge-18plus">18+</span>` : "",
      ].filter(Boolean);
      badgesEl.innerHTML = badgeParts.join("");
      badgesEl.hidden = badgeParts.length === 0;
    }

    function applyServerUI() {
      const onBackup = activeServer === "backup";
      const onMegaPlay = activeServer === "megaplay";
      const onAnimegg = activeServer === ANIMEGG_SERVER_ID;
      const onHindi = isHindiServer(activeServer);
      const hindiAvailable = hasHindiPlayers(titleData);
      if (serverSwitcher) {
        serverSwitcher.querySelectorAll(".server-pill").forEach((p) => {
          p.classList.toggle("active", p.dataset.server === activeServer);
          if (p.dataset.server === VIDSTREAM3_SERVER_ID) {
            p.hidden = !hindiAvailable || (playerConsent && vidstream3State !== "available");
          }
          if (p.dataset.server === ANIMEGG_SERVER_ID) {
            const off = animeggState === "unavailable";
            p.disabled = off;
            p.classList.toggle("is-disabled", off);
            p.title = off
              ? "animegg doesn't carry this episode"
              : "animegg — sub only, SD. Manual fallback; no track switch.";
          }        });
      }
      if (iframe) {
        iframe.title = onMegaPlay ? "MegaPlay player"
          : onBackup ? "TVplus player"
          : onAnimegg ? "animegg player"
          : onHindi ? "Hindi player"
          : "ZokoAnime player";
      }
      if (trackSwitcher) {
        trackSwitcher.querySelectorAll(".server-pill").forEach((p) => {
          const t = p.dataset.track || "sub";
          if (onBackup || onHindi || onAnimegg) {
            p.classList.remove("active");
            p.disabled = true;
            p.classList.toggle("is-disabled", true);
            if (onHindi) {
              p.title = "Hindi audio is built into this player — Zoko track switching isn't used";
            } else if (onAnimegg) {
              p.title = t === "dub" ? "animegg is sub only — there is no English dub track"
                      : t === "hsub" ? "animegg is sub only — hard-sub isn't available either"
                      : "animegg is active";
            } else {
              p.title = t === "dub" ? "Track switching isn't available on TVplus — audio depends on the source file"
                      : t === "hsub" ? "Track switching isn't available on TVplus — subs depend on the source file"
                      : "TVplus is active";
            }
          } else if (onMegaPlay) {
            
            p.disabled = t === "hsub";
            p.classList.toggle("is-disabled", t === "hsub");
            p.title = t === "hsub" ? "Hard-sub isn't a MegaPlay track — choose Sub or Dub" : "";
          } else {
            p.disabled = false;
            p.classList.remove("is-disabled");
            p.title = "";
          }
        });
        if (onMegaPlay) applyTrackPill(currentTrack === "dub" ? "dub" : "sub");
        else if (!onBackup && !onAnimegg && !onHindi) applyTrackPill(currentTrack);
      }
      if (settingToggles) {
        settingToggles.querySelectorAll("input[data-setting]").forEach((cb) => {
          
          const key = cb.dataset.setting;
          const disabled = onBackup || onAnimegg || onHindi || (onMegaPlay && key !== "autonext");
          cb.disabled = disabled;
          const label = cb.closest(".zoko-toggle");
          if (label) {
            label.classList.toggle("is-disabled", disabled);
            label.title = !disabled ? ""
              : onBackup ? "Not available on the TVplus player"
              : onAnimegg ? "Not available on the animegg player"
              : onHindi ? "Not available on the Hindi player"
              : key === "autoplay" ? "MegaPlay always auto-plays"
              : "Not available on the MegaPlay player";
          }
        });
      }
      const coverBadge = document.getElementById("player-cover-badge");
      if (coverBadge) {
        coverBadge.innerHTML = onMegaPlay
          ? '<span class="text-zoro-lime">⚡</span> Stream with MegaPlay (Auto-Play)'
          : onBackup
          ? '<span class="text-zoro-lime">⚡</span> Stream with TVplus (press Play)'
          : onAnimegg
          ? '<span class="text-zoro-lime">⚡</span> Stream with animegg (Sub, SD)'
          : onHindi
          ? '<span class="text-zoro-lime">⚡</span> Stream with Vidstream-3 (Hindi)'
          : '<span class="text-zoro-lime">⚡</span> Stream with ZokoAnime (Auto-Skip)';
      }
      updateWatchBadges();
      updateTrackLabel();
    }

    if (serverSwitcher) {
      serverSwitcher.querySelectorAll(".server-pill").forEach((pill) => {
        pill.addEventListener("click", () => switchServer(pill.dataset.server));
      });
    }

    function readProgressMap() {
      try {
        return JSON.parse(localStorage.getItem(accountStorageKey(LS_PROGRESS_KEY)) || "{}");
      } catch {
        return {};
      }
    }
    function readLocalProgress(slug, ep) {
      const row = readProgressMap()[`${slug}:${ep}`];
      return row && typeof row.t === "number" ? row : null;
    }
    function writeLocalProgress(slug, ep, pos, dur, meta) {
      if (signingOut) return;
      try {
        const map = readProgressMap();
        const prev = map[`${slug}:${ep}`] || {};
        const title = (meta && (displayTitleName(meta) || meta.titleName || meta.name)) || prev.title || "";
        const cover = (meta && (meta.cover || meta.coverLocal || meta.banner || meta.bannerLocal)) || prev.cover || "";
        const entry = { t: Math.floor(pos), d: Math.floor(dur || 0), at: Date.now() };
        if (title) entry.title = title;
        if (cover) entry.cover = cover;
        const ani = Number(meta && meta.anilistId) || Number(prev.anilistId) || 0;
        const mal = Number(meta && meta.malId) || Number(prev.malId) || 0;
        if (ani > 0) entry.anilistId = ani;
        if (mal > 0) entry.malId = mal;
        map[`${slug}:${ep}`] = entry;
        
        const keys = Object.keys(map);
        if (keys.length > 200) {
          keys.sort((a, b) => (map[a].at || 0) - (map[b].at || 0));
          for (const k of keys.slice(0, keys.length - 200)) delete map[k];
        }
        localStorage.setItem(accountStorageKey(LS_PROGRESS_KEY), JSON.stringify(map));
        /* A rail will exist on the next visit — reserve its space up front. */
        markContinueWatchingExpected();
      } catch {}
    }
    function getSwitchPosition() {
      const cached = episodeDataCache.get(progressKey + ":" + currentEp);
      return Math.max(
        switchProgressFloor,
        Math.floor(currentPosition || 0),
        readLocalProgress(progressKey, currentEp)?.t || 0,
        Number(cached?.data?.episode?.savedPositionSec) || 0
      );
    }

    function flushProgress(useKeepalive = false) {
      if (signingOut) return;
      if (!titleData || !progressKey) return;
      const ep = playerEp != null ? playerEp : currentEp;
      if (!ep || pendingSeekTarget >= 5) return;
      const pos = Math.floor(currentPosition || 0);
      if (pos < 1 || pos < switchProgressFloor) return;
      const dur = Math.floor(duration > 0 ? duration : 1440);
      writeLocalProgress(progressKey, ep, pos, dur, titleData);
      const cached = episodeDataCache.get(`${progressKey}:${ep}`);
      if (cached && cached.ok && cached.data && cached.data.episode) {
        cached.data.episode.savedPositionSec = pos;
      }
      if (currentUser && !isLive) {
        lastProgressSync = Date.now();
        const payload = {
          slug: currentSlug,
          episode: ep,
          positionSec: pos,
          durationSec: dur,
        };
        if (useKeepalive) {
          try {
            fetch("/api/progress", {
              method: "POST",
              headers: { "Content-Type": "application/json", "X-AniFlick-Request": "1" },
              credentials: "same-origin",
              keepalive: true,
              body: JSON.stringify(payload),
            }).catch(() => {});
          } catch {}
        } else {
          api("/api/progress", { method: "POST", body: payload });
        }
        /* Signed-in visitor: the server-side rail exists on the next visit. */
        markContinueWatchingExpected();
      }
    }
    function clearLocalProgress(slug, ep) {
      try {
        const map = readProgressMap();
        delete map[`${slug}:${ep}`];
        localStorage.setItem(accountStorageKey(LS_PROGRESS_KEY), JSON.stringify(map));
      } catch {}
    }
    
    function resumablePosition(pos, dur) {
      const d = dur > 0 ? dur : 1440;
      return typeof pos === "number" && pos >= 5 && pos < d - 20 && pos / d <= 0.95;
    }

    // seek/settings commands would be fake controls there.
    function sendPlayerCommand(cmd) {
      if (activeServer !== "zoko") return;
      if (cmd && cmd.type === "seek") seekCommandThisLoad = true;
      if (iframe && iframe.contentWindow) {
        iframe.contentWindow.postMessage(
          Object.assign({ channel: "zokoanime" }, cmd),
          "https://zokoanime.video"
        );
      }
    }

    // Player clock — same ONE formatter as Continue Watching and the resume
    // notices (defined once at module scope), kept as a separate name because
    // the watch page binds it in a dozen places.
    function formatTime(s) {
      return formatDuration(s);
    }

    // Spec-compliant embed URL builder (ZokoAnime spec only).
    
    function getEmbedUrl(malId, epNum, track, opts = {}) {
      const source = opts.source === "anilist" ? "anilist" : "mal";
      const id = opts.id != null ? opts.id : malId;
      if (!id) {
        showToast("No anime id mapped for this title");
        return null;
      }
      
      if (source === "anilist") {
        return null;
      }
      const color = "cae962";
      const ap = opts.autoplay ? 1 : 0;
      const as = opts.autoskip ? 1 : 0;
      const an = opts.autonext ? 1 : 0;
      let url = `https://zokoanime.video/stream/${source}/${id}/${epNum}/${track}?color=${color}&autoplay=${ap}&autoskip=${as}&autonext=${an}`;
      if (opts.startTime && opts.startTime > 0) {
        
        const startSec = Math.floor(opts.startTime);
        url += `&t=${startSec}&time=${startSec}`;
      }
      if (opts.noResume) {
        
        url += "&resume=0";
      }
      return url;
    }

    function showDataError(message, onRetry) {
      if (!dataError) return;
      if (dataErrorText) dataErrorText.textContent = message;
      if (dataErrorRetry) {
        dataErrorRetry.hidden = false;
        dataErrorRetry.onclick = () => {
          hideDataError();
          if (typeof onRetry === "function") onRetry();
        };
      }
      dataError.hidden = false;
    }

    function hideDataError() {
      if (dataError) dataError.hidden = true;
    }

    function showNotFoundState(message) {
      if (animeTitle) animeTitle.textContent = "Title not found";
      if (animeTitleH1) animeTitleH1.textContent = "Title not found";
      if (epSubtitle) epSubtitle.textContent = "Title not found";
      if (animeDesc) animeDesc.textContent = "";
      if (timeText) timeText.textContent = "00:00 / --:--";
      if (epGrid) epGrid.innerHTML = `<p class="ep-grid-status">Title not found.</p>`;
      if (rangeTabs) rangeTabs.innerHTML = "";
      if (spinner) spinner.hidden = true;
      const bigPlay = document.querySelector(".player-big-play");
      if (bigPlay) bigPlay.style.display = "none";
      const badge = document.getElementById("player-cover-badge");
      if (badge) badge.hidden = true;
      showDataError(message, startWatch);
      markContentReady();
    }

    function showPlaceholder(message) {
      if (animeTitle) animeTitle.textContent = "Loading…";
      if (animeTitleH1) animeTitleH1.textContent = "Loading…";
      if (epSubtitle) epSubtitle.textContent = message;
      if (animeDesc) animeDesc.textContent = "Loading synopsis…";
      if (timeText) timeText.textContent = "00:00 / --:--";
      if (epGrid && !epGrid.querySelector(".ep-btn")) {
        epGrid.innerHTML = `<p class="ep-grid-status">Loading episodes…</p>`;
      }
    }

    function totalEpisodes() {
      if (isLive) return liveAiredCount;
      return (titleData && titleData.episodes) || episodesList.length || 0;
    }

    async function loadWatchRecommendations() {
      const wrap = document.getElementById("detail-recommendations");
      if (!wrap) return;
      if (isLive) {
        const recs = (titleData && Array.isArray(titleData.recommendations)) ? titleData.recommendations : [];
        fillRecommendations(recs.filter((r) => r && !r.isAdult));
        return;
      }
      const res = await fetchTitles(100);
      if (res.ok && res.data && Array.isArray(res.data.titles)) {
        fillRecommendations(sameGenreRecommendations(res.data.titles, currentSlug, titleData && titleData.genres));
      } else {
        fillRecommendations([]);
      }
    }

    async function loadLiveTitleData() {
      hideDataError();
      const res = await api(`/api/live/${encodeURIComponent(liveId)}`);
      if (!res.ok || !res.data || !res.data.title) {
        showNotFoundState(
          res.status === 404
            ? "This title is not available."
            : res.status === 502
            ? "Service is busy — try again in a moment."
            : "This title could not be loaded from the server."
        );
        return false;
      }

      const t = res.data.title;
      titleData = t;

      const next = t.nextAiringEpisode || null;
      const isFilm = t.format === "MOVIE";
      liveAiredCount = subCount(t) || 0;
      liveEpisodesUnknown = !isFilm && t.episodes == null && !next;
      episodesList = [];
      for (let n = 1; n <= liveAiredCount; n++) {
        episodesList.push({ ep_num: n, title: resolveEpisodeTitle(t, n, `Episode ${n}`) });
      }
      updateWatchBreadcrumbAndTrailer(t);

      if (animeTitle) {
        animeTitle.textContent = displayTitleName(titleData);
        setTitleDataAttributes(animeTitle, titleData);
      }
      if (animeTitleH1) {
        animeTitleH1.textContent = displayTitleName(titleData);
        setTitleDataAttributes(animeTitleH1, titleData);
      }
      if (animeDesc) animeDesc.textContent = titleData.synopsis || "";

      updateWatchBadges();

      const setText = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.textContent = val;
      };
      setText("watch-detail-status", liveStatusLabel(titleData));
      setText("watch-detail-studios", (titleData.studios || []).join(", ") || "—");
      setText("watch-detail-aired", liveAiredRange(titleData.startDate, titleData.endDate) || (titleData.status === "NOT_YET_RELEASED" ? "TBA" : "—"));
      const liveSeason = liveSeasonLabel(titleData.season);
      setText("watch-detail-season", liveSeason || "—");
      const seasonRow = document.getElementById("watch-detail-season-row");
      if (seasonRow) seasonRow.hidden = !liveSeason;
      setText("watch-detail-year", titleData.year || (titleData.status === "NOT_YET_RELEASED" ? "TBA" : "—"));
      setText("watch-detail-score", scoreLabel(titleData) ? `★ ${scoreLabel(titleData)} / 10` : "—");
      setText("watch-detail-episodes", titleData.episodes != null ? titleData.episodes : "—");
      setText("watch-detail-duration", titleData.runtimeMin ? `${titleData.runtimeMin}m per ep` : "—");
      setText("watch-detail-next", next ? `Ep ${next.episode} on ${formatAiringDate(next.airingAt)}` : "—");
      const nextRow = document.getElementById("watch-detail-next-row");
      if (nextRow) nextRow.hidden = !next;
      const detailLink = document.getElementById("watch-detail-link");
      if (detailLink) detailLink.href = liveDetailHref(titleData);
      if (coverOverlay) coverOverlay.style.backgroundImage = `url('${bannerOf(titleData)}')`;

      const discussion = document.getElementById("watch-discussion");
      if (discussion) discussion.hidden = true;

      initWatchVoteWidget(t.catalogSlug || progressKey);
      renderEpisodesGrid();
      updateEpisodeNavState();
      loadWatchRecommendations();
      markContentReady();
      return true;
    }

    function initWatchVoteWidget(voteSlug) {
      const widget = document.getElementById("watch-vote-widget");
      if (!widget || !voteSlug) return;
      const scoreEl = document.getElementById("watch-vote-score");
      const totalEl = document.getElementById("watch-vote-total");
      const loginPrompt = document.getElementById("watch-vote-login-prompt");
      const buttons = Array.from(widget.querySelectorAll(".watch-vote-btn[data-vote]"));
      let submitting = false;

      function applyVoteData(data) {
        const counts = (data && data.counts) || { boring: 0, great: 0, amazing: 0 };
        const total = Number(data && data.total) || 0;
        const score = data && typeof data.score === "number" ? data.score : null;
        const userVote = (data && data.userVote) || null;

        if (scoreEl) {
          scoreEl.textContent = total > 0 && score != null ? `${score.toFixed(1)} / 10` : "No votes yet";
          scoreEl.classList.toggle("has-score", total > 0 && score != null);
        }
        if (totalEl) {
          totalEl.textContent = total > 0
            ? `${total} ${total === 1 ? "vote" : "votes"}`
            : "Be the first to vote on this anime.";
        }
        buttons.forEach((btn) => {
          const v = btn.dataset.vote;
          const countSpan = btn.querySelector(`[data-vote-count="${v}"]`);
          if (countSpan) countSpan.textContent = String(Number(counts[v]) || 0);
          const active = userVote === v;
          btn.classList.toggle("is-voted", active);
          btn.setAttribute("aria-pressed", active ? "true" : "false");
        });
        if (currentUser && loginPrompt) loginPrompt.hidden = true;
        widget.hidden = false;
      }

      async function refreshVotes() {
        const res = await api(`/api/votes/${encodeURIComponent(voteSlug)}`);
        if (res.ok && res.data && res.data.ok) {
          applyVoteData(res.data);
        } else {
          widget.hidden = false;
        }
      }

      if (widget.dataset.voteBound !== "true") {
        widget.dataset.voteBound = "true";
        buttons.forEach((btn) => {
          btn.addEventListener("click", async () => {
            const vote = btn.dataset.vote;
            if (!vote || submitting) return;
            if (!currentUser) {
              if (loginPrompt) loginPrompt.hidden = false;
              showToast("Please log in to vote.", "!", 3000);
              return;
            }
            submitting = true;
            buttons.forEach((b) => { b.disabled = true; });
            try {
              const res = await api(`/api/votes/${encodeURIComponent(voteSlug)}`, {
                method: "POST",
                body: { vote },
              });
              if (res.ok && res.data && res.data.ok) {
                if (loginPrompt) loginPrompt.hidden = true;
                applyVoteData(res.data);
                showToast("Vote saved!");
              } else if (res.status === 401) {
                if (loginPrompt) loginPrompt.hidden = false;
                showToast("Please log in to vote.", "!", 3000);
              } else {
                const msg = res.data && res.data.error && res.data.error.message;
                showToast(msg || "Could not save your vote.", "!", 3500);
              }
            } finally {
              submitting = false;
              buttons.forEach((b) => { b.disabled = false; });
            }
          });
        });
        window.addEventListener("zoro:auth", () => {
          if (currentUser && loginPrompt) loginPrompt.hidden = true;
          refreshVotes();
        });
      }

      /* Signed out: say so BEFORE the click, not only after a failed one. The
         buttons stay readable but carry the sign-in requirement next to them. */
      if (!currentUser && loginPrompt) loginPrompt.hidden = false;
      buttons.forEach((b) => {
        b.setAttribute("aria-disabled", currentUser ? "false" : "true");
        if (currentUser) b.removeAttribute("title");
        else b.setAttribute("title", "Sign in to vote");
      });

      refreshVotes();
    }

    /* The watch sidebar only ever filled "Aired" on the live branch. A catalog
       title has no startDate in the DB, so it showed a permanent "Aired: —".
       Pull the dates from the AniList record once and, when there is genuinely
       no date, hide the row instead of printing a dash. */
    async function hydrateWatchAiredDates() {
      const el = document.getElementById("watch-detail-aired");
      if (!el || !titleData) return;
      let range = liveAiredRange(titleData.startDate, titleData.endDate);
      if (!range && titleData.anilistId) {
        try {
          const res = await api(`/api/live/${encodeURIComponent(titleData.anilistId)}`, { timeoutMs: 6000 });
          const live = res.ok && res.data && res.data.title ? res.data.title : null;
          if (live) {
            if (!titleData.startDate && live.startDate) titleData.startDate = live.startDate;
            if (!titleData.endDate && live.endDate) titleData.endDate = live.endDate;
            if (!titleData.season && live.season) titleData.season = live.season;
            range = liveAiredRange(titleData.startDate, titleData.endDate);
          }
        } catch {}
      }
      const row = el.parentElement;
      if (!range) {
        if (row && row.tagName === "DIV") row.hidden = true;
        return;
      }
      el.textContent = range;
      if (row && row.tagName === "DIV") row.hidden = false;
    }

    /* Load Title Details (retryable) */
    async function loadTitleData() {
      if (isLive) return loadLiveTitleData();
      hideDataError();
      
      if (!currentSlug) {
        showNotFoundState("No title specified. Browse the catalog to pick an anime.");
        return false;
      }
      const titleRes = await api(`/api/titles/${encodeURIComponent(currentSlug)}`);
      if (!titleRes.ok || !titleRes.data || !titleRes.data.title) {
        showNotFoundState(
          titleRes.status === 404
            ? `We couldn't find a title for "${currentSlug}". Browse the catalog to pick an anime.`
            : titleRes.error === "Request timed out"
            ? "The server took too long to respond. Check your connection and retry."
            : "This title could not be loaded from the server."
        );
        return false;
      }

      const data = titleRes.data;
      titleData = data.title;
      episodesList = Array.isArray(data.episodes) ? data.episodes : [];
      updateWatchBreadcrumbAndTrailer(titleData);
      
      seedDubAvailability(data);

      if (animeTitle) {
        animeTitle.textContent = displayTitleName(titleData);
        setTitleDataAttributes(animeTitle, titleData);
      }
      if (animeTitleH1) {
        animeTitleH1.textContent = displayTitleName(titleData);
        setTitleDataAttributes(animeTitleH1, titleData);
      }
      if (animeDesc) animeDesc.textContent = titleData.synopsis || titleData.tagline || "";

      updateWatchBadges();

      const setText = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.textContent = val;
      };
      setText("watch-detail-status", statusLabel(titleData.status));
      setText("watch-detail-studios", titleData.studios || titleData.studio || "—");
      setText("watch-detail-year", titleData.year || (titleData.status === "NOT_YET_RELEASED" ? "TBA" : "—"));
      setText("watch-detail-score", scoreLabel(titleData) ? `★ ${scoreLabel(titleData)} / 10` : "—");
      setText("watch-detail-episodes", titleData.episodes || episodesList.length || "—");
      
      setText("watch-detail-duration", titleData.runtimeMin ? `${titleData.runtimeMin}m per ep` : "—");
      /* "Aired" was only ever filled on the LIVE branch, so every catalog title
         showed a permanent "Aired: —" even though the dates exist. Hydrate them
         from the AniList record (the same call the trailer button already makes). */
      hydrateWatchAiredDates();
      const detailLink = document.getElementById("watch-detail-link");
      if (detailLink) detailLink.href = detailHref(currentSlug);
      if (coverOverlay) coverOverlay.style.backgroundImage = `url('${bannerOf(titleData)}')`;

      initWatchVoteWidget(titleData.slug || currentSlug);
      renderEpisodesGrid();
      updateEpisodeNavState();
      
      loadWatchRecommendations();
      markContentReady();
      return true;
    }

    const EP_RANGE_SIZE = 100;
    let activeEpRangeIdx = 0;
    let cachedEpMap = new Map();

    function buildEpTitleMap() {
      const map = new Map();
      episodesList.forEach((e) => {
        if (e && e.ep_num != null) {
          map.set(Number(e.ep_num), e.title);
        }
      });
      return map;
    }

    function epRangeBounds(rangeIdx, totalEps) {
      const start = rangeIdx * EP_RANGE_SIZE + 1;
      const end = Math.min(totalEps, (rangeIdx + 1) * EP_RANGE_SIZE);
      return { start, end };
    }

    function renderEpisodeButtonsSlice(startEp, endEp) {
      if (!epGrid) return;
      let html = "";
      for (let i = startEp; i <= endEp; i++) {
        const isActive = i === currentEp;
        const rawTitle = cachedEpMap.get(i) || `Episode ${i}`;
        const safeTitle = escapeHtml(rawTitle);
        const tooltip = rawTitle === `Episode ${i}` ? `Episode ${i}` : `Episode ${i}: ${safeTitle}`;
        html += `<button class="ep-btn ${isActive ? "active" : ""}" data-ep="${i}" data-title="${safeTitle.toLowerCase()}" type="button" aria-label="Episode ${i}" title="${tooltip}">${i}</button>`;
      }
      epGrid.innerHTML = html;
    }

    function selectEpisodeRange(rangeIdx, totalEps) {
      const maxRangeIdx = Math.max(0, Math.ceil(totalEps / EP_RANGE_SIZE) - 1);
      activeEpRangeIdx = Math.min(maxRangeIdx, Math.max(0, rangeIdx));
      const rangeSelect = rangeTabs ? rangeTabs.querySelector("#ep-range-select") : null;
      if (rangeSelect && Number(rangeSelect.value) !== activeEpRangeIdx) {
        rangeSelect.value = String(activeEpRangeIdx);
      }
      const { start, end } = epRangeBounds(activeEpRangeIdx, totalEps);
      renderEpisodeButtonsSlice(start, end);
    }

    // Build episodes grid
    function renderEpisodesGrid() {
      if (!epGrid) return;

      const totalEps = totalEpisodes();
      if (!totalEps) {
        if (isLive && liveEpisodesUnknown) {
          
          epGrid.innerHTML = `
            <p class="ep-grid-status">Episode list unavailable for this title.</p>
            <button class="ep-btn" data-ep="1" type="button" aria-label="Episode 1" title="Episode 1">1</button>`;
        } else {
          epGrid.innerHTML = `<p class="ep-grid-status">No episodes available for this title.</p>`;
        }
        bindEpisodeGridEvents();
        return;
      }

      cachedEpMap = buildEpTitleMap();

      if (totalEps <= EP_RANGE_SIZE) {
        activeEpRangeIdx = 0;
        if (rangeTabs) {
          const maxEpStr = String(totalEps).padStart(3, "0");
          rangeTabs.innerHTML = `<button class="ep-tab-btn active" type="button">001 - ${maxEpStr}</button>`;
        }
        renderEpisodeButtonsSlice(1, totalEps);
      } else {
        const rangeCount = Math.ceil(totalEps / EP_RANGE_SIZE);
        activeEpRangeIdx = Math.min(rangeCount - 1, Math.max(0, Math.floor((Math.max(1, currentEp) - 1) / EP_RANGE_SIZE)));
        if (rangeTabs) {
          const options = [];
          for (let r = 0; r < rangeCount; r++) {
            const { start, end } = epRangeBounds(r, totalEps);
            const label = `${String(start).padStart(3, "0")}–${String(end).padStart(3, "0")}`;
            options.push(`<option value="${r}"${r === activeEpRangeIdx ? " selected" : ""}>${label}</option>`);
          }
          rangeTabs.innerHTML = `<select id="ep-range-select" class="ep-range-select" aria-label="Episode range">${options.join("")}</select>`;
          const rangeSelect = rangeTabs.querySelector("#ep-range-select");
          if (rangeSelect) {
            rangeSelect.addEventListener("change", () => {
              const nextRange = parseInt(rangeSelect.value, 10);
              if (Number.isFinite(nextRange)) {
                selectEpisodeRange(nextRange, totalEps);
              }
            });
          }
        }
        const { start, end } = epRangeBounds(activeEpRangeIdx, totalEps);
        renderEpisodeButtonsSlice(start, end);
      }

      const searchInput = document.getElementById("ep-search-input");
      if (searchInput && searchInput.dataset.searchBound !== "true") {
        searchInput.dataset.searchBound = "true";

        const clearNoMatch = () => {
          const noMatchEl = epGrid.querySelector(".ep-no-search-match");
          if (noMatchEl) noMatchEl.remove();
        };

        const showNoMatch = (msg) => {
          let noMatchEl = epGrid.querySelector(".ep-no-search-match");
          if (!noMatchEl) {
            noMatchEl = document.createElement("p");
            noMatchEl.className = "ep-no-search-match";
            noMatchEl.style.cssText = "color: var(--text-muted); font-size: 0.85rem; padding: 12px 0; text-align: center;";
            epGrid.appendChild(noMatchEl);
          }
          noMatchEl.textContent = msg;
        };

        searchInput.addEventListener("input", () => {
          const totalNow = totalEpisodes();
          const q = searchInput.value.trim().toLowerCase();
          epGrid.querySelectorAll(".ep-btn").forEach((btn) => btn.classList.remove("is-ep-jump-match"));

          if (!q) {
            epGrid.querySelectorAll(".ep-btn").forEach((btn) => {
              btn.style.display = "";
            });
            clearNoMatch();
            return;
          }

          if (/^\d+$/.test(q) && totalNow > 0) {
            const targetEp = parseInt(q, 10);
            if (targetEp >= 1 && targetEp <= totalNow) {
              if (totalNow > EP_RANGE_SIZE) {
                const targetRangeIdx = Math.floor((targetEp - 1) / EP_RANGE_SIZE);
                if (targetRangeIdx !== activeEpRangeIdx) {
                  selectEpisodeRange(targetRangeIdx, totalNow);
                }
              }
              clearNoMatch();
              const buttons = Array.from(epGrid.querySelectorAll(".ep-btn"));
              buttons.forEach((btn) => {
                btn.style.display = "";
              });
              const matchBtn = buttons.find((btn) => parseInt(btn.dataset.ep, 10) === targetEp);
              if (matchBtn) {
                matchBtn.classList.add("is-ep-jump-match");
                if (typeof matchBtn.scrollIntoView === "function") {
                  matchBtn.scrollIntoView({ block: "nearest", behavior: "smooth" });
                }
              }
              return;
            }
            epGrid.querySelectorAll(".ep-btn").forEach((btn) => {
              btn.style.display = "none";
            });
            showNoMatch(`Episode ${targetEp} not found.`);
            return;
          }

          const buttons = epGrid.querySelectorAll(".ep-btn");
          let visibleCount = 0;
          buttons.forEach((btn) => {
            const epNum = btn.dataset.ep;
            const epTitle = btn.dataset.title || "";
            const match = epNum === q || epNum.padStart(3, "0") === q || epTitle.includes(q);
            btn.style.display = match ? "" : "none";
            if (match) visibleCount++;
          });
          if (visibleCount === 0) {
            showNoMatch("No episodes match your search.");
          } else {
            clearNoMatch();
          }
        });

        searchInput.addEventListener("keydown", (e) => {
          if (e.key !== "Enter") return;
          const q = searchInput.value.trim();
          if (!/^\d+$/.test(q)) return;
          const targetEp = parseInt(q, 10);
          const totalNow = totalEpisodes();
          if (targetEp >= 1 && targetEp <= totalNow) {
            e.preventDefault();
            loadEpisode(targetEp);
          }
        });
      }

      bindEpisodeGridEvents();
    }

    function bindEpisodeGridEvents() {
      if (!epGrid || epGrid.dataset.delegatedBound === "true") return;
      epGrid.dataset.delegatedBound = "true";
      epGrid.addEventListener("click", (e) => {
        const btn = e.target.closest(".ep-btn");
        if (!btn) return;
        e.preventDefault();
        e.stopPropagation();
        const epNum = parseInt(btn.dataset.ep, 10);
        if (epNum && epNum !== currentEp) {
          loadEpisode(epNum);
        }
      });
    }

    function updateEpisodeNavState() {
      const totalEps = totalEpisodes();
      const prevBtn = document.getElementById("btn-prev-ep");
      const nextBtn = document.getElementById("btn-next-ep");
      // Movies / single-episode titles have no previous or next episode:
      // hide both buttons entirely instead of showing them greyed out.
      const isSingleEp = totalEps === 1;
      if (prevBtn) {
        prevBtn.style.display = isSingleEp ? "none" : "";
        prevBtn.disabled = currentEp <= 1;
        prevBtn.style.opacity = currentEp <= 1 ? "0.5" : "1";
      }
      if (nextBtn) {
        nextBtn.style.display = isSingleEp ? "none" : "";
        const atEnd = totalEps > 0 && currentEp >= totalEps;
        
        const cont = atEnd ? titleContinuation() : null;
        nextBtn.disabled = (atEnd && !cont) || totalEps === 0;
        nextBtn.style.opacity = nextBtn.disabled ? "0.5" : "1";
        nextBtn.textContent = cont ? `Next: ${cont.short || cont.name} ›` : "Next Episode ›";
      }
    }

    // Episode subtitle updater
    async function updateEpisodeSubtitle(epNum, prefetched) {
      const epRes = await (prefetched || fetchEpisodeData(epNum));
      
      const isCurrent = Number(epNum) === Number(currentEp);
      if (epRes.ok && epRes.data && epRes.data.episode) {
        const ep = epRes.data.episode;
        
        if (epSubtitle && isCurrent) {
          epSubtitle.textContent = isLive
            ? `Episode ${ep.epNum}`
            : `Episode ${ep.epNum}: ${ep.title}`;
        }
        syncWatchDocumentTitle(ep.epNum);
        return ep;
      } else {
        if (epSubtitle && isCurrent) epSubtitle.textContent = `Episode ${epNum}`;
        syncWatchDocumentTitle(epNum);
        return null;
      }
    }

    /* The watch tab used to be the static "Watch Anime - AniFlick" on EVERY
       episode, so a viewer with several tabs open (or a bookmark) could not
       tell which show or episode a tab was showing. Title + episode, in the
       current EN/JP language. */
    function syncWatchDocumentTitle(epNum) {
      try {
        const name = titleData ? displayTitleName(titleData) : "";
        const ep = Number(epNum != null ? epNum : currentEp) || 1;
        document.title = name
          ? `${name} Episode ${ep} | AniFlick`
          : `Watch Anime - AniFlick`;
      } catch {}
    }
    /* Follows the EN/JP toggle like every other title on the page. */
    titleLangListeners.add(() => syncWatchDocumentTitle(currentEp));

    /* Load an episode */
    const episodeDataCache = new Map();

    async function fetchEpisodeData(epNum) {
      
      if (isLive) {
        const runtime = (titleData && titleData.runtimeMin) ? titleData.runtimeMin : 24;
        const saved = readLocalProgress(progressKey, epNum);
        return {
          ok: true,
          status: 200,
          error: null,
          data: {
            episode: {
              epNum,
              title: `Episode ${epNum}`,
              durationSec: runtime * 60,
              savedPositionSec: saved && typeof saved.t === "number" ? saved.t : 0,
            },
          },
        };
      }
      const cacheKey = `${progressKey}:${epNum}`;
      if (episodeDataCache.has(cacheKey)) {
        return episodeDataCache.get(cacheKey);
      }
      const res = await api(`/api/titles/${encodeURIComponent(currentSlug)}/episodes/${epNum}`);
      if (res && res.ok && res.data && res.data.episode) {
        episodeDataCache.set(cacheKey, res);
      }
      return res;
    }

    function showResumeNote(seconds) {
      if (!resumeNote) return;
      if (resumeNoteTimer) {
        clearTimeout(resumeNoteTimer);
        resumeNoteTimer = null;
      }
      resumeNoteShownForLoad = true;
      resumeNoteArmOnPlay = true;
      
      const restartBtnHtml = (activeServer === "megaplay" || activeServer === ANIMEGG_SERVER_ID || isHindiServer(activeServer)) ? "" :
        `<button class="btn-zoro-primary btn-resume-restart" id="resume-restart-btn" type="button">Start Over</button>`;
      resumeNote.innerHTML = `
        Resumed from ${formatTime(seconds)}
        ${restartBtnHtml}
        <button class="btn-resume-dismiss" id="resume-dismiss-btn" type="button" aria-label="Dismiss resume notice">✕</button>
      `;
      resumeNote.hidden = false;
      const restartBtn = resumeNote.querySelector("#resume-restart-btn");
      if (restartBtn) {
        restartBtn.addEventListener("click", () => {
          hideResumeNote();
          
          loadEpisode(currentEp, null, true);
        });
      }
      const dismissBtn = resumeNote.querySelector("#resume-dismiss-btn");
      if (dismissBtn) dismissBtn.addEventListener("click", hideResumeNote);
    }
    function hideResumeNote() {
      if (resumeNoteTimer) {
        clearTimeout(resumeNoteTimer);
        resumeNoteTimer = null;
      }
      resumeNoteArmOnPlay = false;
      if (resumeNote) {
        resumeNote.hidden = true;
        resumeNote.innerHTML = "";
      }
    }
    
    function armResumeNoteAutoHide() {
      if (!resumeNoteArmOnPlay) return;
      resumeNoteArmOnPlay = false;
      if (resumeNoteTimer) clearTimeout(resumeNoteTimer);
      resumeNoteTimer = setTimeout(hideResumeNote, 6000);
    }

    async function loadEpisode(epNum, prefetched, startFromBeginning = false, positionOverride = null, opts = {}) {
      if (!titleData) {
        loadInFlight = false;
        if (spinner) spinner.hidden = true;
        const bigPlay = document.querySelector(".player-big-play");
        if (bigPlay) bigPlay.style.display = "none";
        return;
      }
      const epChanged = Number(epNum) !== Number(currentEp);
      if (epChanged || startFromBeginning) switchProgressFloor = 0;
      currentEp = epNum;
      if (tryPlayer) tryPlayer.hidden = !alternativePlayer();
      activeEpisode = epNum;
      loadInFlight = true;
      loadToken++;
      const token = loadToken;
      
      closeHindiVideo();
      clearPlayerTimersAndProbes();
      if (activeServer !== "backup") hideFallbackNote();
      
      hideResumeNote();
      resumeNoteShownForLoad = false;
      resumeTimeForLoad = 0;
      resumeIntentThisLoad = false;
      loadStartedAt = Date.now();
      playbackEvidenceForLoad = false;
      skippedThisLoad = false;
      seekCommandThisLoad = false;
      lastZokoErrorAt = 0;
      lastMegaPlayErrorAt = 0;
      megaPlayFrameLoaded = false;
      durationIsReal = false;
      playerReady = false;
      playerSettled = false;
      
      animeggState = "unknown";

      if (iframe && iframe.src && iframe.src !== "about:blank") {
        iframe.src = "about:blank";
      }

      const knownAvail = dubAvailability.get(Number(epNum));
      if (activeServer === "backup" || isHindiServer(activeServer) || activeServer === ANIMEGG_SERVER_ID) {
        currentTrack = "sub";
        applyTrackPill(null);
        updateTrackLabel();
      } else if (activeServer === "megaplay") {
        
        const storedTrack = readPreferredTrack();
        currentTrack = megaPlayTrack || (storedTrack === "dub" ? "dub" : "sub");
        applyTrackPill(currentTrack);
        updateTrackLabel();
      } else if (isLive) {
        /* Same rule as the load path: never auto-request an unavailable track
           for a live title (a missing track freezes the embed). */
        currentTrack = preferredTrack !== "sub" && titleHasVerifiedDub(titleData)
          ? preferredTrack
          : "sub";
        applyTrackPill(currentTrack);
        updateTrackLabel();
      } else {
        const optimisticTrack = preferredTrack === "dub"
          ? (knownAvail === true ? "dub" : "sub")
          : (preferredTrack === "hsub" ? "hsub" : "sub");
        currentTrack = optimisticTrack;
        applyTrackPill(optimisticTrack);
        updateTrackLabel();
      }

      const probePromise = playerConsent && activeServer === "zoko" && !isLive &&
        preferredTrack === "dub" && typeof knownAvail !== "boolean"
        ? waitForStartupDub(probeDubAvailability(epNum))
        : null;

      const epSearchInput = document.getElementById("ep-search-input");
      if (epSearchInput && epSearchInput.value) {
        epSearchInput.value = "";
      }
      const totalEpsNow = totalEpisodes();
      if (totalEpsNow > EP_RANGE_SIZE) {
        const neededRangeIdx = Math.floor((Math.max(1, epNum) - 1) / EP_RANGE_SIZE);
        if (neededRangeIdx !== activeEpRangeIdx) {
          selectEpisodeRange(neededRangeIdx, totalEpsNow);
        }
      }
      if (epGrid) {
        epGrid.querySelectorAll(".ep-btn").forEach((btn) => {
          btn.style.display = "";
          btn.classList.remove("is-ep-jump-match");
        });
        const noMatchEl = epGrid.querySelector(".ep-no-search-match");
        if (noMatchEl) noMatchEl.remove();
      }

      const cachedEp = episodesList.find((e) => Number(e.ep_num ?? e.epNum) === Number(epNum));
      if (epSubtitle) {
        epSubtitle.textContent = cachedEp
          ? `Episode ${epNum}: ${cachedEp.title}`
          : `Episode ${epNum}`;
      }

      if (overlay) overlay.hidden = true;
      if (spinner) spinner.hidden = false;

      const newUrl = isLive
        ? `watch?live=${encodeURIComponent(liveId)}&ep=${epNum}`
        : `watch?slug=${encodeURIComponent(currentSlug)}&ep=${epNum}`;
      window.history.replaceState({ slug: currentSlug, ep: epNum }, "", newUrl);

      // Highlight active episode button
      document.querySelectorAll("#zoro-episodes-grid .ep-btn").forEach((btn) => {
        btn.classList.toggle("active", parseInt(btn.dataset.ep, 10) === epNum);
      });
      if (!opts.skipScroll && epChanged) {
        const activeBtn = epGrid ? epGrid.querySelector(`.ep-btn[data-ep="${epNum}"]`) : null;
        if (activeBtn) {
          activeBtn.scrollIntoView({ block: "nearest", behavior: "smooth" });
        }
      }

      updateEpisodeNavState();

      // Check saved position for resume
      const epData = await updateEpisodeSubtitle(epNum, prefetched);
      
      if (token !== loadToken) return;
      if (currentEp !== epNum) return;
      if (!epData) {
        
        // leaving stale placeholder text on screen.
        loadInFlight = false;
        if (spinner) spinner.hidden = true;
        if (overlay) {
          overlay.hidden = false;
          if (overlayTitle) overlayTitle.textContent = "Could not load episode";
          if (overlayText) overlayText.textContent = "The episode list could not be loaded from the server. Use Retry to try again.";
        }
        showDataError("This episode could not be loaded from the server.", () => loadEpisode(epNum));
        return;
      }
      hideDataError();

      if (!playerConsent) {
        loadInFlight = false;
        applyServerUI();
        if (spinner) spinner.hidden = true;
        const play = coverOverlay?.querySelector(".player-big-play");
        if (play) play.disabled = false;
        if (reloadComments) reloadComments();
        return;
      }
      const authorization = await api(`/api/player/authorize?${isLive ? "live=" + liveId : "slug=" + encodeURIComponent(currentSlug)}&ep=${epNum}`);
      if (token !== loadToken) return;
      if (!authorization.ok) {
        loadInFlight = false;
        if (spinner) spinner.hidden = true;
        if (authorization.status === 403) window.location.reload();
        else showDataError("This episode is unavailable. Please try again.", () => loadEpisode(epNum));
        return;
      }
      let resumeTime = 0;
      if (startFromBeginning) {
        initialUrlResumeTime = 0;
        clearLocalProgress(progressKey, epNum);
      } else if (positionOverride != null) {
        resumeTime = positionOverride >= 1 ? Math.floor(positionOverride) : 0;
      } else if (isLive) {
        const epDur = epData.durationSec || 1440;
        const lp = readLocalProgress(progressKey, epNum);
        if (lp && resumablePosition(lp.t, lp.d || epDur)) {
          resumeTime = Math.floor(lp.t);
        } else if (initialUrlResumeTime >= 5 && resumablePosition(initialUrlResumeTime, epDur)) {
          resumeTime = initialUrlResumeTime;
        }
        initialUrlResumeTime = 0;
      } else {
        const epDur = epData.durationSec || 1440;
        const serverPos = (typeof epData.savedPositionSec === "number" && resumablePosition(epData.savedPositionSec, epDur))
          ? Math.floor(epData.savedPositionSec)
          : 0;
        const lp = readLocalProgress(progressKey, epNum);
        const localPos = (lp && resumablePosition(lp.t, lp.d || epDur)) ? Math.floor(lp.t) : 0;
        if (serverPos >= 5 && localPos >= 5) {
          resumeTime = Math.max(serverPos, localPos);
        } else {
          resumeTime = serverPos || localPos || 0;
        }
        if (resumeTime === 0 && initialUrlResumeTime >= 5 && resumablePosition(initialUrlResumeTime, epDur)) {
          resumeTime = initialUrlResumeTime;
        }
        initialUrlResumeTime = 0;
      }
      
      resumeTime = Math.max(resumeTime, switchProgressFloor);
      const manualResume = activeServer === "megaplay" || activeServer === ANIMEGG_SERVER_ID;
      if (isHindiServer(activeServer)) switchProgressFloor = resumeTime;
      if (manualResume) switchProgressFloor = resumeTime;
      resumeTimeForLoad = resumeTime;
      resumeIntentThisLoad = resumeTime >= 5 && !startFromBeginning;
      pendingSeekTarget = activeServer === "zoko" && !startFromBeginning && resumeTime >= 5 ? resumeTime : 0;
      pendingSeekAttempts = 0;
      pendingSeekSetAt = Date.now();
      
      if (resumeTime > 0 && manualResume) {
        showFallbackNotice("Your place at " + formatTime(resumeTime) +
          " is saved. Press Play in this player and seek to that time using its controls.");
      } else if (resumeTime >= 5) {
        showResumeNote(resumeTime);
      }

      currentPosition = manualResume ? 0 : resumeTime;
      if (epData.durationSec) duration = epData.durationSec;
      if (progressFill && duration > 0) {
        progressFill.style.width = `${Math.min((resumeTime / duration) * 100, 100)}%`;
      }
      if (timeText) {
        timeText.textContent = `${formatTime(resumeTime)} / ${durationIsReal && duration > 0 ? formatTime(duration) : "--:--"}`;
      }

      if (activeServer === "zoko") {
        if (isLive) {
          /* A live title has no per-episode dub probe. Only auto-load Dub when
             the title has verified dub evidence — otherwise the embed is asked
             for a track that does not exist and sits on a frozen frame. */
          currentTrack = preferredTrack !== "sub" && titleHasVerifiedDub(titleData)
            ? preferredTrack
            : "sub";
          applyTrackPill(currentTrack);
        } else if (preferredTrack === "dub") {
          
          const avail = typeof knownAvail === "boolean"
            ? knownAvail : await (probePromise || waitForStartupDub(probeDubAvailability(epNum)));
          if (token !== loadToken || currentEp !== epNum) return; // superseded while probing
          currentTrack = preferredTrack === "dub" ? (avail === true ? "dub" : "sub") : preferredTrack;
          if (preferredTrack === "dub" && avail === null) {
            showToast("Dub check is taking longer. Starting with Sub; select Dub to try again.", "!", 3500);
          }
          applyTrackPill(currentTrack);
        } else {
          
          currentTrack = preferredTrack === "hsub" ? "hsub" : "sub";
          applyTrackPill(currentTrack);
        }
        updateTrackLabel();
      }

      let streamUrl;
      if (activeServer === "backup") {
        streamUrl = getBackupEmbedUrl(currentEp, resumeTime, startFromBeginning === true);
      } else if (isHindiServer(activeServer)) {
        armHindiFailureDetection(token);
        const stream = await ensureVidstream3Probed(epNum);
        if (token !== loadToken || currentEp !== epNum) return;
        loadInFlight = false;
        if (!stream) {
          failHindi(token);
          return;
        }
        playHindi(stream, token, resumeTime, opts.autoplay === true);
        if (reloadComments) reloadComments();
        return;
      } else if (activeServer === "megaplay") {
        streamUrl = getMegaPlayEmbedUrl(currentEp, currentTrack);
      } else if (activeServer === ANIMEGG_SERVER_ID) {
        
        const url = await probeAnimegg(currentEp);
        if (token !== loadToken || currentEp !== epNum) return; // superseded while resolving
        if (!url) {
          
          loadInFlight = false;
          animeggState = "unavailable";
          applyAnimeggPill();
          if (spinner) spinner.hidden = true;
          if (coverOverlay) coverOverlay.style.display = "none";
          showAnimeggUnavailableNote("This episode isn't available on the animegg player.");
          return;
        }
        animeggState = "available";
        applyAnimeggPill();
        streamUrl = url;
      } else {
        
        const useAnilistRoute = isLive && !(titleData && titleData.malId);
        if (useAnilistRoute) {
          streamUrl = getBackupEmbedUrl(currentEp, resumeTime, startFromBeginning === true);
        } else {
          const playerId = (titleData && titleData.malId);
          streamUrl = getEmbedUrl(playerId, currentEp, currentTrack, {
            source: "mal",
            autoplay: opts.autoplay === true || playerSettings.autoplay,
            autoskip: playerSettings.autoskip,
            autonext: playerSettings.autonext,
            startTime: resumeTime,
            
            noResume: startFromBeginning === true || resumeTime === 0,
          });
        }
      }

      if (!streamUrl) {
        if (activeServer !== "backup" && getBackupEmbedUrl(currentEp, resumeTime, startFromBeginning === true)) {
          fallbackToBackup("Main player isn't available for this title — switched to TVplus player.");
          return;
        }
        loadInFlight = false;
        if (spinner) spinner.hidden = true;
        if (overlay) {
          overlay.hidden = false;
          if (overlayTitle) overlayTitle.textContent = "Stream unavailable";
          if (overlayText) overlayText.textContent = isLive
            ? "This title is not available on any player."
            : "No MAL ID mapped for this title, so the stream cannot be loaded.";
        }
        return;
      }

      if (iframe) {
        iframe.src = streamUrl;
        iframe.title = activeServer === "megaplay" ? "MegaPlay player"
          : activeServer === "backup" ? "TVplus player"
          : activeServer === ANIMEGG_SERVER_ID ? "animegg player"
          : "ZokoAnime player";
        
      }
      
      loadInFlight = false;
      
      if (activeServer === "zoko") {
        armZokoFailureDetection(streamUrl, token);
      } else if (activeServer === "megaplay") {
        armMegaPlayFailureDetection(token);
      } else if (activeServer === ANIMEGG_SERVER_ID) {
        armAnimeggFailureDetection(token);
      } else if (isHindiServer(activeServer)) {
        armHindiFailureDetection(token);
      } else {
        armBackupFailureDetection(token);
      }
      
      if (pendingSwitchWatchdog) {
        pendingSwitchWatchdog = false;
        armSettleWatchdog(token, activeServer, 0);
      }
      if (spinner) {
        spinner.hidden = false;
        
        spinner.style.pointerEvents = "none";
      }
      if (coverOverlay) {
        
        coverOverlay.style.display = "";
        coverOverlay.style.pointerEvents = "none";
        const bigPlay = coverOverlay.querySelector(".player-big-play");
        if (bigPlay) bigPlay.style.display = "none";
      }

      // Optional provider checks should not compete with the first iframe request.
      secondaryProbeTimer = setTimeout(() => {
        secondaryProbeTimer = null;
        if (token !== loadToken) return;
        if (activeServer !== VIDSTREAM3_SERVER_ID) ensureVidstream3Probed(epNum);
        if (activeServer !== ANIMEGG_SERVER_ID) {
          probeAnimegg(epNum).then((url) => {
            if (token !== loadToken) return;
            animeggState = url ? "available" : "unavailable";
            applyAnimeggPill();
          });
        }
        if (activeServer === "zoko" && !isLive && typeof dubAvailability.get(Number(epNum)) !== "boolean" && !probePromise) {
          probeDubAvailability(epNum);
        }
      }, 350);

      // Reload only when this episode is not already loaded or in flight.
      if (reloadComments) reloadComments();
    }

    // Support browser back/forward history without full reload
    window.addEventListener("popstate", () => {
      const p = new URLSearchParams(window.location.search);
      const epParam = parseInt(p.get("ep"), 10);
      if (epParam && epParam !== currentEp) {
        if (epParam < 1 || epParam > totalEpisodes()) { window.location.reload(); return; }
        loadEpisode(epParam);
      }
    });

    // Play big play button
    const bigPlayBtn = document.querySelector(".player-big-play");
    if (bigPlayBtn) {
      bigPlayBtn.addEventListener("click", () => {
        if (!titleData || playerConsent) return;
        playerConsent = true;
        rebuildIframe();
        const disclosure = document.getElementById("player-consent-disclosure");
        if (disclosure) disclosure.hidden = true;
        loadEpisode(currentEp);
      });
    }

    // Track switcher buttons (sub, hsub, dub)
    const trackSwitcher = document.getElementById("zoko-track-switcher");

    const dubAvailability = new Map(); // ep -> true | false | null
    const dubProbes = new Map();        // ep -> Promise<true | false | null>

    function seedDubAvailability(data) {
      if (!data) return;
      const confirmed = Array.isArray(data.dubEpisodes) ? data.dubEpisodes : [];
      const denied = Array.isArray(data.noDubEpisodes) ? data.noDubEpisodes : [];
      for (const ep of confirmed) {
        const key = Number(ep);
        if (Number.isFinite(key) && !dubAvailability.has(key)) dubAvailability.set(key, true);
      }
      for (const ep of denied) {
        const key = Number(ep);
        if (Number.isFinite(key) && !dubAvailability.has(key)) dubAvailability.set(key, false);
      }
      updateTrackLabel();
    }

    async function waitForStartupDub(probe) {
      let timer;
      try {
        return await Promise.race([
          probe,
          new Promise((resolve) => { timer = setTimeout(() => resolve(null), 1500); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }

    function probeDubAvailability(epNum) {
      const key = Number(epNum);
      const known = dubAvailability.get(key);
      if (typeof known === "boolean") return Promise.resolve(known);
      if (dubProbes.has(key)) return dubProbes.get(key);
      const p = api(`/api/dub-availability/${encodeURIComponent(currentSlug)}/${key}`).then((res) => {
        const avail = res.ok && res.data && typeof res.data.available === "boolean" ? res.data.available : null;
        if (avail !== null) dubAvailability.set(key, avail);
        if (key === Number(currentEp)) updateTrackLabel();
        return avail;
      }).finally(() => dubProbes.delete(key));
      dubProbes.set(key, p);
      return p;
    }

    function applyTrackPill(track) {
      if (!trackSwitcher) return;
      const active = track || "sub";
      trackSwitcher.querySelectorAll(".server-pill").forEach((p) => {
        p.classList.toggle("active", (p.dataset.track || "sub") === active);
      });
    }

    function applyAnimeggPill() {
      if (!serverSwitcher) return;
      const pill = serverSwitcher.querySelector('.server-pill[data-server="animegg"]');
      if (!pill) return;
      const off = animeggState === "unavailable";
      pill.disabled = off;
      pill.classList.toggle("is-disabled", off);
      pill.title = off
        ? "animegg doesn't carry this episode"
        : "animegg — sub only, SD. Manual fallback; no track switch.";
    }

    function updateTrackLabel() {
      const label = document.getElementById("track-label");
      if (!label) return;
      
      if (activeServer === ANIMEGG_SERVER_ID) {
        label.textContent = "SUB";
        return;
      }
      if (isHindiServer(activeServer)) {
        label.textContent = "HINDI";
        return;
      }
      if (activeServer === "backup" || activeServer === "megaplay") {
        label.textContent = "—";
        return;
      }
      
      if (isLive) {
        label.textContent = "SUB / DUB";
        return;
      }
      const avail = dubAvailability.get(Number(currentEp));
      label.textContent = avail === true ? "SUB / DUB" : "SUB";
    }

    let trackClickToken = 0;
    if (trackSwitcher) {
      trackSwitcher.querySelectorAll(".server-pill").forEach((pill) => {
        pill.addEventListener("click", async () => {
          if (!playerConsent) return;
          
          if (activeServer === "backup" || activeServer === ANIMEGG_SERVER_ID || isHindiServer(activeServer)) return;
          const requestedTrack = pill.dataset.track || "sub";
          const epAtClick = currentEp;
          const tokenAtClick = loadToken;
          const click = ++trackClickToken;

          if (activeServer === "megaplay") {
            
            if (requestedTrack === "hsub") return; // disabled-pill guard
            if (requestedTrack === currentTrack) return;
            megaPlayTrack = requestedTrack;
            currentTrack = requestedTrack;
            applyTrackPill(currentTrack);
            updateTrackLabel();
            showToast(`Switched audio track to ${currentTrack.toUpperCase()}`);
            
            if (loadInFlight) return;
            if (iframe && iframe.src && iframe.src !== "about:blank") {
              const newUrl = getMegaPlayEmbedUrl(epAtClick, currentTrack);
              if (newUrl) {
                
                megaPlayFrameLoaded = false;
                iframe.src = newUrl;
              }
            }
            return;
          }

          if (requestedTrack === "dub" && !isLive) {
            let avail = dubAvailability.get(Number(epAtClick));
            if (avail === undefined || avail === null) {
              showToast("Checking dub availability…", "⏳", 2500);
              avail = await probeDubAvailability(epAtClick);
            }
            updateTrackLabel();
            
            if (click !== trackClickToken || tokenAtClick !== loadToken || activeServer !== "zoko" || currentEp !== epAtClick) return;
            if (avail !== true) {
              showToast(
                avail === false
                  ? "English dub not available for this episode"
                  : "Could not verify dub availability — staying on the current track",
                "!",
                3500
              );
              
              applyTrackPill(currentTrack);
              return;
            }
          }

          preferredTrack = requestedTrack;
          
          if (!isLive) writePreferredTrack(preferredTrack);
          const changed = requestedTrack !== currentTrack;
          currentTrack = requestedTrack;
          applyTrackPill(currentTrack);
          if (!changed) return; // already playing this track: no toast, no reload

          showToast(`Switched audio track to ${currentTrack.toUpperCase()}`);
          
          if (loadInFlight) return;
          if (iframe && iframe.src && iframe.src !== "about:blank") {
            const resumePos = getSwitchPosition();
            switchProgressFloor = resumePos;
            flushProgress(false);
            pendingSeekTarget = activeServer === "zoko" && resumePos >= 5 ? resumePos : 0;
            pendingSeekAttempts = 0;
            pendingSeekSetAt = Date.now();
            resumeTimeForLoad = resumePos;
            loadStartedAt = Date.now();
            playerReady = false;
            skippedThisLoad = false;
            seekCommandThisLoad = false;
            
            const newUrl = activeServer === "backup"
              ? getBackupEmbedUrl(currentEp, resumePos, false)
              : getEmbedUrl((titleData && titleData.malId), currentEp, currentTrack, {
                  source: "mal",
                  autoplay: true,
                  autoskip: playerSettings.autoskip,
                  autonext: playerSettings.autonext,
                  startTime: resumePos > 0 ? resumePos : undefined,
                  noResume: resumePos === 0,
                });
            if (newUrl) iframe.src = newUrl;
          }
        });
      });
    }

    const settingToggles = document.getElementById("zoko-setting-toggles");
    if (settingToggles) {
      settingToggles.querySelectorAll("input[data-setting]").forEach((cb) => {
        const key = cb.dataset.setting;
        if (key in playerSettings) {
          cb.checked = !!playerSettings[key];
        }
        cb.addEventListener("change", () => {
          playerSettings[key] = cb.checked;
          try {
            localStorage.setItem(LS_SETTINGS_KEY, JSON.stringify(playerSettings));
          } catch {}
          sendPlayerCommand({ type: key, on: cb.checked });
          showToast(`${key.toUpperCase()}: ${cb.checked ? "ON" : "OFF"}`);
        });
      });
    }

    const prevBtn = document.getElementById("btn-prev-ep");
    if (prevBtn && prevBtn.dataset.bound !== "true") {
      prevBtn.dataset.bound = "true";
      prevBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (currentEp > 1) loadEpisode(currentEp - 1);
      });
    }
    const nextBtn = document.getElementById("btn-next-ep");
    if (nextBtn && nextBtn.dataset.bound !== "true") {
      nextBtn.dataset.bound = "true";
      nextBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const totalEps = totalEpisodes();
        if (totalEps > 0 && currentEp < totalEps) {
          loadEpisode(currentEp + 1);
          return;
        }
        
        if (totalEps > 0 && currentEp >= totalEps) {
          const cont = titleContinuation();
          if (cont && cont.live) {
            window.location.href = `watch?live=${encodeURIComponent(cont.live)}&ep=1`;
          }
        }
      });
    }

    // Play/Pause button
    if (playPauseBtn) {
      playPauseBtn.addEventListener("click", () => {
        sendPlayerCommand({ type: isPaused ? "play" : "pause" });
      });
    }

    function reportFullscreenError(action, err) {
      const reason = (err && (err.message || err.name)) || "unknown error";
      console.error(`Fullscreen ${action} rejected:`, err);
      let hint = "";
      if (document.visibilityState !== "visible") {
        hint = " — bring this tab to the front and try again";
      } else if (/gesture|activation|user/i.test(String(reason))) {
        hint = " — the browser needs a direct click/keypress";
      }
      showToast(`Fullscreen ${action} failed: ${reason}${hint}`, "!", 5000);
    }
    function toggleFullscreen() {
      if (!playerWrap) {
        reportFullscreenError("enter", new Error("player wrapper not found"));
        return;
      }
      const fsEl = document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement;
      if (fsEl) {
        const exit = document.exitFullscreen || document.webkitExitFullscreen || document.mozCancelFullScreen;
        if (exit) {
          Promise.resolve(exit.call(document)).catch((err) => reportFullscreenError("exit", err));
        }
      } else {
        const fsEnabled = document.fullscreenEnabled !== undefined
          ? document.fullscreenEnabled
          : document.webkitFullscreenEnabled;
        if (fsEnabled === false) {
          reportFullscreenError("enter", new Error("fullscreen is disabled in this browser/context"));
          return;
        }
        const req = playerWrap.requestFullscreen || playerWrap.webkitRequestFullscreen || playerWrap.mozRequestFullScreen;
        if (!req) {
          reportFullscreenError("enter", new Error("fullscreen is not supported on this element"));
          return;
        }
        Promise.resolve(req.call(playerWrap)).catch((err) => reportFullscreenError("enter", err));
      }
    }

    const tryPlayer = document.getElementById("viewer-try-player");
    function alternativePlayer() {
      if (!titleData) return null;
      if (activeServer !== "backup" && getBackupEmbedUrl(currentEp, 0, true)) return "backup";
      if (activeServer !== "zoko" && (titleData.malId)) return "zoko";
      return null;
    }
    if (tryPlayer) tryPlayer.addEventListener("click", () => {
      const alternative = alternativePlayer();
      if (alternative) switchServer(alternative);
    });

    // Overlay Retry Action
    const overlayAction = document.getElementById("zoko-overlay-action");
    if (overlayAction) {
      overlayAction.addEventListener("click", () => {
        if (overlay) overlay.hidden = true;
        loadEpisode(currentEp);
      });
    }

    window.addEventListener("message", async (event) => {
      if (!iframe || event.source !== iframe.contentWindow) return;
      
      if (event.origin === MEGAPLAY_ORIGIN) {
        if (activeServer !== "megaplay") return;
        let mdata = event.data;
        if (typeof mdata === "string") {
          try { mdata = JSON.parse(mdata); } catch { return; }
        }
        if (!mdata || typeof mdata !== "object") return;
        const isWatchingLog = mdata.type === "watching-log";
        if (!isWatchingLog && mdata.channel !== "megacloud") return;
        const mev = mdata.event || mdata.type;

        if (mev !== "error" && !megaPlayFrameLoaded && playerEp === currentEp) return;

        if (mev === "time" || isWatchingLog) {
          markPlayerSettled();
          if (playerEp == null) return;
          const cur = typeof mdata.time === "number" ? mdata.time
                    : typeof mdata.currentTime === "number" ? mdata.currentTime : 0;
          const hasRealDuration = typeof mdata.duration === "number" && mdata.duration > 0;
          const dur = hasRealDuration ? mdata.duration : duration;
          const now = Date.now();
          
          if (currentUser && !isLive && cur > 0 && cur >= switchProgressFloor && now - lastProgressSync > 5000) {
            lastProgressSync = now;
            api("/api/progress", {
              method: "POST",
              body: {
                slug: currentSlug,
                episode: playerEp,
                positionSec: Math.floor(cur),
                durationSec: Math.floor(dur),
              },
            });
          }
          
          if ((!currentUser || isLive) && cur > 0 && cur >= switchProgressFloor && now - lastLocalSave > 5000) {
            lastLocalSave = now;
            writeLocalProgress(progressKey, playerEp, cur, dur);
          }
          
          if (playerEp !== currentEp) return;
          
          if (cur >= switchProgressFloor) switchProgressFloor = 0;
          if (!playerReady) {
            playerReady = true;
            if (megaplayFailTimer) { clearTimeout(megaplayFailTimer); megaplayFailTimer = null; }
          }
          currentPosition = cur;
          if (hasRealDuration) {
            duration = mdata.duration;
            durationIsReal = true;
          }
          if (cur > 0) {
            if (spinner) spinner.hidden = true;
            if (coverOverlay) coverOverlay.style.display = "none";
            
            if (Date.now() - lastMegaPlayErrorAt > MEGAPLAY_RECOVERY_GUARD_MS) {
              if (fallbackOfferVisible) hideFallbackNote();
            }
          }
          if (timeText) {
            timeText.textContent = `${formatTime(cur)} / ${durationIsReal && duration > 0 ? formatTime(duration) : "--:--"}`;
          }
          
          if (
            /* A "Resumed from" note needs a resume INTENT, not just a
               position: Auto-skip makes the embedded player jump past the
               intro within seconds of a FRESH start, and inferring a resume
               from that jump is what made every auto-skip start claim
               "Resumed from 1:30". */
            resumeIntentThisLoad &&
            !resumeNoteShownForLoad &&
            resumeTimeForLoad === 0 &&
            !skippedThisLoad &&
            !seekCommandThisLoad &&
            cur > 30 &&
            now - loadStartedAt < 15000
          ) {
            showResumeNote(cur);
          }
          if (
            resumeNote &&
            !resumeNote.hidden &&
            resumeNoteShownForLoad &&
            !skippedThisLoad &&
            !seekCommandThisLoad &&
            now - loadStartedAt < 15000 &&
            Math.abs(cur - resumeTimeForLoad) >= 2
          ) {
            resumeTimeForLoad = Math.floor(cur);
            showResumeNote(cur);
          }
          if (cur > 0) armResumeNoteAutoHide();
          return;
        }

        if (mev === "complete") {
          markPlayerSettled();
          if (playerEp == null || playerEp !== currentEp) return;
          
          const decision = autoNextAction({
            server: "megaplay",
            currentEp,
            totalEps: totalEpisodes(),
            autonext: playerSettings.autonext,
            continuation: titleContinuation(),
          });
          if (decision.action === "next") {
            showToast(`Episode finished! Auto-playing Episode ${decision.nextEp}...`);
            setTimeout(() => loadEpisode(decision.nextEp), 1500);
          } else if (decision.action === "continue") {
            showToast(`Part finished! Continuing to ${decision.name || "the next part"}...`);
            setTimeout(() => { window.location.href = `watch?live=${encodeURIComponent(decision.live)}&ep=1`; }, 1500);
          } else if (decision.action === "completed") {
            showToast("You finished this anime!");
          }
          return;
        }

        if (mev === "error") {
          markPlayerSettled();
          lastMegaPlayErrorAt = Date.now();
          if (megaplayFailTimer) { clearTimeout(megaplayFailTimer); megaplayFailTimer = null; }
          
          if (spinner) spinner.hidden = true;
          if (coverOverlay) coverOverlay.style.display = "none";
          showMegaPlayFailureOffer("MegaPlay couldn't play this episode.");
          return;
        }
        return;
      }

      if (event.origin === BACKUP_ORIGIN) {
        if (activeServer !== "backup") return;
        let bdata = event.data;
        if (typeof bdata === "string") {
          try { bdata = JSON.parse(bdata); } catch {}
        }
        if (!bdata || bdata.source !== "animetvplus-embed") return;
        if (bdata.type === "ready") {
          
          if (bdata.episode != null && Number(bdata.episode) !== Number(currentEp)) return;
          playerEp = currentEp;
          playerReady = true;
          markPlayerSettled();
          if (backupFailTimer) { clearTimeout(backupFailTimer); backupFailTimer = null; }
          
          if (spinner) spinner.hidden = true;
          if (coverOverlay) coverOverlay.style.display = "none";
          showToast("TVplus player ready — press Play inside the player", "▶", 4000);
        } else if (bdata.type === "error") {
          markPlayerSettled();
          if (backupFailTimer) { clearTimeout(backupFailTimer); backupFailTimer = null; }
          if (spinner) spinner.hidden = true;
          if (coverOverlay) coverOverlay.style.display = "none";
          
          const msg = bdata.error === "no_episode" ? "This episode isn't available on the TVplus player."
                    : bdata.error === "unknown_title" ? "This title isn't available on the TVplus player."
                    : "The TVplus player couldn't load this episode.";
          showBackupNote(msg);
        } else if (bdata.type === "fullscreen" || bdata.type === "requestFullscreen" || bdata.type === "toggleFullscreen") {
          
          const req = bdata.request;
          if (req === "enter" && !document.fullscreenElement) toggleFullscreen();
          else if (req === "exit" && document.fullscreenElement) toggleFullscreen();
          else if (req == null) toggleFullscreen();
        }
        return;
      }

      if (event.origin !== "https://zokoanime.video") return;
      
      if (activeServer !== "zoko") return;
      let data = event.data;
      if (typeof data === "string") {
        try {
          data = JSON.parse(data);
        } catch {}
      }
      if (!data || data.channel !== "zokoanime") return;

      if (
        data.type !== "ready" &&
        data.type !== "error" &&
        !playerReady &&
        playerEp === currentEp
      ) return;

      const eventIsForCurrentLoad = playerEp != null && playerEp === currentEp;

      // Event: ready
      if (data.type === "ready") {
        
        playerEp = currentEp;
        playerReady = true;
        markPlayerSettled();
        
        if (zokoFailTimer) { clearTimeout(zokoFailTimer); zokoFailTimer = null; }
        if (fallbackOfferVisible) hideFallbackNote();
        
        if (!zokoNoPlayTimer) {
          const readyToken = loadToken;
          zokoNoPlayTimer = setTimeout(() => {
            zokoNoPlayTimer = null;
            if (readyToken !== loadToken || activeServer !== "zoko") return;
            markPlayerSettled();
            if (zokoNoPlaybackTimer) { clearTimeout(zokoNoPlaybackTimer); zokoNoPlaybackTimer = null; }
            fallbackToBackup("Main player isn't responding — switched to TVplus player.");
          }, ZOKO_NO_PLAY_AFTER_READY_MS);
        }
        
        if (spinner) spinner.style.pointerEvents = "none";
        if (overlay) overlay.hidden = true;
        if (pendingSeekTarget >= 5) {
          sendPlayerCommand({ type: "seek", time: pendingSeekTarget });
        }
      }

      // Event: play
      if (data.type === "play") {
        if (!eventIsForCurrentLoad) return;
        markPlayerSettled();
        
        playbackEvidenceForLoad = true;
        if (zokoNoPlayTimer) { clearTimeout(zokoNoPlayTimer); zokoNoPlayTimer = null; }
        if (zokoNoPlaybackTimer) { clearTimeout(zokoNoPlaybackTimer); zokoNoPlaybackTimer = null; }
        isPaused = false;
        if (playPauseBtn) playPauseBtn.textContent = "❚❚";
        
        if (spinner) spinner.hidden = true;
        if (coverOverlay) coverOverlay.style.display = "none";
        
        if (Date.now() - lastZokoErrorAt > ZOKO_RECOVERY_GUARD_MS) {
          if (fallbackOfferVisible) hideFallbackNote();
          if (overlay && !overlay.hidden && lastZokoErrorAt > 0) overlay.hidden = true;
        }
        
        armResumeNoteAutoHide();
      }

      // Event: pause
      if (data.type === "pause") {
        if (!eventIsForCurrentLoad) return;
        isPaused = true;
        if (playPauseBtn) playPauseBtn.textContent = "▶";
        flushProgress(false);
      }

      // Event: state
      if (data.type === "state") {
        if (!eventIsForCurrentLoad) return;
        const pos = typeof data.position === "number" ? data.position
                  : typeof data.currentTime === "number" ? data.currentTime
                  : typeof data.time === "number" ? data.time
                  : null;
        if (pos != null) currentPosition = pos;
        if (typeof data.duration === "number" && data.duration > 0) {
          duration = data.duration;
          durationIsReal = true;
        }
        if (typeof data.paused === "boolean") {
          isPaused = data.paused;
          if (playPauseBtn) playPauseBtn.textContent = isPaused ? "▶" : "❚❚";
        }
        
      }

      if (data.type === "watching-log" || data.type === "time") {
        if (playerEp == null) return;
        const cur = typeof data.currentTime === "number" ? data.currentTime
                  : (typeof data.position === "number" ? data.position
                  : (typeof data.time === "number" ? data.time
                  : (typeof data.seconds === "number" ? data.seconds : 0)));
        const hasRealDuration = typeof data.duration === "number" && data.duration > 0;
        const dur = hasRealDuration ? data.duration : duration;
        const now = Date.now();

        if (playerEp === currentEp && pendingSeekTarget >= 5) {
          if (cur >= pendingSeekTarget - 5) {
            pendingSeekTarget = 0;
          } else if (pendingSeekAttempts < 4 && now - pendingSeekSetAt < 10000) {
            pendingSeekAttempts++;
            sendPlayerCommand({ type: "seek", time: pendingSeekTarget });
            return;
          } else {
            pendingSeekTarget = 0;
          }
        }

        if (currentUser && !isLive && cur > 0 && cur >= switchProgressFloor && now - lastProgressSync > 5000) {
          lastProgressSync = now;
          api("/api/progress", {
            method: "POST",
            body: {
              slug: currentSlug,
              episode: playerEp,
              positionSec: Math.floor(cur),
              durationSec: Math.floor(dur),
            },
          });
        }
        if (cur > 0 && cur >= switchProgressFloor && now - lastLocalSave > 5000) {
          lastLocalSave = now;
          writeLocalProgress(progressKey, playerEp, cur, dur, titleData);
        }

        if (playerEp !== currentEp) return;
        if (cur >= switchProgressFloor) switchProgressFloor = 0;
        markPlayerSettled();
        currentPosition = cur;
        
        if (hasRealDuration) {
          duration = data.duration;
          durationIsReal = true;
        }

        if (cur > 0) {
          
          playbackEvidenceForLoad = true;
          if (zokoNoPlayTimer) { clearTimeout(zokoNoPlayTimer); zokoNoPlayTimer = null; }
          if (zokoNoPlaybackTimer) { clearTimeout(zokoNoPlaybackTimer); zokoNoPlaybackTimer = null; }
          if (spinner) spinner.hidden = true;
          if (coverOverlay) coverOverlay.style.display = "none";
          
          if (Date.now() - lastZokoErrorAt > ZOKO_RECOVERY_GUARD_MS) {
            if (fallbackOfferVisible) hideFallbackNote();
            if (overlay && !overlay.hidden && lastZokoErrorAt > 0) overlay.hidden = true;
          }
        }

        if (timeText) {
          timeText.textContent = `${formatTime(cur)} / ${durationIsReal && duration > 0 ? formatTime(duration) : "--:--"}`;
        }

        if (
          /* A "Resumed from" note needs a resume INTENT, not just a
             position: Auto-skip makes the embedded player jump past the
             intro within seconds of a FRESH start, and inferring a resume
             from that jump is what made every auto-skip start claim
             "Resumed from 1:30". */
          resumeIntentThisLoad &&
          !resumeNoteShownForLoad &&
          resumeTimeForLoad === 0 &&
          !skippedThisLoad &&
          !seekCommandThisLoad &&
          cur > 30 &&
          now - loadStartedAt < 15000
        ) {
          showResumeNote(cur);
        }
        if (
          resumeNote &&
          !resumeNote.hidden &&
          resumeNoteShownForLoad &&
          !skippedThisLoad &&
          !seekCommandThisLoad &&
          now - loadStartedAt < 15000 &&
          Math.abs(cur - resumeTimeForLoad) >= 2
        ) {
          resumeTimeForLoad = Math.floor(cur);
          showResumeNote(cur);
        }
        if (cur > 0) armResumeNoteAutoHide();
      }

      if (data.type === "skipped") {
        if (!eventIsForCurrentLoad) return;
        skippedThisLoad = true;
        const segment = data.name === "outro" ? "outro" : "intro";
        showToast(`Skipped ${segment}`);
      }

      // Event: error
      if (data.type === "error") {
        markPlayerSettled();
        
        if (zokoNoPlayTimer) { clearTimeout(zokoNoPlayTimer); zokoNoPlayTimer = null; }
        if (zokoNoPlaybackTimer) { clearTimeout(zokoNoPlaybackTimer); zokoNoPlaybackTimer = null; }
        
        lastZokoErrorAt = Date.now();
        if (data.reason !== "sandboxed" && fallbackToBackup("Main player couldn't load this episode — switched to TVplus player.")) {
          return;
        }
        if (spinner) spinner.hidden = true;
        if (overlay) {
          overlay.hidden = false;
          if (overlayTitle) overlayTitle.textContent = "Stream error";
          if (overlayText) {
            if (data.reason === "sandboxed") {
              overlayText.textContent = "Player blocked: remove sandbox attribute from iframe.";
            } else {
              overlayText.textContent = data.message || data.reason || "The player could not load this stream.";
            }
          }
        }
        
        showFallbackOffer();
      }

      // Event: ended (auto-next is parent-driven)
      if (data.type === "ended") {
        if (!eventIsForCurrentLoad) return;
        markPlayerSettled();
        
        const decision = autoNextAction({
          server: "zoko",
          currentEp,
          totalEps: totalEpisodes(),
          autonext: playerSettings.autonext,
          continuation: titleContinuation(),
        });
        if (decision.action === "next") {
          showToast(`Episode finished! Auto-playing Episode ${decision.nextEp}...`);
          setTimeout(() => loadEpisode(decision.nextEp), 1500);
        } else if (decision.action === "continue") {
          showToast(`Part finished! Continuing to ${decision.name || "the next part"}...`);
          setTimeout(() => { window.location.href = `watch?live=${encodeURIComponent(decision.live)}&ep=1`; }, 1500);
        } else if (decision.action === "completed") {
          showToast("You finished this anime!");
        }
      }

      if (data.type === "fullscreen") {
        if (data.request === "enter" && !document.fullscreenElement) {
          toggleFullscreen();
        } else if (data.request === "exit" && document.fullscreenElement) {
          toggleFullscreen();
        }
      }
    });

    const containFocus = () => {
      if (activeServer !== "zoko" || !playerWrap) return;
      if (document.fullscreenElement || document.webkitFullscreenElement) return;
      if (document.activeElement === iframe) {
        playerWrap.focus({ preventScroll: true });
      }
    };

    function bindIframeListeners() {
      if (!iframe) return;
      iframe.addEventListener("load", () => {
        const loadedSrc = iframe.getAttribute("src") || "";
        if (!loadedSrc || loadedSrc === "about:blank") return;
        if (activeServer === "backup") {
          markPlayerSettled();
          playerEp = currentEp;
          playerReady = true;
          if (backupFailTimer) { backupFailTimer = null; }
          // Hide the spinner on iframe load; TVplus also posts a ready
          // message, but this covers any delay.
          if (spinner) spinner.hidden = true;
          if (coverOverlay) coverOverlay.style.display = "none";
          return;
        }
        if (activeServer === ANIMEGG_SERVER_ID) {
          markPlayerSettled();
          playerEp = currentEp;
          if (animeggFailTimer) { clearTimeout(animeggFailTimer); animeggFailTimer = null; }
          // Same as backup: animegg never signals playback, so hide the
          // spinner on load or it covers the video forever.
          if (spinner) spinner.hidden = true;
          if (coverOverlay) coverOverlay.style.display = "none";
          return;
        }

        if (activeServer !== "megaplay") return;
        megaPlayFrameLoaded = true;
        playerEp = currentEp;
      });
      iframe.addEventListener("focus", containFocus);
    }
    bindIframeListeners();
    if (playerWrap) playerWrap.setAttribute("tabindex", "-1");
    
    setInterval(containFocus, 100);

    window.addEventListener("keydown", (e) => {
      const tag = document.activeElement ? document.activeElement.tagName : "";
      if (tag === "INPUT" || tag === "TEXTAREA") return;

      if (e.code === "KeyF") {
        e.preventDefault();
        toggleFullscreen();
        return;
      }
      
      if (activeServer !== "zoko") return;
      if (e.code === "Space") {
        e.preventDefault();
        sendPlayerCommand({ type: isPaused ? "play" : "pause" });
      } else if (e.code === "ArrowLeft") {
        e.preventDefault();
        const target = Math.max(0, currentPosition - 10);
        sendPlayerCommand({ type: "seek", time: target });
      } else if (e.code === "ArrowRight") {
        e.preventDefault();
        const target = Math.min(duration, currentPosition + 10);
        sendPlayerCommand({ type: "seek", time: target });
      }
      
    });

    // Save playback progress on tab hide / page exit
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushProgress(true);
    });
    window.addEventListener("pagehide", () => flushProgress(true));
    window.addEventListener("beforeunload", () => flushProgress(true));

    // Fullscreenchange event: report state back to TVplus embed if active
    document.addEventListener("fullscreenchange", () => {
      if (activeServer === "backup" && iframe && iframe.contentWindow) {
        try {
          iframe.contentWindow.postMessage(
            { source: "aniflick", type: "fullscreen", active: !!document.fullscreenElement },
            BACKUP_ORIGIN
          );
        } catch {}
      }
    });

    function fallbackUnavailableHindiOnStart() {
      if (!isHindiServer(activeServer)) return;
      const unavailable = !pickHindiServerForTitle();
      if (!unavailable) activeServer = VIDSTREAM3_SERVER_ID;
      if (!unavailable) return;
      preferredTrack = "sub";
      const nextServer = pickWorkingFallbackServer(activeServer) || "zoko";
      activeServer = nextServer;
      writeTitleServer(progressKey, nextServer);
      applyIframeSandbox(nextServer);
      applyServerUI();
      const msg = "Hindi couldn’t start for this episode. Switched to Sub.";
      showToast(msg, "!", 4500);
      return msg;
    }

    async function startWatch() {
      
      if (isLive) {
        const loaded = await loadTitleData();
        if (!loaded) return;

        const preferenceMessage = applyHindiPreferenceOnStart();
        const hindiFallback = fallbackUnavailableHindiOnStart();
        
        if (activeServer === "zoko" && !(titleData && titleData.malId)) {
          const tvp = getBackupEmbedUrl(currentEp, 0, true);
          if (tvp) {
            activeServer = "backup";
            applyIframeSandbox("backup");
            applyServerUI();
            showBackupNote("This title has no MAL id, so it streams on the TVplus player (Zoko has no AniList route).");
          }
        }
        await loadEpisode(currentEp, null);
        const notice = preferenceMessage || hindiFallback;
        if (notice) {
          if (!fallbackNote || fallbackNote.hidden) showFallbackNotice(notice);
          if (!isHindiServer(activeServer)) showToast(notice, "!", 4500);
        }
        return;
      }
      
      const episodeDataPromise = fetchEpisodeData(currentEp);
      const loaded = await loadTitleData();
      if (!loaded) {
        episodeDataPromise.catch(() => {});
        return;
      }
      const preferenceMessage = applyHindiPreferenceOnStart();
      const hindiFallback = fallbackUnavailableHindiOnStart();
      await loadEpisode(currentEp, episodeDataPromise);
      const notice = preferenceMessage || hindiFallback;
      if (notice) {
        if (!fallbackNote || fallbackNote.hidden) showFallbackNotice(notice);
        if (!isHindiServer(activeServer)) showToast(notice, "!", 4500);
      }
    }

    (async () => {
      try {
        showPlaceholder("Loading episode…");
        
        applyServerUI();
        if (activeServer === "backup") {
          showBackupNote("TVplus player active — audio depends on the source file. Press Play inside the player.");
        }
        await startWatch();
      } catch (err) {
        console.error("Watch page init failed:", err);
        showPlaceholder("Could not load episode data");
        if (epGrid && !epGrid.querySelector(".ep-btn")) {
          epGrid.innerHTML = `<p class="ep-grid-status">Could not load episodes.</p>`;
        }
        showDataError("Something went wrong while loading this episode.", () => startWatch());
      }
    })();

    /* Initialize comments for current episode */
    
    if (!isLive && currentSlug) initComments(currentSlug, currentEp);
    else {
      const discussion = document.getElementById("watch-discussion");
      if (discussion) discussion.hidden = true;
    }
  }

  async function initComments(slug, ep) {
    const list = document.getElementById("comments-list-container");
    const form = document.getElementById("zoro-comment-form");
    const input = document.getElementById("zoro-comment-input");
    const countEl = document.getElementById("comments-count-text");
    activeEpisode = ep;

    loadCommentTurnstile();

    /* Guests CAN post (as a guest name) — say that plainly instead of letting
       them discover it, and point at sign-in for an account-backed comment. */
    if (form && !document.getElementById("comment-guest-note")) {
      const note = document.createElement("p");
      note.id = "comment-guest-note";
      note.className = "comment-guest-note";
      if (currentUser) {
        note.textContent = "";
      } else {
        note.innerHTML = 'Posting as a guest with the name above — <a href="/login">sign in</a> to post from your account.';
        const anchor = (input && input.parentElement) || form;
        anchor.insertBefore(note, anchor.querySelector(".watch-comment-actions") || null);
      }
    }

    let loadedEpisode = null;
    let pendingEpisode = null;
    let commentRequest = 0;

    async function loadComments(force = false) {
      if (!list) return;
      const epAtRequest = activeEpisode;
      if (!force && (loadedEpisode === epAtRequest || pendingEpisode === epAtRequest)) return;

      const request = ++commentRequest;
      pendingEpisode = epAtRequest;
      const res = await api(`/api/comments/${encodeURIComponent(slug)}/${epAtRequest}`);
      if (request !== commentRequest) return;
      pendingEpisode = null;
      if (activeEpisode !== epAtRequest) return;
      if (res.ok && res.data && res.data.comments) {
        const comments = res.data.comments;
        loadedEpisode = epAtRequest;
        if (countEl) countEl.textContent = `${comments.length} Comments`;
        if (comments.length === 0) {
          list.innerHTML = `<p class="comments-empty-msg">No comments on this episode yet. Be the first to start the discussion!</p>`;
          return;
        }
        list.textContent = "";
        for (const c of comments) {
          const node = buildCommentNode(c);
          const report = document.createElement("button");
          report.type = "button";
          report.className = "genre-chip-zoro";
          report.textContent = "Report";
          report.onclick = async () => {
            const result = await api(`/api/comment-reports/${c.id}`, { method: "POST" });
            showToast(result.ok ? "Comment reported for review." : "Could not report this comment.");
            if (result.ok) report.disabled = true;
          };
          node.appendChild(report);
          let token;
          try { token = localStorage.getItem(`av_guest_comment_${c.id}`); } catch {}
          if (c.is_guest && token) {
            const remove = document.createElement("button");
            remove.type = "button";
            remove.className = "genre-chip-zoro";
            remove.textContent = "Delete my comment";
            remove.onclick = async () => {
              const result = await api(`/api/comments/${c.id}`, { method: "DELETE", body: { deleteToken: token } });
              if (result.ok) {
                try { localStorage.removeItem(`av_guest_comment_${c.id}`); } catch {}
                loadComments(true);
              } else showToast("Could not delete this comment.");
            };
            node.appendChild(remove);
          }
          list.appendChild(node);
        }
      } else {
        if (countEl) countEl.textContent = "Comments unavailable";
        list.innerHTML = `
          <p class="comments-empty-msg">
            Comments could not be loaded.
            <button class="btn-zoro-primary btn-comments-retry" type="button" id="comments-retry-btn">Retry</button>
          </p>`;
        const retryBtn = list.querySelector("#comments-retry-btn");
        if (retryBtn) retryBtn.addEventListener("click", () => loadComments(true));
      }
    }

    if (form && form.dataset.zoroCommentsBound !== "true") {
      form.dataset.zoroCommentsBound = "true";
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const text = input ? input.value.trim() : "";
        if (!text) return;

        const payload = { content: text };
        const nameInput = document.getElementById("zoro-comment-name");
        if (!currentUser) {
          const guestName = nameInput ? nameInput.value.trim() : "";
          if (!guestName) {
            showToast("Please enter a name to comment.", "!", 3000);
            if (nameInput) nameInput.focus();
            return;
          }
          payload.name = guestName;
          if (commentTurnstileEnabled) {
            const tokenInput = form.querySelector('input[name="cf-turnstile-response"]');
            const token = tokenInput ? tokenInput.value : "";
            if (!token) {
              showToast("Please complete the bot check and try again.", "!", 4000);
              return;
            }
            payload["cf-turnstile-response"] = token;
          }
        }

        const res = await api(`/api/comments/${encodeURIComponent(slug)}/${activeEpisode}`, {
          method: "POST",
          body: payload,
        });

        /* Tokens are single-use: reset so the next comment can solve fresh. */
        if (!currentUser) resetCommentTurnstile();

        if (res.ok) {
          if (res.data?.deleteToken) {
            try { localStorage.setItem(`av_guest_comment_${res.data.comment.id}`, res.data.deleteToken); } catch {}
          }
          input.value = "";
          if (nameInput) nameInput.value = "";
          loadComments(true);
          showToast("Comment published!");
        } else {
          const msg = res.data && res.data.error && res.data.error.message;
          showToast(msg || "Could not post your comment.", "!", 4000);
        }
      });
    }

    const submitBtn = form ? form.querySelector('button[type="submit"]') : null;
    function applyCommentAuthState() {
      if (!form || !input) return;
      const signedIn = !!currentUser;
      const nameInput = document.getElementById("zoro-comment-name");
      if (nameInput) nameInput.hidden = signedIn;
      form.classList.toggle("is-guest", !signedIn);
      input.disabled = false;
      input.placeholder = "Join the discussion... Share your thoughts about this episode!";
      if (submitBtn) submitBtn.textContent = "Post Comment";
      const formAvatar = form.querySelector(".user-comment-avatar");
      if (formAvatar) {
        const tone = normalizeAvatarTone(currentUser && currentUser.avatarTone);
        formAvatar.className = `user-comment-avatar ${avatarToneClass(tone)}`;
        if (typeof formAvatar.setAttribute === "function") {
          formAvatar.setAttribute("aria-hidden", "true");
        }
        formAvatar.innerHTML = animeAvatarSvg(tone);
      }
      renderCommentTurnstile();
    }
    applyCommentAuthState();
    if (form && form.dataset.zoroCommentAuthBound !== "true") {
      form.dataset.zoroCommentAuthBound = "true";
      window.addEventListener("zoro:auth", applyCommentAuthState);
    }

    reloadComments = loadComments;
    loadComments();
  }

  async function syncDetailMultiAudioBadge(t, badgesEl) {
    if (!badgesEl || !hasHindiPlayers(t)) return;
    if (isHindiConfirmedAvailable(t) || !hasHindiPlayers(t) || hindiFailed(t, 1)) return;
    const response = await api(getVidstream3ApiPath(t, 1), { timeoutMs: 5800 });
    if (!response.ok || response.data?.available !== true || !badgesEl.isConnected) return;
    if (badgesEl.querySelector(".badge-multi-audio")) return;
    badgesEl.insertAdjacentHTML("beforeend", '<span class="badge badge-multi-audio">Hindi</span>');
  }

  function renderDetailAltTitles(altEl, t, lang) {
    if (!altEl || !t) return;
    const primary = displayTitleName(t, lang);
    const parts = [];
    if (lang === "jp") {
      const en = titleEnOf(t);
      if (en && en !== primary) parts.push(en);
    } else {
      if (t.romajiTitle && t.romajiTitle !== primary) parts.push(t.romajiTitle);
    }
    if (t.nativeTitle && t.nativeTitle !== primary && !parts.includes(t.nativeTitle)) {
      parts.push(t.nativeTitle);
    }
    altEl.textContent = parts.join("  •  ");
    altEl.hidden = parts.length === 0;
  }

  /* Breadcrumb for the detail page: Home / Catalog / <format> / <title>.
     Kept in one place so the EN/JP toggle updates the last crumb too. */
  function updateDetailBreadcrumb(t, lang) {
    const typeEl = document.getElementById("detail-breadcrumb-type");
    const currentEl = document.getElementById("detail-breadcrumb-current");
    if (!typeEl && !currentEl) return;
    const fmt = String((t && (t.format || t.kind)) || "").toUpperCase();
    const typeMap = {
      MOVIE: { label: "Movies", href: "browse?view=movie" },
      FILM: { label: "Movies", href: "browse?view=movie" },
      OVA: { label: "OVAs", href: "browse?format=OVA" },
      ONA: { label: "ONAs", href: "browse?view=ona" },
      SPECIAL: { label: "Specials", href: "browse?view=special" },
    };
    const type = typeMap[fmt] || { label: "Series", href: "browse?view=tv" };
    if (typeEl) {
      typeEl.textContent = type.label;
      typeEl.setAttribute("href", type.href);
    }
    if (currentEl && t) {
      currentEl.textContent = displayTitleName(t, lang || getTitleLang());
    }
  }

  function bindDetailTitleAndShare(t, canonicalPath) {
    const titleEl = document.getElementById("detail-title");
    const altEl = document.getElementById("detail-alt-titles");
    const shareEl = document.getElementById("detail-share-bar");
    const shareUrl = `${CANONICAL_ORIGIN}${canonicalPath}`;

    const sync = (lang) => {
      const activeName = displayTitleName(t, lang);
      if (titleEl) {
        titleEl.textContent = activeName;
        setTitleDataAttributes(titleEl, t);
      }
      renderDetailAltTitles(altEl, t, lang);
      updateDetailBreadcrumb(t, lang);
      if (shareEl) {
        renderShareBar(shareEl, {
          heading: "Share Anime",
          subtext: "Share this title with your friends",
          url: shareUrl,
          text: activeName,
          title: activeName,
        });
      }
      document.title = `${activeName} | AniFlick`;
    };

    sync(getTitleLang());
    titleLangListeners.add(sync);
  }

  async function refreshDetailUserRating(voteSlug) {
    const el = document.getElementById("detail-user-rating-value");
    if (!el || !voteSlug) return;
    try {
      const res = await api(`/api/votes/${encodeURIComponent(voteSlug)}`);
      if (!res.ok || !res.data || !res.data.ok) return;
      const total = Number(res.data.total) || 0;
      const score = typeof res.data.score === "number" ? res.data.score : null;
      el.textContent = total > 0 && score != null
        ? `${score.toFixed(1)} / 10 (${total} ${total === 1 ? "vote" : "votes"})`
        : "No ratings yet";
    } catch {
      /* keep the default "No ratings yet" */
    }
  }

  function validTrailer(trailer) {
    if (!trailer || typeof trailer !== "object") return null;
    const site = String(trailer.site || "").trim().toLowerCase();
    const id = String(trailer.id || "").trim();
    if (!id || !/^[a-zA-Z0-9_-]{4,64}$/.test(id)) return null;
    if (site !== "youtube" && site !== "dailymotion") return null;
    return { id, site, thumbnail: trailer.thumbnail || null };
  }

  function wireTrailerButton(btn, trailer) {
    if (!btn) return;
    const tr = validTrailer(trailer);
    btn.hidden = !tr;
    btn.style.display = tr ? "" : "none";
    btn.onclick = tr ? () => {
      const url = tr.site === "youtube"
        ? "https://www.youtube.com/watch?v=" + encodeURIComponent(tr.id)
        : "https://www.dailymotion.com/video/" + encodeURIComponent(tr.id);
      window.open(url, "_blank", "noopener,noreferrer");
    } : null;
  }

  const GUEST_WATCHLIST_KEY = "av_guest_watchlist";

  function readGuestWatchlist() {
    try {
      const raw = localStorage.getItem(accountStorageKey(GUEST_WATCHLIST_KEY));
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeGuestWatchlist(map) {
    try {
      localStorage.setItem(accountStorageKey(GUEST_WATCHLIST_KEY), JSON.stringify(map || {}));
    } catch {}
  }

  function initGuestMyList() {
    const grid = document.getElementById("guest-list-grid");
    if (!grid) return;
    const empty = document.getElementById("guest-list-empty");
    const render = () => {
      const entries = Object.entries(readGuestWatchlist())
        .filter(([, entry]) => entry && (entry.slug || Number(entry.anilistId) > 0))
        .sort(([, a], [, b]) => Number(b.updatedAt) - Number(a.updatedAt));
      grid.replaceChildren();
      empty.hidden = entries.length > 0;
      for (const [key, entry] of entries) {
        const card = document.createElement("div");
        card.className = "zoro-card";
        const href = entry.slug ? detailHref(entry.slug) : "/detail?live=" + encodeURIComponent(entry.anilistId);
        card.innerHTML = `<a class="zoro-card-poster" href="${href}"><img src="${escapeHtml(coverOf(entry))}" alt="" loading="lazy"></a>
          <div class="zoro-card-info"><a class="zoro-card-title" href="${href}">${escapeHtml(entry.name)}</a>
          <p>${escapeHtml(watchlistStatusLabel(entry.status))}</p>
          <button type="button" class="btn-zoro-primary">Remove</button></div>`;
        const remove = card.querySelector("button");
        remove.setAttribute("aria-label", "Remove " + entry.name);
        remove.onclick = () => {
          const map = readGuestWatchlist();
          delete map[key];
          writeGuestWatchlist(map);
          render();
        };
        grid.append(card);
      }
    };
    window.addEventListener("storage", (event) => {
      if (event.key === accountStorageKey(GUEST_WATCHLIST_KEY) || event.key === null) render();
    });
    render();
  }

  function removeGuestProgress(items) {
    try {
      const key = accountStorageKey("av_zoko_progress");
      if (!items) {
        localStorage.removeItem(key);
        return;
      }
      const entries = JSON.parse(localStorage.getItem(key) || "{}");
      const matching = new Set(items.flatMap((item) => item.progressKeys));
      for (const entryKey of Object.keys(entries)) {
        if (matching.has(entryKey.slice(0, entryKey.lastIndexOf(":")))) delete entries[entryKey];
      }
      localStorage.setItem(key, JSON.stringify(entries));
    } catch {}
  }

  function syncDetailWatchActiveNav(t) {
    const isMovie = !!(t && (String(t.format || "").toUpperCase() === "MOVIE" || String(t.kind || "").toLowerCase() === "film"));
    const targetHref = isMovie ? "browse?view=movie" : "browse";
    document.querySelectorAll(".header-nav .nav-link").forEach((a) => {
      const href = a.getAttribute("href") || "";
      a.classList.toggle("active", href === targetHref);
    });
  }

  function resolveEpisodeTitle(t, epNum, fallbackTitle) {
    const n = Number(epNum);
    if (!t || !Number.isFinite(n)) return fallbackTitle || `Episode ${epNum}`;
    const maps = [t.episodeTitles, t.episodesMap];
    for (const m of maps) {
      if (m && typeof m === "object") {
        const val = m[n] || m[String(n)];
        if (typeof val === "string" && val.trim()) return val.trim();
      }
    }
    const lists = [t.episodesList, t.streamingEpisodes];
    for (const arr of lists) {
      if (Array.isArray(arr)) {
        const hit = arr.find((item) => item && Number(item.ep_num ?? item.epNum ?? item.episode) === n);
        if (hit && typeof hit.title === "string" && hit.title.trim()) return hit.title.trim();
        const byIdx = arr[n - 1];
        if (byIdx && typeof byIdx.title === "string" && byIdx.title.trim() && !arr.some((x) => x && (x.ep_num != null || x.epNum != null || x.episode != null))) {
          return byIdx.title.trim();
        }
      }
    }
    return fallbackTitle || `Episode ${n}`;
  }

  function wireDetailWatchlist({ key, title, isCatalog, userState }) {
    const listWrap = document.getElementById("detail-watchlist-wrap");
    const listBtn = document.getElementById("detail-add-list");
    const popup = document.getElementById("detail-watchlist-popup");
    const publicCb = document.getElementById("detail-wl-public");
    const removeBtn = document.getElementById("detail-wl-remove");
    const statusBtns = popup ? Array.from(popup.querySelectorAll(".detail-wl-status-btn[data-status]")) : [];

    if (listWrap) listWrap.hidden = false;
    if (listBtn) listBtn.hidden = false;

    const useServer = () => !!(currentUser && isCatalog);
    const guestEntry = readGuestWatchlist()[key] || null;

    let wlInList = useServer() ? Boolean(userState && userState.inWatchlist) : Boolean(guestEntry);
    let wlStatus = useServer()
      ? (userState && userState.watchlistStatus ? userState.watchlistStatus : null)
      : (guestEntry && guestEntry.status ? guestEntry.status : null);
    let wlPublic = useServer()
      ? (userState && userState.watchlistPublic !== undefined ? Boolean(userState.watchlistPublic) : false)
      : (guestEntry && guestEntry.isPublic !== undefined ? Boolean(guestEntry.isPublic) : accountListPublic);
    let wlBusy = false;

    function setPopupOpen(open) {
      if (!popup || !listBtn) return;
      popup.hidden = !open;
      listBtn.setAttribute("aria-expanded", open ? "true" : "false");
    }

    function renderWatchlistControl() {
      if (listBtn) {
        listBtn.dataset.active = wlInList ? "true" : "false";
        listBtn.classList.toggle("is-in-list", wlInList);
        if (wlInList) {
          const label = watchlistStatusLabel(wlStatus || "watching");
          listBtn.innerHTML = `${WATCHLIST_CHECK_ICON}<span>${escapeHtml(label)}</span>`;
        } else {
          listBtn.textContent = "+ Add to My List";
        }
      }
      if (publicCb) publicCb.checked = wlPublic;
      statusBtns.forEach((btn) => {
        const active = wlInList && btn.dataset.status === (wlStatus || "watching");
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-pressed", active ? "true" : "false");
      });
      if (removeBtn) removeBtn.hidden = !wlInList;
    }

    renderWatchlistControl();

    if (listBtn) {
      listBtn.onclick = (e) => {
        e.stopPropagation();
        if (popup) setPopupOpen(popup.hidden);
      };
    }

    statusBtns.forEach((btn) => {
      btn.onclick = async () => {
        const nextStatus = btn.dataset.status;
        if (!nextStatus || wlBusy) return;
        const nextPublic = publicCb ? !!publicCb.checked : true;
        if (!useServer()) {
          const map = readGuestWatchlist();
          map[key] = {
            key,
            slug: title && (title.slug || title.catalogSlug) || null,
            anilistId: title && title.anilistId || null,
            name: displayTitleName(title),
            cover: coverOf(title),
            kind: (title && (title.kind || liveFormatLabel(title))) || "Series",
            episodes: title && title.episodes || null,
            status: nextStatus,
            isPublic: nextPublic,
            updatedAt: Date.now(),
          };
          writeGuestWatchlist(map);
          wlInList = true;
          wlStatus = nextStatus;
          wlPublic = nextPublic;
          renderWatchlistControl();
          setPopupOpen(false);
          showToast(`Saved as ${watchlistStatusLabel(wlStatus)} (saved locally).`);
          return;
        }
        wlBusy = true;
        try {
          const r = await api(`/api/watchlist/${encodeURIComponent(key)}`, {
            method: "POST",
            body: { status: nextStatus, isPublic: nextPublic },
          });
          if (r.ok && r.data) {
            wlInList = true;
            wlStatus = (r.data.entry && r.data.entry.status) || nextStatus;
            wlPublic = r.data.entry && r.data.entry.isPublic !== undefined
              ? Boolean(r.data.entry.isPublic)
              : nextPublic;
            renderWatchlistControl();
            setPopupOpen(false);
            showToast(`Saved as ${watchlistStatusLabel(wlStatus)}.`);
          } else {
            showToast("Could not update your list. Please try again.", "!");
          }
        } finally {
          wlBusy = false;
        }
      };
    });

    if (publicCb) {
      publicCb.onchange = async () => {
        const nextPublic = !!publicCb.checked;
        if (!wlInList) {
          wlPublic = nextPublic;
          return;
        }
        if (!useServer()) {
          const map = readGuestWatchlist();
          if (map[key]) {
            map[key].isPublic = nextPublic;
            writeGuestWatchlist(map);
          }
          wlPublic = nextPublic;
          renderWatchlistControl();
          showToast(wlPublic ? "Watchlist entry set to Public." : "Watchlist entry set to Private.");
          return;
        }
        if (wlBusy) return;
        wlBusy = true;
        try {
          const r = await api(`/api/watchlist/${encodeURIComponent(key)}`, {
            method: "POST",
            body: { status: wlStatus || "watching", isPublic: nextPublic },
          });
          if (r.ok && r.data) {
            wlPublic = r.data.entry && r.data.entry.isPublic !== undefined
              ? Boolean(r.data.entry.isPublic)
              : nextPublic;
            renderWatchlistControl();
            showToast(wlPublic ? "Watchlist entry set to Public." : "Watchlist entry set to Private.");
          } else {
            publicCb.checked = wlPublic;
            showToast("Could not update visibility. Please try again.", "!");
          }
        } finally {
          wlBusy = false;
        }
      };
    }

    if (removeBtn) {
      removeBtn.onclick = async () => {
        if (wlBusy) return;
        if (!useServer()) {
          const map = readGuestWatchlist();
          delete map[key];
          writeGuestWatchlist(map);
          wlInList = false;
          wlStatus = null;
          wlPublic = true;
          renderWatchlistControl();
          setPopupOpen(false);
          showToast("Removed from Watchlist.");
          return;
        }
        wlBusy = true;
        try {
          const r = await api(`/api/watchlist/${encodeURIComponent(key)}`, { method: "DELETE" });
          if (r.ok) {
            wlInList = false;
            wlStatus = null;
            wlPublic = true;
            renderWatchlistControl();
            setPopupOpen(false);
            showToast("Removed from Watchlist.");
          } else {
            showToast("Could not update your list. Please try again.", "!");
          }
        } finally {
          wlBusy = false;
        }
      };
    }

    document.addEventListener("click", (e) => {
      if (popup && !popup.hidden && listWrap && !listWrap.contains(e.target)) {
        setPopupOpen(false);
      }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && popup && !popup.hidden) {
        setPopupOpen(false);
      }
    });

    if (isCatalog) {
      window.addEventListener("zoro:auth", async () => {
        if (!currentUser) {
          const g = readGuestWatchlist()[key] || null;
          wlInList = Boolean(g);
          wlStatus = g && g.status ? g.status : null;
          wlPublic = g && g.isPublic !== undefined ? Boolean(g.isPublic) : false;
          renderWatchlistControl();
          setPopupOpen(false);
          return;
        }
        const r = await api(`/api/titles/${encodeURIComponent(key)}`);
        const st = r.ok && r.data ? r.data.userState : null;
        wlInList = Boolean(st && st.inWatchlist);
        wlStatus = st && st.watchlistStatus ? st.watchlistStatus : null;
        wlPublic = st && st.watchlistPublic !== undefined ? Boolean(st.watchlistPublic) : false;
        renderWatchlistControl();
      });
    }
  }

  async function initLiveDetail(liveId) {
    const loadingEl = document.getElementById("detail-loading");
    const errorEl = document.getElementById("detail-error");
    const contentEl = document.getElementById("detail-content");

    function showError(msg) {
      if (loadingEl) loadingEl.hidden = true;
      if (contentEl) contentEl.hidden = true;
      if (errorEl) {
        errorEl.hidden = false;
        const t = errorEl.querySelector(".detail-error-text");
        if (t) t.textContent = msg;
      }
      markContentReady();
    }

    const res = await api(`/api/live/${encodeURIComponent(liveId)}`);
    if (!res.ok || !res.data || !res.data.title) {
      showError(
        res.status === 404
          ? "This title is not available."
          : res.status === 502
          ? "Service is busy — try again in a moment."
          : "This title could not be loaded from the server."
      );
      return;
    }

    const t = res.data.title;
    syncDetailWatchActiveNav(t);
    const next = t.nextAiringEpisode || null;
    const isFilm = t.format === "MOVIE";
    
    const airedCount = subCount(t) || 0;
    const episodesUnknown = t.episodes == null && !next && !isUpcoming(t);

    const canonicalPath = t.catalogSlug
      ? `/anime/${encodeURIComponent(t.catalogSlug)}`
      : `/detail?live=${encodeURIComponent(liveId)}`;
    const backdrop = document.getElementById("detail-backdrop");
    if (backdrop && backdrop.tagName !== "IMG") backdrop.style.backgroundImage = `url('${bannerOf(t)}')`;
    const cover = document.getElementById("detail-cover");
    if (cover) {
      cover.src = coverOf(t);
      cover.alt = displayTitleName(t);
      
      cover.referrerPolicy = "no-referrer";
      cover.onerror = function () {
        cover.onerror = null;
        cover.src = LIVE_POSTER_FALLBACK;
      };
    }
    bindDetailTitleAndShare(t, canonicalPath);

    const badges = document.getElementById("detail-badges");
    if (badges) {
      badges.innerHTML = `
        ${audioBadges(t)}
        ${multiAudioDetailBadge(t)}
        ${t.is18plus ? `<span class="badge badge-18plus">18+</span>` : ""}
        <span class="badge badge-type">${escapeHtml(liveFormatLabel(t))}</span>
        <span class="badge badge-hd">HD</span>
        ${scoreLabel(t) ? `<span class="badge badge-score">★ ${scoreLabel(t)}</span>` : ""}
      `;
      syncDetailMultiAudioBadge(t, badges);
    }
    const trackLabel = document.getElementById("detail-track-label");
    
    if (trackLabel) trackLabel.textContent = t.dubCount > 0 ? "SUB / DUB" : "SUB";

    const meta = document.getElementById("detail-meta");
    if (meta) {
      const aired = liveAiredDisplay(t);
      const season = liveSeasonLabel(t.season);
      meta.innerHTML = `
        ${t.nativeTitle ? `<span><strong>Japanese:</strong> ${escapeHtml(t.nativeTitle)}</span>` : ""}
        <span><strong>Year:</strong> ${t.year || (t.status === "NOT_YET_RELEASED" ? "TBA" : "—")}</span>
        <span><strong>Aired:</strong> ${escapeHtml(aired)}</span>
        ${season ? `<span><strong>Season:</strong> ${escapeHtml(season)}</span>` : ""}
        <span><strong>Status:</strong> ${escapeHtml(isUpcoming(t) ? upcomingLabel(t) : liveStatusLabel(t))}</span>
        <span><strong>Episodes:</strong> ${t.episodes != null ? t.episodes : (airedCount || "—")}</span>
        <span><strong>Format:</strong> ${escapeHtml(liveFormatLabel(t))}</span>
        <span><strong>Studios:</strong> ${escapeHtml((t.studios || []).join(", ") || "—")}</span>
        <span><strong>Duration:</strong> ${t.runtimeMin ? t.runtimeMin + "m" : "—"}</span>
        <span><strong>User rating:</strong> <span id="detail-user-rating-value">No ratings yet</span></span>
        ${next ? `<span><strong>Next episode:</strong> Ep ${next.episode} on ${escapeHtml(formatAiringDate(next.airingAt))}</span>` : ""}
      `;
    }
    refreshDetailUserRating(t.catalogSlug || `live-${liveId}`);
    const genresEl = document.getElementById("detail-genres");
    if (genresEl) {
      genresEl.innerHTML = (t.genres || [])
        .map((g) => `<a class="genre-chip-zoro" href="browse?genre=${encodeURIComponent(g)}">${escapeHtml(genreLabel(g))}</a>`)
        .join("");
      
      const tagChips = (t.tags || [])
        .filter((tag) => tag && tag.name)
        .map((tag) => `<a class="genre-chip-zoro" href="browse?tags=${encodeURIComponent(tag.name)}">${escapeHtml(tag.name)}</a>`)
        .join("");
      if (tagChips) genresEl.innerHTML += tagChips;
    }
    const syn = document.getElementById("detail-synopsis");
    if (syn) syn.textContent = t.synopsis || "";
    const watchNow = document.getElementById("detail-watch-now");
    if (watchNow) {
      
      const hasEpisodes = !isUpcoming(t) && (subCount(t) != null || airedCount > 0);
      if (hasEpisodes) {
        const resume = viewerResumeEpisode(`live-${liveId}`, null, airedCount);
        viewerSetWatchCta(watchNow, resume || 1, liveWatchHref(t, resume || 1), resume);
        watchNow.hidden = false;
      } else {
        watchNow.hidden = true;
        watchNow.removeAttribute("href");
      }
    }
    applyDetailSeo({
      name: displayTitleName(t),
      synopsis: t.synopsis,
      genres: t.genres,
      format: t.format,
      episodes: t.episodes != null ? t.episodes : airedCount,
      cover: t.cover,
      canonicalPath,
    });

    wireTrailerButton(document.getElementById("detail-trailer-btn"), t.trailer);

    wireDetailWatchlist({
      key: t.catalogSlug || `live-${liveId}`,
      title: t,
      isCatalog: false,
      userState: null,
    });

    if (titleNeedsReminder(t.status)) {
      wireDetailRemindButton(document.getElementById("detail-remind"), `live-${liveId}`, t.name);
    }

    /* Episode list: only the AIRED episodes. */
    const epList = document.getElementById("detail-episode-list");
    if (epList) {
      if (episodesUnknown) {
        epList.innerHTML = `<p class="ep-empty-msg">Episode list unavailable for this title.</p>`;
      } else if (!airedCount) {
        epList.innerHTML = `<p class="ep-empty-msg">No episodes have aired yet${next ? ` — Ep ${next.episode} airs on ${escapeHtml(formatAiringDate(next.airingAt))}.` : "."}</p>`;
      } else {
        const rows = [];
        for (let n = 1; n <= airedCount; n++) {
          const padded = String(n).padStart(3, "0");
          const epTitle = resolveEpisodeTitle(t, n, `Episode ${n}`);
          rows.push(`
            <a class="detail-episode-row" href="${liveWatchHref(t, n)}">
              <span class="detail-episode-num">${padded}</span>
              <span class="detail-episode-title">${escapeHtml(epTitle)}</span>
              <span class="detail-episode-duration">${t.runtimeMin ? t.runtimeMin + "m" : "—"}</span>
              <span class="detail-episode-play">▶</span>
            </a>`);
        }
        epList.innerHTML = rows.join("");
      }
      epList.classList.toggle("single-episode", airedCount === 1);
    }

    renderDetailCastAndRelations(t);

    fillRecommendations(t.recommendations);

    if (loadingEl) loadingEl.hidden = true;
    if (errorEl) errorEl.hidden = true;
    if (contentEl) contentEl.hidden = false;
    markContentReady();
  }

  function renderDetailCastAndRelations(t) {
    if (!t) return;
    const castSection = document.getElementById("detail-cast-section");
    const castGrid = document.getElementById("detail-cast-grid");
    const cast = liveCharacters(t.characters);
    if (castSection && castGrid) {
      if (cast.length) {
        castGrid.innerHTML = cast.map((c) => `
          <div class="live-cast-card">
            <img src="${escapeHtml(c.image || LIVE_POSTER_FALLBACK)}" alt="${escapeHtml(c.name || "")}" loading="lazy" decoding="async" ${livePosterAttrs()}>
            <div>
              <div class="live-cast-name">${escapeHtml(c.name || c.characterName || "")}</div>
              <div class="live-cast-va">${c.voiceActor && c.voiceActor.name ? `<strong>VA:</strong> ${escapeHtml(c.voiceActor.name)}` : ""}</div>
            </div>
          </div>`).join("");
        castSection.hidden = false;
      } else {
        castSection.hidden = true;
      }
    }

    const relationCard = (r) => {
      const href = liveDetailHref(r);
      return `
        <a class="live-relation-card" href="${href}">
          <img src="${escapeHtml(r.cover || LIVE_POSTER_FALLBACK)}" alt="${escapeHtml(r.name || "")}" loading="lazy" decoding="async" ${livePosterAttrs()}>
          <div class="live-relation-name">${escapeHtml(r.name || "")}</div>
          <div class="live-relation-type">${escapeHtml(liveRelationLabel(r.relationType))}</div>
        </a>`;
    };

    const moreSeasonsSection = document.getElementById("detail-more-seasons-section");
    const moreSeasonsGrid = document.getElementById("detail-more-seasons-grid");
    const moreSeasons = liveMoreSeasons(t.relations);
    if (moreSeasonsSection && moreSeasonsGrid) {
      if (moreSeasons.length) {
        moreSeasonsGrid.innerHTML = moreSeasons.map(relationCard).join("");
        moreSeasonsSection.hidden = false;
      } else {
        moreSeasonsSection.hidden = true;
      }
    }

    const relatedSection = document.getElementById("detail-related-section");
    const relatedGrid = document.getElementById("detail-related-grid");
    const related = liveRelatedAnime(t.relations);
    if (relatedSection && relatedGrid) {
      if (related.length) {
        relatedGrid.innerHTML = related.map(relationCard).join("");
        relatedSection.hidden = false;
      } else {
        relatedSection.hidden = true;
      }
    }
  }

  function truncateSeoDescription(raw, max = 155) {
    const clean = String(raw || "")
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!clean) return "";
    if (clean.length <= max) return clean;
    const sliced = clean.slice(0, max - 3);
    const lastSpace = sliced.lastIndexOf(" ");
    const cut = lastSpace > Math.floor((max - 3) * 0.6) ? sliced.slice(0, lastSpace) : sliced;
    return `${cut.replace(/[.,;:!?\s-]+$/, "")}...`;
  }

  function applyDetailSeo({ name, synopsis, tagline, genres, anilistGenres, kind, format, episodes, cover, canonicalPath }) {
    const displayName = String(name || "Anime").trim() || "Anime";
    document.title = `${displayName} | AniFlick`;

    const desc =
      truncateSeoDescription(synopsis || tagline || "") ||
      `Explore ${displayName} and its episode information on AniFlick.`;
    let metaDesc = document.querySelector('meta[name="description"]');
    if (!metaDesc) {
      metaDesc = document.createElement("meta");
      metaDesc.setAttribute("name", "description");
      document.head.appendChild(metaDesc);
    }
    metaDesc.setAttribute("content", desc);

    let canonEl = document.querySelector('link[rel="canonical"]');
    if (!canonEl) {
      canonEl = document.createElement("link");
      canonEl.setAttribute("rel", "canonical");
      canonEl.setAttribute("href", `${window.location.origin}${canonicalPath || window.location.pathname}`);
      document.head.appendChild(canonEl);
    }

    const isFilm =
      String(kind || "").toLowerCase() === "film" ||
      String(format || "").toUpperCase() === "MOVIE";
    const schemaType = isFilm ? "Movie" : "TVSeries";
    const rawGenres = Array.isArray(anilistGenres) && anilistGenres.length
      ? anilistGenres
      : (Array.isArray(genres) ? genres : []);
    const formattedGenres = rawGenres
      .map((g) => String(g || "").trim())
      .filter(Boolean)
      .map((g) => g.replace(/\b\w/g, (c) => c.toUpperCase()));

    const jsonLd = {
      "@context": "https://schema.org",
      "@type": schemaType,
      name: displayName,
      url: canonEl.getAttribute("href"),
      description: desc,
    };
    if (formattedGenres.length) jsonLd.genre = formattedGenres;
    const epNum = Number(episodes);
    if (schemaType === "TVSeries" && Number.isFinite(epNum) && epNum > 0) {
      jsonLd.numberOfEpisodes = epNum;
    }
    if (cover) {
      const coverStr = String(cover);
      jsonLd.image = /^https?:\/\//i.test(coverStr)
        ? coverStr
        : `${window.location.origin}/${coverStr.replace(/^\/+/, "")}`;
    }

    let ldEl = document.querySelector('script[type="application/ld+json"]');
    if (!ldEl) {
      ldEl = document.createElement("script");
      ldEl.setAttribute("type", "application/ld+json");
      document.head.appendChild(ldEl);
    }
    ldEl.textContent = JSON.stringify(jsonLd);
  }

  async function initDetailPage() {
    const stage = document.getElementById("detail-stage");
    if (!stage) return;
    await authReadyPromise;

    const params = new URLSearchParams(window.location.search);

    const liveParam = params.get("live");
    if (liveParam) {
      const liveId = parseInt(liveParam, 10);
      if (!Number.isFinite(liveId) || liveId <= 0) {
        const errorEl = document.getElementById("detail-error");
        const loadingEl = document.getElementById("detail-loading");
        const contentEl = document.getElementById("detail-content");
        if (loadingEl) loadingEl.hidden = true;
        if (contentEl) contentEl.hidden = true;
        if (errorEl) {
          errorEl.hidden = false;
          const t = errorEl.querySelector(".detail-error-text");
          if (t) t.textContent = "This title is not available.";
        }
        markContentReady();
        return;
      }
      await initLiveDetail(liveId);
      return;
    }

    const animePathMatch = window.location.pathname.match(/^\/anime\/([^/?#]+)\/?$/);
    let pathSlug = "";
    if (animePathMatch) {
      try {
        pathSlug = decodeURIComponent(animePathMatch[1]);
      } catch {
        pathSlug = animePathMatch[1];
      }
    }
    const rawId = (params.get("slug") || params.get("id") || pathSlug || "").trim();
    const loadingEl = document.getElementById("detail-loading");
    const errorEl = document.getElementById("detail-error");
    const contentEl = document.getElementById("detail-content");

    function showError(msg) {
      if (loadingEl) loadingEl.hidden = true;
      if (contentEl) contentEl.hidden = true;
      if (errorEl) {
        errorEl.hidden = false;
        const t = errorEl.querySelector(".detail-error-text");
        if (t) t.textContent = msg;
      }
    }

    if (!rawId) {
      showError("No title specified. Browse the catalog to pick an anime.");
      return;
    }

    const compactKey = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
    let targetSlug = rawId;
    let res = await api(`/api/titles/${encodeURIComponent(rawId)}`);
    if (!res.ok && res.status === 404) {
      const aliasRes = await api(`/api/titles?limit=100`);
      if (aliasRes.ok && aliasRes.data && Array.isArray(aliasRes.data.titles)) {
        const needle = compactKey(rawId);
        const matched = aliasRes.data.titles.find((t) =>
          [t.slug, t.name, t.realTitle, t.romajiTitle].some((v) => compactKey(v) === needle)
        );
        if (matched) {
          targetSlug = matched.slug;
          res = await api(`/api/titles/${encodeURIComponent(targetSlug)}`);
        }
      }
    }
    if (!res.ok || !res.data || !res.data.title) {
      showError(
        res.status === 404
          ? `We couldn't find a title for "${rawId}". Browse the catalog to pick an anime.`
          : "This title could not be loaded from the server."
      );
      return;
    }
    
    // links, watchlist calls) — never the raw ?id= value.
    const t = res.data.title;
    syncDetailWatchActiveNav(t);
    const slug = t.slug || targetSlug;
    const episodes = Array.isArray(res.data.episodes) ? res.data.episodes : [];
    const userState = res.data.userState;
    const epCount = episodes.length || t.episodes || 0;

    const canonicalPath = `/anime/${encodeURIComponent(slug)}`;
    if (pathSlug && slug && pathSlug !== slug && window.history && typeof window.history.replaceState === "function") {
      window.history.replaceState(null, "", canonicalPath);
    }

    // Hero backdrop + cover (local art primary, remote/fallback on error).
    const backdrop = document.getElementById("detail-backdrop");
    if (backdrop && backdrop.tagName !== "IMG") {
      const bannerUrl = bannerOf(t);
      const fallbackBanner = bannerUrl === COVER_FALLBACK ? (t.bannerRemote || t.coverRemote || bannerUrl) : bannerUrl;
      backdrop.style.backgroundImage = `url('${fallbackBanner}')`;
    }
    const cover = document.getElementById("detail-cover");
    if (cover) {
      cover.referrerPolicy = "no-referrer";
      cover.src = coverOf(t);
      cover.alt = displayTitleName(t);
      cover.onerror = function () {
        if (t.coverRemote && cover.getAttribute("src") !== t.coverRemote) {
          cover.src = t.coverRemote;
          return;
        }
        cover.onerror = null;
        cover.src = LIVE_POSTER_FALLBACK;
      };
    }
    bindDetailTitleAndShare(t, canonicalPath);

    // dub -> no DUB badge at all.
    const badges = document.getElementById("detail-badges");
    if (badges) {
      badges.innerHTML = `
        ${audioBadges(t)}
        ${multiAudioDetailBadge(t)}
        <span class="badge badge-type">${escapeHtml(t.kind)}</span>
        <span class="badge badge-hd">HD</span>
        ${scoreLabel(t) ? `<span class="badge badge-score">★ ${scoreLabel(t)}</span>` : ""}
      `;
      syncDetailMultiAudioBadge(t, badges);
    }
    const detailTrackLabel = document.getElementById("detail-track-label");
    if (detailTrackLabel) detailTrackLabel.textContent = t.dubCount > 0 ? "SUB / DUB" : "SUB";
    const meta = document.getElementById("detail-meta");
    if (meta) {
      meta.innerHTML = `
        ${t.nativeTitle ? `<span><strong>Japanese:</strong> ${escapeHtml(t.nativeTitle)}</span>` : ""}
        <span><strong>Year:</strong> ${t.year || (t.status === "NOT_YET_RELEASED" ? "TBA" : "—")}</span>
        <span><strong>Status:</strong> ${statusLabel(t.status)}</span>
        <span><strong>Episodes:</strong> ${epCount}</span>
        <span><strong>Studios:</strong> ${escapeHtml(t.studios || t.studio || "—")}</span>
        <span><strong>Duration:</strong> ${t.runtimeMin ? t.runtimeMin + "m" : "—"}</span>
        <span><strong>User rating:</strong> <span id="detail-user-rating-value">No ratings yet</span></span>
      `;
    }
    refreshDetailUserRating(slug);
    const genresEl = document.getElementById("detail-genres");
    if (genresEl) {
      genresEl.innerHTML = (t.genres || [])
        .map((g) => `<a class="genre-chip-zoro" href="browse?genre=${encodeURIComponent(g)}">${escapeHtml(genreLabel(g))}</a>`)
        .join("");
    }
    const syn = document.getElementById("detail-synopsis");
    if (syn) syn.textContent = t.synopsis || t.tagline || "";
    const watchNow = document.getElementById("detail-watch-now");
    if (watchNow) {
      const resume = viewerResumeEpisode(slug, userState && userState.lastProgress, epCount);
      if (isUpcoming(t) || t.status === "CANCELLED") {
        watchNow.hidden = true;
        watchNow.removeAttribute("href");
      } else {
        viewerSetWatchCta(watchNow, resume || 1, watchHref(slug, resume || 1), resume);
      }
    }
    applyDetailSeo({
      name: displayTitleName(t),
      synopsis: t.synopsis,
      tagline: t.tagline,
      genres: t.genres,
      anilistGenres: t.anilistGenres,
      kind: t.kind,
      episodes: epCount,
      cover: t.cover,
      canonicalPath,
    });

    wireTrailerButton(document.getElementById("detail-trailer-btn"), t.trailer);

    wireDetailWatchlist({
      key: slug,
      title: t,
      isCatalog: true,
      userState,
    });

    if (titleNeedsReminder(t.status)) {
      wireDetailRemindButton(document.getElementById("detail-remind"), slug, t.name);
    }

    const epList = document.getElementById("detail-episode-list");
    if (epList) {
      if (isUpcoming(t)) {
        epList.innerHTML = `<p class="ep-empty-msg">${escapeHtml(upcomingLabel(t))}</p>`;
      } else if (!episodes.length || t.status === "CANCELLED") {
        epList.innerHTML = `<p class="ep-empty-msg">No episodes available for this title.</p>`;
      } else {
        epList.innerHTML = episodes
          .map((e) => {
            const n = e.ep_num;
            const padded = String(n).padStart(3, "0");
            return `
              <a class="detail-episode-row" href="${watchHref(slug, n)}">
                <span class="detail-episode-num">${padded}</span>
                <span class="detail-episode-title">${escapeHtml(e.title || `Episode ${n}`)}</span>
                <span class="detail-episode-duration">${t.runtimeMin ? t.runtimeMin + "m" : "—"}</span>
                <span class="detail-episode-play">▶</span>
              </a>
            `;
          })
          .join("");
      }
      
      epList.classList.toggle("single-episode", episodes.length === 1);
    }

    // Enrich curated detail pages with live cast, relations, metadata, and recommendations
    const recWrap = document.getElementById("detail-recommendations");
    const livePromise = t.anilistId
      ? api(`/api/live/${encodeURIComponent(t.anilistId)}`, { timeoutMs: 6000 })
      : Promise.resolve(null);
    const catalogPromise = recWrap ? api("/api/titles?limit=100") : Promise.resolve(null);
    const [liveRes, allRes] = await Promise.allSettled([livePromise, catalogPromise]);
    const liveTitle =
      liveRes.status === "fulfilled" && liveRes.value && liveRes.value.ok && liveRes.value.data && liveRes.value.data.title
        ? liveRes.value.data.title
        : null;

    if (liveTitle) {
      wireTrailerButton(document.getElementById("detail-trailer-btn"), t.trailer || liveTitle.trailer);
      if (epList && episodes.length) {
        epList.querySelectorAll(".detail-episode-row").forEach((row, idx) => {
          const ep = episodes[idx];
          if (!ep) return;
          const n = ep.ep_num;
          const titleEl = row.querySelector(".detail-episode-title");
          if (titleEl && (!ep.title || ep.title === `Episode ${n}`)) {
            const enriched = resolveEpisodeTitle(liveTitle, n, `Episode ${n}`);
            if (enriched && enriched !== `Episode ${n}`) titleEl.textContent = enriched;
          }
        });
      }
      if (meta) {
        const aired = liveAiredDisplay(liveTitle);
        const season = liveSeasonLabel(liveTitle.season);
        const next = liveTitle.nextAiringEpisode || null;
        const studioText = t.studios || t.studio || (liveTitle.studios || []).join(", ") || "—";
        meta.innerHTML = `
          ${t.nativeTitle ? `<span><strong>Japanese:</strong> ${escapeHtml(t.nativeTitle)}</span>` : ""}
          <span><strong>Year:</strong> ${t.year || liveTitle.year || (t.status === "NOT_YET_RELEASED" ? "TBA" : "—")}</span>
          <span><strong>Aired:</strong> ${escapeHtml(aired)}</span>
          ${season ? `<span><strong>Season:</strong> ${escapeHtml(season)}</span>` : ""}
          <span><strong>Status:</strong> ${statusLabel(t.status || liveTitle.status)}</span>
          <span><strong>Episodes:</strong> ${epCount}</span>
          <span><strong>Format:</strong> ${escapeHtml(liveFormatLabel(liveTitle))}</span>
          <span><strong>Studios:</strong> ${escapeHtml(studioText)}</span>
          <span><strong>Duration:</strong> ${t.runtimeMin ? t.runtimeMin + "m" : (liveTitle.runtimeMin ? liveTitle.runtimeMin + "m" : "—")}</span>
          <span><strong>User rating:</strong> <span id="detail-user-rating-value">No ratings yet</span></span>
          ${next ? `<span><strong>Next episode:</strong> Ep ${next.episode} on ${escapeHtml(formatAiringDate(next.airingAt))}</span>` : ""}
        `;
        refreshDetailUserRating(slug);
      }
      renderDetailCastAndRelations(liveTitle);
    }

    if (recWrap) {
      const liveRecs = liveTitle && Array.isArray(liveTitle.recommendations)
        ? liveTitle.recommendations.filter((r) => r && !r.isAdult)
        : [];
      if (liveRecs.length) {
        fillRecommendations(liveRecs);
      } else if (allRes.status === "fulfilled" && allRes.value && allRes.value.ok && allRes.value.data && Array.isArray(allRes.value.data.titles)) {
        fillRecommendations(sameGenreRecommendations(allRes.value.data.titles, slug, t.genres));
      } else {
        fillRecommendations([]);
      }
    }

    if (loadingEl) loadingEl.hidden = true;
    if (errorEl) errorEl.hidden = true;
    if (contentEl) contentEl.hidden = false;
    markContentReady();
  }

  function formatTimePartsForZone(dateObj, timeZone) {
    try {
      const timeStr = dateObj.toLocaleTimeString([], {
        ...(timeZone ? { timeZone } : {}),
        hour12: false,
        hour: "2-digit",
        minute: "2-digit",
      });
      let tzName = "";
      try {
        const parts = new Intl.DateTimeFormat(undefined, {
          ...(timeZone ? { timeZone } : {}),
          timeZoneName: "short",
        }).formatToParts(dateObj);
        const found = parts.find((p) => p.type === "timeZoneName");
        tzName = found ? found.value : "";
      } catch {}
      return { timeStr, tzName };
    } catch {
      return { timeStr: "--:--", tzName: "" };
    }
  }

  async function initSchedulePage() {
    const timelineEl = document.getElementById("schedule-timeline-container");
    if (!timelineEl) return;

    const dayNames = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
    const nowLocal = new Date();
    const currentDayName = dayNames[nowLocal.getDay()];

    // Live Local + Tokyo Clocks
    const localClockEl = document.getElementById("live-local-clock");
    const jstClockEl = document.getElementById("live-jst-clock");
    if (localClockEl || jstClockEl) {
      function updateClocks() {
        const now = new Date();
        if (localClockEl) {
          const localStr = now.toLocaleTimeString([], {
            hour12: false,
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          });
          let tzAbbr = "";
          try {
            const parts = new Intl.DateTimeFormat(undefined, { timeZoneName: "short" }).formatToParts(now);
            const found = parts.find((p) => p.type === "timeZoneName");
            tzAbbr = found ? ` ${found.value}` : "";
          } catch {}
          localClockEl.textContent = `${localStr}${tzAbbr}`;
        }
        if (jstClockEl) {
          const jstString = now.toLocaleTimeString("en-US", {
            timeZone: "Asia/Tokyo",
            hour12: false,
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          });
          jstClockEl.textContent = `${jstString} JST`;
        }
      }
      updateClocks();
      setInterval(updateClocks, 1000);
    }

    // Loading state while fetching live airing schedule
    timelineEl.innerHTML = Array.from({ length: 4 }, () => `
      <div class="schedule-item-card schedule-item-skeleton" aria-hidden="true">
        <div class="schedule-item-left">
          <div class="skeleton-line skeleton-shimmer" style="width:82px;height:36px;border-radius:8px;"></div>
          <div class="skeleton-line skeleton-shimmer" style="width:55px;height:75px;border-radius:8px;"></div>
          <div style="flex:1;min-width:140px;">
            <div class="skeleton-line skeleton-shimmer skeleton-w-60"></div>
            <div class="skeleton-line skeleton-shimmer skeleton-w-40" style="margin-top:0.4rem;"></div>
          </div>
        </div>
      </div>`).join("");

    // Day tabs setup: Today + upcoming 6 days in chronological order (local timezone)
    const dayShortNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const dayTabs = document.querySelectorAll(".schedule-day-tab");
    const rangeEl = document.getElementById("schedule-range");
    if (rangeEl) {
      rangeEl.textContent = "Upcoming airing dates (" + Intl.DateTimeFormat().resolvedOptions().timeZone + ")";
    }
    dayTabs.forEach((tab, i) => {
      const d = new Date(nowLocal);
      d.setDate(d.getDate() + i);
      const dayKey = dayNames[d.getDay()];
      tab.dataset.day = dayKey;
      const nameEl = tab.querySelector(".tab-day-name");
      if (nameEl) nameEl.textContent = i === 0 ? "Today" : dayShortNames[d.getDay()];
      const dateEl = tab.querySelector(".tab-day-date");
      if (dateEl) {
        dateEl.dateTime = [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
        dateEl.textContent = d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
      }
    });

    const todayTab = dayTabs[0] || document.querySelector(`.schedule-day-tab[data-day="${currentDayName}"]`);
    if (todayTab) {
      dayTabs.forEach((t) => t.classList.remove("active"));
      todayTab.classList.add("active");
    }

    function activeDayKey() {
      const active = document.querySelector(".schedule-day-tab.active");
      return (active && active.dataset.day) || currentDayName;
    }

    // Fetch live airing schedule from /api/airing
    const scheduleByDay = {
      sunday: [], monday: [], tuesday: [], wednesday: [], thursday: [], friday: [], saturday: [],
    };
    const slotByKey = {};
    let loadOk = false;
    const seenSlots = new Set();

    function ingestAiringRows(rows) {
      for (const row of rows) {
        if (!row || !row.media || !row.airingAt) continue;
        const id = row.media.anilistId || row.media.catalogSlug || row.media.name;
        const dedupKey = `${id}:${row.episode || 0}:${row.airingAt}`;
        if (seenSlots.has(dedupKey)) continue;
        seenSlots.add(dedupKey);

        const dt = new Date(Number(row.airingAt) * 1000);
        if (Number.isNaN(dt.getTime())) continue;
        const diffDays = (Date.UTC(dt.getFullYear(), dt.getMonth(), dt.getDate()) - Date.UTC(nowLocal.getFullYear(), nowLocal.getMonth(), nowLocal.getDate())) / 86400000;
        if (diffDays < 0 || diffDays >= 7) continue;
        const dayKey = dayNames[dt.getDay()];
        const localParts = formatTimePartsForZone(dt, null);
        const jstTime = dt.toLocaleTimeString("en-US", {
          timeZone: "Asia/Tokyo",
          hour12: false,
          hour: "2-digit",
          minute: "2-digit",
        });
        /* JST is 3.5 h ahead of IST, so a late-evening local slot lands on the
           NEXT Japanese day. Printing a bare "00:00 JST" made that look like
           midnight of the same day — show the date whenever the two calendars
           disagree. */
        const localDay = dt.toLocaleDateString("en-CA", { month: "short", day: "numeric" });
        const jstDay = dt.toLocaleDateString("en-CA", {
          timeZone: "Asia/Tokyo",
          month: "short",
          day: "numeric",
        });
        const slot = {
          airingAt: Number(row.airingAt),
          episode: row.episode || 1,
          localTime: localParts.timeStr,
          localTz: localParts.tzName,
          jstTime,
          jstDay: jstDay !== localDay ? jstDay : "",
          real: row.media,
          dayKey,
        };
        scheduleByDay[dayKey].push(slot);
        const remKey = row.media.catalogSlug || (row.media.anilistId != null ? `live-${row.media.anilistId}` : "");
        if (remKey) {
          slotByKey[remKey] = slot;
        }
      }
    }

    try {
      const firstRes = await api(`/api/airing?page=1`);
      if (firstRes.ok && firstRes.data && Array.isArray(firstRes.data.results)) {
        loadOk = true;
        ingestAiringRows(firstRes.data.results);
        const firstInfo = firstRes.data.pageInfo;
        if (firstInfo && firstInfo.hasNextPage && firstRes.data.results.length) {
          const maxExtra = Math.min(Number(firstInfo.lastPage) || 5, 5);
          const extraPages = [];
          for (let p = 2; p <= maxExtra; p++) {
            extraPages.push(api(`/api/airing?page=${p}`));
          }
          const extraResults = await Promise.allSettled(extraPages);
          for (const settled of extraResults) {
            if (settled.status === "fulfilled" && settled.value && settled.value.ok && settled.value.data && Array.isArray(settled.value.data.results)) {
              ingestAiringRows(settled.value.data.results);
            }
          }
        }
      }
      for (const key of Object.keys(scheduleByDay)) {
        scheduleByDay[key].sort((a, b) => a.airingAt - b.airingAt);
      }
    } catch {
      loadOk = false;
    }

    function renderReminders() {
      const box = document.getElementById("schedule-reminders");
      if (!box) return;
      const list = readReminders();
      if (!list.length) { box.innerHTML = ""; box.hidden = true; return; }

      const rows = list.map((r) => {
        const s = slotByKey[r.slug];
        const when = s
          ? `${s.dayKey.charAt(0).toUpperCase() + s.dayKey.slice(1)} ${escapeHtml(s.localTime)}${s.localTz ? ` ${escapeHtml(s.localTz)}` : ""} (${escapeHtml(s.jstTime)} JST)`
          : "Not scheduled this week";
        return `<div class="reminder-row">
          <span class="reminder-name">${escapeHtml(r.name)}</span>
          <span class="reminder-when">${when}</span>
          <a class="btn-zoro-primary reminder-watch" href="${reminderWatchHref(r.slug)}">Watch</a>
          <button class="reminder-remove" type="button" data-slug="${escapeHtml(r.slug)}" aria-label="Remove reminder for ${escapeHtml(r.name)}">✕</button>
        </div>`;
      }).join("");
      box.innerHTML = `<h3 class="surface-title">Your Reminders</h3><div class="reminder-list">${rows}</div>`;
      box.hidden = false;
      box.querySelectorAll(".reminder-remove").forEach((btn) => {
        btn.addEventListener("click", () => {
          writeReminders(readReminders().filter((r) => r.slug !== btn.dataset.slug));
          renderReminders();
          renderScheduleForDay(activeDayKey());
          showToast("Reminder removed");
        });
      });
    }
    renderReminders();

    function renderScheduleForDay(dayKey) {
      if (!loadOk) {
        timelineEl.innerHTML = `<p class="schedule-empty-msg">Schedule is temporarily unavailable — please try again in a moment.</p>`;
        return;
      }
      const items = scheduleByDay[dayKey] || [];
      if (!items.length) {
        timelineEl.innerHTML = `<p class="schedule-empty-msg">No scheduled releases for this day.</p>`;
        return;
      }

      timelineEl.innerHTML = items.map((slot, idx) => {
        const real = slot.real;
        const isCatalog = !!real.catalogSlug;
        const isFilm = (real.kind || "").toLowerCase() === "film" || real.format === "MOVIE";
        const watchEp = isFilm ? 1 : (slot.episode || 1);
        const name = displayTitleName(real);
        const cover = coverOf(real);
        const metaExtra = real.studio || real.studios || `${liveFormatLabel(real)} • Ep ${watchEp}`;
        const dHref = isCatalog ? detailHref(real.catalogSlug) : liveDetailHref(real);
        const wHref = isCatalog ? watchHref(real.catalogSlug, watchEp) : liveWatchHref(real, watchEp);
        const remKey = real.catalogSlug || (real.anilistId != null ? `live-${real.anilistId}` : "");
        const upcoming = slot.airingAt * 1000 > Date.now();
        const watchLabel = isFilm ? "▶ Watch Film" : `▶ Watch Ep ${watchEp}`;
        const localDisplay = slot.localTz ? `${slot.localTime} ${slot.localTz}` : slot.localTime;
        return `
        <div class="schedule-item-card">
          <div class="schedule-item-left">
            <div class="schedule-slot-time">
              <span class="schedule-slot-local">${escapeHtml(localDisplay)}</span>
              <span class="schedule-slot-jst">${escapeHtml(slot.jstTime)} JST${slot.jstDay ? ` · ${escapeHtml(slot.jstDay)}` : ""}</span>
            </div>
            <a class="schedule-thumb" href="${dHref}">
              <img src="${escapeHtml(cover)}" alt="${escapeHtml(name)}" loading="${idx < 6 ? "eager" : "lazy"}" decoding="async" ${livePosterAttrs(idx < 6)}>
            </a>
            <div class="schedule-title-block">
              <a class="schedule-title-link" href="${dHref}" ${titleDataAttrs(real)}>${escapeHtml(name)}</a>
              <div class="schedule-meta-badges">
                ${upcoming ? "" : `<span class="badge-mini-sub">SUB ${watchEp}</span>`}
                ${upcoming ? "" : dubBadge(real)}
                ${eighteenBadge(real)}
                <span class="schedule-studio-meta">• ${escapeHtml(metaExtra)}</span>
              </div>
            </div>
          </div>
          <div class="schedule-item-right">
            ${remKey ? `<button class="btn-remind-slot${isReminded(remKey) ? " is-set" : ""}" type="button" data-slug="${escapeHtml(remKey)}" data-title="${escapeHtml(name)}">
              ${isReminded(remKey) ? "✓ Alert Set" : `${BELL_SVG} Remind Me`}
            </button>` : ""}
            ${upcoming
              ? `<span class="schedule-studio-meta">Upcoming · ${escapeHtml(formatAiringDate(slot.airingAt))}</span>`
              : '<a class="btn-zoro-primary btn-schedule-watch" href="' + wHref + '">' + watchLabel + '</a>'}
          </div>
        </div>
      `;
      }).join("");

      timelineEl.querySelectorAll(".btn-remind-slot").forEach((btn) => {
        btn.addEventListener("click", () => {
          const slug = btn.dataset.slug;
          const t = btn.dataset.title;
          const added = toggleReminder(slug, t);
          if (added) {
            btn.classList.add("is-set");
            btn.innerHTML = `✓ Alert Set`;
            showToast(`Reminder saved for ${t} — see Your Reminders above.`);
          } else {
            btn.classList.remove("is-set");
            btn.innerHTML = `${BELL_SVG} Remind Me`;
            showToast(`Reminder removed for ${t}`);
          }
          renderReminders();
        });
      });
    }

    dayTabs.forEach((tab) => {
      const tabDay = tab.dataset.day;
      if (tabDay === currentDayName) {
        tab.classList.add("is-today");
      }
      tab.addEventListener("click", () => {
        dayTabs.forEach((t) => t.classList.remove("active"));
        tab.classList.add("active");
        renderScheduleForDay(tabDay);
      });
    });

    /* Per-day release counts on the day tabs. The tab used to give no clue how
       busy a day was, so picking tomorrow was a blind choice. */
    function renderDayCounts() {
      dayTabs.forEach((tab) => {
        const count = (scheduleByDay[tab.dataset.day] || []).length;
        let el = tab.querySelector(".schedule-day-count");
        if (!el) {
          el = document.createElement("span");
          el.className = "schedule-day-count";
          tab.appendChild(el);
        }
        el.textContent = String(count);
        el.setAttribute("aria-label", `${count} ${count === 1 ? "release" : "releases"}`);
        tab.classList.toggle("is-empty-day", count === 0);
      });
    }
    renderDayCounts();

    renderScheduleForDay(activeDayKey());
    markContentReady();
  }

  function formatProfileDate(value) {
    if (!value) return "";
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }

  function formatProfileSec(s) {
    const sec = Math.floor(Math.max(0, Number(s) || 0));
    const m = Math.floor(sec / 60);
    const rem = sec % 60;
    return `${m}:${rem < 10 ? "0" : ""}${rem}`;
  }

  function rootAssetSrc(raw) {
    const val = String(raw || "").trim();
    if (!val) return "/img/banner.jpg";
    if (/^https?:\/\//i.test(val) || val.startsWith("/") || val.startsWith("data:")) return val;
    return `/${val}`;
  }

  async function initProfilePage(authRes) {
    const root = document.getElementById("profile-page-root");
    if (!root) return;

    const loadingEl = document.getElementById("profile-loading");
    const shellEl = document.getElementById("profile-shell");

    if (authRes && !authRes.ok && authRes.status !== 401 && (!authRes.data || !authRes.data.user)) {
      if (loadingEl) {
        loadingEl.textContent = "Could not load your profile right now. Please refresh and try again.";
        loadingEl.hidden = false;
      }
      markContentReady();
      return;
    }

    if (!authRes || authRes.status === 401 || !authRes.ok || !authRes.data || !authRes.data.user) {
      const nextTarget = window.location.hash ? `/profile${window.location.hash}` : "/profile";
      window.location.replace(
        nextTarget === "/profile"
          ? "/login?next=/profile"
          : `/login?next=${encodeURIComponent(nextTarget)}`
      );
      return;
    }

    let activeUser = authRes.data.user;
    const stats = authRes.data.stats || {};

    const greetingNameEl = document.getElementById("profile-greeting-name");
    const avatarEl = document.getElementById("profile-avatar");
    const emailInput = document.getElementById("profile-field-email");
    const nameInput = document.getElementById("profile-field-name");
    const joinedInput = document.getElementById("profile-field-joined");
    const avatarGrid = document.getElementById("avatar-picker-grid");

    function renderProfileUser(u) {
      activeUser = u;
      const tone = normalizeAvatarTone(u.avatarTone);
      if (greetingNameEl) greetingNameEl.textContent = u.name || "Member";
      if (avatarEl) {
        avatarEl.innerHTML = animeAvatarSvg(tone);
        avatarEl.className = `profile-avatar ${avatarToneClass(tone)}`;
      }
      if (nameInput) nameInput.value = u.name || "";
      if (avatarGrid) {
        avatarGrid.querySelectorAll(".avatar-picker-option[data-tone]").forEach((opt) => {
          const optTone = Number(opt.dataset.tone);
          const isMatch = optTone === tone;
          opt.classList.toggle("is-selected", isMatch);
          opt.setAttribute("aria-pressed", isMatch ? "true" : "false");
          const swatch = opt.querySelector(".avatar-picker-swatch");
          if (swatch) {
            swatch.innerHTML = animeAvatarSvg(optTone);
          }
        });
      }
    }

    renderProfileUser(activeUser);
    if (emailInput) emailInput.value = visibleUserEmail(activeUser.email);
    if (joinedInput) joinedInput.value = formatProfileDate(activeUser.createdAt) || "-";

    const nameForm = document.getElementById("profile-name-form");
    const nameSaveBtn = document.getElementById("profile-name-save-btn");
    const nameMsg = document.getElementById("profile-name-msg");

    function showNameMsg(text, isError) {
      if (!nameMsg) return;
      nameMsg.textContent = text;
      nameMsg.className = `profile-form-msg ${isError ? "is-error" : "is-success"}`;
      nameMsg.hidden = false;
    }

    if (nameForm && nameInput) {
      nameForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (nameSaveBtn) nameSaveBtn.disabled = true;
        if (nameMsg) nameMsg.hidden = true;
        const res = await api("/api/auth/username", {
          method: "POST",
          body: { name: nameInput.value },
        });
        if (nameSaveBtn) nameSaveBtn.disabled = false;

        if (res.ok && res.data && res.data.ok && res.data.user) {
          currentUser = res.data.user;
          renderProfileUser(res.data.user);
          updateHeaderUser();
          showNameMsg("Username updated.", false);
          showToast("Username updated.");
        } else {
          const errMsg =
            (res.data && res.data.error && res.data.error.message) ||
            "Could not update username. Please try again.";
          showNameMsg(errMsg, true);
        }
      });
    }

    const avatarEditBtn = document.getElementById("profile-avatar-edit-btn");
    const avatarModal = document.getElementById("avatar-picker-modal");
    const avatarCloseBtn = document.getElementById("avatar-picker-close");
    const avatarMsg = document.getElementById("avatar-picker-msg");
    let lastAvatarFocus = null;

    function closeAvatarModal() {
      if (!avatarModal) return;
      avatarModal.hidden = true;
      if (lastAvatarFocus && typeof lastAvatarFocus.focus === "function") {
        lastAvatarFocus.focus();
      } else if (avatarEditBtn) {
        avatarEditBtn.focus();
      }
      lastAvatarFocus = null;
    }

    function openAvatarModal() {
      if (!avatarModal) return;
      lastAvatarFocus = document.activeElement || avatarEditBtn || null;
      renderProfileUser(activeUser);
      if (avatarMsg) avatarMsg.hidden = true;
      avatarModal.hidden = false;
      const selectedOpt = avatarGrid ? avatarGrid.querySelector(".avatar-picker-option.is-selected") : null;
      const focusTarget = selectedOpt || avatarCloseBtn;
      if (focusTarget && typeof focusTarget.focus === "function") {
        focusTarget.focus();
      }
    }

    if (avatarEditBtn && avatarModal) {
      avatarEditBtn.addEventListener("click", openAvatarModal);
      if (avatarCloseBtn) {
        avatarCloseBtn.addEventListener("click", closeAvatarModal);
      }
      avatarModal.addEventListener("click", (e) => {
        if (e.target === avatarModal) closeAvatarModal();
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && !avatarModal.hidden) {
          closeAvatarModal();
        }
      });
    }

    if (avatarGrid) {
      const optionBtns = Array.from(avatarGrid.querySelectorAll(".avatar-picker-option[data-tone]"));
      optionBtns.forEach((btn) => {
        btn.addEventListener("click", async () => {
          const tone = Number(btn.dataset.tone);
          optionBtns.forEach((b) => { b.disabled = true; });
          if (avatarMsg) avatarMsg.hidden = true;
          const res = await api("/api/auth/avatar", {
            method: "POST",
            body: { avatarTone: tone },
          });
          optionBtns.forEach((b) => { b.disabled = false; });

          if (res.ok && res.data && res.data.ok && res.data.user) {
            currentUser = res.data.user;
            renderProfileUser(res.data.user);
            updateHeaderUser();
            closeAvatarModal();
            showToast("Avatar updated.");
          } else if (avatarMsg) {
            avatarMsg.textContent =
              (res.data && res.data.error && res.data.error.message) ||
              "Could not update avatar. Please try again.";
            avatarMsg.className = "profile-form-msg is-error";
            avatarMsg.hidden = false;
          }
        });
      });
    }

    function setTabCount(tabKey, count) {
      const el = document.getElementById(`profile-tab-count-${tabKey}`);
      if (!el) return;
      const n = Number(count);
      el.textContent = count != null && Number.isFinite(n) && n >= 0 ? `(${n})` : "";
    }

    if (stats.continueCount != null) setTabCount("continue", stats.continueCount);
    if (stats.watchlistCount != null) setTabCount("watchlist", stats.watchlistCount);

    const panelsByTab = {
      profile: document.getElementById("profile-panel-profile"),
      continue: document.getElementById("profile-panel-continue"),
      watchlist: document.getElementById("watchlist"),
      history: document.getElementById("profile-panel-history"),
    };
    const tabButtons = Array.from(root.querySelectorAll(".profile-tab-btn[data-tab]"));

    function tabFromHash(hash) {
      const clean = String(hash || "").replace(/^#/, "").toLowerCase();
      if (clean === "continue" || clean === "watchlist" || clean === "history") return clean;
      return "profile";
    }

    let loadLibraryPanel = () => {};
    function activateTab(tabKey, { updateHash = false } = {}) {
      const activeKey = panelsByTab[tabKey] ? tabKey : "profile";
      tabButtons.forEach((btn) => {
        const isMatch = btn.dataset.tab === activeKey;
        btn.classList.toggle("is-active", isMatch);
        btn.setAttribute("aria-selected", isMatch ? "true" : "false");
        btn.tabIndex = isMatch ? 0 : -1;
      });
      Object.entries(panelsByTab).forEach(([key, panel]) => {
        if (!panel) return;
        panel.hidden = key !== activeKey;
      });
      loadLibraryPanel(activeKey);
      if (updateHash && window.history && typeof window.history.replaceState === "function") {
        const nextHash = activeKey === "profile" ? "#profile" : `#${activeKey}`;
        if (window.location.hash !== nextHash) {
          window.history.replaceState(null, "", nextHash);
        }
      }
    }

    tabButtons.forEach((btn) => {
      btn.addEventListener("click", () => {
        activateTab(btn.dataset.tab, { updateHash: true });
      });
    });

    tabButtons.forEach((btn, index) => {
      btn.addEventListener("keydown", (event) => {
        const positions = {
          ArrowRight: (index + 1) % tabButtons.length,
          ArrowLeft: (index + tabButtons.length - 1) % tabButtons.length,
          Home: 0,
          End: tabButtons.length - 1,
        };
        if (!Object.hasOwn(positions, event.key)) return;
        event.preventDefault();
        const target = tabButtons[positions[event.key]];
        activateTab(target.dataset.tab, { updateHash: true });
        target.focus();
      });
    });

    window.addEventListener("hashchange", () => {
      activateTab(tabFromHash(window.location.hash));
    });

    activateTab(tabFromHash(window.location.hash));

    if (loadingEl) loadingEl.hidden = true;
    if (shellEl) shellEl.hidden = false;
    markContentReady();

    window.addEventListener("zoro:auth", (e) => {
      if (!e.detail) {
        window.location.href = "/home";
      }
    });

    const logoutBtn = document.getElementById("profile-logout-btn");
    if (logoutBtn) {
      logoutBtn.addEventListener("click", async () => {
        logoutBtn.disabled = true;
        if (!await signOut()) logoutBtn.disabled = false;
      });
    }

    const cpToggle = document.getElementById("profile-cp-toggle");
    const cpBlock = document.getElementById("profile-password-block");
    const cpForm = document.getElementById("profile-password-form");
    const cpMsg = document.getElementById("profile-password-msg");
    const cpCurrent = document.getElementById("cp-current");
    const cpNew = document.getElementById("cp-new");
    const cpConfirm = document.getElementById("cp-confirm");
    const cpSubmit = document.getElementById("cp-submit-btn");

    if (cpToggle && cpBlock) {
      cpToggle.addEventListener("click", () => {
        const willOpen = cpBlock.hidden;
        cpBlock.hidden = !willOpen;
        cpToggle.setAttribute("aria-expanded", willOpen ? "true" : "false");
        if (!willOpen && cpMsg) {
          cpMsg.hidden = true;
        }
        if (willOpen && cpCurrent) {
          cpCurrent.focus();
        }
      });
    }

    function showPasswordMsg(text, isError) {
      if (!cpMsg) return;
      cpMsg.textContent = text;
      cpMsg.className = `profile-form-msg ${isError ? "is-error" : "is-success"}`;
      cpMsg.hidden = false;
    }
    if (authRes.data?.passwordUpgradeRequired && cpBlock) {
      cpBlock.hidden = false;
      if (cpToggle) cpToggle.setAttribute("aria-expanded", "true");
      showPasswordMsg("Your current password needs an upgrade. Choose a unique passphrase of at least 12 characters.", true);
    }

    if (cpForm) {
      cpForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const curVal = cpCurrent ? cpCurrent.value : "";
        const newVal = cpNew ? cpNew.value : "";
        const confirmVal = cpConfirm ? cpConfirm.value : "";

        if (!curVal) {
          showPasswordMsg("Please enter your current password.", true);
          return;
        }
        if (Array.from(newVal).length < 12) {
          showPasswordMsg("Password must be at least 12 characters.", true);
          return;
        }
        if (newVal.length > 200) {
          showPasswordMsg("Password must be at most 200 characters.", true);
          return;
        }
        if (newVal !== confirmVal) {
          showPasswordMsg("New passwords do not match.", true);
          return;
        }

        if (cpSubmit) cpSubmit.disabled = true;
        const res = await api("/api/auth/change-password", {
          method: "POST",
          body: { currentPassword: curVal, newPassword: newVal },
        });
        if (cpSubmit) cpSubmit.disabled = false;

        if (res.ok && res.data && res.data.ok) {
          cpForm.reset();
          showPasswordMsg(res.data.message || "Your password has been changed.", false);
        } else {
          const errMsg =
            (res.data && res.data.error && res.data.error.message) ||
            "Could not change password. Please try again.";
          showPasswordMsg(errMsg, true);
        }
      });
    }

    const requests = {
      continue: ["/api/progress/continue", renderContinue],
      watchlist: ["/api/watchlist", renderWatchlist],
      history: ["/api/history", renderHistory],
    };
    const loaded = new Set();
    const loading = new Set();
    function showLibraryMessage(key, message, action) {
      const empty = document.getElementById(`profile-${key}-empty`);
      if (!empty) return;
      const text = document.createElement("span");
      text.textContent = message;
      empty.replaceChildren(text);
      if (action) empty.append(action);
      empty.hidden = false;
    }
    function browseLibraryLink() {
      const link = document.createElement("a");
      link.href = "/browse";
      link.textContent = "Browse anime";
      return link;
    }
    loadLibraryPanel = async (key, retry = false) => {
      if (!Object.hasOwn(requests, key) || loaded.has(key) || loading.has(key)) return;
      const panel = panelsByTab[key];
      loading.add(key);
      panel.setAttribute("aria-busy", "true");
      showLibraryMessage(key, "Loading…");
      if (retry) panel.focus({ preventScroll: true });
      try {
        const [url, render] = requests[key];
        const result = await api(url);
        const rows = result.data?.[key === "history" ? "history" : "items"];
        if (!result.ok || !Array.isArray(rows)) throw new Error("Library unavailable");
        render(rows);
        loaded.add(key);
      } catch {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = "Try again";
        button.addEventListener("click", () => loadLibraryPanel(key, true));
        showLibraryMessage(key, "Could not load this section.", button);
      } finally {
        loading.delete(key);
        panel.removeAttribute("aria-busy");
      }
    };

    function renderContinue(continueItems) {
      const continueGrid = document.getElementById("profile-continue-grid");
      const continueEmpty = document.getElementById("profile-continue-empty");
      if (stats.continueCount == null) setTabCount("continue", continueItems.length);
      if (continueGrid) {
        if (!continueItems.length) {
          showLibraryMessage("continue", "No in-progress episodes yet.", browseLibraryLink());
        } else {
          if (continueEmpty) continueEmpty.hidden = true;
          continueGrid.innerHTML = continueItems
            .map((item) => {
              const epNum = item.episodeNum || 1;
              const href = `/${watchHref(item.slug, epNum)}`;
              const titleObj = {
                name: item.titleName || item.slug,
                romajiTitle: item.romajiTitle,
                nativeTitle: item.nativeTitle,
              };
              const displayName = displayTitleName(titleObj);
              const safeName = escapeHtml(displayName);
              const poster = escapeHtml(rootAssetSrc(coverOf(item)));
              const pct = Math.min(100, Math.max(0, typeof item.percent === "number" ? item.percent : 0));
              const timeLabel = item.durationSec > 0
                ? `${formatProfileSec(item.positionSec)} / ${formatProfileSec(item.durationSec)}`
                : formatProfileSec(item.positionSec);
              const subHtml = subBadge(item);
              const dubHtml = dubBadge(item);
              const badgesBlock = (subHtml || dubHtml)
                ? `<div class="zoro-poster-badges"><div class="badges-left">${subHtml}${dubHtml}</div></div>`
                : "";
              return `
                <div class="zoro-card" data-slug="${escapeHtml(item.slug)}">
                  <a class="zoro-card-poster" href="${href}">
                    <img src="${poster}" alt="${safeName}" loading="lazy" decoding="async" data-fallback-src="/img/banner.jpg">
                    <div class="zoro-play-overlay">
                      <div class="zoro-play-circle">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg>
                      </div>
                    </div>
                    ${badgesBlock}
                  </a>
                  <div class="zoro-card-info">
                    <a class="zoro-card-title" href="${href}" title="${safeName}" ${titleDataAttrs(titleObj)}>${safeName}</a>
                    <div class="zoro-card-submeta continue-card-submeta">
                      <span>EP ${escapeHtml(String(epNum))}</span>
                      <span class="continue-time-label">${escapeHtml(timeLabel)}</span>
                    </div>
                    <div class="continue-progress-row">
                      <div class="progress-track-zoro continue-progress-track" title="${escapeHtml(timeLabel)} (${pct}%)">
                        <div class="progress-fill-zoro" data-progress="${pct}"></div>
                      </div>
                      <span class="continue-percent-label">${pct}%</span>
                    </div>
                  </div>
                </div>
              `;
            })
            .join("");
          continueGrid.querySelectorAll(".progress-fill-zoro[data-progress]").forEach((el) => {
            el.style.width = `${el.dataset.progress}%`;
          });
        }
      }
    }

    const watchlistGrid = document.getElementById("profile-watchlist-grid");
    const watchlistEmpty = document.getElementById("profile-watchlist-empty");
    const watchlistControls = document.getElementById("profile-watchlist-controls");
    const watchlistSearch = document.getElementById("profile-watchlist-search");
    const watchlistSort = document.getElementById("profile-watchlist-sort");
    const watchlistSummary = document.getElementById("profile-watchlist-summary");
    const filterPills = Array.from(root.querySelectorAll(".wl-filter-pill[data-status]"));
    let libraryItems = [];
    let activeStatus = "";
    let pendingEdit = false;
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

    function renderWatchlist(items) {
      libraryItems = items;
      setTabCount("watchlist", items.length);
      watchlistControls.hidden = items.length === 0;
      refreshWatchlist();
    }

    function refreshWatchlist() {
      if (!watchlistGrid) return;
      const query = watchlistSearch.value.trim().toLocaleLowerCase();
      const items = libraryItems.filter((item) =>
        (!activeStatus || (item.status || "watching") === activeStatus) &&
        (!query || [displayTitleName(item), item.name, item.romajiTitle, item.nativeTitle]
          .some((name) => String(name || "").toLocaleLowerCase().includes(query))));
      if (watchlistSort.value === "title") {
        items.sort((a, b) => collator.compare(displayTitleName(a), displayTitleName(b)));
      }
      watchlistSummary.textContent = libraryItems.length
        ? `${items.length} of ${libraryItems.length} saved titles` : "";
      if (!items.length) {
        watchlistGrid.replaceChildren();
        if (!libraryItems.length) {
          showLibraryMessage("watchlist", "No saved titles yet.", browseLibraryLink());
        } else {
          showLibraryMessage("watchlist", "No titles match your filters.");
        }
        return;
      }
      watchlistEmpty.hidden = true;
      const statuses = filterPills.map((pill) => pill.dataset.status).filter(Boolean);
      watchlistGrid.innerHTML = items
        .map((t) => {
          const itemStatus = t.status || "watching";
          const isPriv = t.isPublic === false;
          const displayName = displayTitleName(t);
          const safeName = escapeHtml(displayName);
          const poster = escapeHtml(rootAssetSrc(coverOf(t)));
          return `
            <div class="zoro-card" data-slug="${escapeHtml(t.slug)}" data-title="${safeName}">
              <a class="zoro-card-poster" href="${detailHref(t.slug)}">
                <img src="${poster}" alt="${safeName}" loading="lazy" decoding="async" data-fallback-src="/img/banner.jpg">
                <div class="zoro-play-overlay">
                  <div class="zoro-play-circle">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg>
                  </div>
                </div>
                ${multiAudioBadge(t)}
                <div class="zoro-poster-badges">
                  <div class="badges-left">${subBadge(t)}${dubBadge(t)}</div>
                </div>
              </a>
              <div class="zoro-card-info">
                <a class="zoro-card-title" href="${detailHref(t.slug)}" title="${safeName}" ${titleDataAttrs(t)}>${safeName}</a>
                <div class="zoro-card-submeta"><span>${escapeHtml(t.kind || "Series")}</span>${cardYearPart(t)}</div>
                ${isPriv ? '<div class="wl-card-badges"><span class="wl-card-privacy">Private</span></div>' : ""}
                <label class="library-card-status">
                  <span class="library-sr-only">Change status for ${safeName}</span>
                  <select data-library-slug="${escapeHtml(t.slug)}"${pendingEdit ? " disabled" : ""}>
                    ${statuses.map((status) =>
                      `<option value="${status}"${itemStatus === status ? " selected" : ""}>${escapeHtml(watchlistStatusLabel(status))}</option>`).join("")}
                  </select>
                </label>
              </div>
            </div>`;
        })
        .join("");
    }

    watchlistSearch.addEventListener("input", refreshWatchlist);
    watchlistSort.addEventListener("change", refreshWatchlist);
    titleLangListeners.add(() => {
      if (loaded.has("watchlist")) refreshWatchlist();
    });
    filterPills.forEach((pill) => {
      pill.addEventListener("click", () => {
        activeStatus = pill.dataset.status;
        filterPills.forEach((other) => {
          const active = other === pill;
          other.classList.toggle("is-active", active);
          other.setAttribute("aria-pressed", String(active));
        });
        refreshWatchlist();
      });
    });
    watchlistGrid.addEventListener("change", async (event) => {
      const select = event.target.closest("select[data-library-slug]");
      const item = select && libraryItems.find((t) => t.slug === select.dataset.librarySlug);
      if (!item || pendingEdit) return;
      pendingEdit = true;
      const controls = () => Array.from(watchlistGrid.querySelectorAll("select[data-library-slug]"));
      controls().forEach((control) => { control.disabled = true; });
      const result = await api(`/api/watchlist/${encodeURIComponent(item.slug)}`, {
        method: "POST",
        body: { status: select.value },
      });
      pendingEdit = false;
      const entry = result.data?.entry;
      // Don't steal focus if the viewer switched tabs or started using other controls.
      const restoreFocus = !panelsByTab.watchlist.hidden &&
        (document.activeElement === select || document.activeElement === document.body);
      if (result.ok && entry) {
        item.status = entry.status;
        item.isPublic = entry.isPublic;
        refreshWatchlist();
        watchlistSummary.textContent += `. Status saved as ${watchlistStatusLabel(entry.status)}.`;
      } else {
        const saved = controls().find((control) => control.dataset.librarySlug === item.slug);
        if (saved) saved.value = item.status || "watching";
        controls().forEach((control) => { control.disabled = false; });
        watchlistSummary.textContent = "Could not save the status. Try again.";
      }
      if (restoreFocus) {
        const target = controls().find((control) => control.dataset.librarySlug === item.slug) || watchlistSearch;
        target.focus({ preventScroll: true });
      }
    });

    function renderHistory(historyItems) {
      const historyList = document.getElementById("profile-history-list");
      const historyEmpty = document.getElementById("profile-history-empty");
      setTabCount("history", historyItems.length);
      if (historyList) {
        if (!historyItems.length) {
          showLibraryMessage("history", "No watch history yet.", browseLibraryLink());
        } else {
          if (historyEmpty) historyEmpty.hidden = true;
          historyList.innerHTML = historyItems
            .map((item) => {
              const epNum = item.episode_num || 1;
              const href = `/${watchHref(item.title_slug, epNum)}`;
              const titleObj = {
                name: item.title_name || item.title_slug,
                romajiTitle: item.romaji_title,
                nativeTitle: item.native_title,
              };
              const safeTitle = escapeHtml(displayTitleName(titleObj));
              const watchedLabel = formatProfileDate(item.watched_at);
              return `
                <a class="profile-history-item" href="${href}">
                  <div class="profile-history-main">
                    <div class="profile-history-title" ${titleDataAttrs(titleObj)}>${safeTitle}</div>
                    <div class="profile-history-ep">Episode ${escapeHtml(String(epNum))}</div>
                  </div>
                  <div class="profile-history-meta">
                    ${item.completed ? '<span class="profile-history-done">Completed</span>' : ""}
                    ${watchedLabel ? `<span>${escapeHtml(watchedLabel)}</span>` : ""}
                  </div>
                </a>
              `;
            })
            .join("");
        }
      }
    }
    loadLibraryPanel(tabFromHash(window.location.hash));
  }

  async function initSettingsPage(authRes) {
    const root = document.getElementById("settings-page-root");
    if (!root) return;

    const loadingEl = document.getElementById("settings-loading");
    const shellEl = document.getElementById("settings-shell");

    if (authRes && !authRes.ok && authRes.status !== 401 && (!authRes.data || !authRes.data.user)) {
      if (loadingEl) {
        loadingEl.textContent = "Could not load your settings right now. Please refresh and try again.";
        loadingEl.hidden = false;
      }
      markContentReady();
      return;
    }

    if (!authRes || authRes.status === 401 || !authRes.ok || !authRes.data || !authRes.data.user) {
      window.location.replace("/login?next=/settings");
      return;
    }

    const form = document.getElementById("settings-form");
    const saveBtn = document.getElementById("settings-save-btn");
    const msgEl = document.getElementById("settings-form-msg");
    const toggleKeys = [
      "auto_next",
      "auto_play",
      "auto_skip_intro",
      "enable_dub",
      "play_original_audio",
      "public_profile",
      "public_watchlist",
      "public_activities",
      "public_friends",
    ];
    const radioEn = document.getElementById("setting-title_lang-en");
    const radioJp = document.getElementById("setting-title_lang-jp");

    function setRadioLang(lang) {
      const next = lang === "jp" ? "jp" : "en";
      if (radioEn) radioEn.checked = next === "en";
      if (radioJp) radioJp.checked = next === "jp";
    }

    function showSettingsMsg(text, isError) {
      if (!msgEl) return;
      msgEl.textContent = text;
      msgEl.className = `profile-form-msg ${isError ? "is-error" : "is-success"}`;
      msgEl.hidden = false;
    }

    const res = await api("/api/settings");
    if (res.status === 401) {
      window.location.replace("/login?next=/settings");
      return;
    }
    if (!res.ok) {
      showSettingsMsg("Could not load your saved settings. Showing defaults.", true);
    }
    const settings =
      res.ok && res.data && res.data.settings
        ? res.data.settings
        : {
            auto_next: 1,
            auto_play: 1,
            auto_skip_intro: 1,
            enable_dub: 1,
            play_original_audio: 0,
            title_lang: "en",
            public_profile: 0,
            public_watchlist: 0,
            public_activities: 0,
            public_friends: 0,
          };

    toggleKeys.forEach((key) => {
      const el = document.getElementById(`setting-${key}`);
      if (el) el.checked = Number(settings[key]) === 1;
    });

    let storedLang = null;
    try {
      const raw = localStorage.getItem(LS_TITLE_LANG_KEY);
      if (raw === "en" || raw === "jp") storedLang = raw;
    } catch {}
    const initialLang = currentUser ? settings.title_lang : (storedLang || "en");
    setRadioLang(initialLang);
    applyTitleLang(initialLang);

    [radioEn, radioJp].forEach((radio) => {
      if (!radio) return;
      radio.addEventListener("change", () => {
        if (radio.checked) {
          applyTitleLang(radio.value === "jp" ? "jp" : "en");
        }
      });
    });

    titleLangListeners.add((nextLang) => {
      setRadioLang(nextLang);
    });

    if (loadingEl) loadingEl.hidden = true;
    if (shellEl) shellEl.hidden = false;
    markContentReady();

    window.addEventListener("zoro:auth", (e) => {
      if (!e.detail) {
        window.location.href = "/home";
      }
    });

    if (form) {
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (saveBtn) saveBtn.disabled = true;
        if (msgEl) msgEl.hidden = true;

        const payload = {};
        toggleKeys.forEach((key) => {
          const el = document.getElementById(`setting-${key}`);
          if (el) payload[key] = el.checked ? 1 : 0;
        });
        payload.title_lang = radioJp && radioJp.checked ? "jp" : "en";

        const saveRes = await api("/api/settings", {
          method: "POST",
          body: payload,
        });
        if (saveBtn) saveBtn.disabled = false;

        if (saveRes.ok && saveRes.data && saveRes.data.ok && saveRes.data.settings) {
          const saved = saveRes.data.settings;
          toggleKeys.forEach((key) => {
            const el = document.getElementById(`setting-${key}`);
            if (el) el.checked = Number(saved[key]) === 1;
          });
          setRadioLang(saved.title_lang);
          applyTitleLang(saved.title_lang);
          showSettingsMsg("Settings saved.", false);
          showToast("Settings saved.");
        } else {
          const errMsg =
            (saveRes.data && saveRes.data.error && saveRes.data.error.message) ||
            "Could not save settings. Please try again.";
          showSettingsMsg(errMsg, true);
        }
      });
    }
  }

  /* /hindi-dubbed-anime: the SSR grid is the first paint; this turns the same
     page into a live, searchable, sortable shelf (no inline script — the CSP
     only allows same-origin files). */
  function initHindiCataloguePage() {
    const page = document.getElementById("hindi-catalogue-page");
    const grid = document.getElementById("hindi-catalogue-grid");
    if (!page || !grid) return;

    const searchInput = document.getElementById("hindi-catalogue-search");
    const sortSelect = document.getElementById("hindi-catalogue-sort");
    const countEl = document.getElementById("hindi-catalogue-count");
    const noteEl = document.getElementById("hindi-catalogue-note");
    let requestToken = 0;
    let debounceTimer = null;

    async function refresh() {
      const token = ++requestToken;
      const params = new URLSearchParams();
      params.set("view", "hindi-dubbed");
      params.set("perPage", "60");
      params.set("sort", sortSelect ? sortSelect.value : "az");
      const q = searchInput ? searchInput.value.trim() : "";
      if (q) params.set("q", q);

      const res = await api(`/api/browse?${params.toString()}`);
      if (token !== requestToken) return;
      let results = res.ok && res.data && Array.isArray(res.data.results) ? res.data.results : null;
      if (results && res.data.pageInfo?.lastPage > 1) {
        const pages = await Promise.all(Array.from({ length: res.data.pageInfo.lastPage - 1 }, (_, i) => {
          const pageParams = new URLSearchParams(params);
          pageParams.set("page", String(i + 2));
          return api(`/api/browse?${pageParams.toString()}`);
        }));
        if (token !== requestToken) return;
        if (pages.every((result) => result.ok && Array.isArray(result.data?.results))) {
          results = results.concat(...pages.map((result) => result.data.results));
        } else {
          results = null;
        }
      }
      if (!results) {
        if (noteEl) noteEl.textContent = "The Hindi shelf could not be refreshed — showing the saved list.";
        return;
      }
      grid.innerHTML = results.length
        ? results.map((t, i) => renderLiveCard(t, { eager: i < 6 })).join("")
        : `<div class="zoro-empty-state" style="grid-column: 1 / -1;">
             <h3 class="zoro-empty-state-title">No Hindi titles match</h3>
             <p class="zoro-empty-state-msg">Try a different search term, or <a href="/browse?view=hindi-dubbed">open the Hindi filter in Browse</a>.</p>
           </div>`;
      if (countEl) countEl.textContent = `(${results.length})`;
      if (noteEl) {
        noteEl.innerHTML = 'Hindi availability is confirmed per title and can vary by episode. <a href="/browse?view=hindi-dubbed">Open in Browse →</a>';
      }
    }

    if (sortSelect) {
      sortSelect.addEventListener("change", () => refresh());
    }
    if (searchInput) {
      searchInput.addEventListener("input", () => {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(refresh, 320);
      });
      searchInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          clearTimeout(debounceTimer);
          refresh();
        }
      });
    }
  }

  function initRequestAnimeModal() {
    const triggers = document.querySelectorAll("[data-request-anime]");
    if (!triggers.length) return;

    let modalEl = null;

    function ensureRequestModal() {
      if (modalEl) return modalEl;
      modalEl = document.getElementById("request-anime-modal");
      if (!modalEl) {
        modalEl = document.createElement("div");
        modalEl.id = "request-anime-modal";
        modalEl.className = "aizen-modal-backdrop";
        modalEl.setAttribute("aria-hidden", "true");
        modalEl.innerHTML = `
          <div class="aizen-modal-card request-modal-card" role="dialog" aria-modal="true" aria-labelledby="request-modal-title">
            <button class="modal-close-cross" id="request-modal-close" type="button" aria-label="Close">&times;</button>
            <h2 class="request-modal-title" id="request-modal-title">Request Anime</h2>
            <p class="request-modal-subtitle">Ask for a missing anime title to be added to AniFlick.</p>
            <div id="request-modal-msg" class="request-modal-msg" role="status" aria-live="polite"></div>
            <form id="request-anime-form" novalidate>
              <div class="input-field-group">
                <label for="request-anime-name">ANIME NAME <span class="request-required">*</span></label>
                <input id="request-anime-name" name="name" type="text" maxlength="200" placeholder="Enter the anime title" required>
              </div>
              <div class="input-field-group">
                <label for="request-anime-ref">REFERENCE URL</label>
                <input id="request-anime-ref" name="referenceUrl" type="url" maxlength="500" placeholder="Link to MAL / AniList if possible">
              </div>
              <div class="input-field-group">
                <label for="request-anime-details">DETAILS</label>
                <textarea id="request-anime-details" name="details" rows="3" maxlength="2000" placeholder="More details if possible"></textarea>
              </div>
              <button class="btn-zoro-primary btn-modal-submit" id="request-anime-submit" type="submit">Submit Request</button>
            </form>
          </div>
        `;
        document.body.appendChild(modalEl);
      }

      const closeBtn = modalEl.querySelector("#request-modal-close");
      const form = modalEl.querySelector("#request-anime-form");
      const nameInput = modalEl.querySelector("#request-anime-name");
      const refInput = modalEl.querySelector("#request-anime-ref");
      const detailsInput = modalEl.querySelector("#request-anime-details");
      const msgBox = modalEl.querySelector("#request-modal-msg");
      const submitBtn = modalEl.querySelector("#request-anime-submit");

      function setMsg(text, isError) {
        if (!msgBox) return;
        if (!text) {
          msgBox.textContent = "";
          msgBox.className = "request-modal-msg";
          return;
        }
        msgBox.textContent = text;
        msgBox.className = isError ? "request-modal-msg is-error" : "request-modal-msg is-success";
      }

      function closeModal() {
        modalEl.classList.remove("is-active");
        modalEl.setAttribute("aria-hidden", "true");
      }

      if (closeBtn) closeBtn.addEventListener("click", closeModal);
      modalEl.addEventListener("click", (e) => {
        if (e.target === modalEl) closeModal();
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && modalEl.classList.contains("is-active")) {
          closeModal();
        }
      });

      if (form) {
        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          setMsg("", false);

          const name = (nameInput ? nameInput.value : "").trim();
          const referenceUrl = (refInput ? refInput.value : "").trim();
          const details = (detailsInput ? detailsInput.value : "").trim();

          if (!name) {
            setMsg("Anime name is required.", true);
            if (nameInput) nameInput.focus();
            return;
          }
          if (name.length > 200) {
            setMsg("Anime name must be 200 characters or fewer.", true);
            if (nameInput) nameInput.focus();
            return;
          }
          if (referenceUrl) {
            let validRef = false;
            try {
              const parsed = new URL(referenceUrl);
              validRef = parsed.protocol === "http:" || parsed.protocol === "https:";
            } catch {
              validRef = false;
            }
            if (!validRef) {
              setMsg("Reference URL must be a valid http(s) URL.", true);
              if (refInput) refInput.focus();
              return;
            }
          }
          if (details.length > 2000) {
            setMsg("Details must be 2000 characters or fewer.", true);
            if (detailsInput) detailsInput.focus();
            return;
          }

          if (submitBtn) submitBtn.disabled = true;
          const res = await api("/api/requests", {
            method: "POST",
            body: { name, referenceUrl, details },
          });
          if (submitBtn) submitBtn.disabled = false;

          if (res.status === 401) {
            closeModal();
            openAuthModal("login");
            return;
          }

          if (res.ok && res.data && res.data.ok) {
            form.reset();
            setMsg("Your anime request has been submitted.", false);
          } else {
            const errMsg =
              (res.data && res.data.error && res.data.error.message) ||
              "Could not submit your request. Please try again.";
            setMsg(errMsg, true);
          }
        });
      }

      modalEl._resetMessage = () => setMsg("", false);
      return modalEl;
    }

    function openRequestModal() {
      const modal = ensureRequestModal();
      if (typeof modal._resetMessage === "function") modal._resetMessage();
      modal.classList.add("is-active");
      modal.setAttribute("aria-hidden", "false");
      const nameInput = modal.querySelector("#request-anime-name");
      if (nameInput) nameInput.focus();
    }

    triggers.forEach((trigger) => {
      trigger.addEventListener("click", async (e) => {
        e.preventDefault();
        if (authReadyPromise) {
          try {
            await authReadyPromise;
          } catch {}
        }
        if (!currentUser) {
          openAuthModal("login");
          return;
        }
        openRequestModal();
      });
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    initThemeToggle();
    initTitleLangToggle();
    initMobileDrawer();
    initSearch();
    initHomeShareBar();

    initSchedulePage();
    initHindiCataloguePage();

    const authReady = checkAuthSession();
    authReadyPromise = authReady;
    initRequestAnimeModal();
    initSpotlightSlider();
    initHomeCatalogColumns();
    initTopTenTabs();
    initMainCatalogGrid();
    initLiveRails();
    initGenresPage();
    initWatchPage();
    initDetailPage();
    document.querySelectorAll("[data-hindi-opening]").forEach((card) => {
      if (hindiFailed({
        tmdbId: Number(card.dataset.hindiOpening),
        tmdbSeason: Number(card.dataset.hindiSeason),
        tmdbEpisodeOffset: Number(card.dataset.hindiOffset),
        tmdbMovie: card.dataset.hindiMovie === "true",
      }, 1)) {
        card.querySelector(".badge-mini-multi-audio")?.replaceWith(document.createTextNode("Hindi unavailable in this session"));
      }
    });
    initGuestMyList();
    initAzList();

    authReady
      .then((authRes) => {
        try {
          initContinueWatchingRail();
        } catch (err) {
          console.error("Continue rail init failed:", err);
        }
        Promise.resolve(initProfilePage(authRes)).catch((err) => {
          console.error("Profile init failed:", err);
          markContentReady();
        });
        Promise.resolve(initSettingsPage(authRes)).catch((err) => {
          console.error("Settings init failed:", err);
          markContentReady();
        });
      })
      .catch((err) => {
        console.error("Auth bootstrap failed:", err);
        markContentReady();
      });

    const hasDynamicContent = !!(
      document.getElementById("zoro-main-grid") ||
      document.getElementById("spotlight-slider-container") ||
      document.getElementById("schedule-timeline-container") ||
      document.getElementById("zoro-video-stage") ||
      document.getElementById("detail-stage") ||
      document.getElementById("az-grid") ||
      document.getElementById("profile-page-root") ||
      document.getElementById("settings-page-root")
    );
    if (!hasDynamicContent) markContentReady();

    // Replay intro button if exists
    const replayBtn = document.getElementById("btn-replay-intro");
    if (replayBtn) replayBtn.addEventListener("click", () => initAizenIntro(true));

    // Random anime button
    const randomBtn = document.getElementById("btn-random-anime");
    if (randomBtn) {
      randomBtn.addEventListener("click", goToRandomAnime);
    }

    const backTop = document.createElement("button");
    backTop.type = "button";
    backTop.className = "back-to-top";
    backTop.setAttribute("aria-label", "Back to top");
    backTop.textContent = "↑";
    document.body.appendChild(backTop);
    const toggleBackTop = () => backTop.classList.toggle("is-visible", window.scrollY > 400);
    window.addEventListener("scroll", toggleBackTop, { passive: true });
    toggleBackTop();
    backTop.addEventListener("click", () => window.scrollTo({ top: 0, behavior: "smooth" }));

    document.querySelectorAll(".zoro-card-poster img").forEach((img, idx) => {
      if (idx < 8 && img.getAttribute("loading") === "lazy") {
        img.setAttribute("loading", "eager");
      }
      if (!img.getAttribute("data-fallback-src")) {
        img.setAttribute("data-fallback-src", LIVE_POSTER_FALLBACK);
      }
    });

    document.querySelectorAll(".js-footer-year").forEach((el) => {
      el.textContent = String(new Date().getFullYear());
    });

    // Header scroll background toggle
    const header = document.querySelector(".zoro-header");
    if (header) {
      window.addEventListener("scroll", () => {
        header.classList.toggle("scrolled", window.scrollY > 30);
      });
    }
  });
})();
