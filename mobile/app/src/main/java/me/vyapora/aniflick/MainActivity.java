package me.vyapora.aniflick;

import android.content.Intent;
import android.os.Bundle;
import android.text.Html;
import android.view.View;
import android.widget.TextView;
import android.widget.Toast;

import androidx.appcompat.app.AppCompatActivity;
import androidx.recyclerview.widget.LinearLayoutManager;
import androidx.recyclerview.widget.RecyclerView;
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout;

import java.util.ArrayList;
import java.util.List;

/** Home: one smooth vertical RecyclerView — spotlight, Continue Watching
 *  (when logged in), then rails. Pull to refresh. */
public class MainActivity extends AppCompatActivity {
    private SwipeRefreshLayout swipe;
    private RecyclerView homeList;
    private HomeAdapter adapter;
    private final List<Object> sections = new ArrayList<>();
    private TextView profileBtn;
    private View errorView;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Api.init(this);
        setContentView(R.layout.activity_main);

        TextView logo = findViewById(R.id.logo);
        logo.setText(Html.fromHtml("ani<font color=\"#CADF51\">!</font>flick", Html.FROM_HTML_MODE_LEGACY));
        findViewById(R.id.btn_search).setOnClickListener(v ->
                startActivity(new Intent(this, SearchActivity.class)));
        findViewById(R.id.btn_browse).setOnClickListener(v ->
                startActivity(new Intent(this, BrowseActivity.class)));

        profileBtn = findViewById(R.id.btn_profile);
        profileBtn.setOnClickListener(v -> {
            if (Auth.isLoggedIn(this)) {
                startActivity(new Intent(this, ProfileActivity.class));
            } else {
                startActivity(new Intent(this, LoginActivity.class));
            }
        });

        swipe = findViewById(R.id.swipe);
        swipe.setColorSchemeColors(getResources().getColor(R.color.lime, null));
        swipe.setOnRefreshListener(this::loadHome);

        homeList = findViewById(R.id.home_list);
        homeList.setLayoutManager(new LinearLayoutManager(this));
        homeList.setHasFixedSize(false);
        adapter = new HomeAdapter(sections, new HomeAdapter.Listener() {
            @Override public void onPick(Title t) { openDetail(t); }
            @Override public void onContinuePick(Api.ContinueItem c) { resumeContinue(c); }
            @Override public void onSpotlightWatch(Title t) { openDetail(t); }
        });
        homeList.setAdapter(adapter);

        errorView = findViewById(R.id.error_text);
        errorView.setOnClickListener(v -> loadHome());

        loadHome();
    }

    @Override
    protected void onResume() {
        super.onResume();
        refreshProfileButton();
        // Refresh Continue Watching only (cheap) after returning from Watch/Profile.
        refreshContinue();
    }

    private void refreshProfileButton() {
        Auth.User u = Auth.getUser(this);
        if (Auth.isLoggedIn(this) && u != null) {
            profileBtn.setText(u.initial());
            profileBtn.setBackgroundResource(R.drawable.circle_lime);
            profileBtn.setTextColor(getResources().getColor(R.color.bg, null));
        } else {
            profileBtn.setText("Login");
            profileBtn.setBackgroundResource(R.drawable.circle_outline);
            profileBtn.setTextColor(getResources().getColor(R.color.text, null));
        }
    }

    private void loadHome() {
        swipe.setRefreshing(true);
        errorView.setVisibility(View.GONE);
        sections.clear();
        adapter.notifyDataSetChanged();

        Api.browse("trending", null, 1, 10, new Api.Callback<List<Title>>() {
            @Override public void onResult(List<Title> items) {
                runOnUiThread(() -> {
                    swipe.setRefreshing(false);
                    if (!items.isEmpty()) {
                        sections.add(0, new HomeAdapter.Spotlight(items.get(0)));
                        adapter.notifyItemInserted(0);
                    }
                    addRail("Trending Now", items);
                });
                loadRail("Top Airing", "popular", "&status=RELEASING");
                loadRail("Top Rated", "top", null);
                loadHindiRail();
                loadRail("Upcoming", "popular", "&status=NOT_YET_RELEASED");
                refreshContinue();
            }
            @Override public void onError(Exception e) {
                runOnUiThread(() -> {
                    swipe.setRefreshing(false);
                    errorView.setVisibility(View.VISIBLE);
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

    private void addRail(String title, List<Title> items) {
        if (items == null || items.isEmpty()) return;
        sections.add(new HomeAdapter.Rail(title, items));
        adapter.notifyItemInserted(sections.size() - 1);
    }

    private void refreshContinue() {
        if (!Auth.isLoggedIn(this)) {
            removeContinueSection();
            return;
        }
        Api.continueWatching(new Api.Callback<List<Api.ContinueItem>>() {
            @Override public void onResult(List<Api.ContinueItem> items) {
                runOnUiThread(() -> {
                    removeContinueSection();
                    if (items != null && !items.isEmpty()) {
                        // Right after the spotlight (position 1) when present.
                        int pos = !sections.isEmpty() && sections.get(0) instanceof HomeAdapter.Spotlight ? 1 : 0;
                        sections.add(pos, new HomeAdapter.ContinueRail(items));
                        adapter.notifyItemInserted(pos);
                    }
                });
            }
            @Override public void onError(Exception e) { }
        });
    }

    private void removeContinueSection() {
        for (int i = 0; i < sections.size(); i++) {
            if (sections.get(i) instanceof HomeAdapter.ContinueRail) {
                sections.remove(i);
                adapter.notifyItemRemoved(i);
                return;
            }
        }
    }

    private void resumeContinue(Api.ContinueItem c) {
        if (c.slug == null) return;
        Toast.makeText(this, "Resuming " + c.titleName + "…", Toast.LENGTH_SHORT).show();
        Api.detailBySlug(c.slug, new Api.Callback<Api.DetailResult>() {
            @Override public void onResult(Api.DetailResult r) {
                runOnUiThread(() -> {
                    if (r.title == null) return;
                    Intent i = new Intent(MainActivity.this, WatchActivity.class);
                    i.putExtra("title", r.title.toJsonString());
                    i.putExtra("ep", c.episodeNum);
                    startActivity(i);
                });
            }
            @Override public void onError(Exception e) {
                runOnUiThread(() -> openDetailBySlug(c.slug));
            }
        });
    }

    private void openDetailBySlug(String slug) {
        Title t = new Title();
        t.slug = slug;
        openDetail(t);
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
