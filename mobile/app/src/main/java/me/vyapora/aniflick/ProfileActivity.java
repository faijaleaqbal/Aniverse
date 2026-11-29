package me.vyapora.aniflick;

import android.content.Intent;
import android.os.Bundle;
import android.view.View;
import android.widget.Button;
import android.widget.TextView;
import android.widget.Toast;

import androidx.appcompat.app.AppCompatActivity;

/** Profile: who you are, your counts, My List, History, Logout. */
public class ProfileActivity extends AppCompatActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_profile);

        findViewById(R.id.btn_back).setOnClickListener(v -> finish());

        Auth.User u = Auth.getUser(this);
        TextView avatar = findViewById(R.id.profile_avatar);
        TextView name = findViewById(R.id.profile_name);
        TextView email = findViewById(R.id.profile_email);
        if (u != null) {
            avatar.setText(u.initial());
            name.setText(u.name);
            email.setText(u.email);
        } else {
            avatar.setText("A");
            name.setText("AniFlick User");
            email.setText("");
        }

        TextView stats = findViewById(R.id.profile_stats);
        stats.setText("Loading your lists…");
        Api.me(new Api.Callback<Api.MeResult>() {
            @Override public void onResult(Api.MeResult r) {
                runOnUiThread(() -> {
                    if (r.user != null) Auth.saveUser(ProfileActivity.this, r.user);
                    stats.setText(r.watchlistCount + " in My List  •  "
                            + r.continueCount + " continue watching");
                });
            }
            @Override public void onError(Exception e) {
                runOnUiThread(() -> stats.setText("Couldn't load stats right now."));
            }
        });

        findViewById(R.id.btn_mylist).setOnClickListener(v ->
                startActivity(new Intent(this, MyListActivity.class)));
        findViewById(R.id.btn_history).setOnClickListener(v ->
                startActivity(new Intent(this, HistoryActivity.class)));

        Button logout = findViewById(R.id.btn_logout);
        logout.setOnClickListener(v -> {
            logout.setEnabled(false);
            Api.logout(new Api.Callback<org.json.JSONObject>() {
                @Override public void onResult(org.json.JSONObject o) {
                    finishLogout();
                }
                @Override public void onError(Exception e) {
                    // Even if the call fails, drop the local session.
                    finishLogout();
                }
            });
        });
    }

    private void finishLogout() {
        Auth.clear(this);
        runOnUiThread(() -> {
            Toast.makeText(this, "Logged out.", Toast.LENGTH_SHORT).show();
            finish();
        });
    }
}
