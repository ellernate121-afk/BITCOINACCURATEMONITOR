(function () {
  "use strict";

  var B = window.NativeBridge || null;

  var CB_TICKER = "https://api.exchange.coinbase.com/products/BTC-USD/ticker";
  var CB_STATS = "https://api.exchange.coinbase.com/products/BTC-USD/stats";
  var CB_CANDLES = "https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=";
  var KRAKEN_TICKER = "https://api.kraken.com/0/public/Ticker?pair=XBTUSD";
  var KRAKEN_DEPTH = "https://api.kraken.com/0/public/Depth?pair=XBTUSD&count=25";
  var KRAKEN_OHLC = "https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=";
  var BITSTAMP_TICKER = "https://www.bitstamp.net/api/v2/ticker/btcusd/";
  var BITFINEX_TICKER = "https://api-pub.bitfinex.com/v2/ticker/tBTCUSD";
  var COINGECKO = "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd&include_24hr_change=true&include_24hr_vol=true&include_last_updated_at=true";
  var FEAR_GREED = "https://api.alternative.me/fng/?limit=1";

  var REFRESH_MS = 15000;
  var ALERT_COOLDOWN_MS = 10 * 60 * 1000;

  var RANGE_CFG = {
    "1H": { coinbaseGran: 300, limit: 13, krakenInterval: 5, krakenLimit: 13, freshMs: 20000 },
    "24H": { coinbaseGran: 300, limit: 288, krakenInterval: 5, krakenLimit: 288, freshMs: 20000 },
    "7D": { coinbaseGran: 3600, limit: 168, krakenInterval: 60, krakenLimit: 168, freshMs: 120000 },
    "30D": { coinbaseGran: 21600, limit: 120, krakenInterval: 1440, krakenLimit: 30, freshMs: 300000 }
  };

  var ALERT_FIELDS = [
    { id: "pollSeconds", key: "poll_seconds", def: 20, min: 15, max: 300, isInt: true },
    { id: "alertDrop", key: "alert_drop_pct", def: 2, min: 0.1, max: 50 },
    { id: "alertRise", key: "alert_rise_pct", def: 2, min: 0.1, max: 50 },
    { id: "alertGap", key: "alert_gap_pct", def: 1.25, min: 0.1, max: 20 },
    { id: "alertAbove", key: "price_above", def: 0, min: 0, max: 100000000 },
    { id: "alertBelow", key: "price_below", def: 0, min: 0, max: 100000000 }
  ];

  var state = {
    live: null,
    range: "24H",
    candles: {},
    candlesAt: {},
    candleSource: {},
    loading: false,
    lastFetchAt: 0,
    stale: false,
    failed: [],
    alerts: [],
    cooldown: {},
    aboveArmed: true,
    belowArmed: true,
    monitor: false,
    statusText: "",
    saveTimer: null
  };

  /* ---------------- UTILITIES ---------------- */

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function num(v) {
    var n = typeof v === "number" ? v : parseFloat(v);
    return isFinite(n) ? n : NaN;
  }

  function validPrice(v) { return isFinite(v) && v > 0; }

  function median(values) {
    var a = values.filter(function (v) { return isFinite(v); }).slice().sort(function (x, y) { return x - y; });
    var n = a.length;
    if (!n) return NaN;
    if (n % 2 === 1) return a[(n - 1) / 2];
    return (a[n / 2 - 1] + a[n / 2]) / 2;
  }

  function mean(values) {
    var a = values.filter(function (v) { return isFinite(v); });
    if (!a.length) return NaN;
    var s = 0;
    for (var i = 0; i < a.length; i++) s += a[i];
    return s / a.length;
  }

  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  function fmtNum(v, digits) {
    if (!isFinite(v)) return "\u2014";
    return Number(v).toLocaleString("en-US", {
      minimumFractionDigits: digits == null ? 2 : digits,
      maximumFractionDigits: digits == null ? 2 : digits
    });
  }

  function fmtUsd(v, digits) {
    if (!isFinite(v)) return "\u2014";
    return "$" + fmtNum(v, digits == null ? 2 : digits);
  }

  function fmtUsd0(v) { return fmtUsd(v, 0); }

  function signedPct(v, digits) {
    if (!isFinite(v)) return "\u2014";
    var d = digits == null ? 2 : digits;
    var x = v;
    if (Math.abs(x) < 0.005) x = 0;
    return (x > 0 ? "+" : "") + x.toFixed(d) + "%";
  }

  function fmtCompactUsd(v) {
    if (!isFinite(v)) return "\u2014";
    var abs = Math.abs(v);
    if (abs >= 1e12) return "$" + (v / 1e12).toFixed(2) + "T";
    if (abs >= 1e9) return "$" + (v / 1e9).toFixed(2) + "B";
    if (abs >= 1e6) return "$" + (v / 1e6).toFixed(2) + "M";
    if (abs >= 1e3) return "$" + (v / 1e3).toFixed(1) + "K";
    return "$" + v.toFixed(2);
  }

  function timeStr(t) {
    if (!t) return "\u2014";
    return new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  }

  function timeAgo(t) {
    if (!t) return "";
    var diff = Math.max(0, Date.now() - t);
    if (diff < 10000) return "just now";
    if (diff < 60000) return Math.floor(diff / 1000) + "s ago";
    var m = Math.floor(diff / 60000);
    if (m < 60) return m + "m ago";
    var h = Math.floor(m / 60);
    if (h < 24) return h + "h ago";
    return Math.floor(h / 24) + "d ago";
  }

  function setText(id, text) {
    var el = $(id);
    if (el) el.textContent = text;
  }

  function pref(key, fallback) {
    var v = null;
    try {
      if (B && B.getPref) v = B.getPref(key);
      else v = window.localStorage.getItem(key);
    } catch (e) { v = null; }
    if (v === null || v === undefined || v === "") return fallback;
    return String(v);
  }

  function savePref(key, value) {
    try {
      if (B && B.savePref) B.savePref(key, String(value));
      else window.localStorage.setItem(key, String(value));
    } catch (e) { /* ignore */ }
  }

  var pending = {};
  var nextReqId = 1;

  window.__nativeResponse = function (id, raw) {
    var p = pending[id];
    if (!p) return;
    delete pending[id];
    clearTimeout(p.timer);
    var res;
    try { res = JSON.parse(raw); }
    catch (e) { res = { ok: false, status: 0, error: "Bad bridge response", body: "" }; }
    p.resolve(res);
  };

  function request(method, url, headers, body) {
    return new Promise(function (resolve) {
      if (!B || !B.requestAsync) {
        resolve({ ok: false, status: 0, error: "Native bridge not available", body: "" });
        return;
      }
      var id = String(nextReqId++);
      var timer = setTimeout(function () {
        if (pending[id]) {
          delete pending[id];
          resolve({ ok: false, status: 0, error: "Request timed out", body: "" });
        }
      }, 45000);
      pending[id] = { resolve: resolve, timer: timer };
      try {
        B.requestAsync(method, url, headers ? JSON.stringify(headers) : "", body == null ? "" : body, id);
      } catch (e) {
        clearTimeout(timer);
        delete pending[id];
        resolve({ ok: false, status: 0, error: String(e), body: "" });
      }
    });
  }

  async function fetchJson(url) {
    var r = await request("GET", url, { "Accept": "application/json" }, "");
    if (!r.ok) throw new Error(r.error ? String(r.error) : "HTTP " + r.status);
    try {
      return JSON.parse(r.body);
    } catch (e) {
      throw new Error("Bad JSON from feed");
    }
  }

  function safe(promise) {
    return promise.then(function (value) {
      return { ok: true, value: value };
    }).catch(function (err) {
      return { ok: false, error: String(err && err.message ? err.message : err) };
    });
  }

  function errText(e) {
    return String(e && e.message ? e.message : e).replace(/\s+/g, " ").slice(0, 160);
  }

  /* ---------------- UI HELPERS ---------------- */

  function showBanner(text) {
    var el = $("banner");
    if (!el) return;
    if (!text) {
      el.classList.add("hidden");
      el.textContent = "";
    } else {
      el.textContent = text;
      el.classList.remove("hidden");
    }
  }

  function setLivePill(mode, text) {
    var el = $("livePill");
    if (!el) return;
    el.classList.remove("syncing", "stale", "offline");
    if (mode && mode !== "live") el.classList.add(mode);
    setText("liveText", text);
  }

  window.addEventListener("error", function (ev) {
    showBanner("App error: " + (ev && ev.message ? ev.message : "unknown"));
  });

  /* ---------------- DATA PARSING ---------------- */

  function parseKrakenTicker(root) {
    if (!root || !root.result) return null;
    var keys = Object.keys(root.result).filter(function (k) { return k !== "last"; });
    if (!keys.length) return null;
    var t = root.result[keys[0]];
    if (!t) return null;
    return {
      last: num(t.c && t.c[0]),
      open: num(t.o),
      bid: num(t.b && t.b[0]),
      ask: num(t.a && t.a[0]),
      high: num(t.h && t.h[1]),
      low: num(t.l && t.l[1])
    };
  }

  function parseDepth(root) {
    if (!root || !root.result) return null;
    var keys = Object.keys(root.result).filter(function (k) { return k !== "last"; });
    if (!keys.length) return null;
    var d = root.result[keys[0]];
    if (!d) return null;
    var bids = (d.bids || []).slice(0, 25).map(function (r) { return { p: num(r[0]), s: num(r[1]) }; })
      .filter(function (x) { return validPrice(x.p) && x.s > 0; });
    var asks = (d.asks || []).slice(0, 25).map(function (r) { return { p: num(r[0]), s: num(r[1]) }; })
      .filter(function (x) { return validPrice(x.p) && x.s > 0; });
    var bidDepth = 0;
    var askDepth = 0;
    for (var i = 0; i < bids.length; i++) bidDepth += bids[i].p * bids[i].s;
    for (var j = 0; j < asks.length; j++) askDepth += asks[j].p * asks[j].s;
    if (bidDepth + askDepth <= 0) return null;
    return {
      bidDepth: bidDepth,
      askDepth: askDepth,
      imbalance: (bidDepth - askDepth) / (bidDepth + askDepth) * 100,
      levels: bids.length + asks.length
    };
  }

  function parseCoinbaseCandles(json) {
    if (!Array.isArray(json)) throw new Error("Bad candle data");
    var rows = [];
    for (var i = 0; i < json.length; i++) {
      var r = json[i];
      if (!Array.isArray(r) || r.length < 6) continue;
      var row = {
        t: num(r[0]) * 1000,
        low: num(r[1]),
        high: num(r[2]),
        open: num(r[3]),
        close: num(r[4]),
        vol: num(r[5])
      };
      if (validPrice(row.close) && isFinite(row.t)) rows.push(row);
    }
    rows.sort(function (a, b) { return a.t - b.t; });
    return rows;
  }

  function parseKrakenCandles(json) {
    if (!json || !json.result) throw new Error("Bad candle data");
    var keys = Object.keys(json.result).filter(function (k) { return k !== "last"; });
    if (!keys.length) throw new Error("Bad candle data");
    var arr = json.result[keys[0]];
    if (!Array.isArray(arr)) throw new Error("Bad candle data");
    var rows = [];
    for (var i = 0; i < arr.length; i++) {
      var r = arr[i];
      if (!Array.isArray(r) || r.length < 7) continue;
      var row = {
        t: num(r[0]) * 1000,
        open: num(r[1]),
        high: num(r[2]),
        low: num(r[3]),
        close: num(r[4]),
        vol: num(r[6])
      };
      if (validPrice(row.close) && isFinite(row.t)) rows.push(row);
    }
    rows.sort(function (a, b) { return a.t - b.t; });
    return rows;
  }

  async function loadCandles(range, force) {
    var cfg = RANGE_CFG[range];
    if (!cfg) return null;
    if (!force && state.candles[range] && Date.now() - state.candlesAt[range] < cfg.freshMs) {
      return state.candles[range];
    }
    var rows = null;
    var source = "Coinbase";
    try {
      rows = parseCoinbaseCandles(await fetchJson(CB_CANDLES + cfg.coinbaseGran));
    } catch (e) { rows = null; }
    if (!rows || rows.length < 2) {
      try {
        rows = parseKrakenCandles(await fetchJson(KRAKEN_OHLC + cfg.krakenInterval));
        source = "Kraken";
      } catch (e) { rows = null; }
    }
    if (rows && rows.length >= 2) {
      var limit = source === "Kraken" ? cfg.krakenLimit : cfg.limit;
      rows = rows.slice(-limit);
      state.candles[range] = rows;
      state.candlesAt[range] = Date.now();
      state.candleSource[range] = source;
      return rows;
    }
    return state.candles[range] || null;
  }

  function buildSnapshot(res) {
    var cbTicker = res[0].ok ? res[0].value : null;
    var cbStats = res[1].ok ? res[1].value : null;
    var krakenTicker = res[2].ok ? parseKrakenTicker(res[2].value) : null;
    var bitstamp = res[3].ok ? res[3].value : null;
    var bitfinex = res[4].ok && Array.isArray(res[4].value) ? res[4].value : null;
    var gecko = res[5].ok && res[5].value && res[5].value.bitcoin ? res[5].value.bitcoin : null;
    var fngRoot = res[6].ok ? res[6].value : null;
    var book = res[7].ok ? parseDepth(res[7].value) : null;

    var coreNames = ["Coinbase ticker", "Coinbase stats", "Kraken ticker", "Bitstamp ticker", "Bitfinex ticker"];
    var coreFailed = [];
    for (var ci = 0; ci < coreNames.length; ci++) {
      if (!res[ci].ok) coreFailed.push(coreNames[ci]);
    }

    var venues = [];

    if (cbTicker) {
      var cp = num(cbTicker.price);
      var cbChange = NaN;
      if (cbStats) {
        var cbOpen = num(cbStats.open);
        if (validPrice(cbOpen)) cbChange = (cp / cbOpen - 1) * 100;
      }
      if (validPrice(cp)) {
        venues.push({
          name: "Coinbase",
          price: cp,
          change24: cbChange,
          bid: num(cbTicker.bid),
          ask: num(cbTicker.ask),
          high: cbStats ? num(cbStats.high) : NaN,
          low: cbStats ? num(cbStats.low) : NaN
        });
      }
    }

    if (krakenTicker && validPrice(krakenTicker.last)) {
      venues.push({
        name: "Kraken",
        price: krakenTicker.last,
        change24: validPrice(krakenTicker.open) ? (krakenTicker.last / krakenTicker.open - 1) * 100 : NaN,
        bid: krakenTicker.bid,
        ask: krakenTicker.ask,
        high: krakenTicker.high,
        low: krakenTicker.low
      });
    }

    if (bitstamp) {
      var bp = num(bitstamp.last);
      var bsChange = num(bitstamp.percent_change_24);
      var bsOpen = num(bitstamp.open_24);
      if (!isFinite(bsChange) && validPrice(bsOpen)) bsChange = (bp / bsOpen - 1) * 100;
      if (validPrice(bp)) {
        venues.push({
          name: "Bitstamp",
          price: bp,
          change24: bsChange,
          bid: num(bitstamp.bid),
          ask: num(bitstamp.ask),
          high: num(bitstamp.high),
          low: num(bitstamp.low)
        });
      }
    }

    if (bitfinex && bitfinex.length >= 10) {
      var fxPrice = num(bitfinex[6]);
      var fxChange = num(bitfinex[5]);
      if (validPrice(fxPrice)) {
        venues.push({
          name: "Bitfinex",
          price: fxPrice,
          change24: isFinite(fxChange) ? fxChange * 100 : NaN,
          bid: num(bitfinex[0]),
          ask: num(bitfinex[2]),
          high: num(bitfinex[8]),
          low: num(bitfinex[9])
        });
      }
    }

    if (gecko) {
      var gp = num(gecko.usd);
      if (validPrice(gp)) {
        venues.push({
          name: "CoinGecko",
          price: gp,
          change24: num(gecko.usd_24h_change),
          bid: NaN,
          ask: NaN,
          high: NaN,
          low: NaN
        });
      }
    }

    if (!venues.length) throw new Error("No exchange feed answered");

    var prices = venues.map(function (v) { return v.price; });
    var price = median(prices);
    var sortedVenues = venues.slice().sort(function (a, b) { return a.price - b.price; });
    var lowVenue = sortedVenues[0];
    var highVenue = sortedVenues[sortedVenues.length - 1];
    var gapPct = prices.length >= 2 ? (highVenue.price - lowVenue.price) / price * 100 : 0;

    var change24 = median(venues.map(function (v) { return v.change24; }));
    var highs = venues.map(function (v) { return v.high; });
    var lows = venues.map(function (v) { return v.low; });
    var high24 = median(highs);
    var low24 = median(lows);

    var volumeUsd = gecko ? num(gecko.usd_24h_vol) : NaN;
    var volumeBtc = cbStats ? num(cbStats.volume) : NaN;
    if (!validPrice(volumeUsd) && validPrice(volumeBtc)) volumeUsd = volumeBtc * price;

    var spreadAbs = NaN;
    var spreadPct = NaN;
    for (var si = 0; si < venues.length; si++) {
      var sv = venues[si];
      if (validPrice(sv.bid) && validPrice(sv.ask) && sv.ask >= sv.bid) {
        spreadAbs = sv.ask - sv.bid;
        spreadPct = spreadAbs / price * 100;
        break;
      }
    }

    var fng = null;
    if (fngRoot && Array.isArray(fngRoot.data) && fngRoot.data.length) {
      var fv = num(fngRoot.data[0].value);
      if (isFinite(fv)) fng = { value: fv, label: String(fngRoot.data[0].value_classification || "") };
    }

    var notes = [];
    if (venues.length === 1) {
      notes.push("Only one venue answered" + (coreFailed.length ? " (" + coreFailed.join(", ") + " failed)" : "") + ". Cross-venue checks are limited.");
    } else if (coreFailed.length) {
      notes.push(coreFailed.join(", ") + " did not answer. Using the other " + venues.length + " venues.");
    }
    if ((!res[8].ok || !res[8].value) && !state.candles["24H"]) {
      notes.push("Candle data did not load, so 5m and 1h moves and the volume check are unavailable.");
    }

    return {
      price: price,
      venues: venues,
      sortedVenues: sortedVenues,
      lowVenue: lowVenue,
      highVenue: highVenue,
      gapPct: gapPct,
      change24: change24,
      high24: high24,
      low24: low24,
      volumeUsd: volumeUsd,
      volumeBtc: volumeBtc,
      spreadAbs: spreadAbs,
      spreadPct: spreadPct,
      book: book,
      fng: fng,
      failNote: notes.join(" "),
      m5: NaN,
      m15: NaN,
      m1h: NaN,
      volRatio: NaN,
      decode: null
    };
  }

  /* ---------------- ANALYSIS ---------------- */

  function computeMetrics() {
    var L = state.live;
    if (!L) return;

    var c24 = state.candles["24H"];
    L.m5 = NaN;
    L.m15 = NaN;
    L.m1h = NaN;
    L.volRatio = NaN;

    if (c24 && c24.length >= 2) {
      var n = c24.length;
      var last = c24[n - 1].close;
      if (validPrice(c24[n - 2].close)) L.m5 = (last / c24[n - 2].close - 1) * 100;
      if (n >= 4 && validPrice(c24[n - 4].close)) L.m15 = (last / c24[n - 4].close - 1) * 100;
      if (n >= 13 && validPrice(c24[n - 13].close)) L.m1h = (last / c24[n - 13].close - 1) * 100;

      var recent = [];
      var base = [];
      for (var i = n - 2; i >= 0 && recent.length < 3; i--) recent.push(c24[i].vol);
      for (var j = n - 5; j >= 0 && base.length < 12; j--) base.push(c24[j].vol);
      var ar = mean(recent);
      var ab = mean(base);
      if (isFinite(ar) && ab > 0) L.volRatio = ar / ab;
    }

    computeDecode(L);
  }

  function nz(v, alt) { return isFinite(v) ? v : alt; }

  function computeDecode(L) {
    var checks = [];
    var count = L.venues.length;
    var gap = L.gapPct;

    // 1. Cross-venue agreement
    if (count >= 3 && gap <= 0.6) {
      checks.push({
        tone: "ok",
        title: "Cross-venue check: consistent",
        detail: count + " venues sit within " + gap.toFixed(2) + "% of each other (" + L.lowVenue.name + " " +
          fmtUsd(L.lowVenue.price) + " to " + L.highVenue.name + " " + fmtUsd(L.highVenue.price) +
          "). No single feed is off by itself."
      });
    } else if (count >= 3 && gap <= 1.5) {
      checks.push({
        tone: "warn",
        title: "Cross-venue check: slightly wide",
        detail: count + " venues differ by " + gap.toFixed(2) + "% (" + L.lowVenue.name + " " +
          fmtUsd(L.lowVenue.price) + " to " + L.highVenue.name + " " + fmtUsd(L.highVenue.price) +
          "). That is wider than normal but not proof of a glitch. Refresh and compare."
      });
    } else if (count >= 2 && gap > 1.5) {
      checks.push({
        tone: "bad",
        title: "Cross-venue check: venues disagree",
        detail: "The highest and lowest feeds differ by " + gap.toFixed(2) + "% (" + L.lowVenue.name + " " +
          fmtUsd(L.lowVenue.price) + " vs " + L.highVenue.name + " " + fmtUsd(L.highVenue.price) +
          "). One feed may be stale or thin. Do not trust a single quote until the gap closes."
      });
    } else if (count === 2 && gap <= 1.5) {
      checks.push({
        tone: "warn",
        title: "Cross-venue check: two venues only",
        detail: "Only " + L.venues[0].name + " and " + L.venues[1].name + " answered. They differ by " + gap.toFixed(2) +
          "%. Two feeds are a weak check. Refresh to try the other venues."
      });
    } else {
      checks.push({
        tone: "warn",
        title: "Cross-venue check: limited",
        detail: "Only one venue answered. This app cannot confirm that the move is market-wide right now. Tap refresh before you trust a big move."
      });
    }

    // 2. Move size
    var dir = isFinite(L.change24) && L.change24 <= -0.05 ? "down" : (isFinite(L.change24) && L.change24 >= 0.05 ? "up" : "flat");
    var bigMove = Math.abs(nz(L.change24, 0)) >= 5 || Math.abs(nz(L.m1h, 0)) >= 1.5 || Math.abs(nz(L.m5, 0)) >= 0.75;
    var moveText = "5m " + signedPct(L.m5) + " \u00b7 15m " + signedPct(L.m15) + " \u00b7 1h " + signedPct(L.m1h) + " \u00b7 24h " + signedPct(L.change24) + ".";
    if (!isFinite(L.m5) && !isFinite(L.m1h)) moveText = "24h " + signedPct(L.change24) + ". Short-term candle moves are unavailable.";
    if (bigMove) {
      checks.push({
        tone: dir === "down" ? "down" : (dir === "up" ? "up" : "warn"),
        title: "Move size: " + (dir === "down" ? "sharp drop" : (dir === "up" ? "sharp rise" : "noticeable move")),
        detail: moveText + " A move matters more when several venues show it and volume is above normal."
      });
    } else {
      checks.push({
        tone: "neutral",
        title: "Move size: normal range",
        detail: moveText + " Nothing in the current move is extreme for Bitcoin."
      });
    }

    // 3. Volume
    if (isFinite(L.volRatio)) {
      var vrText = L.volRatio.toFixed(2);
      if (L.volRatio >= 1.5) {
        checks.push({
          tone: "ok",
          title: "Volume: " + vrText + " times normal",
          detail: "The last three closed 5-minute candles traded " + vrText +
            " times the prior hour's pace. Extra volume supports that the move is real, not a stale print."
        });
      } else if (L.volRatio <= 0.6) {
        checks.push({
          tone: "warn",
          title: "Volume: thin (" + vrText + " times normal)",
          detail: "Thin trading can let the price jump on small orders. Treat the move with extra care."
        });
      } else {
        checks.push({
          tone: "neutral",
          title: "Volume: near normal (" + vrText + " times)",
          detail: "Recent 5-minute volume is close to the prior hour's pace. Volume alone does not confirm or deny a move."
        });
      }
    } else {
      checks.push({
        tone: "neutral",
        title: "Volume check: not enough data",
        detail: "The app could not compare recent volume with the prior hour. Tap refresh to try again."
      });
    }

    // 4. Order book
    var bk = L.book;
    if (bk) {
      var bidPct = bk.bidDepth / (bk.bidDepth + bk.askDepth) * 100;
      if (bk.imbalance > 10) {
        checks.push({
          tone: "up",
          title: "Order book: bids are thicker",
          detail: "Bids are " + bidPct.toFixed(0) + "% of the top-25 Kraken levels (" + fmtCompactUsd(bk.bidDepth) + " vs " +
            fmtCompactUsd(bk.askDepth) + "). That shows more buy interest near the price. It is not a promise that price will rise."
        });
      } else if (bk.imbalance < -10) {
        checks.push({
          tone: "down",
          title: "Order book: asks are thicker",
          detail: "Asks are " + (100 - bidPct).toFixed(0) + "% of the top-25 Kraken levels (" + fmtCompactUsd(bk.askDepth) + " vs " +
            fmtCompactUsd(bk.bidDepth) + "). That shows more sell interest near the price. It is not a promise that price will fall."
        });
      } else {
        checks.push({
          tone: "neutral",
          title: "Order book: close to balanced",
          detail: "Bids are " + bidPct.toFixed(0) + "% of the top-25 Kraken levels (" + fmtCompactUsd(bk.bidDepth) + " vs " +
            fmtCompactUsd(bk.askDepth) + "). Neither side is clearly heavier near the price."
        });
      }
    } else {
      checks.push({
        tone: "neutral",
        title: "Order book check: unavailable",
        detail: "Kraken order book data did not load. Refresh to try again."
      });
    }

    // 5. Position in the 24h range
    if (validPrice(L.high24) && validPrice(L.low24) && L.high24 >= L.low24) {
      var fromLow = (L.price / L.low24 - 1) * 100;
      var fromHigh = (1 - L.price / L.high24) * 100;
      var rangeDetail = "Price is " + fromLow.toFixed(2) + "% above the 24h low (" + fmtUsd(L.low24) + ") and " +
        fromHigh.toFixed(2) + "% below the 24h high (" + fmtUsd(L.high24) + ").";
      if (fromLow <= 1) {
        checks.push({ tone: "down", title: "Range position: near the 24h low", detail: rangeDetail + " A break below that low can trigger more selling." });
      } else if (fromHigh <= 1) {
        checks.push({ tone: "up", title: "Range position: near the 24h high", detail: rangeDetail + " A break above that high can trigger more buying." });
      } else {
        checks.push({ tone: "neutral", title: "Range position: inside the 24h range", detail: rangeDetail });
      }
    } else {
      checks.push({ tone: "neutral", title: "Range position: unavailable", detail: "24h high or low data did not load." });
    }

    // 6. Sentiment
    if (L.fng) {
      checks.push({
        tone: "neutral",
        title: "Sentiment: " + L.fng.value.toFixed(0) + " (" + (L.fng.label || "unknown") + ")",
        detail: "Fear & Greed is a daily survey of traders. It is not a price signal. Extreme fear can come with sharp drops and sharp rebounds."
      });
    }

    var dirWord = dir === "down" ? "down" : (dir === "up" ? "up" : "nearly flat");
    var summary;
    if (isFinite(L.change24)) {
      summary = "BTC is " + (dir === "flat" ? "nearly flat" : dirWord + " " + Math.abs(L.change24).toFixed(2) + "%") +
        " over 24 hours at " + fmtUsd(L.price) + " on the venue median. The last hour moved " + signedPct(L.m1h) +
        " and the last 5 minutes moved " + signedPct(L.m5) + ".";
    } else {
      summary = "BTC is at " + fmtUsd(L.price) + " on the venue median. The last hour moved " + signedPct(L.m1h) +
        " and the last 5 minutes moved " + signedPct(L.m5) + ". The 24h change is unavailable.";
    }

    var answer;
    if (count >= 2 && gap > 1.5) {
      answer = "This quote is not clean yet. Venues disagree by " + gap.toFixed(2) + "%. That can be a stale feed, a thin venue, or a fast market. Wait for the gap to close before you trust the move.";
    } else if (isFinite(L.change24) && L.change24 <= -2) {
      answer = "No, the drop does not delete money or coins. Bitcoin is down " + Math.abs(L.change24).toFixed(2) +
        "% because the newest trades are clearing at lower prices across " + count + " venues. Your BTC amount stays the same. Its dollar value is lower.";
    } else if (isFinite(L.change24) && L.change24 >= 2) {
      answer = "Bitcoin is up " + L.change24.toFixed(2) + "% because buyers are paying higher prices across " + count +
        " venues. That raises the dollar value of each BTC. It does not add BTC to your wallet.";
    } else if (Math.abs(nz(L.m1h, 0)) >= 1 || Math.abs(nz(L.change24, 0)) >= 2) {
      answer = "The recent move is real across " + count + " venues. It is not one bad screen. The dollar value changed because the newest trades happened at a new price. Your BTC amount did not change.";
    } else if (count === 1) {
      answer = "Not enough venues answered to confirm the move. Refresh before you trust the quote.";
    } else {
      answer = "Nothing unusual is showing right now. Venues agree, and the recent moves are small. A future drop would change the last traded price; it would not delete your BTC.";
    }

    L.decode = { summary: summary, answer: answer, checks: checks };
  }

  /* ---------------- RENDERING ---------------- */

  function renderChart() {
    var svg = $("chart");
    var wrap = svg.parentElement;
    var empty = $("chartEmpty");
    var rows = state.candles[state.range];

    wrap.classList.remove("up", "down");

    if (!rows || rows.length < 2) {
      empty.textContent = "No chart data for " + state.range + ". Tap refresh.";
      empty.classList.remove("hidden");
      return;
    }

    var W = Math.round(svg.getBoundingClientRect().width) || 600;
    var H = Math.round(svg.getBoundingClientRect().height) || 180;
    W = Math.max(240, W);
    H = Math.max(120, H);
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);

    var closes = rows.map(function (r) { return r.close; });
    var lo = closes[0];
    var hi = closes[0];
    for (var i = 1; i < closes.length; i++) {
      if (closes[i] < lo) lo = closes[i];
      if (closes[i] > hi) hi = closes[i];
    }
    var span = hi - lo;
    if (span <= 0) span = Math.max(hi * 0.001, 1);
    var yMin = lo - span * 0.08;
    var yMax = hi + span * 0.08;
    var padX = 3;
    var padTop = 12;
    var padBottom = 12;

    var n = closes.length;
    var coords = [];
    for (var k = 0; k < n; k++) {
      var x = padX + (k / (n - 1)) * (W - padX * 2);
      var y = padTop + (1 - (closes[k] - yMin) / (yMax - yMin)) * (H - padTop - padBottom);
      coords.push([x, y]);
    }

    var line = "M" + coords[0][0].toFixed(2) + "," + coords[0][1].toFixed(2);
    for (var j = 1; j < coords.length; j++) {
      line += " L" + coords[j][0].toFixed(2) + "," + coords[j][1].toFixed(2);
    }
    $("chartLine").setAttribute("d", line);
    $("chartArea").setAttribute("d", line + " L" + coords[coords.length - 1][0].toFixed(2) + "," + H + " L" + coords[0][0].toFixed(2) + "," + H + " Z");

    var lastX = coords[coords.length - 1][0];
    var lastY = coords[coords.length - 1][1];
    var lastLine = $("chartLast");
    lastLine.setAttribute("x1", lastX.toFixed(2));
    lastLine.setAttribute("x2", lastX.toFixed(2));
    lastLine.setAttribute("y1", "0");
    lastLine.setAttribute("y2", String(H));
    var dot = $("chartDot");
    dot.setAttribute("cx", lastX.toFixed(2));
    dot.setAttribute("cy", lastY.toFixed(2));

    var change = (closes[n - 1] / closes[0] - 1) * 100;
    if (change > 0.005) wrap.classList.add("up");
    else if (change < -0.005) wrap.classList.add("down");

    empty.classList.add("hidden");
    setText("rangeLow", "Low " + fmtUsd(lo, 0));
    setText("rangeHigh", "High " + fmtUsd(hi, 0));
    var rc = $("rangeChange");
    rc.textContent = state.range + " " + signedPct(change);
    rc.className = "range-change " + (change > 0.005 ? "up" : (change < -0.005 ? "down" : ""));
  }

  function updateRangeButtons() {
    var btns = document.querySelectorAll("#rangeRow .range");
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle("active", btns[i].getAttribute("data-range") === state.range);
    }
  }

  function selectRange(range) {
    if (!RANGE_CFG[range]) return;
    state.range = range;
    updateRangeButtons();
    renderChart();
    var fresh = state.candles[range] && Date.now() - state.candlesAt[range] < RANGE_CFG[range].freshMs;
    if (!fresh) {
      var empty = $("chartEmpty");
      empty.textContent = "Loading " + range + " chart...";
      empty.classList.remove("hidden");
      safe(loadCandles(range, false)).then(function () {
        if (state.range === range) renderChart();
      });
    }
  }

  function renderHeader() {
    var L = state.live;
    if (!L) return;
    setText("price", fmtUsd(L.price));
    setText("venueCount", String(L.venues.length));
    var chip = $("change24");
    chip.textContent = isFinite(L.change24) ? "24h " + signedPct(L.change24) : "24h \u2014";
    chip.className = "change-chip " + (L.change24 > 0.005 ? "up" : (L.change24 < -0.005 ? "down" : ""));
  }

  function updateUpdatedText() {
    if (!state.lastFetchAt) {
      setText("updated", "No data yet \u00b7 tap refresh");
      return;
    }
    setText("updated", (state.stale ? "Last good update " : "Updated ") + timeStr(state.lastFetchAt) + " \u00b7 auto-refresh 15s");
  }

  function renderStats() {
    var L = state.live;
    if (!L) return;
    setText("statHigh", fmtUsd(L.high24, 0));
    setText("statLow", fmtUsd(L.low24, 0));
    setText("statVolume", fmtCompactUsd(L.volumeUsd));

    var m5 = $("statM5");
    m5.textContent = signedPct(L.m5);
    m5.className = "stat-v " + (L.m5 > 0.005 ? "up" : (L.m5 < -0.005 ? "down" : ""));

    var h1 = $("statH1");
    h1.textContent = signedPct(L.m1h);
    h1.className = "stat-v " + (L.m1h > 0.005 ? "up" : (L.m1h < -0.005 ? "down" : ""));

    setText("statSpread", isFinite(L.spreadPct) ? L.spreadPct.toFixed(3) + "%" : "\u2014");

    var bk = L.book;
    var bookPct = bk ? bk.bidDepth / (bk.bidDepth + bk.askDepth) * 100 : NaN;
    setText("statBook", isFinite(bookPct) ? bookPct.toFixed(0) + "% bids" : "\u2014");

    setText("statFng", L.fng ? L.fng.value.toFixed(0) : "\u2014");
    var fngLabel = $("statFngLabel");
    if (fngLabel) fngLabel.textContent = L.fng ? (L.fng.label || "") : "unavailable";
  }

  function renderReality() {
    var L = state.live;
    if (!L) return;
    var count = L.venues.length;
    var gap = L.gapPct;
    var title = "Venues agree: quiet tape";
    var badge = "CONSISTENT";
    var tone = "ok";
    var text = "";

    if (count === 1) {
      title = "Only one venue answered";
      badge = "LIMITED";
      tone = "warn";
      text = "This app cannot cross-check the price right now. Tap refresh before you trust a big move.";
    } else if (gap > 1.5) {
      title = "Venues disagree";
      badge = "CHECK";
      tone = "bad";
      text = L.highVenue.name + " (" + fmtUsd(L.highVenue.price) + ") and " + L.lowVenue.name + " (" + fmtUsd(L.lowVenue.price) +
        ") differ by " + gap.toFixed(2) + "%. That is wider than normal. One feed may be stale or thin. Refresh before you act.";
    } else if (gap > 0.6) {
      title = "Mostly consistent";
      badge = "WATCH";
      tone = "warn";
      text = "Venues differ by " + gap.toFixed(2) + "%. That is a little wider than normal but not proof of a glitch. Refresh and compare.";
    } else {
      badge = "CONSISTENT";
      tone = "ok";
      if (isFinite(L.change24) && L.change24 <= -1) {
        title = "Real move across venues";
        text = count + " venues show nearly the same price (gap " + gap.toFixed(2) + "%). The 24h drop of " +
          Math.abs(L.change24).toFixed(2) + "% is market-wide. It is not one broken feed.";
      } else if (isFinite(L.change24) && L.change24 >= 1) {
        title = "Real move across venues";
        text = count + " venues show nearly the same price (gap " + gap.toFixed(2) + "%). The 24h gain of " +
          L.change24.toFixed(2) + "% is market-wide. It is not one broken feed.";
      } else if (isFinite(L.change24)) {
        title = "Venues agree: quiet tape";
        text = count + " venues show nearly the same price (gap " + gap.toFixed(2) + "%). No single exchange is far from the pack. The 24h move is " +
          signedPct(L.change24) + ".";
      } else {
        title = "Venues agree";
        text = count + " venues show nearly the same price (gap " + gap.toFixed(2) + "%). No single exchange is far from the pack. The 24h change is unavailable.";
      }
    }

    setText("realityTitle", title);
    setText("realityText", text);
    var badgeEl = $("realityBadge");
    badgeEl.textContent = badge;
    badgeEl.className = "badge " + tone;

    var facts = [];
    facts.push("<span class=\"fact\"><b>" + count + "</b> venue" + (count === 1 ? "" : "s") + "</span>");
    if (count >= 2) facts.push("<span class=\"fact\">Gap <b>" + gap.toFixed(2) + "%</b></span>");
    facts.push("<span class=\"fact\">24h <b class=\"" + (L.change24 < 0 ? "down" : (L.change24 > 0 ? "up" : "")) + "\">" + signedPct(L.change24) + "</b></span>");
    if (validPrice(L.low24)) {
      facts.push("<span class=\"fact\">Above 24h low <b>" + ((L.price / L.low24 - 1) * 100).toFixed(2) + "%</b></span>");
    }
    $("realityFacts").innerHTML = facts.join("");
  }

  function renderExchanges() {
    var L = state.live;
    if (!L) return;
    var box = $("exchangeList");
    setText("exchangeNote", L.venues.length + " answered \u00b7 vs median");
    if (!L.venues.length) {
      box.innerHTML = "<div class=\"empty\">No exchange data.</div>";
      return;
    }
    var html = "";
    for (var i = 0; i < L.venues.length; i++) {
      var v = L.venues[i];
      var dev = (v.price / L.price - 1) * 100;
      var off = Math.abs(dev) >= 0.4;
      var name = v.name === "CoinGecko" ? "CoinGecko (index)" : v.name;
      var sub = isFinite(v.change24) ? "24h " + signedPct(v.change24) : "24h change unavailable";
      var devText = Math.abs(dev) < 0.005 ? "at median" : signedPct(dev) + " vs median";
      html += "<div class=\"exchange\">" +
        "<div><div class=\"ex-name\">" + esc(name) + "</div><div class=\"ex-sub\">" + esc(sub) + "</div></div>" +
        "<div class=\"ex-right\"><div class=\"ex-price\">" + esc(fmtUsd(v.price)) + "</div>" +
        "<div class=\"ex-dev" + (off ? " off" : "") + "\">" + esc(devText) + "</div></div>" +
        "</div>";
    }
    box.innerHTML = html;
  }

  function renderBook() {
    var L = state.live;
    if (!L) return;
    var bk = L.book;
    if (!bk) {
      $("bidBar").style.width = "50%";
      $("askBar").style.width = "50%";
      setText("bidLabel", "Bids \u2014");
      setText("askLabel", "Asks \u2014");
      setText("bookNote", "Kraken order book data is not available right now. Tap refresh to try again.");
      return;
    }
    var total = bk.bidDepth + bk.askDepth;
    var bidPct = clamp(bk.bidDepth / total * 100, 0, 100);
    $("bidBar").style.width = bidPct.toFixed(1) + "%";
    $("askBar").style.width = (100 - bidPct).toFixed(1) + "%";
    setText("bidLabel", "Bids " + fmtCompactUsd(bk.bidDepth) + " (" + bidPct.toFixed(0) + "%)");
    setText("askLabel", "Asks " + fmtCompactUsd(bk.askDepth) + " (" + (100 - bidPct).toFixed(0) + "%)");
    var note;
    if (bk.imbalance > 10) {
      note = "Bids outweigh asks by " + bk.imbalance.toFixed(0) + "% near the current price. That is buying interest at these levels, not a promise that price will rise.";
    } else if (bk.imbalance < -10) {
      note = "Asks outweigh bids by " + Math.abs(bk.imbalance).toFixed(0) + "% near the current price. That is selling interest at these levels, not a promise that price will fall.";
    } else {
      note = "Bids and asks are close to balanced near the current price. Neither side is clearly heavier.";
    }
    setText("bookNote", note + " Counts only the top 25 Kraken levels.");
  }

  function renderDecode() {
    var L = state.live;
    if (!L || !L.decode) return;
    setText("decodeSummary", L.decode.summary);
    setText("decodeAnswer", L.decode.answer);
    var html = "";
    for (var i = 0; i < L.decode.checks.length; i++) {
      var c = L.decode.checks[i];
      var tone = /^(ok|warn|bad|up|down|neutral)$/.test(c.tone) ? c.tone : "neutral";
      html += "<div class=\"check " + tone + "\"><div class=\"check-bar\"></div><div>" +
        "<div class=\"check-title\">" + esc(c.title) + "</div>" +
        "<div class=\"check-detail\">" + esc(c.detail) + "</div></div></div>";
    }
    $("checks").innerHTML = html;
  }

  function renderCalc() {
    var box = $("calcOut");
    var L = state.live;
    var price = L && validPrice(L.price) ? L.price : NaN;
    var btc = num($("calcBtc").value);
    var drop = num($("calcDrop").value);
    if (!isFinite(btc)) btc = 0;
    if (!isFinite(drop)) drop = 0;
    btc = Math.max(0, btc);
    drop = clamp(drop, 0, 99);
    if (!validPrice(price)) {
      box.textContent = "Waiting for live price...";
      return;
    }
    var before = price * btc;
    var after = before * (1 - drop / 100);
    var loss = before - after;
    box.innerHTML =
      "<div class=\"calc-row\"><span>Current price</span><b>" + esc(fmtUsd(price)) + "</b></div>" +
      "<div class=\"calc-row\"><span>Value before the drop</span><b>" + esc(fmtUsd(before)) + "</b></div>" +
      "<div class=\"calc-row\"><span>Value after a " + drop.toFixed(drop % 1 === 0 ? 0 : 2) + "% drop</span><b>" + esc(fmtUsd(after)) + "</b></div>" +
      "<div class=\"calc-row loss\"><span>Paper loss</span><b>\u2212" + esc(fmtUsd(loss)) + "</b></div>" +
      "<div class=\"calc-note\">You still hold " + esc(btc.toLocaleString("en-US", { maximumFractionDigits: 8 })) +
      " BTC. Only its dollar value at this price changes.</div>";
  }

  function renderAll() {
    renderHeader();
    renderStats();
    renderChart();
    renderReality();
    renderExchanges();
    renderBook();
    renderDecode();
    renderCalc();
    updateUpdatedText();
  }

  /* ---------------- ALERTS ---------------- */

  function thresholdNum(key) {
    var field = null;
    for (var i = 0; i < ALERT_FIELDS.length; i++) {
      if (ALERT_FIELDS[i].key === key) { field = ALERT_FIELDS[i]; break; }
    }
    var fallback = field ? field.def : 0;
    var raw = pref(key, "");
    if (raw === "") return fallback;
    var v = parseFloat(raw);
    if (!isFinite(v)) return fallback;
    if (field) v = clamp(v, field.min, field.max);
    return v;
  }

  function currentThresholds() {
    return {
      poll: thresholdNum("poll_seconds"),
      drop: thresholdNum("alert_drop_pct"),
      rise: thresholdNum("alert_rise_pct"),
      gap: thresholdNum("alert_gap_pct"),
      above: thresholdNum("price_above"),
      below: thresholdNum("price_below")
    };
  }

  function loadAlertInputs() {
    for (var i = 0; i < ALERT_FIELDS.length; i++) {
      var f = ALERT_FIELDS[i];
      var v = thresholdNum(f.key);
      var el = $(f.id);
      if (!el) continue;
      el.value = (f.def === 0 && v <= 0) ? "" : String(v);
    }
  }

  function saveAlertSettings(showMessage) {
    var values = {};
    var msg = $("alertsSaved");
    for (var i = 0; i < ALERT_FIELDS.length; i++) {
      var f = ALERT_FIELDS[i];
      var el = $(f.id);
      var raw = el ? String(el.value).trim() : "";
      if (raw === "") {
        values[f.key] = f.def;
      } else {
        var v = parseFloat(raw);
        if (!isFinite(v)) {
          if (msg) msg.textContent = "Enter valid numbers.";
          return false;
        }
        v = clamp(v, f.min, f.max);
        if (f.isInt) v = Math.round(v);
        values[f.key] = v;
      }
    }
    for (var j = 0; j < ALERT_FIELDS.length; j++) {
      var field = ALERT_FIELDS[j];
      savePref(field.key, String(values[field.key]));
      var input = $(field.id);
      if (input) input.value = (field.def === 0 && values[field.key] <= 0) ? "" : String(values[field.key]);
    }
    if (showMessage && msg) {
      msg.textContent = "Saved. The next check uses these settings.";
      if (state.saveTimer) clearTimeout(state.saveTimer);
      state.saveTimer = setTimeout(function () {
        if (msg) msg.textContent = "";
      }, 2800);
    }
    return true;
  }

  function loadAlertState() {
    try {
      var a = JSON.parse(pref("alert_history", "[]"));
      state.alerts = Array.isArray(a) ? a.slice(0, 40) : [];
    } catch (e) { state.alerts = []; }
    try {
      var c = JSON.parse(pref("alert_cooldowns", "{}"));
      state.cooldown = c && typeof c === "object" ? c : {};
    } catch (e) { state.cooldown = {}; }
    state.aboveArmed = pref("js_above_armed", "1") !== "0";
    state.belowArmed = pref("js_below_armed", "1") !== "0";
  }

  function persistAlerts() {
    savePref("alert_history", JSON.stringify(state.alerts.slice(0, 40)));
    savePref("alert_cooldowns", JSON.stringify(state.cooldown));
  }

  function canTrigger(key, cooldownMs) {
    var now = Date.now();
    var last = num(state.cooldown[key]);
    if (isFinite(last) && now - last < cooldownMs) return false;
    return true;
  }

  function addAlert(type, tone, title, detail) {
    state.alerts.unshift({ t: Date.now(), type: type, tone: tone, title: title, detail: detail });
    state.alerts = state.alerts.slice(0, 40);
    persistAlerts();
    renderAlerts();
  }

  function renderAlerts() {
    var box = $("alertHistory");
    if (!box) return;
    if (!state.alerts.length) {
      box.innerHTML = "<div class=\"empty\">No alerts yet. Set your levels above, then start the monitor. In-app checks run while this screen is open.</div>";
      return;
    }
    var html = "";
    for (var i = 0; i < state.alerts.length; i++) {
      var a = state.alerts[i];
      var tone = /^(up|down|warn|bad|neutral)$/.test(a.tone) ? a.tone : "neutral";
      html += "<div class=\"alert-item " + tone + "\">" +
        "<div class=\"alert-head\"><span class=\"alert-title\">" + esc(a.title) + "</span>" +
        "<span class=\"alert-time\">" + esc(timeAgo(a.t)) + "</span></div>" +
        "<div class=\"alert-detail\">" + esc(a.detail) + "</div></div>";
    }
    box.innerHTML = html;
  }

  function checkAlerts() {
    var L = state.live;
    if (!L) return;
    var th = currentThresholds();
    var now = Date.now();
    var gapText = L.venues.length >= 2 ? " Exchange gap " + L.gapPct.toFixed(2) + "%." : "";

    if (isFinite(L.m5) && L.m5 <= -th.drop && canTrigger("drop", ALERT_COOLDOWN_MS)) {
      state.cooldown["drop"] = now;
      addAlert("drop", "down", "Drop alert: " + Math.abs(L.m5).toFixed(2) + "% in about 5 minutes",
        "BTC is " + fmtUsd(L.price) + " on the venue median (" + L.venues.length + " venues)." + gapText +
        " Your BTC amount did not change; its dollar value did.");
    }
    if (isFinite(L.m5) && L.m5 >= th.rise && canTrigger("rise", ALERT_COOLDOWN_MS)) {
      state.cooldown["rise"] = now;
      addAlert("rise", "up", "Rise alert: +" + L.m5.toFixed(2) + "% in about 5 minutes",
        "BTC is " + fmtUsd(L.price) + " on the venue median (" + L.venues.length + " venues)." + gapText +
        " The dollar value rose because buyers paid higher prices.");
    }
    if (L.venues.length >= 2 && L.gapPct >= th.gap && canTrigger("gap", ALERT_COOLDOWN_MS)) {
      state.cooldown["gap"] = now;
      addAlert("gap", "warn", "Exchange gap: " + L.gapPct.toFixed(2) + "%",
        L.highVenue.name + " " + fmtUsd(L.highVenue.price) + " vs " + L.lowVenue.name + " " + fmtUsd(L.lowVenue.price) +
        ". Refresh before you trust the quote. One feed may be stale or thin.");
    }

    // Price levels: fire only when the price crosses the level.
    if (th.above > 0) {
      if (L.price < th.above) {
        if (!state.aboveArmed) savePref("js_above_armed", "1");
        state.aboveArmed = true;
      } else if (state.aboveArmed) {
        state.aboveArmed = false;
        savePref("js_above_armed", "0");
        if (canTrigger("above", 5 * 60 * 1000)) {
          state.cooldown["above"] = now;
          addAlert("above", "up", "Price at or above " + fmtUsd0(th.above),
            "BTC is " + fmtUsd(L.price) + " on the venue median. It crossed your upper level.");
        }
      }
    } else {
      state.aboveArmed = true;
      savePref("js_above_armed", "1");
    }

    if (th.below > 0) {
      if (L.price > th.below) {
        if (!state.belowArmed) savePref("js_below_armed", "1");
        state.belowArmed = true;
      } else if (state.belowArmed) {
        state.belowArmed = false;
        savePref("js_below_armed", "0");
        if (canTrigger("below", 5 * 60 * 1000)) {
          state.cooldown["below"] = now;
          addAlert("below", "down", "Price at or below " + fmtUsd0(th.below),
            "BTC is " + fmtUsd(L.price) + " on the venue median. It crossed your lower level.");
        }
      }
    } else {
      state.belowArmed = true;
      savePref("js_below_armed", "1");
    }

    persistAlerts();
  }

  /* ---------------- MONITOR SERVICE UI ---------------- */

  function setMonitorUi(on) {
    state.monitor = !!on;
    var stateEl = $("monitorState");
    var badge = $("monitorBadge");
    var hint = $("monitorHint");
    var startBtn = $("startMonitorBtn");
    var stopBtn = $("stopMonitorBtn");
    var supported = !!(B && B.startMonitor && B.stopMonitor && B.isMonitorRunning);

    if (!supported) {
      stateEl.textContent = "App only";
      badge.textContent = "unavailable";
      badge.className = "badge neutral";
      hint.textContent = "Background monitoring works only inside the Android app, not in a plain browser.";
      startBtn.disabled = true;
      stopBtn.disabled = true;
      return;
    }

    stateEl.textContent = on ? "Running" : "Off";
    badge.textContent = on ? "active" : "paused";
    badge.className = "badge " + (on ? "ok" : "neutral");
    startBtn.disabled = on;
    stopBtn.disabled = !on;
    hint.textContent = on
      ? "The monitor is on. Android shows an ongoing notification. Alerts use the saved settings. Tap Stop to end it."
      : "Turn on the monitor to check the market in the background and send a phone notification on a sudden move, a price level, or an exchange gap.";
  }

  function refreshMonitorState() {
    if (!(B && B.isMonitorRunning)) { setMonitorUi(false); return; }
    var on = false;
    try { on = !!B.isMonitorRunning(); } catch (e) { on = false; }
    setMonitorUi(on);
  }

  function startMonitor() {
    if (!(B && B.startMonitor)) return;
    if (!saveAlertSettings(false)) return;
    setText("alertsSaved", "Saved. Starting the monitor...");
    $("startMonitorBtn").disabled = true;
    $("monitorHint").textContent = "Starting monitor. Allow notifications if Android asks.";
    try {
      B.startMonitor();
    } catch (e) {
      showBanner("Could not start the monitor: " + errText(e));
      $("startMonitorBtn").disabled = false;
      return;
    }
    setTimeout(refreshMonitorState, 1200);
    setTimeout(refreshMonitorState, 3500);
  }

  function stopMonitor() {
    if (!(B && B.stopMonitor)) return;
    try { B.stopMonitor(); } catch (e) { /* ignore */ }
    setMonitorUi(false);
    setTimeout(refreshMonitorState, 800);
  }

  /* ---------------- REFRESH LOOP ---------------- */

  async function refreshAll(opts) {
    if (state.loading) return;
    opts = opts || {};
    state.loading = true;
    var btn = $("refreshBtn");
    if (btn) {
      btn.disabled = true;
      btn.classList.add("spinning");
    }
    if (!opts.auto || !state.live) setLivePill("syncing", state.live ? "UPDATING" : "SYNCING");

    try {
      var rng = state.range;
      var manual = !!opts.manual;
      var jobs = [
        safe(fetchJson(CB_TICKER)),
        safe(fetchJson(CB_STATS)),
        safe(fetchJson(KRAKEN_TICKER)),
        safe(fetchJson(BITSTAMP_TICKER)),
        safe(fetchJson(BITFINEX_TICKER)),
        safe(fetchJson(COINGECKO)),
        safe(fetchJson(FEAR_GREED)),
        safe(fetchJson(KRAKEN_DEPTH)),
        safe(loadCandles("24H", manual)),
        rng !== "24H" ? safe(loadCandles(rng, manual)) : Promise.resolve({ ok: true, value: null })
      ];
      var res = await Promise.all(jobs);
      var snap = buildSnapshot(res);
      state.live = snap;
      state.lastFetchAt = Date.now();
      state.stale = false;

      computeMetrics();
      renderAll();
      checkAlerts();

      setLivePill("live", "LIVE");
      if (snap.failNote) showBanner(snap.failNote);
      else showBanner("");
    } catch (e) {
      var msg = errText(e);
      if (state.live) {
        state.stale = true;
        setLivePill("stale", "STALE");
        showBanner("Refresh failed: " + msg + ". Showing the last good data from " + timeStr(state.lastFetchAt) + ".");
      } else {
        setLivePill("offline", "OFFLINE");
        showBanner("Could not load market data. " + msg + ". Check your internet connection and tap refresh.");
        var empty = $("chartEmpty");
        if (empty && !state.candles["24H"]) {
          empty.textContent = "No chart data. Tap refresh.";
          empty.classList.remove("hidden");
        }
      }
      updateUpdatedText();
    } finally {
      state.loading = false;
      if (btn) {
        btn.disabled = false;
        btn.classList.remove("spinning");
      }
    }
  }

  /* ---------------- INIT ---------------- */

  function showTab(name) {
    var navs = document.querySelectorAll(".nav-btn");
    for (var i = 0; i < navs.length; i++) {
      navs[i].classList.toggle("active", navs[i].getAttribute("data-tab") === name);
    }
    var tabs = document.querySelectorAll(".tab");
    for (var j = 0; j < tabs.length; j++) {
      tabs[j].classList.toggle("active", tabs[j].id === "tab-" + name);
    }
    if (name === "live") {
      renderChart();
    } else if (name === "alerts") {
      refreshMonitorState();
    }
  }

  function debounce(fn, ms) {
    var timer = null;
    return function () {
      if (timer) clearTimeout(timer);
      timer = setTimeout(fn, ms);
    };
  }

  function init() {
    var navs = document.querySelectorAll(".nav-btn");
    for (var i = 0; i < navs.length; i++) {
      (function (btn) {
        btn.addEventListener("click", function () { showTab(btn.getAttribute("data-tab")); });
      })(navs[i]);
    }

    var ranges = document.querySelectorAll("#rangeRow .range");
    for (var r = 0; r < ranges.length; r++) {
      (function (btn) {
        btn.addEventListener("click", function () { selectRange(btn.getAttribute("data-range")); });
      })(ranges[r]);
    }

    $("refreshBtn").addEventListener("click", function () { refreshAll({ manual: true }); });

    $("calcBtc").addEventListener("input", renderCalc);
    $("calcDrop").addEventListener("input", renderCalc);

    loadAlertInputs();
    loadAlertState();
    renderAlerts();

    $("saveAlertsBtn").addEventListener("click", function () { saveAlertSettings(true); });
    $("clearAlertsBtn").addEventListener("click", function () {
      state.alerts = [];
      state.cooldown = {};
      persistAlerts();
      renderAlerts();
    });
    $("startMonitorBtn").addEventListener("click", startMonitor);
    $("stopMonitorBtn").addEventListener("click", stopMonitor);

    window.addEventListener("nativeMonitorState", function (ev) {
      setMonitorUi(!!(ev && ev.detail));
    });

    window.addEventListener("resize", debounce(function () {
      if ($("tab-live").classList.contains("active")) renderChart();
    }, 120));

    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) {
        refreshMonitorState();
        if (!state.loading) refreshAll({ auto: true });
      }
    });

    refreshMonitorState();
    refreshAll({ auto: false });

    setInterval(function () {
      if (!document.hidden && !state.loading) refreshAll({ auto: true });
    }, REFRESH_MS);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
