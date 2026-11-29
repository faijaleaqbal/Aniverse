package me.vyapora.aniflick;

import android.view.LayoutInflater;
import android.view.View;
import android.view.ViewGroup;
import android.widget.ImageView;
import android.widget.TextView;

import androidx.annotation.NonNull;
import androidx.recyclerview.widget.RecyclerView;

import com.bumptech.glide.Glide;

import java.util.List;

/** Poster grid item (also used inside horizontal rails). */
public class PosterAdapter extends RecyclerView.Adapter<PosterAdapter.Holder> {
    public interface OnPick {
        void onPick(Title t);
    }

    private final List<Title> items;
    private final OnPick onPick;

    public PosterAdapter(List<Title> items, OnPick onPick) {
        this.items = items;
        this.onPick = onPick;
    }

    @NonNull
    @Override
    public Holder onCreateViewHolder(@NonNull ViewGroup parent, int viewType) {
        View v = LayoutInflater.from(parent.getContext()).inflate(R.layout.item_poster, parent, false);
        return new Holder(v);
    }

    @Override
    public void onBindViewHolder(@NonNull Holder h, int position) {
        Title t = items.get(position);
        h.name.setText(t.displayTitle());
        String sub = (t.year > 0 ? String.valueOf(t.year) : "")
                + (t.format != null && !t.format.isEmpty() ? " • " + t.format : "");
        h.sub.setText(sub);
        h.badgeHindi.setVisibility(t.hindiAvailable ? View.VISIBLE : View.GONE);
        h.badge18.setVisibility(t.is18plus ? View.VISIBLE : View.GONE);
        String url = Api.absUrl(t.cover);
        if (url != null) {
            Glide.with(h.cover).load(url).centerCrop()
                    .transform(new com.bumptech.glide.load.resource.bitmap.RoundedCorners(28))
                    .transition(com.bumptech.glide.load.resource.drawable.DrawableTransitionOptions.withCrossFade())
                    .placeholder(R.color.card2).error(R.color.card2).into(h.cover);
        } else {
            h.cover.setImageResource(R.color.card2);
        }
        h.itemView.setOnClickListener(v -> {
            if (onPick != null) onPick.onPick(t);
        });
    }

    @Override
    public int getItemCount() {
        return items.size();
    }

    static class Holder extends RecyclerView.ViewHolder {
        ImageView cover;
        TextView name, sub, badgeHindi, badge18;

        Holder(View v) {
            super(v);
            cover = v.findViewById(R.id.poster_cover);
            name = v.findViewById(R.id.poster_name);
            sub = v.findViewById(R.id.poster_sub);
            badgeHindi = v.findViewById(R.id.poster_badge_hindi);
            badge18 = v.findViewById(R.id.poster_badge_18);
        }
    }
}
