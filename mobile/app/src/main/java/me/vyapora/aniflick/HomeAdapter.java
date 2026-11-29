package me.vyapora.aniflick;

import android.view.LayoutInflater;
import android.view.View;
import android.view.ViewGroup;
import android.widget.ProgressBar;
import android.widget.TextView;

import androidx.annotation.NonNull;
import androidx.recyclerview.widget.LinearLayoutManager;
import androidx.recyclerview.widget.RecyclerView;

import com.bumptech.glide.Glide;
import com.bumptech.glide.load.resource.bitmap.RoundedCorners;
import com.bumptech.glide.load.resource.drawable.DrawableTransitionOptions;

import java.util.List;

/** One vertical list: spotlight header, Continue Watching, then rails.
 *  A single RecyclerView (instead of a ScrollView full of horizontal lists)
 *  is what makes home scroll smoothly. */
public class HomeAdapter extends RecyclerView.Adapter<RecyclerView.ViewHolder> {
    private static final int TYPE_SPOTLIGHT = 0;
    private static final int TYPE_CONTINUE = 1;
    private static final int TYPE_RAIL = 2;

    public interface Listener {
        void onPick(Title t);
        void onContinuePick(Api.ContinueItem c);
        void onSpotlightWatch(Title t);
    }

    public static class Spotlight {
        public final Title title;
        public Spotlight(Title title) { this.title = title; }
    }

    public static class Rail {
        public final String heading;
        public final List<Title> items;
        public Rail(String heading, List<Title> items) {
            this.heading = heading;
            this.items = items;
        }
    }

    public static class ContinueRail {
        public final List<Api.ContinueItem> items;
        public ContinueRail(List<Api.ContinueItem> items) { this.items = items; }
    }

    private final List<Object> sections;
    private final Listener listener;

    public HomeAdapter(List<Object> sections, Listener listener) {
        this.sections = sections;
        this.listener = listener;
    }

    @Override
    public int getItemViewType(int position) {
        Object s = sections.get(position);
        if (s instanceof Spotlight) return TYPE_SPOTLIGHT;
        if (s instanceof ContinueRail) return TYPE_CONTINUE;
        return TYPE_RAIL;
    }

    @NonNull
    @Override
    public RecyclerView.ViewHolder onCreateViewHolder(@NonNull ViewGroup parent, int viewType) {
        LayoutInflater inf = LayoutInflater.from(parent.getContext());
        if (viewType == TYPE_SPOTLIGHT) {
            return new SpotlightHolder(inf.inflate(R.layout.item_home_spotlight, parent, false));
        }
        if (viewType == TYPE_CONTINUE) {
            return new ContinueHolder(inf.inflate(R.layout.item_home_continue, parent, false));
        }
        return new RailHolder(inf.inflate(R.layout.item_rail, parent, false));
    }

    @Override
    public void onBindViewHolder(@NonNull RecyclerView.ViewHolder holder, int position) {
        Object s = sections.get(position);
        if (holder instanceof SpotlightHolder) {
            SpotlightHolder h = (SpotlightHolder) holder;
            Title t = ((Spotlight) s).title;
            h.title.setText(t.displayTitle());
            h.meta.setText(t.metaLine());
            String url = Api.absUrl(t.banner != null ? t.banner : t.cover);
            if (url != null) {
                Glide.with(h.banner).load(url).centerCrop()
                        .transform(new RoundedCorners(32))
                        .transition(DrawableTransitionOptions.withCrossFade())
                        .placeholder(R.color.card2).error(R.color.card2).into(h.banner);
            }
            h.watch.setOnClickListener(v -> listener.onSpotlightWatch(t));
        } else if (holder instanceof ContinueHolder) {
            ContinueHolder h = (ContinueHolder) holder;
            List<Api.ContinueItem> items = ((ContinueRail) s).items;
            h.list.setLayoutManager(new LinearLayoutManager(h.itemView.getContext(),
                    LinearLayoutManager.HORIZONTAL, false));
            h.list.setAdapter(new ContinueAdapter(items, listener::onContinuePick));
        } else if (holder instanceof RailHolder) {
            RailHolder h = (RailHolder) holder;
            Rail rail = (Rail) s;
            h.heading.setText(rail.heading);
            h.list.setLayoutManager(new LinearLayoutManager(h.itemView.getContext(),
                    LinearLayoutManager.HORIZONTAL, false));
            h.list.setAdapter(new PosterAdapter(rail.items, listener::onPick));
        }
    }

    @Override
    public int getItemCount() {
        return sections.size();
    }

    static class SpotlightHolder extends RecyclerView.ViewHolder {
        android.widget.ImageView banner;
        TextView title, meta;
        android.widget.Button watch;

        SpotlightHolder(View v) {
            super(v);
            banner = v.findViewById(R.id.spotlight_banner);
            title = v.findViewById(R.id.spotlight_title);
            meta = v.findViewById(R.id.spotlight_meta);
            watch = v.findViewById(R.id.spotlight_watch);
        }
    }

    static class ContinueHolder extends RecyclerView.ViewHolder {
        RecyclerView list;

        ContinueHolder(View v) {
            super(v);
            list = v.findViewById(R.id.continue_list);
        }
    }

    static class RailHolder extends RecyclerView.ViewHolder {
        TextView heading;
        RecyclerView list;

        RailHolder(View v) {
            super(v);
            heading = v.findViewById(R.id.rail_title);
            list = v.findViewById(R.id.rail_list);
        }
    }
}
