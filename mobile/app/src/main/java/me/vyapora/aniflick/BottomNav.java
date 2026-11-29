package me.vyapora.aniflick;

import android.content.Intent;
import android.graphics.Typeface;
import android.view.View;
import android.widget.TextView;

import androidx.appcompat.app.AppCompatActivity;

/** Bottom navigation shared by the main screens — the single biggest
 *  "this is an app, not a website" signal. */
public class BottomNav {
    public static final int TAB_HOME = 0;
    public static final int TAB_BROWSE = 1;
    public static final int TAB_SEARCH = 2;
    public static final int TAB_MYLIST = 3;

    public static void setup(AppCompatActivity activity, int current) {
        View nav = activity.findViewById(R.id.bottom_nav);
        if (nav == null) return;
        int[] ids = {R.id.nav_home, R.id.nav_browse, R.id.nav_search, R.id.nav_mylist};
        Class<?>[] targets = {
                MainActivity.class, BrowseActivity.class,
                SearchActivity.class, MyListActivity.class
        };
        for (int i = 0; i < ids.length; i++) {
            TextView item = nav.findViewById(ids[i]);
            if (item == null) continue;
            boolean active = i == current;
            item.setTextColor(activity.getResources().getColor(
                    active ? R.color.lime : R.color.muted, null));
            item.setTypeface(null, active ? Typeface.BOLD : Typeface.NORMAL);
            final int idx = i;
            item.setOnClickListener(v -> {
                if (idx == current) return;
                if (idx == TAB_MYLIST && !Auth.isLoggedIn(activity)) {
                    activity.startActivity(new Intent(activity, LoginActivity.class));
                    return;
                }
                Intent in = new Intent(activity, targets[idx]);
                in.addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT);
                activity.startActivity(in);
                activity.overridePendingTransition(0, 0);
            });
        }
    }
}
