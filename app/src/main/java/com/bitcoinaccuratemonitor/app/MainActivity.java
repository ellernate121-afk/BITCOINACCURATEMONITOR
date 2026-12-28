package com.bitcoinaccuratemonitor.app;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends Activity {

    static final String PREFS = "bitcoin_monitor";
    private static final int REQ_NOTIFICATIONS = 52;

    private WebView web;
    private SharedPreferences prefs;
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private boolean pendingMonitorStart = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);

        getWindow().setStatusBarColor(Color.parseColor("#0A0D12"));
        getWindow().setNavigationBarColor(Color.parseColor("#0D1219"));

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#0A0D12"));

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setMediaPlaybackRequiresUserGesture(true);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri == null ? "" : String.valueOf(uri.getScheme());
                if ("file".equals(scheme)) return false;
                if ("http".equals(scheme) || "https".equals(scheme)) {
                    openExternal(uri.toString());
                }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                dispatchMonitorState(MonitorService.isRunning());
            }
        });

        web.addJavascriptInterface(new Bridge(), "NativeBridge");

        setContentView(web);
        web.loadUrl("file:///android_asset/index.html");
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (web != null) dispatchMonitorState(MonitorService.isRunning());
    }

    @Override
    protected void onDestroy() {
        pool.shutdownNow();
        super.onDestroy();
    }

    private void openExternal(String url) {
        if (url == null) return;
        final String u = url.trim();
        if (!(u.startsWith("http://") || u.startsWith("https://"))) return;
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(u)));
        } catch (Exception ignored) {
        }
    }

    private void startMonitorService() {
        Intent i = new Intent(this, MonitorService.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(i);
        } else {
            startService(i);
        }
    }

    private void dispatchMonitorState(boolean on) {
        if (web == null) return;
        final String script = "window.dispatchEvent(new CustomEvent('nativeMonitorState',{detail:"
                + (on ? "true" : "false") + "}));";
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (web != null) web.evaluateJavascript(script, null);
            }
        });
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_NOTIFICATIONS && pendingMonitorStart) {
            pendingMonitorStart = false;
            startMonitorService();
        }
    }

    private static String readAll(InputStream in, int maxBytes) throws Exception {
        if (in == null) return "";
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        int total = 0;
        while ((n = in.read(buf)) != -1) {
            if (total + n > maxBytes) {
                bos.write(buf, 0, maxBytes - total);
                break;
            }
            bos.write(buf, 0, n);
            total += n;
        }
        in.close();
        return new String(bos.toByteArray(), StandardCharsets.UTF_8);
    }

    private class Bridge {

        @JavascriptInterface
        public String getPref(String key) {
            return prefs.getString(key, "");
        }

        @JavascriptInterface
        public void savePref(String key, String value) {
            prefs.edit().putString(key, value == null ? "" : value).apply();
        }

        @JavascriptInterface
        public void openUrl(String url) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    openExternal(url);
                }
            });
        }

        @JavascriptInterface
        public void startMonitor() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    if (Build.VERSION.SDK_INT >= 33
                            && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                        pendingMonitorStart = true;
                        requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIFICATIONS);
                    } else {
                        startMonitorService();
                    }
                }
            });
        }

        @JavascriptInterface
        public void stopMonitor() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    stopService(new Intent(MainActivity.this, MonitorService.class));
                    prefs.edit().putBoolean(MonitorService.PREF_RUNNING, false).apply();
                    dispatchMonitorState(false);
                }
            });
        }

        @JavascriptInterface
        public boolean isMonitorRunning() {
            return MonitorService.isRunning();
        }

        @JavascriptInterface
        public void requestAsync(final String method, final String urlStr, final String headersJson, final String body, final String callbackId) {
            pool.execute(new Runnable() {
                @Override
                public void run() {
                    final String result = request(method, urlStr, headersJson, body);
                    runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            if (web == null) return;
                            String script = "window.__nativeResponse && window.__nativeResponse(" + JSONObject.quote(callbackId) + "," + JSONObject.quote(result) + ");";
                            web.evaluateJavascript(script, null);
                        }
                    });
                }
            });
        }

        public String request(String method, String urlStr, String headersJson, String body) {
            JSONObject out = new JSONObject();
            HttpURLConnection conn = null;
            try {
                URL url = new URL(urlStr);
                conn = (HttpURLConnection) url.openConnection();
                String m = method == null || method.isEmpty() ? "GET" : method.toUpperCase();
                conn.setRequestMethod(m);
                conn.setConnectTimeout(9000);
                conn.setReadTimeout(20000);
                conn.setInstanceFollowRedirects(true);
                conn.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14; BitcoinAccurateMonitor/1.0)");
                conn.setRequestProperty("Accept", "*/*");

                if (headersJson != null && !headersJson.trim().isEmpty()) {
                    JSONObject h = new JSONObject(headersJson);
                    Iterator<String> it = h.keys();
                    while (it.hasNext()) {
                        String k = it.next();
                        conn.setRequestProperty(k, h.optString(k));
                    }
                }

                if (body != null && !body.isEmpty() && !"GET".equals(m) && !"HEAD".equals(m)) {
                    conn.setDoOutput(true);
                    byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                    conn.setFixedLengthStreamingMode(bytes.length);
                    OutputStream os = conn.getOutputStream();
                    os.write(bytes);
                    os.close();
                }

                int code = conn.getResponseCode();
                InputStream in = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
                String text = readAll(in, 1200000);

                out.put("ok", code >= 200 && code < 300);
                out.put("status", code);
                out.put("body", text);
                out.put("url", conn.getURL().toString());
            } catch (Exception e) {
                try {
                    out.put("ok", false);
                    out.put("status", 0);
                    out.put("error", e.getClass().getSimpleName() + ": " + e.getMessage());
                    out.put("body", "");
                } catch (Exception ignored) {
                }
            } finally {
                if (conn != null) conn.disconnect();
            }
            return out.toString();
        }
    }
}
