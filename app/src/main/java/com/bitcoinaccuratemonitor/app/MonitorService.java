package com.bitcoinaccuratemonitor.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.NumberFormat;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

public class MonitorService extends Service {

    static final String PREF_RUNNING = "monitor_enabled";
    private static final String CHANNEL_STATUS = "btc_monitor_status";
    private static final String CHANNEL_ALERTS = "btc_monitor_alerts";
    private static final int NOTIF_STATUS = 1001;
    private static final int NOTIF_ALERT_BASE = 2000;
    private static final long ALERT_COOLDOWN_MS = 10L * 60L * 1000L;

    private static final String COINBASE_TICKER = "https://api.exchange.coinbase.com/products/BTC-USD/ticker";
    private static final String COINBASE_STATS = "https://api.exchange.coinbase.com/products/BTC-USD/stats";
    private static final String KRAKEN_TICKER = "https://api.kraken.com/0/public/Ticker?pair=XBTUSD";
    private static final String BITSTAMP_TICKER = "https://www.bitstamp.net/api/v2/ticker/btcusd/";

    private static volatile boolean running = false;

    private SharedPreferences prefs;
    private NotificationManager notifications;
    private ScheduledExecutorService loop;
    private final ArrayDeque<Sample> samples = new ArrayDeque<>();
    private double previousPrice = Double.NaN;
    private int alertSeq = 0;

    private static class Sample {
        final long t;
        final double p;

        Sample(long t, double p) {
            this.t = t;
            this.p = p;
        }
    }

    static boolean isRunning() {
        return running;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        prefs = getSharedPreferences(MainActivity.PREFS, MODE_PRIVATE);
        notifications = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        createChannels();
        running = true;
        prefs.edit().putBoolean(PREF_RUNNING, true).apply();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && "STOP".equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }

        startForegroundCompat(buildOngoing("Bitcoin monitor starting", "Connecting to exchange feeds..."));

        if (loop == null) {
            loop = Executors.newSingleThreadScheduledExecutor();
            loop.schedule(new Runnable() {
                @Override
                public void run() {
                    safePoll();
                }
            }, 0, TimeUnit.MILLISECONDS);
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        if (prefs != null) prefs.edit().putBoolean(PREF_RUNNING, false).apply();
        if (loop != null) {
            loop.shutdownNow();
            loop = null;
        }
        try {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (Exception ignored) {
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void startForegroundCompat(Notification n) {
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIF_STATUS, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTIF_STATUS, n);
        }
    }

    private void createChannels() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationChannel status = new NotificationChannel(
                CHANNEL_STATUS, "Bitcoin monitor status", NotificationManager.IMPORTANCE_LOW);
        status.setDescription("Ongoing Bitcoin price check");
        status.setShowBadge(false);
        notifications.createNotificationChannel(status);

        NotificationChannel alerts = new NotificationChannel(
                CHANNEL_ALERTS, "Bitcoin alerts", NotificationManager.IMPORTANCE_HIGH);
        alerts.setDescription("Sudden moves, price levels, and exchange gaps");
        alerts.enableVibration(true);
        notifications.createNotificationChannel(alerts);
    }

