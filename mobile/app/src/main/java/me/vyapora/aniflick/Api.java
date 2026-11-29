package me.vyapora.aniflick;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Minimal HTTP + JSON client for the AniFlick site API. No dependencies. */
public class Api {
    public static final String BASE = "https://aniflick.duckdns.org";
    private static final ExecutorService IO = Executors.newFixedThreadPool(4);

    public interface Callback<T> {
        void onResult(T value);
        void onError(Exception e);
    }

    public static void get(String path, Callback<JSONObject> cb) {
        IO.execute(() -> {
            try {
                cb.onResult(getSync(path));
            } catch (Exception e) {
                cb.onError(e);
            }
        });
    }

    public static JSONObject getSync(String path) throws Exception {
        URL url = new URL(BASE + path);
        HttpURLConnection c = (HttpURLConnection) url.openConnection();
        c.setConnectTimeout(15000);
        c.setReadTimeout(20000);
        c.setRequestProperty("Accept", "application/json");
        c.setRequestProperty("User-Agent", "AniFlick-Android/2.0");
        int code = c.getResponseCode();
        InputStream in = code >= 200 && code < 300 ? c.getInputStream() : c.getErrorStream();
        BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8));
        StringBuilder sb = new StringBuilder();
        String line;
        while ((line = r.readLine()) != null) sb.append(line);
        r.close();
        if (code < 200 || code >= 300) throw new Exception("HTTP " + code);
        return new JSONObject(sb.toString());
    }

    /** Browse rails: sort=trending|popular|top|newest|az, optional extra query. */
    public static void browse(String sort, String extra, int page, int perPage, Callback<List<Title>> cb) {
        String q = "/api/browse?sort=" + enc(sort) + "&page=" + page + "&perPage=" + perPage
                + (extra != null ? extra : "");
        get(q, new Callback<JSONObject>() {
            @Override public void onResult(JSONObject o) {
                cb.onResult(parseResults(o));
            }
            @Override public void onError(Exception e) { cb.onError(e); }
        });
    }

    public static void search(String query, int page, Callback<List<Title>> cb) {
        get("/api/search?q=" + enc(query) + "&page=" + page, new Callback<JSONObject>() {
            @Override public void onResult(JSONObject o) {
                cb.onResult(parseResults(o));
            }
            @Override public void onError(Exception e) { cb.onError(e); }
        });
    }

    /** Detail by catalog slug. */
    public static void detailBySlug(String slug, Callback<DetailResult> cb) {
        get("/api/titles/" + enc(slug), new Callback<JSONObject>() {
            @Override public void onResult(JSONObject o) {
                try {
                    Title t = Title.fromJson(o.optJSONObject("title"));
                    List<Episode> eps = new ArrayList<>();
                    JSONArray arr = o.optJSONArray("episodes");
                    if (arr != null) {
                        for (int i = 0; i < arr.length(); i++) {
                            JSONObject e = arr.optJSONObject(i);
                            if (e != null) eps.add(new Episode(e.optInt("ep_num", i + 1), e.optString("title", "")));
                        }
                    }
                    if (eps.isEmpty() && t != null && t.episodes > 0) {
                        for (int i = 1; i <= t.episodes; i++) eps.add(new Episode(i, ""));
                    }
                    cb.onResult(new DetailResult(t, eps));
                } catch (Exception e) { cb.onError(e); }
            }
            @Override public void onError(Exception e) { cb.onError(e); }
        });
    }

    /** Detail for live-only titles (no catalog slug): /api/live/:anilistId. */
    public static void detailByAnilist(int anilistId, Callback<DetailResult> cb) {
        get("/api/live/" + anilistId, new Callback<JSONObject>() {
            @Override public void onResult(JSONObject o) {
                try {
                    Title t = Title.fromJson(o.optJSONObject("title"));
                    List<Episode> eps = new ArrayList<>();
                    if (t != null && t.episodes > 0) {
                        for (int i = 1; i <= t.episodes; i++) eps.add(new Episode(i, ""));
                    } else if (t != null) {
                        eps.add(new Episode(1, ""));
                    }
                    cb.onResult(new DetailResult(t, eps));
                } catch (Exception e) { cb.onError(e); }
            }
            @Override public void onError(Exception e) { cb.onError(e); }
        });
    }

    public static List<Title> parseResults(JSONObject o) {
        List<Title> out = new ArrayList<>();
        JSONArray arr = o != null ? o.optJSONArray("results") : null;
        if (arr == null) return out;
        for (int i = 0; i < arr.length(); i++) {
            Title t = Title.fromJson(arr.optJSONObject(i));
            if (t != null) out.add(t);
        }
        return out;
    }

    public static String enc(String s) {
        try {
            return URLEncoder.encode(s == null ? "" : s, "UTF-8");
        } catch (Exception e) {
            return "";
        }
    }

    /** Absolute URL for a cover/banner that may be relative (/api/cover?.., img/..). */
    public static String absUrl(String u) {
        if (u == null || u.isEmpty()) return null;
        if (u.startsWith("http://") || u.startsWith("https://")) return u;
        if (u.startsWith("/")) return BASE + u;
        return BASE + "/" + u;
    }

    public static class DetailResult {
        public final Title title;
        public final List<Episode> episodes;
        public DetailResult(Title title, List<Episode> episodes) {
            this.title = title;
            this.episodes = episodes;
        }
    }

    public static class Episode {
        public final int num;
        public final String name;
        public Episode(int num, String name) {
            this.num = num;
            this.name = name == null ? "" : name;
        }
    }
}
