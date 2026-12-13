package com.fazax.museagenthub;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Best-effort auto-start backend on-device setelah perangkat menyala.
 * Hanya berjalan bila toggle auto-start aktif (default off). Kegagalan
 * memulai foreground service dari background (pembatasan Android/HyperOS)
 * ditangani tanpa crash dan dicatat sebagai error terakhir agar terlihat
 * di UI.
 */
public class HubBootReceiver extends BroadcastReceiver {

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) {
            return;
        }
        if (!HubBackendState.isAutoStartEnabled(context)) {
            return;
        }
        try {
            HubBackendService.start(context);
        } catch (Throwable t) {
            HubBackendState.setLastError(
                    context,
                    "Auto-start setelah boot gagal: " + HubNative.sanitize(t.getMessage()));
        }
    }
}
