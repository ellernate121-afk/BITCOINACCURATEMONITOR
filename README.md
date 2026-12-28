# BITCOINACCURATEMONITOR

An Android app that checks whether a Bitcoin move is real across several exchanges. It shows the live price, the venue gap, recent moves, volume, order book pressure, charts, and plain-English checks. It also has a background monitor for phone alerts.

**Download the APK:** [latest release](https://github.com/ellernate121-afk/BITCOINACCURATEMONITOR/releases/latest)

## Install

1. Open the latest release on your phone.
2. Download `BITCOINACCURATEMONITOR.apk`.
3. Open the file. If Android asks, allow installs from your browser or file manager.
4. Open **BITCOINACCURATEMONITOR**.
5. For background alerts, open the **Alerts** tab, allow notifications, and tap **Start monitor**.

Minimum: Android 8.0. Built for Android 14 and newer. The APK is a debug build, signed with the Android debug key.

## What it does

- **Live price:** uses the median of up to five public feeds: Coinbase, Kraken, Bitstamp, Bitfinex, and CoinGecko.
- **Reality check:** compares venue prices. A small gap means the move is market-wide. A large gap means a feed may be stale or thin.
- **Move decoder:** checks cross-venue agreement, move size (5m, 15m, 1h, 24h), volume versus the prior hour, order book pressure, position in the 24h range, and Fear & Greed.
- **Charts:** 1H, 24H, 7D, and 30D from Coinbase candles, with Kraken as a fallback.
- **Drop calculator:** shows how a percent drop changes the paper dollar value of a BTC amount. The BTC amount stays the same.
- **Background monitor:** checks every 20 seconds by default. It sends a phone notification for a 5-minute move, a price level crossing, or an exchange gap. You can change the thresholds in the Alerts tab.

## What a drop means

A price drop does not delete bitcoin. The newest trade happened at a lower price. Your BTC amount stays the same, but its dollar value at that moment is lower. A market-wide drop is real when many venues show the same lower price and volume supports it. A single venue that is far from the rest may be a bad or stale feed.

## Honest limits

- This app is a monitor, not a predictor. It cannot know what Bitcoin will do next.
- Public exchange feeds can fail, rate-limit, or be delayed.
- Android can slow or pause background checks when the phone is asleep, in battery saver, or when the app is force-stopped. Keep the ongoing notification visible.
- The order book check uses only the top 25 Kraken levels. It is not the whole market.
- CoinGecko is an index of prices, not a trading venue.
- Fear & Greed is a sentiment survey, not a price signal.
- This is not financial advice.
- The GitHub Actions build produces a debug APK. To publish on Google Play, use your own release key and a release build.

## Privacy

The app has no account, ads, tracker, or analytics. Settings and alert history stay on the phone. Network requests go only to the public market data endpoints and alternative.me for Fear & Greed.

## Build

GitHub Actions builds the APK on every push to `main` and updates release `v1.0.0` (`.github/workflows/build-apk.yml`).

Local build needs JDK 17, Gradle 8.11.1, and Android SDK platform 35 with build-tools 35.0.0:

```bash
gradle assembleDebug
```

The APK is `app/build/outputs/apk/debug/app-debug.apk`.

## Project layout

- `app/src/main/java/com/bitcoinaccuratemonitor/app/MainActivity.java`: WebView host, HTTP bridge, notification permission.
- `app/src/main/java/com/bitcoinaccuratemonitor/app/MonitorService.java`: foreground background monitor, price checks, and phone notifications.
- `app/src/main/assets/index.html`, `styles.css`, `app.js`: the UI, charts, decoder, calculator, and alert history.
- `.github/workflows/build-apk.yml`: builds and publishes the APK.

## Data sources

- Coinbase: ticker, 24h stats, candles
- Kraken: ticker, order book, OHLC fallback
- Bitstamp: ticker
- Bitfinex: ticker
- CoinGecko: simple price and 24h volume
- alternative.me: Fear & Greed Index
