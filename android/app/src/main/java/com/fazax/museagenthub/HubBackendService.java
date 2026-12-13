package com.fazax.museagenthub;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import java.io.File;

/**
 * Foreground service yang menjalankan backend Rust Muse Agent Hub di dalam
 * perangkat (bind 127.0.0.1:8787, atau 0.0.0.0:8787 bila akses LAN aktif).
 *
 * - Notifikasi persisten di channel sendiri + aksi "Hentikan".
 * - foregroundServiceType specialUse (subtype local_mcp_agent_hub_backend).
 * - Partial WakeLock hanya selama server benar-benar berjalan dan toggle
 *   WakeLock aktif (default on).
 * - Bila nativeStart gagal: error dicatat ke HubBackendState, service
 *   berhenti sendiri, dan tidak pernah mengklaim server berjalan.
 * - Token admin tidak pernah ditulis ke log.
 */
public class HubBackendService extends Service {

    static final String ACTION_START = "com.fazax.museagenthub.action.START_BACKEND";
    static final String ACTION_STOP = "com.fazax.museagenthub.action.STOP_BACKEND";
    static final String ACTION_APPLY_WAKE_LOCK =
            "com.fazax.museagenthub.action.APPLY_WAKE_LOCK";

    private static final String CHANNEL_ID = "hub_backend";
    private static final int NOTIFICATION_ID = 8787;
    private static final String WAKE_LOCK_TAG = "MuseAgentHub:BackendWakeLock";

    private PowerManager.WakeLock wakeLock;
    private boolean foregroundStarted = false;
    private boolean backendStarted = false;

    /** Mulai foreground service (aman dipanggil berulang). */
    static void start(Context context) {
        Intent intent = new Intent(context, HubBackendService.class);
        intent.setAction(ACTION_START);
        ContextCompat.startForegroundService(context, intent);
    }

    /** Kirim aksi stop ke service; fallback stopService bila pengiriman gagal. */
    static void stop(Context context) {
        Intent intent = new Intent(context, HubBackendService.class);
        intent.setAction(ACTION_STOP);
        try {
            context.startService(intent);
        } catch (Throwable ignored) {
            try {
                context.stopService(new Intent(context, HubBackendService.class));
            } catch (Throwable ignoredAgain) {
                // Service memang tidak berjalan.
            }
        }
    }

