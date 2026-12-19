package me.vyapora.aniflick;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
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

    /** Set once by the Application/activity that owns a Context. */
    private static Context appCtx;

    public static void init(Context ctx) {
        appCtx = ctx.getApplicationContext();
    }

    public interface Callback<T> {
        void onResult(T value);
        void onError(Exception e);
    }

    private static String cookieHeader() {
        if (appCtx == null) return null;
        String token = Auth.getToken(appCtx);
        if (token == null || token.isEmpty()) return null;
        return Auth.COOKIE_NAME + "=" + token;
    }

    public static void get(String path, Callback<JSONObject> cb) {
        IO.execute(() -> {
            try {
                cb.onResult(requestSync("GET", path, null));
            } catch (Exception e) {
                cb.onError(e);
            }
        });
    }

    public static void post(String path, JSONObject body, Callback<JSONObject> cb) {
        IO.execute(() -> {
            try {
                cb.onResult(requestSync("POST", path, body));
            } catch (Exception e) {
                cb.onError(e);
            }
        });
    }

    public static void delete(String path, Callback<JSONObject> cb) {
        IO.execute(() -> {
            try {
                cb.onResult(requestSync("DELETE", path, null));
            } catch (Exception e) {
                cb.onError(e);
            }
        });
    }

    public static JSONObject requestSync(String method, String path, JSONObject body) throws Exception {
        URL url = new URL(BASE + path);
        HttpURLConnection c = (HttpURLConnection) url.openConnection();
        c.setRequestMethod(method);
        c.setConnectTimeout(15000);
        c.setReadTimeout(20000);
        c.setRequestProperty("Accept", "application/json");
        c.setRequestProperty("User-Agent", "AniFlick-Android/2.1");
        String cookie = cookieHeader();
        if (cookie != null) c.setRequestProperty("Cookie", cookie);
        c.setRequestProperty("X-AniFlick-Request", "1");
        if (body != null) {
            byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json");
            c.setFixedLengthStreamingMode(bytes.length);
            OutputStream out = c.getOutputStream();
            out.write(bytes);
            out.flush();
            out.close();
        }
        int code = c.getResponseCode();
        InputStream in = code >= 200 && code < 300 ? c.getInputStream() : c.getErrorStream();
        BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8));
        StringBuilder sb = new StringBuilder();
        String line;
        while ((line = r.readLine()) != null) sb.append(line);
        r.close();
        if (code == 401) throw new UnauthorizedException();
        if (code < 200 || code >= 300) throw new Exception("HTTP " + code);
        String text = sb.toString();
        return text.isEmpty() ? new JSONObject() : new JSONObject(text);
    }

    public static class UnauthorizedException extends Exception {
        public UnauthorizedException() {
            super("Unauthorized");
        }
    }

    public static final class TitlePage {
        public final List<Title> items;
        public final int page;
        public final boolean hasNextPage;

        TitlePage(JSONObject response, int requestedPage) {
            items = parseResults(response);
            JSONObject info = response.optJSONObject("pageInfo");
            page = info == null ? requestedPage : info.optInt("currentPage", requestedPage);
            hasNextPage = info != null && info.optBoolean("hasNextPage", false);
        }
    }

    private static void getTitlePage(String path, int page, Callback<TitlePage> cb) {
        get(path, new Callback<JSONObject>() {
            @Override public void onResult(JSONObject response) {
                cb.onResult(new TitlePage(response, page));
            }
            @Override public void onError(Exception e) { cb.onError(e); }
        });
    }

    /** Browse rails: sort=trending|popular|top|newest|az, optional extra query. */
    public static void browse(String sort, String extra, int page, int perPage, Callback<List<Title>> cb) {
        browsePage(sort, extra, page, perPage, new Callback<TitlePage>() {
            @Override public void onResult(TitlePage result) { cb.onResult(result.items); }
            @Override public void onError(Exception e) { cb.onError(e); }
        });
    }

    public static void browsePage(String sort, String extra, int page, int perPage, Callback<TitlePage> cb) {
        String path = "/api/browse?sort=" + enc(sort) + "&page=" + page + "&perPage=" + perPage
                + (extra != null ? extra : "");
        getTitlePage(path, page, cb);
    }

    public static void search(String query, int page, Callback<TitlePage> cb) {
        getTitlePage("/api/search?q=" + enc(query) + "&page=" + page, page, cb);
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
                            if (e != null) {
                                eps.add(new Episode(e.optInt("ep_num", i + 1),
                                        e.optString("title", ""),
                                        e.optInt("duration_sec", 0)));
                            }
                        }
                    }
                    if (eps.isEmpty() && t != null && t.episodes > 0) {
                        for (int i = 1; i <= t.episodes; i++) eps.add(new Episode(i, "", 0));
                    }
                    boolean inWatchlist = false;
                    JSONObject us = o.optJSONObject("userState");
                    if (us != null) inWatchlist = us.optBoolean("inWatchlist", false);
                    cb.onResult(new DetailResult(t, eps, inWatchlist));
                } catch (Exception e) { cb.onError(e); }
            }
            @Override public void onError(Exception e) { cb.onError(e); }
        });
    }

    /** Detail for live-only titles (no catalog slug): /api/live/:anilistId.
     *  The live title carries recommendations ("More Like This"). */
    public static void detailByAnilist(int anilistId, Callback<DetailResult> cb) {
        get("/api/live/" + anilistId, new Callback<JSONObject>() {
            @Override public void onResult(JSONObject o) {
                try {
                    Title t = Title.fromJson(o.optJSONObject("title"));
                    List<Episode> eps = new ArrayList<>();
                    if (t != null && t.episodes > 0) {
                        for (int i = 1; i <= t.episodes; i++) eps.add(new Episode(i, "", 0));
                    } else if (t != null) {
                        eps.add(new Episode(1, "", 0));
                    }
                    cb.onResult(new DetailResult(t, eps, false));
                } catch (Exception e) { cb.onError(e); }
            }
            @Override public void onError(Exception e) { cb.onError(e); }
        });
    }

    /** Recommendations for a catalog title (AniList "More Like This"). */
    public static void recommendations(int anilistId, Callback<List<Title>> cb) {
        get("/api/live/" + anilistId, new Callback<JSONObject>() {
            @Override public void onResult(JSONObject o) {
                try {
                    Title t = Title.fromJson(o.optJSONObject("title"));
                    cb.onResult(t != null ? t.recommendations : new ArrayList<Title>());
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

    public static class AuthResult {
        public final Auth.User user;
        public final String token;
        public AuthResult(Auth.User user, String token) {
            this.user = user;
            this.token = token;
        }
    }

    /**
     * Native email/password sign-in (and register): posts the Turnstile token
     * as cf-turnstile-response — the same field the website form sends — and
     * reads the av_session cookie back from the Set-Cookie header, since the
     * app has no cookie jar for API calls.
     */
    public static void loginNative(String email, String password, String turnstileToken,
                                   Callback<AuthResult> cb) {
        authNative("/api/auth/login", null, email, password, turnstileToken, cb);
    }

    public static void registerNative(String name, String email, String password,
                                      String turnstileToken, Callback<AuthResult> cb) {
        authNative("/api/auth/register", name, email, password, turnstileToken, cb);
    }

    private static void authNative(String path, String name, String email, String password,
                                   String turnstileToken, Callback<AuthResult> cb) {
        IO.execute(() -> {
            try {
                JSONObject body = new JSONObject();
                if (name != null) body.put("name", name);
                body.put("email", email);
                body.put("password", password);
                body.put("cf-turnstile-response", turnstileToken == null ? "" : turnstileToken);

                URL url = new URL(BASE + path);
                HttpURLConnection c = (HttpURLConnection) url.openConnection();
                c.setRequestMethod("POST");
                c.setConnectTimeout(15000);
                c.setReadTimeout(20000);
                c.setRequestProperty("Accept", "application/json");
                c.setRequestProperty("Content-Type", "application/json");
                c.setRequestProperty("X-AniFlick-Request", "1");
                c.setRequestProperty("User-Agent", "AniFlick-Android/2.3");
                byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
                c.setDoOutput(true);
                c.setFixedLengthStreamingMode(bytes.length);
                OutputStream out = c.getOutputStream();
                out.write(bytes);
                out.flush();
                out.close();

                int code = c.getResponseCode();
                InputStream in = code >= 200 && code < 300 ? c.getInputStream() : c.getErrorStream();
                BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8));
                StringBuilder sb = new StringBuilder();
                String line;
                while ((line = r.readLine()) != null) sb.append(line);
                r.close();
                String text = sb.toString();

                if (code < 200 || code >= 300) {
                    String msg = "Sign-in failed.";
                    try {
                        JSONObject err = new JSONObject(text);
                        JSONObject e = err.optJSONObject("error");
                        if (e != null && !e.optString("message", "").isEmpty()) {
                            msg = e.optString("message");
                        }
                    } catch (Exception ignored) {}
                    throw new Exception(msg);
                }

                String token = null;
                java.util.List<String> setCookies = c.getHeaderFields().get("Set-Cookie");
                if (setCookies != null) {
                    for (String h : setCookies) {
                        String t = Auth.parseTokenFromCookies(h);
                        if (t != null) {
                            token = t;
                            break;
                        }
                    }
                }
                JSONObject o = new JSONObject(text);
                Auth.User user = Auth.User.fromJson(o.optJSONObject("user"));
                if (token == null || user == null) throw new Exception("Sign-in failed.");
                cb.onResult(new AuthResult(user, token));
            } catch (Exception e) {
                cb.onError(e);
            }
        });
    }

    // ---- Auth / user data (same as the website) ----

    public static class MeResult {
        public final Auth.User user;
        public final int watchlistCount;
        public final int continueCount;
        public MeResult(Auth.User user, int watchlistCount, int continueCount) {
            this.user = user;
            this.watchlistCount = watchlistCount;
            this.continueCount = continueCount;
        }
    }

    public static void me(Callback<MeResult> cb) {
        get("/api/auth/me", new Callback<JSONObject>() {
            @Override public void onResult(JSONObject o) {
                Auth.User u = Auth.User.fromJson(o.optJSONObject("user"));
                JSONObject s = o.optJSONObject("stats");
                cb.onResult(new MeResult(u,
                        s != null ? s.optInt("watchlistCount", 0) : 0,
                        s != null ? s.optInt("continueCount", 0) : 0));
            }
            @Override public void onError(Exception e) { cb.onError(e); }
        });
    }

    public static void logout(Callback<JSONObject> cb) {
        post("/api/auth/logout", new JSONObject(), cb);
    }

    public static void watchlist(Callback<List<Title>> cb) {
        get("/api/watchlist", new Callback<JSONObject>() {
            @Override public void onResult(JSONObject o) {
                List<Title> out = new ArrayList<>();
                JSONArray arr = o.optJSONArray("items");
                if (arr != null) {
                    for (int i = 0; i < arr.length(); i++) {
                        Title t = Title.fromJson(arr.optJSONObject(i));
                        if (t != null) out.add(t);
                    }
                }
                cb.onResult(out);
            }
            @Override public void onError(Exception e) { cb.onError(e); }
        });
    }

    public static void watchlistAdd(String slug, Callback<JSONObject> cb) {
        post("/api/watchlist/" + enc(slug), new JSONObject(), cb);
    }

    public static void watchlistRemove(String slug, Callback<JSONObject> cb) {
        delete("/api/watchlist/" + enc(slug), cb);
    }

    public static class ContinueItem {
        public String slug;
        public String titleName;
        public int episodeNum;
        public String episodeTitle;
        public int positionSec;
        public int durationSec;
        public int percent;
        public String cover;
        public String banner;
    }

    public static void continueWatching(Callback<List<ContinueItem>> cb) {
        get("/api/progress/continue", new Callback<JSONObject>() {
            @Override public void onResult(JSONObject o) {
                List<ContinueItem> out = new ArrayList<>();
                JSONArray arr = o.optJSONArray("items");
                if (arr != null) {
                    for (int i = 0; i < arr.length(); i++) {
                        JSONObject j = arr.optJSONObject(i);
                        if (j == null) continue;
                        ContinueItem c = new ContinueItem();
                        c.slug = j.optString("slug", null);
                        c.titleName = j.optString("titleName", "");
                        c.episodeNum = j.optInt("episodeNum", 1);
                        c.episodeTitle = j.optString("episodeTitle", "");
                        c.positionSec = j.optInt("positionSec", 0);
                        c.durationSec = j.optInt("durationSec", 0);
                        c.percent = j.optInt("percent", 0);
                        c.cover = j.optString("cover", null);
                        c.banner = j.optString("banner", null);
                        out.add(c);
                    }
                }
                cb.onResult(out);
            }
            @Override public void onError(Exception e) { cb.onError(e); }
        });
    }

    /** Record that the user started an episode (feeds Continue Watching + History). */
    public static void postProgress(String slug, int episode, int positionSec, int durationSec) {
        IO.execute(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("slug", slug);
                body.put("episode", episode);
                body.put("positionSec", positionSec);
                body.put("durationSec", durationSec > 0 ? durationSec : 1440);
                requestSync("POST", "/api/progress", body);
            } catch (Exception ignored) {
                // Progress is best-effort; never block playback.
            }
        });
    }

    public static class HistoryItem {
        public String slug;
        public int episodeNum;
        public boolean completed;
        public String watchedAt;
        public String titleName;
    }

    public static void history(Callback<List<HistoryItem>> cb) {
        get("/api/history", new Callback<JSONObject>() {
            @Override public void onResult(JSONObject o) {
                List<HistoryItem> out = new ArrayList<>();
                JSONArray arr = o.optJSONArray("history");
                if (arr != null) {
                    for (int i = 0; i < arr.length(); i++) {
                        JSONObject j = arr.optJSONObject(i);
                        if (j == null) continue;
                        HistoryItem h = new HistoryItem();
                        h.slug = j.optString("title_slug", null);
                        h.episodeNum = j.optInt("episode_num", 1);
                        h.completed = j.optInt("completed", 0) == 1;
                        h.watchedAt = j.optString("watched_at", "");
                        h.titleName = j.optString("title_name", "");
                        out.add(h);
                    }
                }
                cb.onResult(out);
            }
            @Override public void onError(Exception e) { cb.onError(e); }
        });
    }

    public static class DetailResult {
        public final Title title;
        public final List<Episode> episodes;
        public final boolean inWatchlist;
        public DetailResult(Title title, List<Episode> episodes, boolean inWatchlist) {
            this.title = title;
            this.episodes = episodes;
            this.inWatchlist = inWatchlist;
        }
    }

    public static class Episode {
        public final int num;
        public final String name;
        public final int durationSec;
        public Episode(int num, String name, int durationSec) {
            this.num = num;
            this.name = name == null ? "" : name;
            this.durationSec = durationSec;
        }
    }
}
