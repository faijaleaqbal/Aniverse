package me.vyapora.aniflick;

import android.view.LayoutInflater;
import android.view.View;
import android.view.ViewGroup;
import android.widget.ImageView;
import android.widget.ProgressBar;
import android.widget.TextView;

import androidx.annotation.NonNull;
import androidx.recyclerview.widget.RecyclerView;

import com.bumptech.glide.Glide;
import com.bumptech.glide.load.resource.bitmap.RoundedCorners;
import com.bumptech.glide.load.resource.drawable.DrawableTransitionOptions;

import java.util.List;

/** Continue Watching cards: cover + title + EP + progress bar. */
public class ContinueAdapter extends RecyclerView.Adapter<ContinueAdapter.Holder> {
    public interface OnPick {
        void onPick(Api.ContinueItem c);
    }

    private final List<Api.ContinueItem> items;
    private final OnPick onPick;

    public ContinueAdapter(List<Api.ContinueItem> items, OnPick onPick) {
        this.items = items;
        this.onPick = onPick;
    }

    @NonNull
    @Override
    public Holder onCreateViewHolder(@NonNull ViewGroup parent, int viewType) {
        View v = LayoutInflater.from(parent.getContext()).inflate(R.layout.item_continue, parent, false);
        return new Holder(v);
    }

    @Override
    public void onBindViewHolder(@NonNull Holder h, int position) {
        Api.ContinueItem c = items.get(position);
        h.name.setText(c.titleName);
        h.sub.setText("EP " + c.episodeNum + "  •  " + c.percent + "% watched");
        h.progress.setProgress(c.percent);
        String url = Api.absUrl(c.cover);
        if (url != null) {
            Glide.with(h.cover).load(url).centerCrop()
                    .transform(new RoundedCorners(24))
                    .transition(DrawableTransitionOptions.withCrossFade())
                    .placeholder(R.color.card2).error(R.color.card2).into(h.cover);
        } else {
            h.cover.setImageResource(R.color.card2);
        }
        h.itemView.setOnClickListener(v -> {
            if (onPick != null) onPick.onPick(c);
        });
    }

    @Override
    public int getItemCount() {
        return items.size();
    }

    static class Holder extends RecyclerView.ViewHolder {
        ImageView cover;
        TextView name, sub;
        ProgressBar progress;

        Holder(View v) {
            super(v);
            cover = v.findViewById(R.id.continue_cover);
            name = v.findViewById(R.id.continue_name);
            sub = v.findViewById(R.id.continue_sub);
            progress = v.findViewById(R.id.continue_progress);
        }
    }
}
