package com.fazax.museagenthub;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Plugin backend on-device didaftarkan sebelum super.onCreate (cara
        // Capacitor 6). Library native TIDAK dimuat di sini — pemuatan hanya
        // terjadi saat plugin/service membutuhkannya, agar aplikasi tetap
        // bisa dibuka walaupun .so absen.
        registerPlugin(HubBackendPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
