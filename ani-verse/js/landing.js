(function () {
  "use strict";

  var SHARE_URL = "https://aniflick.duckdns.org";
  var SHARE_TITLE = "AniFlick - Watch Anime Online Free";
  var SHARE_TEXT = "Watch anime online free on AniFlick — Hindi dubbed, Sub & Dub, no sign-up required.";

  var btn = document.getElementById("landing-native-share");
  var feedback = document.getElementById("share-feedback");
  if (!btn) return;

  function showStatus(msg) {
    if (!feedback) return;
    feedback.textContent = msg;
    setTimeout(function () {
      if (feedback.textContent === msg) feedback.textContent = "";
    }, 2600);
  }

  btn.addEventListener("click", function () {
    if (navigator.share) {
      navigator
        .share({ title: SHARE_TITLE, text: SHARE_TEXT, url: SHARE_URL })
        .catch(function (err) {
          if (err && err.name === "AbortError") return;
          copyFallback();
        });
      return;
    }
    copyFallback();
  });

  function copyFallback() {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard
        .writeText(SHARE_URL)
        .then(function () {
          showStatus("Link copied to clipboard.");
        })
        .catch(function () {
          showStatus(SHARE_URL);
        });
    } else {
      showStatus(SHARE_URL);
    }
  }
})();
