package com.fazax.museagenthub;

/**
 * Jembatan JNI ke backend Rust Muse Agent Hub yang ditanam di APK (v0.2.0).
 *
 * Kontrak native (disediakan worker Rust):
 *   - Library: "muse_agent_hub" (libmuse_agent_hub.so, arm64-v8a)
 *   - boolean nativeStart(String dataDir, String adminToken, String bind)
 *   - boolean nativeStop()
 *   - boolean nativeIsRunning()
 *   - String  nativeLastError()
 *
 * Library TIDAK dimuat saat kelas ini pertama kali disentuh oleh MainActivity;
 * pemuatan hanya terjadi lewat {@link #ensureLoaded()} yang dipanggil plugin /
 * service. Kegagalan memuat (mis. .so belum dibundel atau ABI tidak cocok)
 * ditangkap dan disimpan di {@link #loadError}, tidak pernah melempar crash.
 */
public final class HubNative {

    private static volatile boolean loadAttempted = false;
    private static volatile boolean loaded = false;

    /** Pesan error pemuatan library (tersanitasi), atau null bila berhasil/belum dicoba. */
    public static volatile String loadError = null;

    private HubNative() {}

    // ---- Deklarasi native sesuai kontrak worker Rust ----
    public native boolean nativeStart(String dataDir, String adminToken, String bind);

    public native boolean nativeStop();

    public native boolean nativeIsRunning();

    public native String nativeLastError();

    private static final HubNative INSTANCE = new HubNative();

    public static HubNative getInstance() {
        return INSTANCE;
    }

    /**
     * Mencoba memuat library native sekali (idempotent). Mengembalikan true
     * bila library berhasil dimuat. Kegagalan ditangkap; pesan error disimpan
     * di {@link #loadError} dalam bentuk tersanitasi.
     */
    public static synchronized boolean ensureLoaded() {
        if (loadAttempted) {
            return loaded;
        }
        loadAttempted = true;
        try {
            System.loadLibrary("muse_agent_hub");
            loaded = true;
            loadError = null;
        } catch (Throwable t) {
            // UnsatisfiedLinkError (.so absen / ABI salah), SecurityException, dll.
            loaded = false;
            loadError = sanitize(t.getMessage());
        }
        return loaded;
    }

    public static boolean isLoaded() {
        return loaded;
    }

    /** Pesan error pemuatan library (tersanitasi), atau null bila berhasil. */
    public static String getLoadError() {
        return loadError;
    }

    /** Wrapper aman: false bila library tidak termuat. */
    public boolean startBackend(String dataDir, String adminToken, String bind) {
        if (!ensureLoaded()) {
            return false;
        }
        try {
            return nativeStart(dataDir, adminToken, bind);
        } catch (Throwable t) {
            return false;
        }
    }

    /** Wrapper aman: false bila library tidak termuat atau nativeStop gagal. */
    public boolean stopBackend() {
        if (!loaded) {
            return false;
        }
        try {
            return nativeStop();
        } catch (Throwable t) {
            return false;
        }
    }

    /** Wrapper aman: false bila library tidak termuat. */
    public boolean isBackendRunning() {
        if (!loaded) {
            return false;
        }
        try {
            return nativeIsRunning();
        } catch (Throwable t) {
            return false;
        }
    }

    /** Wrapper aman: error terakhir dari backend native, atau null bila tidak ada. */
    public String lastBackendError() {
        if (!loaded) {
            return loadError;
        }
        try {
            String err = nativeLastError();
            return (err == null || err.isEmpty()) ? null : sanitize(err);
        } catch (Throwable t) {
            return sanitize(t.getMessage());
        }
    }

    /** Batasi panjang pesan dan buang karakter kontrol agar aman ditampilkan. */
    static String sanitize(String message) {
        if (message == null) {
            return "Library native tidak dapat dimuat.";
        }
        String cleaned = message.replaceAll("[\\p{Cntrl}]", " ").trim();
        if (cleaned.isEmpty()) {
            return "Library native tidak dapat dimuat.";
        }
        return cleaned.length() > 300 ? cleaned.substring(0, 300) : cleaned;
    }
}
