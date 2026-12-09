package me.vyapora.aniflick;

/**
 * The 4 players, with the exact embed-URL formulas the website uses
 * (server/src/zoko.js buildEmbedUrl, ani-verse/js/zoro-aizen.js).
 */
public class Players {
    public static final String ZOKO = "zoko";
    public static final String TVPLUS = "tvplus";
    public static final String VIDSTREAM3 = "vidstream3";
    public static final String NXSHA = "nxsha";

    public static final String[] ALL = {ZOKO, TVPLUS, VIDSTREAM3, NXSHA};

    public static String label(String id) {
        switch (id) {
            case ZOKO: return "Zoko";
            case TVPLUS: return "TVplus";
            case VIDSTREAM3: return "Vidstream-3 • Hindi";
            case NXSHA: return "Nxsha • Hindi";
            default: return id;
        }
    }

    public static boolean isHindi(String id) {
        return VIDSTREAM3.equals(id) || NXSHA.equals(id);
    }

    /** Hindi buttons need a TMDB id; the site gates them on hindiAvailable/hindiNitro. */
    public static boolean hindiShown(Title t, String id) {
        if (t == null || t.tmdbId == null) return false;
        if (VIDSTREAM3.equals(id)) return t.hindiAvailable;
        if (NXSHA.equals(id)) return t.hindiNitro;
        return false;
    }

    /** Zoko embed: https://zokoanime.video/stream/mal/{id}/{ep}/{track}?color=cae962&autoplay=1&autoskip=1&autonext=1 */
    public static String zokoUrl(Title t, int ep, String track) {
        String route;
        int id;
        if (t.malId != null) {
            route = "mal";
            id = t.malId;
        } else {
            return null;
        }
        if (track == null) track = "sub";
        return "https://zokoanime.video/stream/" + route + "/" + id + "/" + ep + "/" + track
                + "?color=cae962&autoplay=1&autoskip=1&autonext=1";
    }

    public static String defaultPlayer(Title title) {
        return title.malId == null && title.anilistId != null ? TVPLUS : ZOKO;
    }

    /** TVplus embed: https://embed.animetvplus.site/home/embed/{mal|anilist}/{id}/{ep}?accent=cae962 */
    public static String tvplusUrl(Title t, int ep) {
        String route;
        int id;
        if (t.malId != null) {
            route = "mal";
            id = t.malId;
        } else if (t.anilistId != null) {
            route = "anilist";
            id = t.anilistId;
        } else {
            return null;
        }
        return "https://embed.animetvplus.site/home/embed/" + route + "/" + id + "/" + ep + "?accent=cae962";
    }

    private static int hindiSeason(Title t) {
        return t.tmdbSeason > 0 ? t.tmdbSeason : 1;
    }

    private static int hindiEp(Title t, int epNum) {
        return Math.max(1, epNum + t.tmdbEpisodeOffset);
    }

    /** Vidstream-3 (Hindi): https://blakiteapi.xyz/embed/{tmdbId}/{season}-{ep} */
    public static String vidstream3Url(Title t, int ep) {
        if (t.tmdbId == null) return null;
        return "https://blakiteapi.xyz/embed/" + t.tmdbId + "/" + hindiSeason(t) + "-" + hindiEp(t, ep);
    }

    /** Nxsha (Hindi): https://nxsha.space/embed/tv/{tmdbId}/{season}/{ep}?lang=hi */
    public static String nxshaUrl(Title t, int ep) {
        if (t.tmdbId == null) return null;
        return "https://nxsha.space/embed/tv/" + t.tmdbId + "/" + hindiSeason(t) + "/" + hindiEp(t, ep) + "?lang=hi";
    }

    public static String urlFor(String player, Title t, int ep, String zokoTrack) {
        switch (player) {
            case ZOKO: return zokoUrl(t, ep, zokoTrack);
            case TVPLUS: return tvplusUrl(t, ep);
            case VIDSTREAM3: return vidstream3Url(t, ep);
            case NXSHA: return nxshaUrl(t, ep);
            default: return null;
        }
    }
}
