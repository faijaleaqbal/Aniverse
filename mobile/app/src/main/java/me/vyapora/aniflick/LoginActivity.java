package me.vyapora.aniflick;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.appcompat.app.AppCompatActivity;
import androidx.browser.customtabs.CustomTabsIntent;

import org.json.JSONObject;

/**
 * Native sign-in screen: real Android email/password fields and a native
 * button. The only web piece is the tiny Turnstile bot-check box — the app
 * embeds the site's minimal /turnstile-widget page in a small WebView and
 * gets the token back through a JS interface, then posts the credentials
 * straight to /api/auth/login (or /api/auth/register) itself.
 *
 * Google still uses a Chrome Custom Tab (Google blocks sign-in inside
 * WebViews): /auth/google?app=1 → aniflick://oauth?code=… → exchanged
 * at POST /api/auth/app-exchange.
 */
public class LoginActivity extends AppCompatActivity {
    private EditText nameField, emailField, passwordField;
    private Button actionBtn;
    private TextView errorText, toggleText, titleText;
    private ProgressBar progress;
    private WebView widgetView;
    private boolean isRegister = false;
    private boolean done = false;
    private String turnstileToken = null;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_login);

        findViewById(R.id.btn_back).setOnClickListener(v -> finish());
        titleText = findViewById(R.id.login_title);
        nameField = findViewById(R.id.field_name);
        emailField = findViewById(R.id.field_email);
        passwordField = findViewById(R.id.field_password);
        actionBtn = findViewById(R.id.btn_action);
        errorText = findViewById(R.id.login_error);
        toggleText = findViewById(R.id.login_toggle);
        progress = findViewById(R.id.progress);
        widgetView = findViewById(R.id.turnstile_widget);

        // Google via Custom Tab.
        findViewById(R.id.btn_google).setOnClickListener(v -> {
            CustomTabsIntent tabs = new CustomTabsIntent.Builder().build();
            try {
                tabs.launchUrl(this, Uri.parse(Api.BASE + "/auth/google?app=1"));
            } catch (Exception e) {
                Toast.makeText(this, "Couldn't open the browser. Try email sign-in below.",
                        Toast.LENGTH_SHORT).show();
            }
        });

        // Escape hatch: the full website login in a browser tab.
        findViewById(R.id.login_web_link).setOnClickListener(v -> {
            CustomTabsIntent tabs = new CustomTabsIntent.Builder().build();
            try {
                tabs.launchUrl(this, Uri.parse(Api.BASE + "/login"));
            } catch (Exception ignored) {}
        });

        toggleText.setOnClickListener(v -> {
            isRegister = !isRegister;
            refreshMode();
        });
        actionBtn.setOnClickListener(v -> submit());

        setupWidget();
        refreshMode();
        handleAppLink(getIntent());
    }

    private void refreshMode() {
        titleText.setText(isRegister ? "Create your account" : "Sign in to AniFlick");
        nameField.setVisibility(isRegister ? View.VISIBLE : View.GONE);
        actionBtn.setText(isRegister ? "Create Account" : "Sign In");
        toggleText.setText(isRegister
                ? "Already have an account? Sign in"
                : "New here? Create account");
        errorText.setVisibility(View.GONE);
    }

    private void setupWidget() {
        WebSettings s = widgetView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        widgetView.setBackgroundColor(android.graphics.Color.TRANSPARENT);
        widgetView.addJavascriptInterface(new TurnstileBridge(), "AniFlickApp");
        widgetView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onReceivedTitle(WebView view, String title) {
                // Fallback if the JS interface didn't fire.
                if (title != null && title.startsWith("TURNSTILE:")) {
                    onToken(title.substring("TURNSTILE:".length()));
                }
            }
        });
        widgetView.setWebViewClient(new WebViewClient());
        widgetView.loadUrl(Api.BASE + "/turnstile-widget");
    }

    private class TurnstileBridge {
        @JavascriptInterface
        public void onTurnstileToken(final String token) {
            runOnUiThread(() -> onToken(token));
        }
    }

    private void onToken(String token) {
        if (token == null || token.isEmpty() || turnstileToken != null) return;
        turnstileToken = token;
    }

    private void submit() {
        if (done) return;
        String email = emailField.getText().toString().trim();
        String password = passwordField.getText().toString();
        String name = nameField.getText().toString().trim();
        if (email.isEmpty() || password.isEmpty() || (isRegister && name.isEmpty())) {
            showError("Please fill in all fields.");
            return;
        }
        if (turnstileToken == null) {
            showError("Please complete the bot check above first.");
            return;
        }
        done = true;
        progress.setVisibility(View.VISIBLE);
        actionBtn.setEnabled(false);
        errorText.setVisibility(View.GONE);

        Api.Callback<Api.AuthResult> cb = new Api.Callback<Api.AuthResult>() {
            @Override public void onResult(Api.AuthResult r) {
                runOnUiThread(() -> {
                    Auth.saveToken(LoginActivity.this, r.token);
                    Auth.saveUser(LoginActivity.this, r.user);
                    Toast.makeText(LoginActivity.this,
                            "Welcome" + (isRegister ? "" : " back") + ", " + r.user.name,
                            Toast.LENGTH_SHORT).show();
                    setResult(RESULT_OK);
                    finish();
                });
            }
            @Override public void onError(Exception e) {
                runOnUiThread(() -> {
                    done = false;
                    progress.setVisibility(View.GONE);
                    actionBtn.setEnabled(true);
                    showError(e.getMessage() != null ? e.getMessage() : "Sign-in failed.");
                    // The token is single-use — reload the widget for a retry.
                    turnstileToken = null;
                    widgetView.loadUrl(Api.BASE + "/turnstile-widget");
                });
            }
        };
        if (isRegister) {
            Api.registerNative(name, email, password, turnstileToken, cb);
        } else {
            Api.loginNative(email, password, turnstileToken, cb);
        }
    }

    private void showError(String msg) {
        errorText.setText(msg);
        errorText.setVisibility(View.VISIBLE);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleAppLink(intent);
    }

    /** Exchange the one-time Google OAuth code for a session. */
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
                            showError("Google login didn't finish. Please try again.");
                        }
                    });
                }
                @Override public void onError(Exception e) {
                    runOnUiThread(() -> {
                        done = false;
                        progress.setVisibility(View.GONE);
                        showError("Google login didn't finish. Please try again.");
                    });
                }
            });
        } catch (Exception e) {
            done = false;
            progress.setVisibility(View.GONE);
        }
    }

    @Override
    public void onBackPressed() {
        super.onBackPressed();
    }
}
