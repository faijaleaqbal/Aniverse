package me.vyapora.aniflick;

import android.content.Intent;
import android.os.Bundle;
import android.text.Html;
import android.view.View;
import android.widget.Button;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.appcompat.app.AppCompatActivity;
import androidx.recyclerview.widget.LinearLayoutManager;
import androidx.recyclerview.widget.RecyclerView;

import com.bumptech.glide.Glide;

import java.util.ArrayList;
import java.util.List;

/** Home: spotlight + rails (Trending, Top Airing, Top Rated, Hindi Dubbed, Upcoming). */
public class MainActivity extends AppCompatActivity {
    private LinearLayout railsContainer;
    private ProgressBar loading;
    private TextView errorText;
    private View spotlight;
    private ImageView spotlightBanner;
    private TextView spotlightTitle, spotlightMeta;
    private Button spotlightWatch;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        TextView logo = findViewById(R.id.logo);
        logo.setText(Html.fromHtml("ani<font color=\"#CADF51\">!</font>flick", Html.FROM_HTML_MODE_LEGACY));
        findViewById(R.id.btn_search).setOnClickListener(v ->
                startActivity(new Intent(this, SearchActivity.class)));
        findViewById(R.id.btn_browse).setOnClickListener(v ->
                startActivity(new Intent(this, BrowseActivity.class)));

        railsContainer = findViewById(R.id.rails_container);
        loading = findViewById(R.id.loading);
        errorText = findViewById(R.id.error_text);
        spotlight = findViewById(R.id.spotlight);
        spotlightBanner = findViewById(R.id.spotlight_banner);
        spotlightTitle = findViewById(R.id.spotlight_title);
        spotlightMeta = findViewById(R.id.spotlight_meta);
        spotlightWatch = findViewById(R.id.spotlight_watch);

        loadHome();
    }

    private void loadHome() {
        loading.setVisibility(View.VISIBLE);
        errorText.setVisibility(View.GONE);
        railsContainer.removeAllViews();
        spotlight.setVisibility(View.GONE);

        // Trending first (also feeds the spotlight), then the rest in parallel.
        Api.browse("trending", null, 1, 10, new Api.Callback<List<Title>>() {
            @Override public void onResult(List<Title> items) {
                runOnUiThread(() -> {
                    if (!items.isEmpty()) showSpotlight(items.get(0));
                    addRail("Trending Now", items);
                });
                loadRail("Top Airing", "popular", "&status=RELEASING");
                loadRail("Top Rated", "top", null);
                loadHindiRail();
                loadRail("Upcoming", "popular", "&status=NOT_YET_RELEASED");
                runOnUiThread(() -> loading.setVisibility(View.GONE));
            }
            @Override public void onError(Exception e) {
                runOnUiThread(() -> {
                    loading.setVisibility(View.GONE);
                    errorText.setVisibility(View.VISIBLE);
                    errorText.setText("Couldn't load home. Check your connection and tap to retry.");
                    errorText.setOnClickListener(v -> loadHome());
                });
            }
        });
    }

    private void loadRail(String title, String sort, String extra) {
        Api.browse(sort, extra, 1, 10, new Api.Callback<List<Title>>() {
            @Override public void onResult(List<Title> items) {
                runOnUiThread(() -> addRail(title, items));
            }
            @Override public void onError(Exception e) { /* rail just stays empty */ }
        });
    }

    private void loadHindiRail() {
        Api.browse("popular", null, 1, 20, new Api.Callback<List<Title>>() {
            @Override public void onResult(List<Title> items) {
                List<Title> hindi = new ArrayList<>();
                for (Title t : items) {
                    if (t.hindiAvailable && hindi.size() < 10) hindi.add(t);
                }
                runOnUiThread(() -> {
                    if (!hindi.isEmpty()) addRail("Hindi Dubbed", hindi);
                });
            }
            @Override public void onError(Exception e) { }
        });
    }

    private void showSpotlight(Title t) {
        spotlight.setVisibility(View.VISIBLE);
        spotlightTitle.setText(t.displayTitle());
        spotlightMeta.setText(t.metaLine());
        String url = Api.absUrl(t.banner != null ? t.banner : t.cover);
        if (url != null) {
            Glide.with(this).load(url).centerCrop().into(spotlightBanner);
        }
        spotlightWatch.setOnClickListener(v -> openDetail(t));
    }

    private void addRail(String title, List<Title> items) {
        if (items == null || items.isEmpty()) return;
        View section = getLayoutInflater().inflate(R.layout.item_rail, railsContainer, false);
        ((TextView) section.findViewById(R.id.rail_title)).setText(title);
        RecyclerView rv = section.findViewById(R.id.rail_list);
        rv.setLayoutManager(new LinearLayoutManager(this, LinearLayoutManager.HORIZONTAL, false));
        rv.setAdapter(new PosterAdapter(items, this::openDetail));
        railsContainer.addView(section);
    }

    public static void openDetail(android.content.Context ctx, Title t) {
        Intent i = new Intent(ctx, DetailActivity.class);
        i.putExtra("title", t.toJsonString());
        ctx.startActivity(i);
    }

    private void openDetail(Title t) {
        openDetail(this, t);
    }
}
