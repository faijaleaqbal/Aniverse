package me.vyapora.aniflick;

import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.appcompat.app.AppCompatActivity;

/** Watch: the 4 players (Zoko, TVplus, Vidstream-3 Hindi, Nxsha Hindi) + WebView. */
public class WatchActivity extends AppCompatActivity {
    private Title title;
    private int ep;
    private String player = Players.ZOKO;
    private String zokoTrack = "sub";

    private WebView webView;
    private ProgressBar progressBar;
    private FrameLayout fullscreenContainer;
    private View customView;
    private WebChromeClient.CustomViewCallback customViewCallback;
    private LinearLayout trackRow;
    private TextView epLabel;
    private Button btnPrev, btnNext;
    private Button[] playerBtns;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_watch);

        title = Title.fromJsonString(getIntent().getStringExtra("title"));
        ep = getIntent().getIntExtra("ep", 1);
        if (title == null) {
            finish();
            return;
        }

        ((TextView) findViewById(R.id.watch_title)).setText(title.displayTitle());
        findViewById(R.id.btn_back).setOnClickListener(v -> finish());

        webView = findViewById(R.id.webview);
        progressBar = findViewById(R.id.progress);
        fullscreenContainer = findViewById(R.id.fullscreen_container);

        // True 16:9 player, full width.
        FrameLayout playerContainer = findViewById(R.id.player_container);
        int screenW = getResources().getDisplayMetrics().widthPixels;
        ViewGroup.LayoutParams plp = playerContainer.getLayoutParams();
        plp.height = screenW * 9 / 16;
        playerContainer.setLayoutParams(plp);

        // Record the watch (feeds Continue Watching + History, like the website).
        if (Auth.isLoggedIn(this) && title.slug != null) {
            Api.postProgress(title.slug, ep, 0, getIntent().getIntExtra("duration", 0));
        }
        trackRow = findViewById(R.id.track_row);
        epLabel = findViewById(R.id.ep_label);
        btnPrev = findViewById(R.id.btn_prev);
        btnNext = findViewById(R.id.btn_next);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // Player embeds stay in the WebView; anything else opens in the browser.
                String host = request.getUrl().getHost();
                if (host != null && (host.endsWith("zokoanime.video")
                        || host.endsWith("embed.animetvplus.site")
                        || host.endsWith("blakiteapi.xyz")
                        || host.endsWith("nxsha.space"))) {
                    return false;
                }
                try {
                    startActivity(new android.content.Intent(
                            android.content.Intent.ACTION_VIEW, request.getUrl()));
                } catch (Exception ignored) {}
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                progressBar.setVisibility(View.VISIBLE);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                progressBar.setVisibility(View.GONE);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, android.webkit.WebResourceError error) {
                if (request.isForMainFrame()) {
                    Toast.makeText(WatchActivity.this, "Player failed to load — try another player.", Toast.LENGTH_SHORT).show();
                }
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (customView != null) {
                    callback.onCustomViewHidden();
                    return;
                }
                customView = view;
                customViewCallback = callback;
                fullscreenContainer.addView(view, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT));
                fullscreenContainer.setVisibility(View.VISIBLE);
                webView.setVisibility(View.GONE);
            }

            @Override
            public void onHideCustomView() {
                if (customView == null) return;
                fullscreenContainer.removeView(customView);
                fullscreenContainer.setVisibility(View.GONE);
                webView.setVisibility(View.VISIBLE);
                customView = null;
                if (customViewCallback != null) customViewCallback.onCustomViewHidden();
                customViewCallback = null;
            }

            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                progressBar.setProgress(newProgress);
            }
        });

        // Player buttons (names from Players.label).
        LinearLayout playerRow = findViewById(R.id.player_row);
        playerBtns = new Button[Players.ALL.length];
        for (int i = 0; i < Players.ALL.length; i++) {
            String pid = Players.ALL[i];
            Button b = new Button(this);
            b.setText(Players.label(pid));
            b.setTextSize(12);
            b.setAllCaps(false);
            b.setMinHeight(0);
            b.setMinimumHeight(0);
            b.setBackgroundResource(R.drawable.btn_player);
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0,
                    ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            lp.setMargins(3, 0, 3, 0);
            b.setLayoutParams(lp);
            b.setPadding(4, 18, 4, 18);
            final String id = pid;
            b.setOnClickListener(v -> selectPlayer(id));
            playerRow.addView(b);
            playerBtns[i] = b;
            // Hindi players hide when the title has no Hindi for them.
            if (Players.isHindi(pid) && !Players.hindiShown(title, pid)) {
                b.setVisibility(View.GONE);
            }
        }

        // Zoko track chips: Sub / Dub / H-Sub.
        Button trackSub = findViewById(R.id.track_sub);
        Button trackDub = findViewById(R.id.track_dub);
        Button trackHsub = findViewById(R.id.track_hsub);
        trackSub.setOnClickListener(v -> selectTrack("sub"));
        trackDub.setOnClickListener(v -> selectTrack("dub"));
        trackHsub.setOnClickListener(v -> selectTrack("hsub"));

        btnPrev.setOnClickListener(v -> {
            if (ep > 1) {
                ep--;
                loadCurrent();
            }
        });
        btnNext.setOnClickListener(v -> {
            if (title.episodes <= 0 || ep < title.episodes) {
                ep++;
                loadCurrent();
            } else {
                Toast.makeText(this, "This is the last episode.", Toast.LENGTH_SHORT).show();
            }
        });

        selectPlayer(Players.ZOKO);
    }

    private void selectPlayer(String id) {
        player = id;
        refreshPlayerButtons();
        loadCurrent();
    }

    private void selectTrack(String track) {
        zokoTrack = track;
        refreshTrackButtons();
        loadCurrent();
    }

    private void refreshPlayerButtons() {
        for (int i = 0; i < Players.ALL.length; i++) {
            Button b = playerBtns[i];
            boolean active = Players.ALL[i].equals(player);
            b.setBackgroundResource(active ? R.drawable.btn_player_active : R.drawable.btn_player);
            b.setTextColor(getResources().getColor(
                    active ? R.color.bg : R.color.text, null));
        }
        trackRow.setVisibility(Players.ZOKO.equals(player) ? View.VISIBLE : View.GONE);
        if (Players.ZOKO.equals(player)) refreshTrackButtons();
    }

    private void refreshTrackButtons() {
        int[] ids = {R.id.track_sub, R.id.track_dub, R.id.track_hsub};
        String[] tracks = {"sub", "dub", "hsub"};
        for (int i = 0; i < ids.length; i++) {
            Button b = findViewById(ids[i]);
            boolean active = tracks[i].equals(zokoTrack);
            b.setBackgroundResource(active ? R.drawable.btn_player_active : R.drawable.btn_player);
            b.setTextColor(getResources().getColor(
                    active ? R.color.bg : R.color.text, null));
        }
    }

    private void loadCurrent() {
        epLabel.setText("Episode " + ep + (title.episodes > 0 ? " / " + title.episodes : ""));
        btnPrev.setEnabled(ep > 1);
        btnNext.setEnabled(title.episodes <= 0 || ep < title.episodes);
        String url = Players.urlFor(player, title, ep, zokoTrack);
        if (url == null) {
            Toast.makeText(this, "This player isn't available for this title.", Toast.LENGTH_SHORT).show();
            return;
        }
        webView.loadUrl(url);
    }

    @Override
    public void onBackPressed() {
        if (customView != null) {
            webView.getWebChromeClient().onHideCustomView();
            return;
        }
        if (webView.canGoBack()) {
            webView.goBack();
            return;
        }
        super.onBackPressed();
    }
}
