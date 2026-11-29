package me.vyapora.aniflick;

import android.view.LayoutInflater;
import android.view.View;
import android.view.ViewGroup;
import android.widget.TextView;

import androidx.annotation.NonNull;
import androidx.recyclerview.widget.RecyclerView;

import java.util.List;

/** Numbered episode buttons. */
public class EpisodeAdapter extends RecyclerView.Adapter<EpisodeAdapter.Holder> {
    public interface OnPick {
        void onPick(Api.Episode ep);
    }

    private final List<Api.Episode> items;
    private final OnPick onPick;

    public EpisodeAdapter(List<Api.Episode> items, OnPick onPick) {
        this.items = items;
        this.onPick = onPick;
    }

    @NonNull
    @Override
    public Holder onCreateViewHolder(@NonNull ViewGroup parent, int viewType) {
        View v = LayoutInflater.from(parent.getContext()).inflate(R.layout.item_episode, parent, false);
        return new Holder(v);
    }

    @Override
    public void onBindViewHolder(@NonNull Holder h, int position) {
        Api.Episode ep = items.get(position);
        h.num.setText(String.valueOf(ep.num));
        h.itemView.setOnClickListener(v -> {
            if (onPick != null) onPick.onPick(ep);
        });
    }

    @Override
    public int getItemCount() {
        return items.size();
    }

    static class Holder extends RecyclerView.ViewHolder {
        TextView num;

        Holder(View v) {
            super(v);
            num = v.findViewById(R.id.ep_num);
        }
    }
}
