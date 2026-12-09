package me.vyapora.aniflick;

import android.content.Intent;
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
import androidx.recyclerview.widget.RecyclerView;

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
    private EpStripAdapter stripAdapter;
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

        // The native embed does not expose verified playback progress.
        // Opening it must not overwrite a position saved on the web.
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

        selectPlayer(Players.defaultPlayer(title));
        setupEpisodeStrip();
        loadUpNext();
    }

    /** Native episode strip below the player (chips 1..N, current highlighted). */
    private void setupEpisodeStrip() {
        RecyclerView strip = findViewById(R.id.ep_strip);
        TextView stripLabel = findViewById(R.id.ep_strip_label);
        int total = title.episodes > 0 ? title.episodes : 1;
        strip.setLayoutManager(new androidx.recyclerview.widget.LinearLayoutManager(
                this, androidx.recyclerview.widget.LinearLayoutManager.HORIZONTAL, false));
        stripAdapter = new EpStripAdapter(total, ep, num -> {
            ep = num;
            loadCurrent();
        });
        strip.setAdapter(stripAdapter);
        stripLabel.setVisibility(View.VISIBLE);
        strip.setVisibility(View.VISIBLE);
    }

    /** Native "Up Next" suggestions below the player. */
    private void loadUpNext() {
        if (title.anilistId == null) return;
        Api.recommendations(title.anilistId, new Api.Callback<java.util.List<Title>>() {
            @Override public void onResult(java.util.List<Title> recs) {
                runOnUiThread(() -> {
                    if (recs == null || recs.isEmpty()) return;
                    android.widget.LinearLayout container = findViewById(R.id.upnext_container);
                    if (container.getChildCount() > 0) return;
                    View section = getLayoutInflater().inflate(R.layout.item_rail, container, false);
                    ((TextView) section.findViewById(R.id.rail_title)).setText("Up Next");
                    RecyclerView rv = section.findViewById(R.id.rail_list);
                    rv.setLayoutManager(new androidx.recyclerview.widget.LinearLayoutManager(
                            WatchActivity.this,
                            androidx.recyclerview.widget.LinearLayoutManager.HORIZONTAL, false));
                    rv.setAdapter(new PosterAdapter(recs, picked -> {
                        Intent i = new Intent(WatchActivity.this, DetailActivity.class);
                        i.putExtra("title", picked.toJsonString());
                        startActivity(i);
                    }));
                    container.addView(section);
                });
            }
            @Override public void onError(Exception e) { }
        });
    }

    private static class EpStripAdapter extends androidx.recyclerview.widget.RecyclerView.Adapter<EpStripAdapter.Holder> {
        private final int total;
        private int current;
        private final OnPick onPick;

        interface OnPick {
            void onPick(int ep);
        }

        EpStripAdapter(int total, int current, OnPick onPick) {
            this.total = total;
            this.current = current;
            this.onPick = onPick;
        }

        void setCurrent(int ep) {
            int old = current;
            current = ep;
            notifyItemChanged(old - 1);
            notifyItemChanged(current - 1);
        }

        @androidx.annotation.NonNull
        @Override
        public Holder onCreateViewHolder(@androidx.annotation.NonNull android.view.ViewGroup parent, int viewType) {
            View v = android.view.LayoutInflater.from(parent.getContext())
                    .inflate(R.layout.item_ep_chip, parent, false);
            return new Holder(v);
        }

        @Override
        public void onBindViewHolder(@androidx.annotation.NonNull Holder h, int position) {
            int num = position + 1;
            h.label.setText(String.valueOf(num));
            boolean active = num == current;
            h.label.setBackgroundResource(active ? R.drawable.btn_player_active : R.drawable.btn_player);
            h.label.setTextColor(h.itemView.getResources().getColor(
                    active ? R.color.bg : R.color.text, null));
            h.itemView.setOnClickListener(v -> {
                if (onPick != null) onPick.onPick(num);
            });
        }

        @Override
        public int getItemCount() {
            return total;
        }

        static class Holder extends androidx.recyclerview.widget.RecyclerView.ViewHolder {
            TextView label;

            Holder(View v) {
                super(v);
                label = (TextView) v;
            }
        }
    }

    private void selectPlayer(String id) {
        if (Players.urlFor(id, title, ep, zokoTrack) == null) {
            Toast.makeText(this, "This player isn't available for this title.", Toast.LENGTH_SHORT).show();
            return;
        }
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
        if (stripAdapter != null) stripAdapter.setCurrent(ep);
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
        super.onBackPressed();
    }

    @Override protected void onDestroy() {
        if (webView != null) {
            if (customView != null) webView.getWebChromeClient().onHideCustomView();
            webView.stopLoading();
            if (webView.getParent() instanceof android.view.ViewGroup) {
                ((android.view.ViewGroup) webView.getParent()).removeView(webView);
            }
            webView.destroy();
        }
        super.onDestroy();
    }
}
