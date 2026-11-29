package me.vyapora.aniflick;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONObject;

/**
 * Session handling, exactly like the website: the site sets an
 * HttpOnly cookie named "av_session" (30-day TTL) on login — including
 * social logins. The app signs in inside a WebView (so Turnstile and the
 * site's own login page work as-is), reads that cookie back from the
 * WebView CookieManager, and sends it on every API call.
 */
public class Auth {
    public static final String COOKIE_NAME = "av_session";
    private static final String PREFS = "aniflick_auth";
    private static final String KEY_TOKEN = "token";
    private static final String KEY_USER = "user_json";

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public static String getToken(Context ctx) {
        return prefs(ctx).getString(KEY_TOKEN, null);
    }

    public static boolean isLoggedIn(Context ctx) {
        String t = getToken(ctx);
        return t != null && !t.isEmpty();
    }

    public static void saveToken(Context ctx, String token) {
        prefs(ctx).edit().putString(KEY_TOKEN, token).apply();
    }

    public static void saveUser(Context ctx, User user) {
        prefs(ctx).edit().putString(KEY_USER, user != null ? user.toJsonString() : null).apply();
    }

    public static User getUser(Context ctx) {
        String s = prefs(ctx).getString(KEY_USER, null);
        return User.fromJsonString(s);
    }

    public static void clear(Context ctx) {
        prefs(ctx).edit().remove(KEY_TOKEN).remove(KEY_USER).apply();
    }

    /** Extract the av_session token from a CookieManager cookie string. */
    public static String parseTokenFromCookies(String cookieHeader) {
        if (cookieHeader == null) return null;
        for (String part : cookieHeader.split(";")) {
            String p = part.trim();
            if (p.startsWith(COOKIE_NAME + "=")) {
                String v = p.substring((COOKIE_NAME + "=").length()).trim();
                if (!v.isEmpty()) return v;
            }
        }
        return null;
    }

    public static class User {
        public int id;
        public String email;
        public String name;
        public String avatarTone;

        public static User fromJson(JSONObject o) {
            if (o == null) return null;
            User u = new User();
            u.id = o.optInt("id", 0);
            u.email = o.optString("email", "");
            u.name = o.optString("name", "");
            u.avatarTone = o.optString("avatarTone", "");
            return u;
        }

        public static User fromJsonString(String s) {
            if (s == null) return null;
            try {
                return fromJson(new JSONObject(s));
            } catch (Exception e) {
                return null;
            }
        }

        public String toJsonString() {
            JSONObject o = new JSONObject();
            try {
                o.put("id", id);
                o.put("email", email);
                o.put("name", name);
                o.put("avatarTone", avatarTone);
            } catch (Exception ignored) {}
            return o.toString();
        }

        public String initial() {
            if (name != null && !name.isEmpty()) return name.substring(0, 1).toUpperCase();
            if (email != null && !email.isEmpty()) return email.substring(0, 1).toUpperCase();
            return "A";
        }
    }
}
