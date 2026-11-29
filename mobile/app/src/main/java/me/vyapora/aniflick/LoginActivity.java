package me.vyapora.aniflick;

import android.os.Bundle;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.appcompat.app.AppCompatActivity;

/**
 * Sign in exactly like the website: the site's own login page in a WebView,
 * so email + password, Turnstile and Discord / MAL / AniList all work.
 * (Google blocks sign-in inside WebViews — use email or another provider.)
 * On success the site sets the av_session cookie; the app reads it back
 * from the WebView cookie jar and keeps it for API calls.
 */
public class LoginActivity extends AppCompatActivity {
    private WebView webView;
    private ProgressBar progress;
    private boolean done = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_login);

        findViewById(R.id.btn_back).setOnClickListener(v -> finish());
        progress = findViewById(R.id.progress);
        webView = findViewById(R.id.webview);

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                progress.setVisibility(View.VISIBLE);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                progress.setVisibility(View.GONE);
                checkSession();
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                // Keep site navigation in the WebView; anything else goes to the browser.
                if (url.startsWith(Api.BASE) || url.contains("aniflick.duckdns.org")
                        || url.contains("vyapora.me")) {
                    return false;
                }
                // OAuth providers + Turnstile challenges stay in the WebView too.
                if (url.contains("discord.com") || url.contains("myanimelist.net")
                        || url.contains("anilist.co") || url.contains("challenges.cloudflare.com")
                        || url.contains("accounts.google.com")) {
                    return false;
                }
                try {
                    startActivity(new android.content.Intent(
                            android.content.Intent.ACTION_VIEW, request.getUrl()));
                } catch (Exception ignored) {}
                return true;
            }
        });

        Button openSite = findViewById(R.id.btn_open_site);
        openSite.setOnClickListener(v -> webView.loadUrl(Api.BASE + "/login"));

        webView.loadUrl(Api.BASE + "/login");
    }

    private void checkSession() {
        if (done) return;
        String cookies = CookieManager.getInstance().getCookie(Api.BASE);
        String token = Auth.parseTokenFromCookies(cookies);
        if (token == null) return;
        done = true;
        Auth.saveToken(this, token);
        // Verify the session and fetch the user.
        Api.me(new Api.Callback<Api.MeResult>() {
            @Override public void onResult(Api.MeResult r) {
                runOnUiThread(() -> {
                    if (r.user != null) {
                        Auth.saveUser(LoginActivity.this, r.user);
                        Toast.makeText(LoginActivity.this,
                                "Welcome back, " + r.user.name, Toast.LENGTH_SHORT).show();
                        setResult(RESULT_OK);
                        finish();
                    } else {
                        done = false;
                        Toast.makeText(LoginActivity.this,
                                "Signed in, but couldn't load your profile. Try again.",
                                Toast.LENGTH_SHORT).show();
                    }
                });
            }
            @Override public void onError(Exception e) {
                runOnUiThread(() -> {
                    done = false;
                    Toast.makeText(LoginActivity.this,
                            "Signed in, but couldn't verify yet. Try again.",
                            Toast.LENGTH_SHORT).show();
                });
            }
        });
    }

    @Override
    public void onBackPressed() {
        if (webView.canGoBack()) {
            webView.goBack();
            return;
        }
        super.onBackPressed();
    }
}
