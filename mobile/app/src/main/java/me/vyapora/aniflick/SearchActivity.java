package me.vyapora.aniflick;

import android.os.Bundle;
import android.text.Editable;
import android.text.TextWatcher;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.appcompat.app.AppCompatActivity;
import androidx.recyclerview.widget.GridLayoutManager;
import androidx.recyclerview.widget.RecyclerView;

import java.util.ArrayList;
import java.util.List;

/** Search: type, tap Search, poster grid. */
public class SearchActivity extends AppCompatActivity {
    private EditText queryBox;
    private RecyclerView grid;
    private ProgressBar loading;
    private TextView emptyText;
    private PosterAdapter adapter;
    private final List<Title> results = new ArrayList<>();
    private String lastQuery = "";
    private int page = 1;
    private boolean loadingRequest = false;
    private boolean hasNextPage = false;
    private int requestSerial = 0;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_search);
        BottomNav.setup(this, BottomNav.TAB_SEARCH);

        queryBox = findViewById(R.id.search_box);
        grid = findViewById(R.id.search_grid);
        loading = findViewById(R.id.loading);
        emptyText = findViewById(R.id.empty_text);
        grid.setLayoutManager(new GridLayoutManager(this, 3));
        adapter = new PosterAdapter(results, t -> MainActivity.openDetail(this, t));
        grid.setAdapter(adapter);

        findViewById(R.id.btn_back).setOnClickListener(v -> finish());
        findViewById(R.id.btn_go).setOnClickListener(v -> doSearch());

        queryBox.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int st, int c, int a) {}
            @Override public void onTextChanged(CharSequence s, int st, int b, int c) {}
            @Override public void afterTextChanged(Editable s) {
                // Live search with a tiny debounce via postDelayed.
                ++requestSerial;
                loadingRequest = false;
                hasNextPage = false;
                findViewById(R.id.btn_more).setVisibility(View.GONE);
                queryBox.removeCallbacks(searchRunnable);
                if (s.toString().trim().isEmpty()) doSearch();
                else queryBox.postDelayed(searchRunnable, 600);
            }
        });

        Button more = findViewById(R.id.btn_more);
        more.setOnClickListener(v -> {
            if (!lastQuery.isEmpty() && hasNextPage && !loadingRequest) {
                runSearch(lastQuery, page + 1, true);
            }
        });
    }

    private final Runnable searchRunnable = this::doSearch;

    @Override protected void onDestroy() {
        if (queryBox != null) queryBox.removeCallbacks(searchRunnable);
        super.onDestroy();
    }

    private void doSearch() {
        queryBox.removeCallbacks(searchRunnable);
        String q = queryBox.getText().toString().trim();
        lastQuery = q;
        page = 1;
        hasNextPage = false;
        findViewById(R.id.btn_more).setVisibility(View.GONE);
        if (q.isEmpty()) {
            ++requestSerial;
            loadingRequest = false;
            results.clear();
            adapter.notifyDataSetChanged();
            emptyText.setVisibility(View.GONE);
            loading.setVisibility(View.GONE);
            return;
        }
        runSearch(q, 1, false);
    }

    private void runSearch(String q, int pg, boolean append) {
        int request = ++requestSerial;
        loadingRequest = true;
        loading.setVisibility(View.VISIBLE);
        emptyText.setVisibility(View.GONE);
        Api.search(q, pg, new Api.Callback<Api.TitlePage>() {
            @Override public void onResult(Api.TitlePage result) {
                runOnUiThread(() -> {
                    if (request != requestSerial || isFinishing() || isDestroyed()) return;
                    loading.setVisibility(View.GONE);
                    loadingRequest = false;
                    if (!append) results.clear();
                    if (!append || result.page >= pg) results.addAll(result.items);
                    page = result.page;
                    hasNextPage = result.hasNextPage;
                    adapter.notifyDataSetChanged();
                    findViewById(R.id.btn_more).setVisibility(hasNextPage ? View.VISIBLE : View.GONE);
                    emptyText.setVisibility(results.isEmpty() ? View.VISIBLE : View.GONE);
                    if (results.isEmpty()) emptyText.setText("No results for \"" + q + "\".");
                });
            }
            @Override public void onError(Exception e) {
                runOnUiThread(() -> {
                    if (request != requestSerial || isFinishing() || isDestroyed()) return;
                    loading.setVisibility(View.GONE);
                    loadingRequest = false;
                    Toast.makeText(SearchActivity.this, "Search failed. Check your connection.", Toast.LENGTH_SHORT).show();
                });
            }
        });
    }
}