    private PendingIntent openIntent() {
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(this, 1, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private Notification buildOngoing(String title, String text) {
        Intent stop = new Intent(this, MonitorService.class).setAction("STOP");
        PendingIntent stopPi = PendingIntent.getService(this, 2, stop,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification.Builder b = new Notification.Builder(this, CHANNEL_STATUS)
                .setSmallIcon(R.drawable.ic_stat_btc)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text))
                .setContentIntent(openIntent())
                .setOnlyAlertOnce(true)
                .setOngoing(true)
                .setCategory(Notification.CATEGORY_STATUS)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .addAction(new Notification.Action.Builder(
                        android.R.drawable.ic_menu_close_clear_cancel, "Stop", stopPi).build());
        return b.build();
    }

    private void updateOngoing(String title, String text) {
        try {
            notifications.notify(NOTIF_STATUS, buildOngoing(title, text));
        } catch (Exception ignored) {
        }
    }

    private void postAlert(String title, String text) {
        try {
            Notification.Builder b = new Notification.Builder(this, CHANNEL_ALERTS)
                    .setSmallIcon(R.drawable.ic_stat_btc)
                    .setContentTitle(title)
                    .setContentText(text)
                    .setStyle(new Notification.BigTextStyle().bigText(text))
                    .setContentIntent(openIntent())
                    .setAutoCancel(true)
                    .setCategory(Notification.CATEGORY_ALARM)
                    .setVisibility(Notification.VISIBILITY_PUBLIC);
            notifications.notify(NOTIF_ALERT_BASE + (alertSeq++ % 50), b.build());
        } catch (Exception ignored) {
        }
    }

    private void safePoll() {
        if (!running) return;
        try {
            pollOnce();
        } catch (Exception e) {
            long secs = pollIntervalSeconds();
            updateOngoing("Bitcoin monitor: no data", "Exchange feeds did not answer. Retrying in " + secs + " seconds.");
        }
        if (running && loop != null && !loop.isShutdown()) {
            loop.schedule(new Runnable() {
                @Override
                public void run() {
                    safePoll();
                }
            }, pollIntervalSeconds(), TimeUnit.SECONDS);
        }
    }

    private String prefString(String key, String fallback) {
        return prefs.getString(key, fallback);
    }

    private double prefDouble(String key, double fallback) {
        try {
            double v = Double.parseDouble(prefs.getString(key, ""));
            return Double.isFinite(v) ? v : fallback;
        } catch (Exception e) {
            return fallback;
        }
    }

    private long pollIntervalSeconds() {
        long v = (long) prefDouble("poll_seconds", 20);
        if (v < 15) v = 15;
        if (v > 300) v = 300;
        return v;
    }

    private void pollOnce() {
        JSONObject cbTicker = tryJson(COINBASE_TICKER);
        JSONObject cbStats = tryJson(COINBASE_STATS);
        JSONObject kraken = tryJson(KRAKEN_TICKER);
        JSONObject bitstamp = tryJson(BITSTAMP_TICKER);

        double cb = cbTicker == null ? Double.NaN : num(cbTicker.optString("price"));
        double krakenLast = Double.NaN;
        double krakenOpen = Double.NaN;
        if (kraken != null) {
            JSONObject result = kraken.optJSONObject("result");
            if (result != null) {
                Iterator<String> keys = result.keys();
                while (keys.hasNext()) {
                    String key = keys.next();
                    if ("last".equals(key)) continue;
                    JSONObject t = result.optJSONObject(key);
                    if (t == null) continue;
                    JSONArray c = t.optJSONArray("c");
                    if (c != null && c.length() > 0) krakenLast = num(c.optString(0));
                    krakenOpen = num(t.optString("o"));
                    break;
                }
            }
        }
        double bs = bitstamp == null ? Double.NaN : num(bitstamp.optString("last"));

        List<Double> prices = new ArrayList<>();
        if (valid(cb)) prices.add(cb);
        if (valid(krakenLast)) prices.add(krakenLast);
        if (valid(bs)) prices.add(bs);
        if (prices.isEmpty()) throw new IllegalStateException("No venue answered");

        double median = median(prices);
        double gapPct = 0;
        if (prices.size() >= 2) {
            double min = Collections.min(prices);
            double max = Collections.max(prices);
            gapPct = (max - min) / median * 100.0;
        }

        double change24 = Double.NaN;
        if (cbStats != null) {
            double open = num(cbStats.optString("open"));
            if (valid(open)) change24 = (median / open - 1.0) * 100.0;
        }
        if (!valid(change24) && bitstamp != null) {
            double pct = num(bitstamp.optString("percent_change_24"));
            if (valid(pct) || (Double.isFinite(pct))) change24 = pct;
        }
        if (!valid(change24) && Double.isFinite(change24)) {
            change24 = change24;
        }
        if (!Double.isFinite(change24) && valid(krakenOpen)) {
            change24 = (median / krakenOpen - 1.0) * 100.0;
        }

        double dropPct = Math.max(0.1, prefDouble("alert_drop_pct", 2.0));
        double risePct = Math.max(0.1, prefDouble("alert_rise_pct", 2.0));
        double gapLimit = Math.max(0.1, prefDouble("alert_gap_pct", 1.25));
        double above = Math.max(0, prefDouble("price_above", 0));
        double below = Math.max(0, prefDouble("price_below", 0));

        String priceText = money(median);
        String changeText = Double.isFinite(change24) ? String.format(Locale.US, "%+.2f%% 24h", change24) : "24h change unavailable";
        String detail = priceText + " | " + changeText + " | median of " + prices.size() + " venues";

        long now = System.currentTimeMillis();

        boolean aboveArmed = prefs.getBoolean("above_armed", true);
        if (above <= 0) {
            prefs.edit().putBoolean("above_armed", true).apply();
        } else if (median < above) {
            if (!aboveArmed) prefs.edit().putBoolean("above_armed", true).apply();
        } else if (aboveArmed) {
            prefs.edit().putBoolean("above_armed", false).apply();
            alert("above", "BITCOIN ABOVE " + money(above),
                    "BTC is " + priceText + " on the venue median. That is at or above your " + money(above) + " level.");
        }

        boolean belowArmed = prefs.getBoolean("below_armed", true);
        if (below <= 0) {
            prefs.edit().putBoolean("below_armed", true).apply();
        } else if (median > below) {
            if (!belowArmed) prefs.edit().putBoolean("below_armed", true).apply();
        } else if (belowArmed) {
            prefs.edit().putBoolean("below_armed", false).apply();
            alert("below", "BITCOIN BELOW " + money(below),
                    "BTC is " + priceText + " on the venue median. That is at or below your " + money(below) + " level.");
        }

        if (prices.size() >= 2 && gapPct >= gapLimit) {
            alert("gap", "EXCHANGE GAP " + String.format(Locale.US, "%.2f%%", gapPct),
                    "Coinbase, Kraken, and Bitstamp differ by " + String.format(Locale.US, "%.2f%%", gapPct)
                            + ". One feed may be stale or thin. Refresh before you trust the quote.");
        }

        Sample ref = null;
        for (Sample s : samples) {
            long age = now - s.t;
            if (age >= 240000L && age <= 480000L) {
                ref = s;
                break;
            }
        }
        double refPrice = ref != null ? ref.p : previousPrice;
        String windowText = ref != null ? "in about 5 minutes" : "since the last check";
        if (valid(refPrice) && refPrice > 0) {
            double movePct = (median / refPrice - 1.0) * 100.0;
            if (movePct <= -dropPct) {
                alert("drop", "BITCOIN DROP " + String.format(Locale.US, "%.2f%%", Math.abs(movePct)),
                        "BTC fell " + String.format(Locale.US, "%.2f%%", Math.abs(movePct)) + " " + windowText
                                + " to " + priceText + ". " + prices.size() + " venue median; exchange gap "
                                + String.format(Locale.US, "%.2f%%", gapPct) + ".");
            } else if (movePct >= risePct) {
                alert("rise", "BITCOIN RISE " + String.format(Locale.US, "%.2f%%", movePct),
                        "BTC rose " + String.format(Locale.US, "%.2f%%", movePct) + " " + windowText
                                + " to " + priceText + ". " + prices.size() + " venue median; exchange gap "
                                + String.format(Locale.US, "%.2f%%", gapPct) + ".");
            }
        }

        previousPrice = median;
        samples.addLast(new Sample(now, median));
        while (!samples.isEmpty() && now - samples.peekFirst().t > 10L * 60L * 1000L) {
            samples.removeFirst();
        }

        updateOngoing(priceText + (Double.isFinite(change24) ? "  " + String.format(Locale.US, "%+.2f%%", change24) : ""),
                detail + " | Every " + pollIntervalSeconds() + "s. Tap to open or Stop to end.");
    }

    private void alert(String key, String title, String text) {
        long now = System.currentTimeMillis();
        long last = prefs.getLong("alert_at_" + key, 0L);
        if (now - last < ALERT_COOLDOWN_MS) return;
        prefs.edit().putLong("alert_at_" + key, now).apply();
        postAlert(title, text);
    }

    private JSONObject tryJson(String urlStr) {
        try {
            return new JSONObject(get(urlStr));
        } catch (Exception e) {
            return null;
        }
    }

    private String get(String urlStr) throws Exception {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(urlStr);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(6000);
            conn.setReadTimeout(9000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14; BitcoinAccurateMonitor/1.0)");
            conn.setRequestProperty("Accept", "application/json");
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) throw new IllegalStateException("HTTP " + code);
            InputStream in = conn.getInputStream();
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            int total = 0;
            while ((n = in.read(buf)) != -1) {
                if (total + n > 300000) break;
                bos.write(buf, 0, n);
                total += n;
            }
            in.close();
            return new String(bos.toByteArray(), StandardCharsets.UTF_8);
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static boolean valid(double v) {
        return Double.isFinite(v) && v > 0;
    }

    private static double num(String s) {
        if (s == null) return Double.NaN;
        try {
            return Double.parseDouble(s.trim());
        } catch (Exception e) {
            return Double.NaN;
        }
    }

    private static double median(List<Double> values) {
        List<Double> copy = new ArrayList<>(values);
        Collections.sort(copy);
        int n = copy.size();
        if (n == 0) return Double.NaN;
        if (n % 2 == 1) return copy.get(n / 2);
        return (copy.get(n / 2 - 1) + copy.get(n / 2)) / 2.0;
    }

    private static String money(double v) {
        NumberFormat nf = NumberFormat.getCurrencyInstance(Locale.US);
        nf.setMaximumFractionDigits(0);
        nf.setMinimumFractionDigits(0);
        return nf.format(Math.round(v));
    }
}
