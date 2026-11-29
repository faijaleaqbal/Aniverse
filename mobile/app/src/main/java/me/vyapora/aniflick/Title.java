package me.vyapora.aniflick;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/** One anime, parsed from either the live browse/search shape or titleView. */
public class Title {
    public String slug;          // catalog slug, null for live-only titles
    public String name;
    public String englishTitle;
    public String romajiTitle;
    public String cover;
    public String banner;
    public String synopsis;
    public int episodes;
    public String format;        // TV, Movie, OVA, ONA, Special
    public String kind;
    public String status;        // FINISHED, RELEASING, NOT_YET_RELEASED, ...
    public int year;
    public List<String> genres = new ArrayList<>();
    public int score;            // 0-100
    public Integer malId;
    public Integer anilistId;
    public Integer tmdbId;
    public int tmdbSeason;
    public int tmdbEpisodeOffset;
    public boolean hindiAvailable;
    public boolean hindiNitro;
    public boolean is18plus;
    /** AniList "More Like This" (from /api/live/:id only). */
    public List<Title> recommendations = new ArrayList<>();

    public static Title fromJson(JSONObject o) {
        if (o == null) return null;
        Title t = new Title();
        t.slug = optStr(o, "slug");
        if (t.slug == null) t.slug = optStr(o, "catalogSlug");
        t.name = optStr(o, "name");
        if (t.name == null) t.name = optStr(o, "englishTitle");
        if (t.name == null) t.name = optStr(o, "realTitle");
        t.englishTitle = optStr(o, "englishTitle");
        t.romajiTitle = optStr(o, "romajiTitle");
        t.cover = optStr(o, "cover");
        t.banner = optStr(o, "banner");
        t.synopsis = optStr(o, "synopsis");
        t.episodes = o.optInt("episodes", 0);
        if (t.episodes <= 0) t.episodes = o.optInt("anilistEpisodes", 0);
        t.format = optStr(o, "format");
        t.kind = optStr(o, "kind");
        t.status = optStr(o, "status");
        t.year = o.optInt("year", o.optInt("seasonYear", 0));
        JSONArray g = o.optJSONArray("genres");
        if (g == null) g = o.optJSONArray("anilistGenres");
        if (g != null) {
            for (int i = 0; i < g.length(); i++) {
                String s = g.optString(i, null);
                if (s != null && !s.isEmpty()) t.genres.add(s);
            }
        }
        t.score = o.optInt("score", 0);
        t.malId = optInt(o, "malId");
        t.anilistId = optInt(o, "anilistId");
        t.tmdbId = optInt(o, "tmdbId");
        t.tmdbSeason = o.optInt("tmdbSeason", 0);
        t.tmdbEpisodeOffset = o.optInt("tmdbEpisodeOffset", 0);
        t.hindiAvailable = o.optBoolean("hindiAvailable", false);
        t.hindiNitro = o.optBoolean("hindiNitro", false);
        t.is18plus = o.optBoolean("is18plus", false) || o.optBoolean("isAdult", false);
        JSONArray recs = o.optJSONArray("recommendations");
        if (recs != null) {
            for (int i = 0; i < recs.length(); i++) {
                Title r = Title.fromJson(recs.optJSONObject(i));
                if (r != null) t.recommendations.add(r);
            }
        }
        return t;
    }

    private static String optStr(JSONObject o, String k) {
        String s = o.optString(k, null);
        return (s == null || s.isEmpty() || "null".equals(s)) ? null : s;
    }

    private static Integer optInt(JSONObject o, String k) {
        if (o.isNull(k)) return null;
        int v = o.optInt(k, 0);
        return v > 0 ? v : null;
    }

    public String displayTitle() {
        if (englishTitle != null && !englishTitle.isEmpty()) return englishTitle;
        return name != null ? name : "";
    }

    public String metaLine() {
        List<String> parts = new ArrayList<>();
        if (year > 0) parts.add(String.valueOf(year));
        if (format != null && !format.isEmpty()) parts.add(format);
        if (status != null && !status.isEmpty()) parts.add(statusLabel());
        if (episodes > 0) parts.add(episodes == 1 ? "1 EP" : episodes + " EPS");
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < parts.size(); i++) {
            if (i > 0) sb.append("  •  ");
            sb.append(parts.get(i));
        }
        return sb.toString();
    }

    public String statusLabel() {
        if (status == null) return "";
        switch (status) {
            case "FINISHED": return "Finished";
            case "RELEASING": return "Airing";
            case "NOT_YET_RELEASED": return "Upcoming";
            case "CANCELLED": return "Cancelled";
            case "HIATUS": return "Hiatus";
            default: return status;
        }
    }

    public String scoreText() {
        if (score <= 0) return "";
        return String.format("%.1f", score / 10.0);
    }

    /** Serialize for Intent extras. */
    public String toJsonString() {
        JSONObject o = new JSONObject();
        try {
            o.put("slug", slug);
            o.put("name", name);
            o.put("englishTitle", englishTitle);
            o.put("romajiTitle", romajiTitle);
            o.put("cover", cover);
            o.put("banner", banner);
            o.put("synopsis", synopsis);
            o.put("episodes", episodes);
            o.put("format", format);
            o.put("kind", kind);
            o.put("status", status);
            o.put("year", year);
            o.put("genres", new JSONArray(genres));
            o.put("score", score);
            if (malId != null) o.put("malId", malId);
            if (anilistId != null) o.put("anilistId", anilistId);
            if (tmdbId != null) o.put("tmdbId", tmdbId);
            o.put("tmdbSeason", tmdbSeason);
            o.put("tmdbEpisodeOffset", tmdbEpisodeOffset);
            o.put("hindiAvailable", hindiAvailable);
            o.put("hindiNitro", hindiNitro);
            o.put("is18plus", is18plus);
        } catch (Exception ignored) {}
        return o.toString();
    }

    public static Title fromJsonString(String s) {
        if (s == null) return null;
        try {
            return fromJson(new JSONObject(s));
        } catch (Exception e) {
            return null;
        }
    }
}
