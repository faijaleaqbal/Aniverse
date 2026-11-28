/**
 * AniFlick custom player — one unified HLS player for the watch page.
 *
 * Plays DIRECT stream URLs resolved server-side (GET /api/player/streams):
 * Hindi via Nitro/Vidstream-3, Japanese (Sub/Hard-sub) and English Dub via
 * Zoko. No third-party player iframes, no ads, no popups, no branding.
 * Audio switching lives INSIDE the player (one menu); server choice is gone.
 * TVplus stays only as a sandboxed iframe fallback when every direct stream
 * fails for an episode.
 *
 * Depends on HLS.js (vendored at js/vendor/hls.min.js, loaded before this
 * file). Safari falls back to native HLS. No other dependencies, no globals
 * from zoro-aizen.js — the watch page wires it up through callbacks.
 */
(function () {
  "use strict";

  var FALLBACK_ORDER = ["hi", "ja", "ja-hsub", "dub"];
  var LOAD_TIMEOUT_MS = 20000;
  var NEXT_EP_COUNTDOWN_S = 5;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function formatTime(s) {
    var sec = Math.floor(Math.max(0, s || 0));
    var m = Math.floor(sec / 60);
    var r = sec % 60;
    return String(m).padStart(2, "0") + ":" + String(r).padStart(2, "0");
  }

  /* Minimal SRT -> VTT conversion (opensubtitles SRT for the Hindi track). */
  function srtToVtt(srt) {
    var body = String(srt || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    var blocks = body.split(/\n\n+/);
    var out = ["WEBVTT", ""];
    blocks.forEach(function (b) {
      var lines = b.split("\n").filter(function (l) { return l.trim() !== ""; });
      if (!lines.length) return;
      var start = 0;
      if (/^\d+$/.test(lines[0].trim())) start = 1;
      if (lines.length <= start) return;
      var timing = lines[start].replace(/,/g, ".");
      if (!/-->/.test(timing)) return;
      out.push(timing);
      for (var i = start + 1; i < lines.length; i++) out.push(lines[i]);
      out.push("");
    });
    return out.join("\n");
  }

  function Player() {
    this.video = null;
    this.wrap = null;
    this.controls = null;
    this.hls = null;
    this.cb = {};
    this.payload = null;
    this.language = null;
    this.tried = {};
    this.loadToken = 0;
    this.loadTimer = null;
    this.playingEvidence = false;
    this.currentQuality = "auto";
    this.vidstreamQualities = null;
    this.speed = 1;
    this.subMode = "en";
    this.skipInfo = null;
    this.skipDone = false;
    this.autoplay = true;
    this.autoskip = true;
    this.autonext = true;
    this.hasNext = false;
    this.countdownTimer = null;
    this.countdownLeft = 0;
    this.subtitleTrackEl = null;
    this.subtitleBlobUrl = null;
    this.nativeHls = false;
    this.fallbackActive = false;
    this.fallbackFrame = null;
    this.volume = 1;
    try {
      var v = parseFloat(localStorage.getItem("av_player_volume") || "1");
      if (Number.isFinite(v) && v >= 0 && v <= 1) this.volume = v;
    } catch (e) {}
  }

  Player.prototype.init = function (video, wrap, callbacks) {
    this.video = video;
    this.wrap = wrap;
    this.cb = callbacks || {};
    var self = this;
    video.volume = this.volume;
    video.addEventListener("play", function () { self.onPlay(); });
    video.addEventListener("pause", function () { self.onPause(); });
    video.addEventListener("timeupdate", function () { self.onTime(); });
    video.addEventListener("loadedmetadata", function () { self.onMeta(); });
    video.addEventListener("ended", function () { self.onEnded(); });
    video.addEventListener("error", function () { self.onVideoError(); });
    video.addEventListener("click", function () {
      if (video.paused) self.play(); else self.pause();
    });
    this.buildControls();
    return this;
  };

  /* ------------------------------------------------ controls UI */
  Player.prototype.buildControls = function () {
    var self = this;
    var bar = el("div", "afp-controls");
    this.controls = bar;

    var playBtn = el("button", "afp-btn afp-play", "▶");
    playBtn.type = "button";
    playBtn.setAttribute("aria-label", "Play / pause");
    playBtn.addEventListener("click", function () {
      if (self.video.paused) self.play(); else self.pause();
    });
    this.playBtn = playBtn;

    var timeText = el("span", "afp-time", "00:00 / --:--");
    this.timeText = timeText;

    var seek = el("input", "afp-seek");
    seek.type = "range";
    seek.min = "0";
    seek.max = "1000";
    seek.value = "0";
    seek.step = "1";
    seek.setAttribute("aria-label", "Seek");
    seek.addEventListener("input", function () {
      var dur = self.video.duration || 0;
      if (dur > 0) {
        self.video.currentTime = (Number(seek.value) / 1000) * dur;
        self.updateSeekUi();
      }
    });
    this.seek = seek;

    var volBtn = el("button", "afp-btn afp-vol", "🔊");
    volBtn.type = "button";
    volBtn.setAttribute("aria-label", "Mute / unmute");
    volBtn.addEventListener("click", function () { self.toggleMute(); });
    this.volBtn = volBtn;

    var vol = el("input", "afp-vol-slider");
    vol.type = "range";
    vol.min = "0";
    vol.max = "100";
    vol.value = String(Math.round(this.volume * 100));
    vol.setAttribute("aria-label", "Volume");
    vol.addEventListener("input", function () {
      self.setVolume(Number(vol.value) / 100);
    });
    this.volSlider = vol;

    var spacer = el("span", "afp-spacer");

    var skipBtn = el("button", "afp-btn afp-skip", "Skip Intro »");
    skipBtn.type = "button";
    skipBtn.hidden = true;
    skipBtn.addEventListener("click", function () { self.doSkip(); });
    this.skipBtn = skipBtn;

    var audioBtn = this.menuButton("Audio", "afp-audio-btn");
    var subsBtn = this.menuButton("CC", "afp-subs-btn");
    var qualityBtn = this.menuButton("Auto", "afp-quality-btn");
    var speedBtn = this.menuButton("1×", "afp-speed-btn");
    this.audioBtn = audioBtn;
    this.subsBtn = subsBtn;
    this.qualityBtn = qualityBtn;
    this.speedBtn = speedBtn;

    var fsBtn = el("button", "afp-btn afp-fs", "⛶");
    fsBtn.type = "button";
    fsBtn.setAttribute("aria-label", "Fullscreen");
    fsBtn.addEventListener("click", function () { self.toggleFullscreen(); });
    this.fsBtn = fsBtn;

    var menu = el("div", "afp-menu");
    menu.hidden = true;
    this.menu = menu;

    bar.appendChild(playBtn);
    bar.appendChild(timeText);
    bar.appendChild(seek);
    bar.appendChild(volBtn);
    bar.appendChild(vol);
    bar.appendChild(spacer);
    bar.appendChild(skipBtn);
    bar.appendChild(audioBtn);
    bar.appendChild(subsBtn);
    bar.appendChild(qualityBtn);
    bar.appendChild(speedBtn);
    bar.appendChild(fsBtn);
    bar.appendChild(menu);

    var center = el("button", "afp-center-play", "▶");
    center.type = "button";
    center.setAttribute("aria-label", "Play");
    center.addEventListener("click", function () { self.play(); });
    this.centerPlay = center;

    var countdown = el("div", "afp-next");
    countdown.hidden = true;
    var cdText = el("span", "afp-next-text", "");
    var cdPlay = el("button", "afp-btn afp-next-play", "Play now");
    cdPlay.type = "button";
    var cdCancel = el("button", "afp-btn afp-next-cancel", "Cancel");
    cdCancel.type = "button";
    cdPlay.addEventListener("click", function () { self.cancelCountdown(true); });
    cdCancel.addEventListener("click", function () { self.cancelCountdown(false); });
    countdown.appendChild(cdText);
    countdown.appendChild(cdPlay);
    countdown.appendChild(cdCancel);
    this.countdownEl = countdown;
    this.countdownText = cdText;

    this.wrap.appendChild(center);
    this.wrap.appendChild(countdown);
    this.wrap.appendChild(bar);

    document.addEventListener("click", function (e) {
      if (self.menu && !self.menu.hidden && !bar.contains(e.target)) self.closeMenu();
    });
  };

  Player.prototype.menuButton = function (label, cls) {
    var self = this;
    var b = el("button", "afp-btn " + cls, label);
    b.type = "button";
    b.addEventListener("click", function (e) {
      e.stopPropagation();
      self.toggleMenu(cls);
    });
    return b;
  };

  Player.prototype.toggleMenu = function (kind) {
    if (!this.menu.hidden && this.menu.dataset.kind === kind) {
      this.closeMenu();
      return;
    }
    if (kind === "afp-audio-btn") this.renderAudioMenu();
    else if (kind === "afp-subs-btn") this.renderSubsMenu();
    else if (kind === "afp-quality-btn") this.renderQualityMenu();
    else if (kind === "afp-speed-btn") this.renderSpeedMenu();
    this.menu.dataset.kind = kind;
    this.menu.hidden = false;
  };

  Player.prototype.closeMenu = function () {
    if (this.menu) this.menu.hidden = true;
  };

  Player.prototype.menuItem = function (label, active, onClick) {
    var item = el("button", "afp-menu-item" + (active ? " active" : ""), (active ? "✓ " : "") + label);
    item.type = "button";
    item.addEventListener("click", function () {
      onClick();
    });
    return item;
  };

  Player.prototype.renderAudioMenu = function () {
    var self = this;
    this.menu.innerHTML = "";
    this.menu.appendChild(el("div", "afp-menu-title", "Audio"));
    var langs = (this.payload && this.payload.languages) || [];
    if (!langs.length) {
      this.menu.appendChild(el("div", "afp-menu-empty", "No audio tracks"));
      return;
    }
    langs.forEach(function (l) {
      self.menu.appendChild(self.menuItem(l.label, l.id === self.language, function () {
        self.closeMenu();
        self.setLanguage(l.id);
      }));
    });
    // Native multi-audio renditions inside the loaded HLS stream (e.g. the
    // Nitro master may carry several audio groups): offer them too, without
    // a reload, deduped against the language list.
    if (this.hls && this.hls.audioTracks && this.hls.audioTracks.length > 1) {
      var seen = {};
      langs.forEach(function (l) { seen[l.label.toLowerCase()] = true; });
      this.hls.audioTracks.forEach(function (t, i) {
        var name = String((t && t.name) || ("Audio " + (i + 1)));
        if (seen[name.toLowerCase()]) return;
        self.menu.appendChild(self.menuItem(name, self.hls.audioTrack === i, function () {
          self.closeMenu();
          try { self.hls.audioTrack = i; } catch (e) {}
        }));
      });
    }
  };

  Player.prototype.renderSubsMenu = function () {
    var self = this;
    this.menu.innerHTML = "";
    this.menu.appendChild(el("div", "afp-menu-title", "Subtitles"));
    var hasEn = !!this.currentSubtitle();
    this.menu.appendChild(this.menuItem("Off", this.subMode === "off", function () {
      self.closeMenu();
      self.setSubtitles("off");
    }));
    if (hasEn) {
      this.menu.appendChild(this.menuItem("English", this.subMode === "en", function () {
        self.closeMenu();
        self.setSubtitles("en");
      }));
    } else {
      this.menu.appendChild(el("div", "afp-menu-empty", "No subtitles for this audio"));
    }
  };

  Player.prototype.renderQualityMenu = function () {
    var self = this;
    this.menu.innerHTML = "";
    this.menu.appendChild(el("div", "afp-menu-title", "Quality"));
    if (this.vidstreamQualities) {
      this.menu.appendChild(this.menuItem("Auto (" + (this.vidstreamDefault || "best") + ")", this.currentQuality === "auto", function () {
        self.closeMenu();
        self.setQuality("auto");
      }));
      this.vidstreamQualities.forEach(function (q) {
        self.menu.appendChild(self.menuItem(q.label, self.currentQuality === q.label, function () {
          self.closeMenu();
          self.setQuality(q.label);
        }));
      });
      return;
    }
    if (this.hls && this.hls.levels && this.hls.levels.length > 1) {
      this.menu.appendChild(this.menuItem("Auto", this.hls.autoLevelEnabled, function () {
        self.closeMenu();
        self.setQuality("auto");
      }));
      var seen = {};
      this.hls.levels.forEach(function (lv, i) {
        var label = (lv.height ? lv.height + "p" : (lv.bitrate ? Math.round(lv.bitrate / 1000) + " kbps" : "Level " + i));
        if (seen[label]) return;
        seen[label] = true;
        self.menu.appendChild(self.menuItem(label, !self.hls.autoLevelEnabled && self.hls.currentLevel === i, function () {
          self.closeMenu();
          self.setQuality(i);
        }));
      });
      return;
    }
    this.menu.appendChild(el("div", "afp-menu-empty", "Quality is automatic for this stream"));
  };

  Player.prototype.renderSpeedMenu = function () {
    var self = this;
    this.menu.innerHTML = "";
    this.menu.appendChild(el("div", "afp-menu-title", "Speed"));
    [0.5, 0.75, 1, 1.25, 1.5, 2].forEach(function (v) {
      self.menu.appendChild(self.menuItem(v + "×", self.speed === v, function () {
        self.closeMenu();
        self.setSpeed(v);
      }));
    });
  };

  /* ------------------------------------------------ loading */
  Player.prototype.languageOrder = function () {
    var langs = (this.payload && this.payload.languages) || [];
    var ids = langs.map(function (l) { return l.id; });
    var ordered = [];
    FALLBACK_ORDER.forEach(function (id) { if (ids.indexOf(id) >= 0) ordered.push(id); });
    ids.forEach(function (id) { if (ordered.indexOf(id) < 0) ordered.push(id); });
    /* Embed fallbacks (nxsha) play in a third-party iframe: try every
       direct stream first, the embed last — even if it is Hindi. */
    var byId = {};
    langs.forEach(function (l) { byId[l.id] = l; });
    var direct = ordered.filter(function (id) { return !byId[id] || byId[id].source !== "nxsha-embed"; });
    var embed = ordered.filter(function (id) { return byId[id] && byId[id].source === "nxsha-embed"; });
    return direct.concat(embed);
  };

  Player.prototype.languageEntry = function (langId) {
    var langs = (this.payload && this.payload.languages) || [];
    for (var i = 0; i < langs.length; i++) if (langs[i].id === langId) return langs[i];
    return null;
  };

  Player.prototype.streamFor = function (langId) {
    if (!this.payload || !this.payload.streams) return null;
    var s = this.payload.streams;
    if (langId === "hi") {
      if (s.nitro && s.nitro.masterUrl) return { kind: "hls", url: s.nitro.masterUrl, skip: null };
      if (s.vidstream3 && s.vidstream3.qualities && s.vidstream3.qualities.length) {
        return { kind: "vidstream3", qualities: s.vidstream3.qualities, def: s.vidstream3.defaultLabel };
      }
      /* No direct Hindi stream: the endpoint may offer the nxsha embed
         page instead (server cannot resolve Nitro from a datacenter IP).
         The embed plays in a sandboxed iframe, tried only after every
         direct language (see languageOrder). */
      var entry = this.languageEntry("hi");
      if (entry && entry.embedUrl) return { kind: "embed", embedUrl: entry.embedUrl };
      return null;
    }
    if (langId === "ja") return s.zokoSub ? { kind: "hls", url: s.zokoSub.masterUrl, skip: s.zokoSub.skip } : null;
    if (langId === "ja-hsub") return s.zokoHsub ? { kind: "hls", url: s.zokoHsub.masterUrl, skip: s.zokoHsub.skip } : null;
    if (langId === "dub") return s.zokoDub ? { kind: "hls", url: s.zokoDub.masterUrl, skip: s.zokoDub.skip } : null;
    return null;
  };

  Player.prototype.load = function (payload, opts) {
    opts = opts || {};
    this.payload = payload;
    this.loadToken++;
    this.tried = {};
    this.skipDone = false;
    this.playingEvidence = false;
    this.autoplay = opts.autoplay !== false;
    this.autoskip = opts.autoskip !== false;
    this.autonext = opts.autonext !== false;
    this.hasNext = !!opts.hasNext;
    this.resumeTime = Math.max(0, Math.floor(opts.resumeTime || 0));
    var preferred = opts.language || (payload && payload.defaultLanguage) || null;
    var order = this.languageOrder();
    var first = preferred && order.indexOf(preferred) >= 0 ? preferred : order[0];
    this.hideFallback();
    this.cancelCountdown(false, true);
    if (this.cb.onLoading) this.cb.onLoading();
    if (first) this.tryLanguage(first, this.resumeTime);
    else this.failAll("No playable stream for this episode.");
  };

  Player.prototype.tryLanguage = function (langId, startTime) {
    var self = this;
    var stream = this.streamFor(langId);
    if (!stream) {
      this.tried[langId] = true;
      this.tryNext(startTime);
      return;
    }
    this.tried[langId] = true;
    this.language = langId;
    this.skipInfo = stream.skip || null;
    this.vidstreamQualities = stream.kind === "vidstream3" ? stream.qualities : null;
    this.vidstreamDefault = stream.kind === "vidstream3" ? stream.def : null;
    this.currentQuality = "auto";
    if (this.cb.onLanguageChange) this.cb.onLanguageChange(langId);
    this.updateQualityButton();
    if (this.cb.onFallbackNotice && Object.keys(this.tried).length > 1) {
      this.cb.onFallbackNotice("Switched audio to " + this.languageLabel(langId) + ".");
    }
    if (stream.kind === "embed") {
      /* Hindi via the third-party embed page: show it sandboxed, with a
         plain toast (the embed has its own player UI and may show ads). */
      if (this.cb.onFallbackNotice) this.cb.onFallbackNotice("Hindi plays in the external player for this title.");
      this.showFallback(stream.embedUrl, "Nxsha player (Hindi)");
      return;
    }
    /* A direct stream after an embed fallback: put the iframe away first. */
    this.hideFallback();
    var url = stream.kind === "vidstream3"
      ? this.pickVidstreamQuality(stream.qualities, stream.def)
      : stream.url;
    this.attachSource(url, startTime);
  };

  Player.prototype.pickVidstreamQuality = function (qualities, def) {
    if (this.currentQuality !== "auto") {
      var q = qualities.filter(function (x) { return x.label === this.currentQuality; }, this)[0];
      if (q) return q.url;
    }
    var d = qualities.filter(function (x) { return x.label === def; })[0];
    return (d || qualities[qualities.length - 1]).url;
  };

  Player.prototype.languageLabel = function (langId) {
    var langs = (this.payload && this.payload.languages) || [];
    for (var i = 0; i < langs.length; i++) if (langs[i].id === langId) return langs[i].label;
    return langId;
  };

  Player.prototype.tryNext = function (startTime) {
    var order = this.languageOrder();
    for (var i = 0; i < order.length; i++) {
      if (!this.tried[order[i]]) {
        this.tryLanguage(order[i], startTime);
        return;
      }
    }
    this.tryFallback(startTime);
  };

  Player.prototype.tryFallback = function (startTime) {
    var fb = this.payload && this.payload.tvplusFallback;
    if (fb && fb.embedUrl && !this.tried.tvplus) {
      this.tried.tvplus = true;
      if (this.cb.onFallbackNotice) this.cb.onFallbackNotice("Switched to the backup player.");
      this.showFallback(fb.embedUrl);
      return;
    }
    this.failAll("This episode could not be loaded on any player.");
  };

  Player.prototype.failAll = function (message) {
    this.clearLoadTimer();
    if (this.cb.onError) this.cb.onError(message);
  };

  Player.prototype.attachSource = function (url, startTime) {
    var self = this;
    var token = this.loadToken;
    this.clearLoadTimer();
    this.playingEvidence = false;
    this.destroyHls();
    this.setSubtitleTrack();
    var video = this.video;
    this.armLoadTimer(token);

    var startAt = function () {
      if (startTime > 0) {
        try { video.currentTime = startTime; } catch (e) {}
      }
      if (self.autoplay) {
        var p = video.play();
        if (p && p.catch) p.catch(function () {});
      }
    };

    if (window.Hls && window.Hls.isSupported()) {
      var hls = new window.Hls({ maxBufferLength: 30, enableWorker: true });
      this.hls = hls;
      hls.on(window.Hls.Events.ERROR, function (event, data) {
        if (token !== self.loadToken) return;
        if (!data || !data.fatal) return;
        if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) {
          try { hls.recoverMediaError(); return; } catch (e) {}
        }
        self.onStreamFatal();
      });
      hls.on(window.Hls.Events.MANIFEST_PARSED, function () {
        if (token !== self.loadToken) return;
        self.updateQualityButton();
        startAt();
      });
      hls.loadSource(url);
      hls.attachMedia(video);
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
      this.nativeHls = true;
      video.src = url;
      video.addEventListener("loadedmetadata", function onMeta() {
        video.removeEventListener("loadedmetadata", onMeta);
        if (token !== self.loadToken) return;
        startAt();
      });
    } else {
      this.onStreamFatal();
    }
  };

  Player.prototype.armLoadTimer = function (token) {
    var self = this;
    this.clearLoadTimer();
    this.loadTimer = setTimeout(function () {
      if (token !== self.loadToken) return;
      if (!self.playingEvidence) self.onStreamFatal();
    }, LOAD_TIMEOUT_MS);
  };

  Player.prototype.clearLoadTimer = function () {
    if (this.loadTimer) { clearTimeout(this.loadTimer); this.loadTimer = null; }
  };

  Player.prototype.onStreamFatal = function () {
    this.clearLoadTimer();
    this.destroyHls();
    var pos = 0;
    try { pos = Math.floor(this.video.currentTime || 0); } catch (e) {}
    this.tryNext(pos);
  };

  Player.prototype.destroyHls = function () {
    if (this.hls) {
      try { this.hls.destroy(); } catch (e) {}
      this.hls = null;
    }
    this.nativeHls = false;
    try { this.video.removeAttribute("src"); this.video.load(); } catch (e) {}
  };

  /* ------------------------------------------------ events */
  Player.prototype.onPlay = function () {
    this.playingEvidence = true;
    this.clearLoadTimer();
    this.playBtn.textContent = "❚❚";
    this.centerPlay.style.display = "none";
    if (this.cb.onPlay) this.cb.onPlay();
  };

  Player.prototype.onPause = function () {
    this.playBtn.textContent = "▶";
    if (!this.video.ended) this.centerPlay.style.display = "";
    if (this.cb.onPause) this.cb.onPause();
  };

  Player.prototype.onMeta = function () {
    this.updateQualityButton();
    if (this.cb.onMeta) this.cb.onMeta(this.video.duration || 0);
    this.applySubtitles();
    this.updateSeekUi();
  };

  Player.prototype.onTime = function () {
    var v = this.video;
    var cur = v.currentTime || 0;
    var dur = v.duration || 0;
    this.updateSeekUi();
    this.updateSkipButton(cur);
    if (this.autoskip && !this.skipDone) this.maybeAutoSkip(cur);
    if (this.cb.onTime) this.cb.onTime(cur, dur);
  };

  Player.prototype.onEnded = function () {
    this.clearLoadTimer();
    this.centerPlay.style.display = "";
    if (this.autonext && this.hasNext) {
      this.startCountdown();
      return;
    }
    if (this.cb.onEnded) this.cb.onEnded();
  };

  Player.prototype.onVideoError = function () {
    if (!this.video.src && !this.hls) return;
    if (this.video.error && this.video.error.code === 4) this.onStreamFatal();
  };

  Player.prototype.updateSeekUi = function () {
    var v = this.video;
    var cur = v.currentTime || 0;
    var dur = v.duration || 0;
    if (this.seek) {
      this.seek.value = dur > 0 ? String(Math.round((cur / dur) * 1000)) : "0";
    }
    if (this.timeText) {
      this.timeText.textContent = formatTime(cur) + " / " + (dur > 0 ? formatTime(dur) : "--:--");
    }
  };

  /* ------------------------------------------------ skip intro */
  Player.prototype.normalizeSkip = function (skip) {
    if (!skip || typeof skip !== "object") return null;
    var intro = skip.intro || null;
    var outro = skip.outro || null;
    function seg(x) {
      if (!x) return null;
      if (typeof x.start === "number" && typeof x.end === "number") return { start: x.start, end: x.end };
      if (typeof x.from === "number" && typeof x.to === "number") return { start: x.from, end: x.to };
      if (Array.isArray(x) && x.length >= 2) return { start: Number(x[0]), end: Number(x[1]) };
      return null;
    }
    var i = seg(intro);
    var o = seg(outro);
    if (!i && !o) return null;
    return { intro: i, outro: o };
  };

  Player.prototype.updateSkipButton = function (cur) {
    if (!this.skipBtn) return;
    var norm = this.normalizeSkip(this.skipInfo);
    if (!norm) { this.skipBtn.hidden = true; return; }
    var inIntro = norm.intro && cur >= norm.intro.start && cur < norm.intro.end;
    var inOutro = norm.outro && cur >= norm.outro.start && cur < norm.outro.end;
    if (inIntro) {
      this.skipBtn.hidden = false;
      this.skipBtn.textContent = "Skip Intro »";
      this.skipBtn.dataset.seg = "intro";
    } else if (inOutro) {
      this.skipBtn.hidden = false;
      this.skipBtn.textContent = "Skip Outro »";
      this.skipBtn.dataset.seg = "outro";
    } else {
      this.skipBtn.hidden = true;
    }
  };

  Player.prototype.doSkip = function () {
    var norm = this.normalizeSkip(this.skipInfo);
    if (!norm) return;
    var cur = this.video.currentTime || 0;
    if (norm.intro && cur >= norm.intro.start && cur < norm.intro.end) {
      this.skipDone = true;
      this.video.currentTime = norm.intro.end;
      if (this.cb.onSkipped) this.cb.onSkipped("intro");
    } else if (norm.outro && cur >= norm.outro.start && cur < norm.outro.end) {
      this.skipDone = true;
      this.video.currentTime = norm.outro.end;
      if (this.cb.onSkipped) this.cb.onSkipped("outro");
    }
    this.updateSkipButton(this.video.currentTime || 0);
  };

  Player.prototype.maybeAutoSkip = function (cur) {
    var norm = this.normalizeSkip(this.skipInfo);
    if (!norm || !norm.intro) return;
    if (cur >= norm.intro.start && cur < norm.intro.end) {
      this.skipDone = true;
      this.video.currentTime = norm.intro.end;
      if (this.cb.onSkipped) this.cb.onSkipped("intro");
    }
  };

  /* ------------------------------------------------ language / quality / speed / subs */
  Player.prototype.setLanguage = function (langId) {
    if (!langId || langId === this.language) return;
    var order = this.languageOrder();
    if (order.indexOf(langId) < 0) return;
    var pos = 0;
    try { pos = Math.floor(this.video.currentTime || 0); } catch (e) {}
    this.loadToken++;
    this.destroyHls();
    this.tryLanguage(langId, pos);
  };

  Player.prototype.setQuality = function (q) {
    var pos = 0;
    try { pos = Math.floor(this.video.currentTime || 0); } catch (e) {}
    if (this.vidstreamQualities) {
      this.currentQuality = q;
      var url = q === "auto"
        ? this.pickVidstreamQuality(this.vidstreamQualities, this.vidstreamDefault)
        : (this.vidstreamQualities.filter(function (x) { return x.label === q; })[0] || {}).url;
      if (!url) return;
      this.loadToken++;
      this.attachSource(url, pos);
      this.updateQualityButton();
      return;
    }
    if (!this.hls) return;
    if (q === "auto") {
      this.hls.nextLevel = -1;
      this.currentQuality = "auto";
    } else {
      this.hls.nextLevel = q;
      this.currentQuality = q;
    }
    this.updateQualityButton();
  };

  Player.prototype.updateQualityButton = function () {
    if (!this.qualityBtn) return;
    if (this.vidstreamQualities) {
      this.qualityBtn.textContent = this.currentQuality === "auto" ? "Auto" : this.currentQuality;
      return;
    }
    if (this.hls && this.hls.levels && this.hls.levels.length > 1) {
      if (this.hls.autoLevelEnabled || this.currentQuality === "auto") this.qualityBtn.textContent = "Auto";
      else {
        var lv = this.hls.levels[this.hls.currentLevel];
        this.qualityBtn.textContent = lv && lv.height ? lv.height + "p" : "Auto";
      }
      return;
    }
    this.qualityBtn.textContent = "Auto";
  };

  Player.prototype.setSpeed = function (v) {
    this.speed = v;
    try { this.video.playbackRate = v; } catch (e) {}
    if (this.speedBtn) this.speedBtn.textContent = v + "×";
  };

  Player.prototype.currentSubtitle = function () {
    var langs = (this.payload && this.payload.languages) || [];
    for (var i = 0; i < langs.length; i++) {
      if (langs[i].id === this.language) return langs[i].subtitles || null;
    }
    return null;
  };

  Player.prototype.setSubtitles = function (mode) {
    this.subMode = mode;
    this.applySubtitles();
  };

  Player.prototype.setSubtitleTrack = function () {
    if (this.subtitleTrackEl) {
      try { this.subtitleTrackEl.remove(); } catch (e) {}
      this.subtitleTrackEl = null;
    }
    if (this.subtitleBlobUrl) {
      try { URL.revokeObjectURL(this.subtitleBlobUrl); } catch (e) {}
      this.subtitleBlobUrl = null;
    }
  };

  Player.prototype.applySubtitles = function () {
    var self = this;
    this.setSubtitleTrack();
    if (this.subMode === "off") return;
    var sub = this.currentSubtitle();
    if (!sub || !sub.src) return;
    function attach(url) {
      var track = document.createElement("track");
      track.kind = "subtitles";
      track.label = sub.label || "English";
      track.srclang = sub.lang || "en";
      track.src = url;
      track.default = true;
      self.video.appendChild(track);
      self.subtitleTrackEl = track;
      track.addEventListener("load", function () {
        try {
          var tt = self.video.textTracks;
          for (var i = 0; i < tt.length; i++) tt[i].mode = tt[i].label === track.label ? "showing" : "disabled";
        } catch (e) {}
      });
    }
    if (sub.format === "srt") {
      fetch(sub.src, { mode: "cors" })
        .then(function (r) { if (!r.ok) throw new Error("sub fetch " + r.status); return r.text(); })
        .then(function (srt) {
          if (self.subMode === "off") return;
          var vtt = srtToVtt(srt);
          self.subtitleBlobUrl = URL.createObjectURL(new Blob([vtt], { type: "text/vtt" }));
          attach(self.subtitleBlobUrl);
        })
        .catch(function () { /* subtitles stay off for this audio */ });
      return;
    }
    attach(sub.src);
  };

  /* ------------------------------------------------ transport */
  Player.prototype.play = function () {
    var p = this.video.play();
    if (p && p.catch) p.catch(function () {});
  };

  Player.prototype.pause = function () { this.video.pause(); };

  Player.prototype.seek = function (t) {
    try { this.video.currentTime = Math.max(0, t); } catch (e) {}
  };

  Player.prototype.getCurrentTime = function () {
    try { return this.video.currentTime || 0; } catch (e) { return 0; }
  };

  Player.prototype.getDuration = function () {
    try { return this.video.duration || 0; } catch (e) { return 0; }
  };

  Player.prototype.isPaused = function () { return this.video.paused; };

  Player.prototype.setVolume = function (v) {
    this.volume = Math.max(0, Math.min(1, v));
    this.video.volume = this.volume;
    this.video.muted = this.volume === 0;
    if (this.volSlider) this.volSlider.value = String(Math.round(this.volume * 100));
    this.volBtn.textContent = this.volume === 0 ? "🔇" : "🔊";
    try { localStorage.setItem("av_player_volume", String(this.volume)); } catch (e) {}
  };

  Player.prototype.toggleMute = function () {
    if (this.video.muted || this.volume === 0) {
      this.setVolume(this.volume > 0 ? this.volume : 0.8);
      this.video.muted = false;
    } else {
      this.video.muted = true;
      this.volBtn.textContent = "🔇";
    }
  };

  Player.prototype.toggleFullscreen = function () {
    var target = this.wrap || this.video;
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      if (document.exitFullscreen) document.exitFullscreen();
      else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
      return;
    }
    if (target.requestFullscreen) target.requestFullscreen();
    else if (target.webkitRequestFullscreen) target.webkitRequestFullscreen();
    else if (target.mozRequestFullScreen) target.mozRequestFullScreen();
  };

  Player.prototype.syncSettings = function (settings) {
    if (!settings) return;
    this.autoplay = settings.autoplay !== false;
    this.autoskip = settings.autoskip !== false;
    this.autonext = settings.autonext !== false;
  };

  /* ------------------------------------------------ next-ep countdown */
  Player.prototype.startCountdown = function () {
    var self = this;
    this.countdownLeft = NEXT_EP_COUNTDOWN_S;
    this.countdownEl.hidden = false;
    this.updateCountdownText();
    this.countdownTimer = setInterval(function () {
      self.countdownLeft--;
      if (self.countdownLeft <= 0) {
        self.cancelCountdown(true);
        return;
      }
      self.updateCountdownText();
    }, 1000);
  };

  Player.prototype.updateCountdownText = function () {
    this.countdownText.textContent = "Next episode in " + this.countdownLeft + "s…";
  };

  Player.prototype.cancelCountdown = function (playNow, silent) {
    if (this.countdownTimer) { clearInterval(this.countdownTimer); this.countdownTimer = null; }
    this.countdownEl.hidden = true;
    // Only "Play now" (or the countdown reaching zero) advances. Cancel and
    // silent teardown (new episode load / destroy) just hide the card.
    if (playNow && this.cb.onEnded) this.cb.onEnded();
  };

  /* ------------------------------------------------ TVplus iframe fallback */
  Player.prototype.showFallback = function (embedUrl, title) {
    var self = this;
    this.hideFallback();
    this.fallbackActive = true;
    var frame = document.getElementById("zoko-embed-frame");
    if (!frame) return;
    frame.style.display = "";
    frame.setAttribute("sandbox", "allow-scripts allow-forms allow-presentation");
    frame.title = title || "TVplus player";
    frame.addEventListener("load", function onLoad() {
      frame.removeEventListener("load", onLoad);
      if (!self.fallbackActive) return;
      self.playingEvidence = true;
      self.clearLoadTimer();
      if (self.cb.onReady) self.cb.onReady();
    });
    frame.src = embedUrl;
    this.fallbackFrame = frame;
    if (this.video) this.video.style.display = "none";
    if (this.controls) this.controls.style.display = "none";
    if (this.centerPlay) this.centerPlay.style.display = "none";
  };

  Player.prototype.hideFallback = function () {
    if (!this.fallbackActive && !this.fallbackFrame) return;
    this.fallbackActive = false;
    var frame = this.fallbackFrame || document.getElementById("zoko-embed-frame");
    if (frame) {
      frame.style.display = "none";
      try { frame.src = "about:blank"; } catch (e) {}
      frame.removeAttribute("sandbox");
    }
    this.fallbackFrame = null;
    if (this.video) this.video.style.display = "";
    if (this.controls) this.controls.style.display = "";
  };

  Player.prototype.destroy = function () {
    this.loadToken++;
    this.clearLoadTimer();
    this.cancelCountdown(false, true);
    this.destroyHls();
    this.hideFallback();
    this.setSubtitleTrack();
  };

  window.AniFlickPlayer = new Player();
})();
