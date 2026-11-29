package me.vyapora.aniflick;

import android.view.LayoutInflater;
import android.view.View;
import android.view.ViewGroup;
import android.widget.TextView;

import androidx.annotation.NonNull;
import androidx.recyclerview.widget.RecyclerView;

import java.util.List;

/** History rows: title + episode + when + completed badge. */
public class HistoryAdapter extends RecyclerView.Adapter<HistoryAdapter.Holder> {
    public interface OnPick {
        void onPick(Api.HistoryItem h);
    }

    private final List<Api.HistoryItem> items;
    private final OnPick onPick;

    public HistoryAdapter(List<Api.HistoryItem> items, OnPick onPick) {
        this.items = items;
        this.onPick = onPick;
    }

    @NonNull
    @Override
    public Holder onCreateViewHolder(@NonNull ViewGroup parent, int viewType) {
        View v = LayoutInflater.from(parent.getContext()).inflate(R.layout.item_history, parent, false);
        return new Holder(v);
    }

    @Override
    public void onBindViewHolder(@NonNull Holder h, int position) {
        Api.HistoryItem item = items.get(position);
        h.title.setText(item.titleName);
        h.sub.setText("Episode " + item.episodeNum
                + (item.watchedAt != null && !item.watchedAt.isEmpty() ? "  •  " + prettyDate(item.watchedAt) : ""));
        h.done.setVisibility(item.completed ? View.VISIBLE : View.GONE);
        h.itemView.setOnClickListener(v -> {
            if (onPick != null) onPick.onPick(item);
        });
    }

    private String prettyDate(String iso) {
        // watched_at is ISO like 2026-11-29T10:15:00.000Z — show the date part.
        if (iso.length() >= 10) return iso.substring(0, 10);
        return iso;
    }

    @Override
    public int getItemCount() {
        return items.size();
    }

    static class Holder extends RecyclerView.ViewHolder {
        TextView title, sub, done;

        Holder(View v) {
            super(v);
            title = v.findViewById(R.id.history_title);
            sub = v.findViewById(R.id.history_sub);
            done = v.findViewById(R.id.history_done);
        }
    }
}
