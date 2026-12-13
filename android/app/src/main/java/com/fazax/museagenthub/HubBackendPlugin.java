package com.fazax.museagenthub;

import android.content.Context;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Plugin Capacitor "HubBackend" — jembatan UI ke backend on-device.
 *
 * Metode (semua resolve status kecuali getConnection):
 *   - start() / stop() / status()
 *       -> {running, healthy, nativeLoaded, bind, lanEnabled, needsRestart,
 *           wakeLockEnabled, autoStartEnabled, backendUrl, mcpUrl,
 *           lanMcpUrl, lastError}
 *   - getConnection()
 *       -> {backendUrl, adminToken, mcpUrl, lanMcpUrl, running}
 *   - setLanAccess({enabled}) / setWakeLock({enabled}) /
 *     setAutoStart({enabled}) -> status yang sama.
 *
 * backendUrl selalu "http://127.0.0.1:8787", mcpUrl backendUrl + "/mcp",
 * lanMcpUrl "http://<IP-LAN>:8787/mcp" bila pref LAN aktif dan IP ketemu,
 * selain itu "". lastError selalu string; "" berarti tidak ada error.
 * bind adalah bind server yang sedang berjalan (atau bind sesuai pref bila
 * server mati); needsRestart=true bila pref LAN berbeda dari bind server
 * yang sedang berjalan.
 *
 * setLanAccess hanya menyimpan pref (tidak restart otomatis; frontend
 * menampilkan perlu restart + tombol restart). setWakeLock berlaku segera
 * bila service jalan. setAutoStart hanya menyimpan pref.
 *
 * Semua pekerjaan yang bisa memblokir (menunggu native, health check HTTP)
 * berjalan di executor satu thread agar start/stop/status terserialisasi
 * dan thread bridge/main tidak terblokir. Semua metode aman dipanggil
 * berulang. Token admin tidak pernah di-log.
 */
@CapacitorPlugin(name = "HubBackend")
public class HubBackendPlugin extends Plugin {

    private static final long START_TIMEOUT_MS = 10_000;
    private static final long STOP_TIMEOUT_MS = 5_000;
    private static final long POLL_INTERVAL_MS = 200;
    private static final int HEALTH_TIMEOUT_MS = 1_500;

