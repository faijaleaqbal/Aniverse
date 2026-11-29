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
import androidx.recyclerview.widget.LinearLayoutManager;
import androidx.recyclerview.widget.RecyclerView;

import com.bumptech.glide.Glide;
import com.bumptech.glide.load.resource.bitmap.RoundedCorners;
import com.bumptech.glide.load.resource.drawable.DrawableTransitionOptions;

import java.util.ArrayList;
import java.util.List;

/** Detail: banner, meta, synopsis, Hindi badge, episode grid,
 *  My List toggle, and "You May Also Like" suggestions near Play. */
public class DetailActivity extends AppCompatActivity {
    private Title title;
    private ProgressBar loading;
    private View content;
    private RecyclerView epGrid;
    private LinearLayout recContainer;
    private List<Api.Episode> episodes = new ArrayList<>();
    private boolean inWatchlist;
    private Button myListBtn;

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
        recContainer = findViewById(R.id.rec_container);
        myListBtn = findViewById(R.id.btn_mylist);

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
            Glide.with(this).load(bannerUrl).centerCrop()
                    .transition(DrawableTransitionOptions.withCrossFade())
                    .into((ImageView) findViewById(R.id.detail_banner));
        }
        String coverUrl = Api.absUrl(t.cover);
        if (coverUrl != null) {
            Glide.with(this).load(coverUrl).centerCrop()
                    .transform(new RoundedCorners(24))
                    .transition(DrawableTransitionOptions.withCrossFade())
                    .into((ImageView) findViewById(R.id.detail_cover));
        }
        Button watch = findViewById(R.id.btn_watch);
        watch.setOnClickListener(v -> openWatch(1));
        refreshMyListButton();
        myListBtn.setOnClickListener(v -> toggleMyList());
    }

    private void refreshMyListButton() {
        // My List needs a catalog slug + a signed-in user (same as the website).
        if (title.slug == null || !Auth.isLoggedIn(this)) {
            myListBtn.setVisibility(View.GONE);
            return;
        }
        myListBtn.setVisibility(View.VISIBLE);
        myListBtn.setText(inWatchlist ? "✓ In My List" : "+ My List");
    }

    private void toggleMyList() {
        if (title.slug == null) return;
        myListBtn.setEnabled(false);
        if (inWatchlist) {
            Api.watchlistRemove(title.slug, new Api.Callback<org.json.JSONObject>() {
                @Override public void onResult(org.json.JSONObject o) {
                    runOnUiThread(() -> {
                        inWatchlist = false;
                        myListBtn.setEnabled(true);
                        refreshMyListButton();
                        Toast.makeText(DetailActivity.this, "Removed from My List.", Toast.LENGTH_SHORT).show();
                    });
                }
                @Override public void onError(Exception e) {
                    runOnUiThread(() -> {
                        myListBtn.setEnabled(true);
                        Toast.makeText(DetailActivity.this, "Couldn't update My List.", Toast.LENGTH_SHORT).show();
                    });
                }
            });
        } else {
            Api.watchlistAdd(title.slug, new Api.Callback<org.json.JSONObject>() {
                @Override public void onResult(org.json.JSONObject o) {
                    runOnUiThread(() -> {
                        inWatchlist = true;
                        myListBtn.setEnabled(true);
                        refreshMyListButton();
                        Toast.makeText(DetailActivity.this, "Added to My List.", Toast.LENGTH_SHORT).show();
                    });
                }
                @Override public void onError(Exception e) {
                    runOnUiThread(() -> {
                        myListBtn.setEnabled(true);
                        Toast.makeText(DetailActivity.this, "Couldn't update My List.", Toast.LENGTH_SHORT).show();
                    });
                }
            });
        }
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
                    inWatchlist = r.inWatchlist;
                    refreshMyListButton();
                    episodes = r.episodes;
                    showEpisodes(r.episodes);
                    showRecommendations(r.title);
                });
            }
            @Override public void onError(Exception e) {
                runOnUiThread(() -> {
                    loading.setVisibility(View.GONE);
                    content.setVisibility(View.VISIBLE);
                    // Fall back to the episode count we already know.
                    if (title.episodes > 0) {
                        List<Api.Episode> eps = new ArrayList<>();
                        for (int i = 1; i <= title.episodes; i++) eps.add(new Api.Episode(i, "", 0));
                        episodes = eps;
                        showEpisodes(eps);
                    }
                    showRecommendations(title);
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

    /** "You May Also Like" — the same suggestions the website shows near Play. */
    private void showRecommendations(Title t) {
        if (t == null) return;
        if (t.recommendations != null && !t.recommendations.isEmpty()) {
            addRecommendationRail(t.recommendations);
            return;
        }
        if (t.anilistId == null) return;
        Api.recommendations(t.anilistId, new Api.Callback<List<Title>>() {
            @Override public void onResult(List<Title> recs) {
                runOnUiThread(() -> addRecommendationRail(recs));
            }
            @Override public void onError(Exception e) { }
        });
    }

    private void addRecommendationRail(List<Title> recs) {
        if (recs == null || recs.isEmpty() || recContainer.getChildCount() > 0) return;
        View section = getLayoutInflater().inflate(R.layout.item_rail, recContainer, false);
        ((TextView) section.findViewById(R.id.rail_title)).setText("You May Also Like");
        RecyclerView rv = section.findViewById(R.id.rail_list);
        rv.setLayoutManager(new LinearLayoutManager(this, LinearLayoutManager.HORIZONTAL, false));
        rv.setAdapter(new PosterAdapter(recs, picked -> {
            Intent i = new Intent(this, DetailActivity.class);
            i.putExtra("title", picked.toJsonString());
            startActivity(i);
        }));
        recContainer.addView(section);
    }

    private void openWatch(int ep) {
        int duration = 0;
        for (Api.Episode e : episodes) {
            if (e.num == ep) {
                duration = e.durationSec;
                break;
            }
        }
        Intent i = new Intent(this, WatchActivity.class);
        i.putExtra("title", title.toJsonString());
        i.putExtra("ep", ep);
        i.putExtra("duration", duration);
        startActivity(i);
    }
}
