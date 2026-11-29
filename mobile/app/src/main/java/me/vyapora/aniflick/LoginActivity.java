package me.vyapora.aniflick;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.ProgressBar;
import android.widget.Toast;

import androidx.appcompat.app.AppCompatActivity;
import androidx.browser.customtabs.CustomTabsIntent;

import org.json.JSONObject;

/**
 * Sign in exactly like the website: the site's own login page in a WebView,
 * so email + password, Turnstile and Discord / MAL / AniList all work.
 *
 * Google uses a Chrome Custom Tab instead: Google blocks sign-in inside
 * WebViews, but allows it in a real browser tab. The app opens
 * /auth/google?app=1; the server's OAuth callback redirects to
 * aniflick://oauth?code=<one-time code> and the app exchanges the code
 * for a session at POST /api/auth/app-exchange.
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

        // Google via Custom Tab (WebView sign-in is blocked by Google).
        findViewById(R.id.btn_google).setOnClickListener(v -> {
            CustomTabsIntent tabs = new CustomTabsIntent.Builder().build();
            try {
                tabs.launchUrl(this, Uri.parse(Api.BASE + "/auth/google?app=1"));
            } catch (Exception e) {
                Toast.makeText(this, "Couldn't open the browser. Try email sign-in below.",
                        Toast.LENGTH_SHORT).show();
            }
        });

        // Deep link from the OAuth callback (aniflick://oauth?code=...).
        handleAppLink(getIntent());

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

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleAppLink(intent);
    }

    /** Exchange the one-time OAuth code for a session. */
    private void handleAppLink(Intent intent) {
        if (done || intent == null) return;
        Uri data = intent.getData();
        if (data == null) return;
        if (!"aniflick".equals(data.getScheme()) || !"oauth".equals(data.getHost())) return;
        String code = data.getQueryParameter("code");
        if (code == null || code.isEmpty()) return;
        done = true;
        progress.setVisibility(View.VISIBLE);
        try {
            JSONObject body = new JSONObject();
            body.put("code", code);
            Api.post("/api/auth/app-exchange", body, new Api.Callback<JSONObject>() {
                @Override public void onResult(JSONObject o) {
                    runOnUiThread(() -> {
                        try {
                            String token = o.optString("token", null);
                            Auth.User user = Auth.User.fromJson(o.optJSONObject("user"));
                            if (token == null || token.isEmpty() || user == null) {
                                throw new Exception("bad exchange response");
                            }
                            Auth.saveToken(LoginActivity.this, token);
                            Auth.saveUser(LoginActivity.this, user);
                            Toast.makeText(LoginActivity.this,
                                    "Welcome back, " + user.name, Toast.LENGTH_SHORT).show();
                            setResult(RESULT_OK);
                            finish();
                        } catch (Exception e) {
                            done = false;
                            progress.setVisibility(View.GONE);
                            Toast.makeText(LoginActivity.this,
                                    "Google login didn't finish. Please try again.",
                                    Toast.LENGTH_SHORT).show();
                        }
                    });
                }
                @Override public void onError(Exception e) {
                    runOnUiThread(() -> {
                        done = false;
                        progress.setVisibility(View.GONE);
                        Toast.makeText(LoginActivity.this,
                                "Google login didn't finish. Please try again.",
                                Toast.LENGTH_SHORT).show();
                    });
                }
            });
        } catch (Exception e) {
            done = false;
            progress.setVisibility(View.GONE);
        }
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
