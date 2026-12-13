package com.fazax.museagenthub;

import android.content.Context;
import android.content.SharedPreferences;

import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.URL;
import java.security.SecureRandom;
import java.util.Collections;

/**
 * State privat backend on-device: token admin, toggle LAN / WakeLock /
 * auto-start, error terakhir, bind yang sedang berlaku, IP LAN, dan health
 * check HTTP nyata.
 *
 * Token admin dibuat sekali dengan SecureRandom 32 byte (hex 64 karakter)
 * dan disimpan di SharedPreferences MODE_PRIVATE. Nilainya TIDAK pernah
 * ditulis ke log. android:allowBackup="false" di manifest memastikan token
 * dan database hub tidak ikut Android backup.
 */
final class HubBackendState {

    static final int PORT = 8787;
    static final String BACKEND_URL = "http://127.0.0.1:8787";
    static final String MCP_URL = BACKEND_URL + "/mcp";
    static final String BIND_LOOPBACK = "127.0.0.1:8787";
    static final String BIND_LAN = "0.0.0.0:8787";
    static final String DATA_DIR_NAME = "hub-data";

    private static final String PREFS_NAME = "hub_backend";
    private static final String KEY_ADMIN_TOKEN = "admin_token";
    private static final String KEY_LAN_ENABLED = "lan_enabled";
    private static final String KEY_WAKE_LOCK_ENABLED = "wake_lock_enabled";
    private static final String KEY_AUTO_START_ENABLED = "auto_start_enabled";
    private static final String KEY_LAST_ERROR = "last_error";

    /**
     * Bind yang benar-benar dipakai server yang sedang berjalan di proses ini,
     * atau null bila server tidak berjalan. Di-set service saat nativeStart
     * berhasil, dibersihkan saat stop/gagal/destroy. Sengaja in-memory saja:
     * server native hidup di proses ini, jadi nilai persisten bisa basi.
     */
    private static volatile String runningBind = null;

    private HubBackendState() {}

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    /**
     * Mengembalikan token admin lokal, membuatnya pada penyiapan pertama bila
     * belum ada. Nilai tidak pernah di-log. commit() (bukan apply()) agar
     * token yang sudah dipakai server tidak hilang bila proses mati mendadak.
     */
    static synchronized String getOrCreateAdminToken(Context context) {
        SharedPreferences p = prefs(context);
        String token = p.getString(KEY_ADMIN_TOKEN, null);
        if (token == null || token.isEmpty()) {
            byte[] bytes = new byte[32];
            new SecureRandom().nextBytes(bytes);
            StringBuilder sb = new StringBuilder(64);
            for (byte b : bytes) {
                sb.append(Character.forDigit((b >> 4) & 0xF, 16));
                sb.append(Character.forDigit(b & 0xF, 16));
            }
            token = sb.toString();
            p.edit().putString(KEY_ADMIN_TOKEN, token).commit();
        }
        return token;
    }

    // ---- Toggle (default: LAN off, WakeLock on, auto-start off) ----

    static boolean isLanEnabled(Context context) {
        return prefs(context).getBoolean(KEY_LAN_ENABLED, false);
    }

    static void setLanEnabled(Context context, boolean enabled) {
        prefs(context).edit().putBoolean(KEY_LAN_ENABLED, enabled).apply();
    }

    static boolean isWakeLockEnabled(Context context) {
        return prefs(context).getBoolean(KEY_WAKE_LOCK_ENABLED, true);
    }

    static void setWakeLockEnabled(Context context, boolean enabled) {
        prefs(context).edit().putBoolean(KEY_WAKE_LOCK_ENABLED, enabled).apply();
    }

    static boolean isAutoStartEnabled(Context context) {
        return prefs(context).getBoolean(KEY_AUTO_START_ENABLED, false);
    }

    static void setAutoStartEnabled(Context context, boolean enabled) {
        prefs(context).edit().putBoolean(KEY_AUTO_START_ENABLED, enabled).apply();
    }

    // ---- Error terakhir (tanpa secret) ----

    static String getLastError(Context context) {
        return prefs(context).getString(KEY_LAST_ERROR, null);
    }

    static void setLastError(Context context, String error) {
        if (error == null || error.isEmpty()) {
            prefs(context).edit().remove(KEY_LAST_ERROR).apply();
        } else {
            prefs(context).edit().putString(KEY_LAST_ERROR, HubNative.sanitize(error)).apply();
        }
    }

    // ---- Bind ----

    /** Bind sesuai pref LAN saat ini (yang akan dipakai start berikutnya). */
    static String preferredBind(Context context) {
        return isLanEnabled(context) ? BIND_LAN : BIND_LOOPBACK;
    }

    static String getRunningBind() {
        return runningBind;
    }

    static void setRunningBind(String bind) {
        runningBind = bind;
    }

    /**
     * Bind yang dilaporkan ke frontend: bind server berjalan bila server
     * jalan, selain itu bind sesuai pref (yang akan dipakai saat start).
     */
    static String effectiveBind(Context context, boolean running) {
        String actual = runningBind;
        if (running && actual != null) {
            return actual;
        }
        return preferredBind(context);
    }

    /** True bila server jalan dengan bind lama yang berbeda dari pref LAN. */
    static boolean needsRestart(Context context, boolean running) {
        String actual = runningBind;
        return running && actual != null && !actual.equals(preferredBind(context));
    }

    // ---- URL LAN ----

    /**
     * URL MCP lewat LAN: "http://<IP-LAN>:8787/mcp" bila pref LAN aktif dan
     * IP LAN ketemu, selain itu string kosong. Catatan: bila server sedang
     * jalan dengan bind loopback lama (needsRestart=true), URL ini baru
     * benar-benar bisa diakses setelah backend di-restart.
     */
    static String lanMcpUrl(Context context) {
        if (!isLanEnabled(context)) {
            return "";
        }
        String ip = lanIpAddress();
        if (ip == null || ip.isEmpty()) {
            return "";
        }
        return "http://" + ip + ":" + PORT + "/mcp";
    }

    /**
     * IPv4 non-loopback site-local pertama dari NetworkInterface (mis.
     * 192.168.x.x / 10.x.x.x / 172.16-31.x.x). Tidak butuh izin lokasi.
     * Mengembalikan null bila tidak ada (mis. Wi-Fi mati).
     */
    static String lanIpAddress() {
        try {
            for (NetworkInterface iface : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!iface.isUp() || iface.isLoopback() || iface.isVirtual()) {
                    continue;
                }
                for (InetAddress addr : Collections.list(iface.getInetAddresses())) {
                    if (addr instanceof Inet4Address
                            && !addr.isLoopbackAddress()
                            && addr.isSiteLocalAddress()) {
                        return addr.getHostAddress();
                    }
                }
            }
        } catch (Throwable ignored) {
            // Tidak bisa enumerasi interface — anggap tidak ada IP LAN.
        }
        return null;
    }

    // ---- Health check nyata ----

    /** GET http://127.0.0.1:8787/api/health; true hanya bila HTTP 200. Panggil dari thread latar. */
    static boolean httpHealthOk(int timeoutMs) {
        HttpURLConnection connection = null;
        try {
            URL url = new URL(BACKEND_URL + "/api/health");
            connection = (HttpURLConnection) url.openConnection();
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(timeoutMs);
            connection.setReadTimeout(timeoutMs);
            connection.setUseCaches(false);
            return connection.getResponseCode() == HttpURLConnection.HTTP_OK;
        } catch (Throwable ignored) {
            return false;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }
}
