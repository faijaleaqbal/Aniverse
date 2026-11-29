package me.vyapora.aniflick;

import android.os.Bundle;
import android.view.View;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.appcompat.app.AppCompatActivity;
import androidx.recyclerview.widget.GridLayoutManager;
import androidx.recyclerview.widget.RecyclerView;

import java.util.ArrayList;
import java.util.List;

/** My List (watchlist), same as the website. */
public class MyListActivity extends AppCompatActivity {
    private RecyclerView grid;
    private ProgressBar loading;
    private TextView emptyText;
    private PosterAdapter adapter;
    private final List<Title> items = new ArrayList<>();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_mylist);
        BottomNav.setup(this, BottomNav.TAB_MYLIST);

        grid = findViewById(R.id.mylist_grid);
        loading = findViewById(R.id.loading);
        emptyText = findViewById(R.id.empty_text);
        grid.setLayoutManager(new GridLayoutManager(this, 3));
        adapter = new PosterAdapter(items, t -> MainActivity.openDetail(this, t));
        grid.setAdapter(adapter);

        findViewById(R.id.btn_back).setOnClickListener(v -> finish());
        load();
    }

    @Override
    protected void onResume() {
        super.onResume();
        load();
    }

    private void load() {
        loading.setVisibility(View.VISIBLE);
        emptyText.setVisibility(View.GONE);
        Api.watchlist(new Api.Callback<List<Title>>() {
            @Override public void onResult(List<Title> res) {
                runOnUiThread(() -> {
                    loading.setVisibility(View.GONE);
                    items.clear();
                    items.addAll(res);
                    adapter.notifyDataSetChanged();
                    emptyText.setVisibility(items.isEmpty() ? View.VISIBLE : View.GONE);
                });
            }
            @Override public void onError(Exception e) {
                runOnUiThread(() -> {
                    loading.setVisibility(View.GONE);
                    if (e instanceof Api.UnauthorizedException) {
                        Toast.makeText(MyListActivity.this, "Please log in again.", Toast.LENGTH_SHORT).show();
                        finish();
                        return;
                    }
                    Toast.makeText(MyListActivity.this, "Couldn't load My List.", Toast.LENGTH_SHORT).show();
                });
            }
        });
    }
}
