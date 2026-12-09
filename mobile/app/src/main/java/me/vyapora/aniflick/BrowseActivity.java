package me.vyapora.aniflick;

import android.os.Bundle;
import android.view.View;
import android.widget.Button;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.appcompat.app.AppCompatActivity;
import androidx.recyclerview.widget.GridLayoutManager;
import androidx.recyclerview.widget.RecyclerView;

import java.util.ArrayList;
import java.util.List;

/** Browse: sort tabs + poster grid + Load more. */
public class BrowseActivity extends AppCompatActivity {
    private RecyclerView grid;
    private ProgressBar loading;
    private TextView emptyText;
    private PosterAdapter adapter;
    private final List<Title> items = new ArrayList<>();
    private String sort = "trending";
    private int page = 1;
    private boolean loadingRequest = false;
    private boolean hasNextPage = false;
    private int requestSerial = 0;

    private static final String[][] TABS = {
            {"trending", "Trending"},
            {"popular", "Popular"},
            {"top", "Top Rated"},
            {"newest", "Newest"},
            {"az", "A–Z"},
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_browse);
        BottomNav.setup(this, BottomNav.TAB_BROWSE);

        grid = findViewById(R.id.browse_grid);
        loading = findViewById(R.id.loading);
        emptyText = findViewById(R.id.empty_text);
        grid.setLayoutManager(new GridLayoutManager(this, 3));
        adapter = new PosterAdapter(items, t -> MainActivity.openDetail(this, t));
        grid.setAdapter(adapter);

        findViewById(R.id.btn_back).setOnClickListener(v -> finish());

        android.widget.LinearLayout tabs = findViewById(R.id.sort_tabs);
        for (String[] tab : TABS) {
            Button b = new Button(this);
            b.setText(tab[1]);
            b.setTextSize(12);
            b.setAllCaps(false);
            b.setMinHeight(0);
            b.setMinimumHeight(0);
            b.setPadding(20, 14, 20, 14);
            android.widget.LinearLayout.LayoutParams lp =
                    new android.widget.LinearLayout.LayoutParams(
                            android.view.ViewGroup.LayoutParams.WRAP_CONTENT,
                            android.view.ViewGroup.LayoutParams.WRAP_CONTENT);
            lp.setMargins(0, 0, 10, 0);
            b.setLayoutParams(lp);
            b.setTag(tab[0]);
            b.setOnClickListener(v -> {
                sort = (String) v.getTag();
                page = 1;
                hasNextPage = false;
                findViewById(R.id.btn_more).setVisibility(View.GONE);
                refreshTabs();
                load(1, false);
            });
            tabs.addView(b);
        }

        findViewById(R.id.btn_more).setOnClickListener(v -> {
            if (!loadingRequest && hasNextPage) load(page + 1, true);
        });

        refreshTabs();
        load(1, false);
    }

    private void refreshTabs() {
        android.widget.LinearLayout tabs = findViewById(R.id.sort_tabs);
        for (int i = 0; i < tabs.getChildCount(); i++) {
            View child = tabs.getChildAt(i);
            if (!(child instanceof Button)) continue;
            Button b = (Button) child;
            boolean active = sort.equals(b.getTag());
            b.setBackgroundResource(active ? R.drawable.btn_player_active : R.drawable.btn_player);
            b.setTextColor(getResources().getColor(active ? R.color.bg : R.color.text, null));
        }
    }

    private void load(int requestedPage, boolean append) {
        int request = ++requestSerial;
        loadingRequest = true;
        loading.setVisibility(View.VISIBLE);
        emptyText.setVisibility(View.GONE);
        Api.browsePage(sort, null, requestedPage, 20, new Api.Callback<Api.TitlePage>() {
            @Override public void onResult(Api.TitlePage result) {
                runOnUiThread(() -> {
                    if (request != requestSerial || isFinishing() || isDestroyed()) return;
                    loading.setVisibility(View.GONE);
                    loadingRequest = false;
                    if (!append) items.clear();
                    if (!append || result.page >= requestedPage) items.addAll(result.items);
                    page = result.page;
                    hasNextPage = result.hasNextPage;
                    adapter.notifyDataSetChanged();
                    findViewById(R.id.btn_more).setVisibility(hasNextPage ? View.VISIBLE : View.GONE);
                    emptyText.setVisibility(items.isEmpty() ? View.VISIBLE : View.GONE);
                });
            }
            @Override public void onError(Exception e) {
                runOnUiThread(() -> {
                    if (request != requestSerial || isFinishing() || isDestroyed()) return;
                    loading.setVisibility(View.GONE);
                    loadingRequest = false;
                    Toast.makeText(BrowseActivity.this, "Couldn't load. Check your connection.", Toast.LENGTH_SHORT).show();
                });
            }
        });
    }
}