    private final ExecutorService executor = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "HubBackendPlugin");
        thread.setDaemon(true);
        return thread;
    });

    @Override
    protected void handleOnDestroy() {
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    @PluginMethod
    public void start(PluginCall call) {
        Context context = getContext();
        executor.execute(() -> {
            HubNative nativeBackend = HubNative.getInstance();
            if (nativeBackend.isBackendRunning()
                    && HubBackendState.httpHealthOk(HEALTH_TIMEOUT_MS)) {
                call.resolve(buildStatus(context));
                return;
            }
            // Bersihkan error lama agar kegagalan percobaan ini bisa dibedakan.
            HubBackendState.setLastError(context, null);
            try {
                HubBackendService.start(context);
            } catch (Throwable t) {
                String message = "Gagal memulai backend perangkat: "
                        + HubNative.sanitize(t.getMessage());
                HubBackendState.setLastError(context, message);
                call.reject(message);
                return;
            }
            long deadline = System.currentTimeMillis() + START_TIMEOUT_MS;
            while (System.currentTimeMillis() < deadline) {
                if (nativeBackend.isBackendRunning()
                        && HubBackendState.httpHealthOk(HEALTH_TIMEOUT_MS)) {
                    call.resolve(buildStatus(context));
                    return;
                }
                String lastError = HubBackendState.getLastError(context);
                if (lastError != null && !nativeBackend.isBackendRunning()) {
                    // Service mencatat kegagalan nativeStart lalu berhenti.
                    call.reject(lastError);
                    return;
                }
                sleepQuietly(POLL_INTERVAL_MS);
            }
            String lastError = HubBackendState.getLastError(context);
            if (lastError != null) {
                call.reject(lastError);
            } else if (nativeBackend.isBackendRunning()) {
                String message = "Backend berjalan tetapi health check /api/health "
                        + "belum merespons 200 dalam 10 detik.";
                HubBackendState.setLastError(context, message);
                call.reject(message);
            } else {
                String message = "Backend perangkat tidak merespons setelah dimulai. "
                        + "Periksa status backend.";
                HubBackendState.setLastError(context, message);
                call.reject(message);
            }
        });
    }

    @PluginMethod
    public void stop(PluginCall call) {
        Context context = getContext();
        executor.execute(() -> {
            try {
                HubBackendService.stop(context);
            } catch (Throwable ignored) {
                // Status di bawah tetap melaporkan keadaan sebenarnya.
            }
            long deadline = System.currentTimeMillis() + STOP_TIMEOUT_MS;
            while (HubNative.getInstance().isBackendRunning()
                    && System.currentTimeMillis() < deadline) {
                sleepQuietly(POLL_INTERVAL_MS);
            }
            // Resolve status apa adanya; field running menunjukkan hasil nyata
            // bila native belum berhenti dalam batas waktu.
            call.resolve(buildStatus(context));
        });
    }

    @PluginMethod
    public void status(PluginCall call) {
        Context context = getContext();
        executor.execute(() -> call.resolve(buildStatus(context)));
    }

    @PluginMethod
    public void getConnection(PluginCall call) {
        Context context = getContext();
        JSObject result = new JSObject();
        result.put("backendUrl", HubBackendState.BACKEND_URL);
        result.put("adminToken", HubBackendState.getOrCreateAdminToken(context));
        result.put("mcpUrl", HubBackendState.MCP_URL);
        result.put("lanMcpUrl", HubBackendState.lanMcpUrl(context));
        result.put("running", HubNative.getInstance().isBackendRunning());
        call.resolve(result);
    }

    @PluginMethod
    public void setLanAccess(PluginCall call) {
        Boolean enabled = call.getBoolean("enabled");
        if (enabled == null) {
            call.reject("Parameter enabled wajib diisi.");
            return;
        }
        Context context = getContext();
        // Hanya persist pref; restart adalah keputusan pengguna lewat UI.
        HubBackendState.setLanEnabled(context, enabled);
        executor.execute(() -> call.resolve(buildStatus(context)));
    }

    @PluginMethod
    public void setWakeLock(PluginCall call) {
        Boolean enabled = call.getBoolean("enabled");
        if (enabled == null) {
            call.reject("Parameter enabled wajib diisi.");
            return;
        }
        Context context = getContext();
        HubBackendState.setWakeLockEnabled(context, enabled);
        if (HubNative.getInstance().isBackendRunning()) {
            HubBackendService.applyWakeLock(context);
        }
        executor.execute(() -> call.resolve(buildStatus(context)));
    }

    @PluginMethod
    public void setAutoStart(PluginCall call) {
        Boolean enabled = call.getBoolean("enabled");
        if (enabled == null) {
            call.reject("Parameter enabled wajib diisi.");
            return;
        }
        Context context = getContext();
        HubBackendState.setAutoStartEnabled(context, enabled);
        executor.execute(() -> call.resolve(buildStatus(context)));
    }

    /**
     * Membangun status lengkap. Harus dipanggil dari thread latar karena
     * melakukan health check HTTP nyata (timeout pendek) bila server jalan.
     */
    private JSObject buildStatus(Context context) {
        // Muat .so bila belum dicoba agar nativeLoaded jujur sejak status
        // pertama; pemuatan tidak memulai server.
        HubNative.ensureLoaded();
        boolean running = HubNative.getInstance().isBackendRunning();
        boolean healthy = running && HubBackendState.httpHealthOk(HEALTH_TIMEOUT_MS);

        JSObject o = new JSObject();
        o.put("running", running);
        o.put("healthy", healthy);
        o.put("nativeLoaded", HubNative.isLoaded());
        o.put("bind", HubBackendState.effectiveBind(context, running));
        o.put("lanEnabled", HubBackendState.isLanEnabled(context));
        o.put("needsRestart", HubBackendState.needsRestart(context, running));
        o.put("wakeLockEnabled", HubBackendState.isWakeLockEnabled(context));
        o.put("autoStartEnabled", HubBackendState.isAutoStartEnabled(context));
        o.put("backendUrl", HubBackendState.BACKEND_URL);
        o.put("mcpUrl", HubBackendState.MCP_URL);
        o.put("lanMcpUrl", HubBackendState.lanMcpUrl(context));
        o.put("lastError", currentLastError(context, running));
        return o;
    }

    /** Error terakhir sebagai string; "" bila tidak ada. */
    private String currentLastError(Context context, boolean running) {
        String lastError = HubBackendState.getLastError(context);
        if (lastError != null && !lastError.isEmpty()) {
            return lastError;
        }
        if (!HubNative.isLoaded()) {
            String loadError = HubNative.getLoadError();
            return loadError != null ? loadError : "";
        }
        if (!running) {
            // Server mati tanpa error tercatat (mis. mati sendiri): tanyakan
            // error terakhir native. Saat server jalan, error native lama
            // tidak ditampilkan agar tidak basi.
            String nativeError = HubNative.getInstance().lastBackendError();
            return nativeError != null ? nativeError : "";
        }
        return "";
    }

    private static void sleepQuietly(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
