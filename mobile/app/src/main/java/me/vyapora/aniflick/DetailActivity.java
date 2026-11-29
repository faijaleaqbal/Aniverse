package me.vyapora.aniflick;

import android.content.Intent;
import android.os.Bundle;
import android.view.View;
import android.widget.Button;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.appcompat.app.AppCompatActivity;
import androidx.recyclerview.widget.GridLayoutManager;
import androidx.recyclerview.widget.RecyclerView;

import com.bumptech.glide.Glide;

import java.util.List;

/** Detail: banner, meta, synopsis, Hindi badge, episode grid. */
public class DetailActivity extends AppCompatActivity {
    private Title title;
    private ProgressBar loading;
    private View content;
    private RecyclerView epGrid;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_detail);

        title = Title.fromJsonString(getIntent().getStringExtra("title"));
        if (title == null) {
            finish();
            return;
        }

        loading = findViewById(R.id.loading);
        content = findViewById(R.id.detail_content);
        epGrid = findViewById(R.id.ep_grid);
        epGrid.setLayoutManager(new GridLayoutManager(this, 5));

        findViewById(R.id.btn_back).setOnClickListener(v -> finish());

        // Show what we already know immediately, then fetch full detail.
        bindBasic(title);
        loadDetail();
    }

    private void bindBasic(Title t) {
        ((TextView) findViewById(R.id.detail_title)).setText(t.displayTitle());
        ((TextView) findViewById(R.id.detail_meta)).setText(t.metaLine());
        String score = t.scoreText();
        TextView scoreView = findViewById(R.id.detail_score);
        if (score.isEmpty()) {
            scoreView.setVisibility(View.GONE);
        } else {
            scoreView.setVisibility(View.VISIBLE);
            scoreView.setText("★ " + score);
        }
        TextView genres = findViewById(R.id.detail_genres);
        StringBuilder gb = new StringBuilder();
        for (int i = 0; i < t.genres.size(); i++) {
            if (i > 0) gb.append(" • ");
            gb.append(t.genres.get(i));
        }
        genres.setText(gb.toString());
        TextView syn = findViewById(R.id.detail_synopsis);
        syn.setText(t.synopsis != null && !t.synopsis.isEmpty() ? t.synopsis : "No synopsis available.");
        findViewById(R.id.badge_hindi).setVisibility(t.hindiAvailable ? View.VISIBLE : View.GONE);
        findViewById(R.id.badge_18).setVisibility(t.is18plus ? View.VISIBLE : View.GONE);
        String bannerUrl = Api.absUrl(t.banner != null ? t.banner : t.cover);
        if (bannerUrl != null) {
            Glide.with(this).load(bannerUrl).centerCrop().into((ImageView) findViewById(R.id.detail_banner));
        }
        String coverUrl = Api.absUrl(t.cover);
        if (coverUrl != null) {
            Glide.with(this).load(coverUrl).centerCrop().into((ImageView) findViewById(R.id.detail_cover));
        }
        Button watch = findViewById(R.id.btn_watch);
        watch.setOnClickListener(v -> openWatch(1));
    }

    private void loadDetail() {
        Api.Callback<Api.DetailResult> cb = new Api.Callback<Api.DetailResult>() {
            @Override public void onResult(Api.DetailResult r) {
                runOnUiThread(() -> {
                    loading.setVisibility(View.GONE);
                    content.setVisibility(View.VISIBLE);
                    if (r.title != null) {
                        title = r.title;
                        bindBasic(title);
                    }
                    showEpisodes(r.episodes);
                });
            }
            @Override public void onError(Exception e) {
                runOnUiThread(() -> {
                    loading.setVisibility(View.GONE);
                    content.setVisibility(View.VISIBLE);
                    // Fall back to the episode count we already know.
                    if (title.episodes > 0) {
                        java.util.List<Api.Episode> eps = new java.util.ArrayList<>();
                        for (int i = 1; i <= title.episodes; i++) eps.add(new Api.Episode(i, ""));
                        showEpisodes(eps);
                    }
                    Toast.makeText(DetailActivity.this, "Couldn't refresh details.", Toast.LENGTH_SHORT).show();
                });
            }
        };
        if (title.slug != null) {
            Api.detailBySlug(title.slug, cb);
        } else if (title.anilistId != null) {
            Api.detailByAnilist(title.anilistId, cb);
        } else {
            loading.setVisibility(View.GONE);
            content.setVisibility(View.VISIBLE);
        }
    }

    private void showEpisodes(List<Api.Episode> eps) {
        TextView label = findViewById(R.id.ep_label);
        label.setText(eps.size() == 1 ? "Episode" : "Episodes (" + eps.size() + ")");
        epGrid.setAdapter(new EpisodeAdapter(eps, ep -> openWatch(ep.num)));
    }

    private void openWatch(int ep) {
        Intent i = new Intent(this, WatchActivity.class);
        i.putExtra("title", title.toJsonString());
        i.putExtra("ep", ep);
        startActivity(i);
    }
}