    /** Terapkan ulang toggle WakeLock sekarang juga bila service berjalan. */
    static void applyWakeLock(Context context) {
        Intent intent = new Intent(context, HubBackendService.class);
        intent.setAction(ACTION_APPLY_WAKE_LOCK);
        try {
            context.startService(intent);
        } catch (Throwable ignored) {
            // Service tidak berjalan — WakeLock diterapkan saat start berikutnya.
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createNotificationChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action)) {
            handleStop();
            return START_NOT_STICKY;
        }
        if (ACTION_APPLY_WAKE_LOCK.equals(action)) {
            if (!backendStarted && HubNative.getInstance().isBackendRunning()) {
                // Instance service baru tetapi server native masih jalan
                // (mis. service lama dimatikan sistem): adopsi state-nya
                // agar onDestroy tidak mematikan backend yang sehat.
                backendStarted = true;
                if (HubBackendState.getRunningBind() == null) {
                    HubBackendState.setRunningBind(HubBackendState.preferredBind(this));
                }
                ensureForeground();
            }
            if (backendStarted) {
                applyWakeLockInternal();
                return START_STICKY;
            }
            // Service tidak sedang menjalankan server; jangan hidup sebagai zombie.
            stopSelf();
            return START_NOT_STICKY;
        }
        // ACTION_START, atau restart sistem (intent null) setelah proses
        // dimatikan saat START_STICKY: mulai backend lagi.
        return handleStart();
    }

    @Override
    public void onDestroy() {
        releaseWakeLock();
        if (backendStarted || HubNative.getInstance().isBackendRunning()) {
            HubNative.getInstance().stopBackend();
        }
        backendStarted = false;
        HubBackendState.setRunningBind(null);
        super.onDestroy();
    }

    private int handleStart() {
        if (!ensureForeground()) {
            stopSelf();
            return START_NOT_STICKY;
        }
        HubNative nativeBackend = HubNative.getInstance();
        if (nativeBackend.isBackendRunning()) {
            // Sudah jalan (mungkin dengan bind lama bila pref LAN berubah —
            // itu dilaporkan sebagai needsRestart, bukan restart diam-diam).
            backendStarted = true;
            if (HubBackendState.getRunningBind() == null) {
                HubBackendState.setRunningBind(HubBackendState.preferredBind(this));
            }
            applyWakeLockInternal();
            updateNotification(runningText());
            return START_STICKY;
        }
        if (!startBackendInternal()) {
            // nativeStart gagal: error sudah dicatat di startBackendInternal.
            backendStarted = false;
            HubBackendState.setRunningBind(null);
            releaseWakeLock();
            stopForegroundCompat();
            stopSelf();
            return START_NOT_STICKY;
        }
        return START_STICKY;
    }

    private void handleStop() {
        backendStarted = false;
        releaseWakeLock();
        if (HubNative.getInstance().isBackendRunning()) {
            HubNative.getInstance().stopBackend();
        }
        HubBackendState.setRunningBind(null);
        // Stop oleh pengguna bukan error; bersihkan error lama agar UI bersih.
        HubBackendState.setLastError(this, null);
        stopForegroundCompat();
        stopSelf();
    }

    /**
     * Memulai backend native dengan dataDir=filesDir/hub-data, token admin
     * dari HubBackendState, dan bind sesuai pref LAN. True hanya bila server
     * benar-benar berjalan setelah nativeStart.
     */
    private boolean startBackendInternal() {
        HubNative nativeBackend = HubNative.getInstance();
        File dataDir = new File(getFilesDir(), HubBackendState.DATA_DIR_NAME);
        if (!dataDir.exists() && !dataDir.mkdirs()) {
            HubBackendState.setLastError(this, "Gagal membuat direktori data backend lokal.");
            return false;
        }
        String bind = HubBackendState.preferredBind(this);
        String adminToken = HubBackendState.getOrCreateAdminToken(this);
        boolean ok = nativeBackend.startBackend(dataDir.getAbsolutePath(), adminToken, bind);
        if (ok && nativeBackend.isBackendRunning()) {
            backendStarted = true;
            HubBackendState.setRunningBind(bind);
            HubBackendState.setLastError(this, null);
            applyWakeLockInternal();
            updateNotification(runningText());
            return true;
        }
        backendStarted = false;
        String err = nativeBackend.lastBackendError();
        HubBackendState.setLastError(
                this, err != null ? err : "Backend lokal gagal dimulai.");
        return false;
    }

    /** Memulai foreground; false bila sistem menolak (error dicatat). */
    private boolean ensureForeground() {
        if (foregroundStarted) {
            return true;
        }
        try {
            Notification notification = buildNotification("Memulai backend lokal…");
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(
                        NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            foregroundStarted = true;
            return true;
        } catch (Throwable t) {
            HubBackendState.setLastError(
                    this,
                    "Gagal memulai foreground service: " + HubNative.sanitize(t.getMessage()));
            return false;
        }
    }

    private void stopForegroundCompat() {
        if (!foregroundStarted) {
            return;
        }
        try {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (Throwable ignored) {
            // Abaikan — service tetap dihentikan oleh pemanggil.
        }
        foregroundStarted = false;
    }

    private String runningText() {
        String bind = HubBackendState.getRunningBind();
        return "Backend lokal berjalan di " + (bind != null ? bind : HubBackendState.BIND_LOOPBACK);
    }

    /** Partial WakeLock hanya saat server benar-benar jalan dan toggle on. */
    private void applyWakeLockInternal() {
        if (!backendStarted || !HubBackendState.isWakeLockEnabled(this)) {
            releaseWakeLock();
            return;
        }
        try {
            if (wakeLock == null) {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm == null) {
                    return;
                }
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG);
                wakeLock.setReferenceCounted(false);
            }
            if (!wakeLock.isHeld()) {
                wakeLock.acquire();
            }
        } catch (Throwable ignored) {
            // WakeLock gagal diperoleh — backend tetap berjalan tanpa WakeLock.
        }
    }

    private void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) {
                wakeLock.release();
            }
        } catch (Throwable ignored) {
            // Abaikan.
        }
    }

    private void createNotificationChannel() {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) {
            return;
        }
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "Backend Muse Agent Hub", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Menjaga backend Muse Agent Hub tetap berjalan di perangkat ini.");
        nm.createNotificationChannel(channel);
    }

    private Notification buildNotification(String text) {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(
                this, 0, openIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent stopIntent = new Intent(this, HubBackendService.class);
        stopIntent.setAction(ACTION_STOP);
        PendingIntent stopPendingIntent = PendingIntent.getService(
                this, 1, stopIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        return new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentTitle("Muse Agent Hub — backend perangkat")
                .setContentText(text)
                .setOngoing(true)
                .setContentIntent(contentIntent)
                .addAction(0, "Hentikan", stopPendingIntent)
                .build();
    }

    private void updateNotification(String text) {
        try {
            NotificationManager nm =
                    (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.notify(NOTIFICATION_ID, buildNotification(text));
            }
        } catch (Throwable ignored) {
            // Notifikasi tidak kritis untuk backend.
        }
    }
}
