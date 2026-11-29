package me.vyapora.aniflick;

import android.os.Bundle;
import android.view.View;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.appcompat.app.AppCompatActivity;
import androidx.recyclerview.widget.LinearLayoutManager;
import androidx.recyclerview.widget.RecyclerView;

import java.util.ArrayList;
import java.util.List;

/** Watch history, same as the website. */
public class HistoryActivity extends AppCompatActivity {
    private RecyclerView list;
    private ProgressBar loading;
    private TextView emptyText;
    private HistoryAdapter adapter;
    private final List<Api.HistoryItem> items = new ArrayList<>();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_history);

        list = findViewById(R.id.history_list);
        loading = findViewById(R.id.loading);
        emptyText = findViewById(R.id.empty_text);
        list.setLayoutManager(new LinearLayoutManager(this));
        adapter = new HistoryAdapter(items, h -> {
            if (h.slug == null) return;
            Title t = new Title();
            t.slug = h.slug;
            MainActivity.openDetail(this, t);
        });
        list.setAdapter(adapter);

        findViewById(R.id.btn_back).setOnClickListener(v -> finish());

        loading.setVisibility(View.VISIBLE);
        Api.history(new Api.Callback<List<Api.HistoryItem>>() {
            @Override public void onResult(List<Api.HistoryItem> res) {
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
                    Toast.makeText(HistoryActivity.this, "Couldn't load history.", Toast.LENGTH_SHORT).show();
                });
            }
        });
    }
}
