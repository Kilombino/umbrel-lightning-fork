// The reference rate against NonKYC's and CoinCodex's answers as they come
// (unedited captures in fixtures/), and against the feeds being down or odd.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const ref = require("../logic/referenceRate.js");

const ticker = require(path.join(__dirname, "fixtures", "nonkyc-xbt-btc-market.json"));
const candles = require(path.join(__dirname, "fixtures", "nonkyc-xbt-btc-candles.json"));
const coinCodex = require(path.join(__dirname, "fixtures", "coincodex-btcb21.json"));
const coinGecko = require(path.join(__dirname, "fixtures", "coingecko-exchange-rates.json"));
const mempool = require(path.join(__dirname, "fixtures", "mempool-prices.json"));

// The newest bar's time, in seconds.
const latest = Math.max(...candles.bars.map((c) => c.time)) / 1000;

test("the live market yields the middle of its last trade, bid and ask", () => {
  const rate = ref.tickerRate(ticker);
  assert.ok(rate > 0 && rate < 1, "bitcoin per BTCB2");
  const parts = [ticker.lastPrice, ticker.bestBid, ticker.bestAsk].map(Number).sort((a, b) => a - b);
  assert.equal(rate, parts[1]);
});

test("a market that is not a good answer for the pair, or not trading, yields nothing", () => {
  assert.equal(ref.tickerRate(null), null);
  assert.equal(ref.tickerRate({ ...ticker, symbol: "XBT/USDT" }), null);
  assert.equal(ref.tickerRate({ ...ticker, isActive: false }), null);
  assert.equal(ref.tickerRate({ ...ticker, isPaused: true }), null);
  assert.equal(ref.tickerRate({ ...ticker, pauseBuys: true }), null);
  assert.equal(ref.tickerRate({ ...ticker, pauseSells: true }), null);
  assert.equal(ref.tickerRate({ ...ticker, lastPrice: "0", bestBid: "", bestAsk: "" }), null);
  assert.equal(ref.tickerRate({ ...ticker, lastPrice: "abc", bestBid: "", bestAsk: "" }), null);
  assert.equal(ref.tickerRate("<html>"), null);
});

test("the live candles give the last hour's range, capped", () => {
  const last = ref.tickerRate(ticker);
  const v = ref.volatilityOf(candles, last, latest + 300);
  assert.ok(v >= 0 && v <= ref.VOLATILITY_CAP);
  // Hours later none of them count.
  assert.equal(ref.volatilityOf(candles, last, latest + 5 * 3600), 0);
  const wild = { bars: [{ time: 1000000, high: 0.01, low: 0.001 }] };
  assert.equal(ref.volatilityOf(wild, 0.005, 1000), ref.VOLATILITY_CAP);
  const calm = { bars: [{ time: 1000000, high: 0.0051, low: 0.0049 }, { time: 700000, high: "x", low: 0.001 }] };
  assert.ok(Math.abs(ref.volatilityOf(calm, 0.005, 1000) - 0.04) < 1e-12, "a bad candle is left out");
  assert.equal(ref.volatilityOf({ noData: true }, 0.005, 1000), 0);
  // The URL asks for the hour to now.
  assert.match(ref.candlesUrl(5000), /symbol=XBT_BTC&resolution=5&from=1400&to=5000&/);
});

test("the minimum rate widens with the premium and the market's movement", () => {
  assert.ok(Math.abs(ref.minimumRate({ rate: 0.005, volatility: 0 }, 0.05) - 0.005 / 1.05) < 1e-15);
  assert.ok(Math.abs(ref.minimumRate({ rate: 0.005, volatility: 0.02 }, 0.05) - 0.005 / 1.07) < 1e-15);
});

test("the rate is cached; with NonKYC down there is none, and that is an error", async () => {
  let calls = 0;
  let t = 0;
  let down = false;
  const r = ref.createReferenceRate({
    fetchJson: async (url) => {
      calls++;
      if (down) {
        throw new Error("socket hang up");
      }
      return url.includes("candles") ? candles : url.includes("coincodex") ? coinCodex : url.includes("coingecko") ? coinGecko : ticker;
    },
    now: () => t,
    clock: () => latest,
    log: () => {},
  });
  const first = await r.get();
  assert.equal(first.rate, ref.tickerRate(ticker));
  assert.equal(first.source, "NonKYC");
  const fetched = calls;
  await r.get();
  assert.equal(calls, fetched, "one set of fetches for both");
  down = true;
  t += ref.TTL_MS;
  await assert.rejects(() => r.get(), (e) => e.statusCode === 503 && e.refusal === "reference_unavailable" && /nothing was paid/.test(e.message));
  // Candles that fail alone allow no movement, which only allows less.
  const noCandles = ref.createReferenceRate({
    fetchJson: async (url) => {
      if (!url.includes("getbysymbol")) {
        throw new Error("down");
      }
      return ticker;
    },
    log: () => {},
  });
  assert.equal((await noCandles.get()).volatility, 0);
  const garbage = ref.createReferenceRate({ fetchJson: async () => ({ symbol: "XBT/BTC", primaryName: "Bitcoin Blake2B" }), log: () => {} });
  await assert.rejects(() => garbage.get(), /not available/);
});

test("the market is refused unless NonKYC names it Bitcoin Blake2B", async () => {
  assert.match(ref.TICKER_URL, /\/getbysymbol\/XBT_BTC$/);
  assert.ok(ref.tickerRate({ ...ticker, primaryName: "BITCOIN BLAKE2B" }) > 0, "the name is compared without case");
  // The XBT ticker given to another coin, or an answer without a name.
  assert.equal(ref.tickerRate({ ...ticker, primaryName: "Bitcoin" }), null);
  assert.equal(ref.tickerRate({ ...ticker, primaryName: "Bitcoin Blake2B Classic" }), null);
  assert.equal(ref.tickerRate({ ...ticker, primaryName: undefined }), null);
  assert.equal(ref.tickerRate({ ...ticker, primaryName: 42 }), null);
  const other = ref.createReferenceRate({
    fetchJson: async (url) => (url === ref.TICKER_URL ? { ...ticker, primaryName: "Other Coin" } : null),
    log: () => {},
  });
  await assert.rejects(() => other.get(), /not available/);
});

test("one trade far from the book does not move the rate", () => {
  const book = (lastPrice, bestBid, bestAsk) => ({ symbol: "XBT/BTC", primaryName: "Bitcoin Blake2B", isActive: true, isPaused: false, lastPrice: String(lastPrice), bestBid: String(bestBid), bestAsk: String(bestAsk) });
  // A trade 30% under a book of 0.00488..0.0049: the bid is the rate.
  assert.equal(ref.tickerRate(book(0.0034, 0.00488, 0.0049)), 0.00488);
  assert.equal(ref.tickerRate(book(0.009, 0.00488, 0.0049)), 0.0049);
  // Inside the book, the trade itself.
  assert.equal(ref.tickerRate(book(0.00489, 0.00488, 0.0049)), 0.00489);
  // No usable book: the last trade.
  assert.equal(ref.tickerRate(book(0.0048, 0, 0)), 0.0048);
  assert.equal(ref.tickerRate(book(0.0048, 0.005, 0.004)), 0.0048);
});

test("CoinCodex's live answer and both BTC/USD sources are read", () => {
  assert.equal(ref.coinCodexUsd(coinCodex), coinCodex.last_price_usd);
  // Its own "BTCB2" is another coin.
  assert.equal(ref.coinCodexUsd({ symbol: "BTCB2", slug: "bitcoin-avalanche-bridged-btc-b", last_price_usd: 58800 }), null);
  assert.equal(ref.coinCodexUsd(null), null);
  assert.equal(ref.usdOf(coinGecko), coinGecko.rates.usd.value);
  assert.equal(ref.usdOf(mempool), mempool.USD);
  assert.equal(ref.usdOf({ rates: {} }), null);
  assert.equal(ref.usdOf("<html>"), null);
  // The live captures agree within the bound.
  assert.ok(ref.withinOutsideBound(ref.tickerRate(ticker), ref.coinCodexUsd(coinCodex), ref.usdOf(coinGecko)));
});

// A fake market: NonKYC's XBT_BTC at `rate`, CoinCodex at `cc` dollars, and
// BTC/USD from whichever sources are up.
function venues({ rate = 0.006, cc = 0.006 * 85000, coinGeckoUsd = 85000, mempoolUsd = null } = {}) {
  const asked = {};
  const fetchJson = async (url) => {
    asked[url] = (asked[url] || 0) + 1;
    if (url === ref.TICKER_URL) {
      return { symbol: "XBT/BTC", primaryName: "Bitcoin Blake2B", isActive: true, isPaused: false, lastPrice: String(rate), bestBid: "", bestAsk: "" };
    }
    if (url === ref.COINCODEX_URL && cc) {
      return { symbol: "BTCB21", slug: "bitcoin-blake2b", last_price_usd: cc };
    }
    if (url === ref.COINGECKO_RATES_URL && coinGeckoUsd) {
      return { rates: { btc: { value: 1 }, usd: { value: coinGeckoUsd } } };
    }
    if (url === ref.MEMPOOL_PRICES_URL && mempoolUsd) {
      return { time: 1, USD: mempoolUsd };
    }
    if (url.includes("candles")) {
      return { bars: [] };
    }
    throw new Error("connect ECONNREFUSED");
  };
  return { asked, fetchJson };
}

test("NonKYC far from CoinCodex is no rate, and nothing is paid", async () => {
  // 12% apart either way: refused.
  for (const cc of [0.006 * 1.12 * 85000, (0.006 / 1.12) * 85000]) {
    const v = venues({ cc });
    await assert.rejects(() => ref.createReferenceRate({ fetchJson: v.fetchJson, log: () => {} }).get(), /not available/);
  }
  // 8%: within it.
  const near = venues({ cc: 0.006 * 1.08 * 85000 });
  assert.equal((await ref.createReferenceRate({ fetchJson: near.fetchJson, log: () => {} }).get()).rate, 0.006);
  // Without CoinCodex, or without any BTC/USD, NonKYC alone.
  for (const v of [venues({ cc: null }), venues({ cc: 1, coinGeckoUsd: null })]) {
    assert.equal((await ref.createReferenceRate({ fetchJson: v.fetchJson, log: () => {} }).get()).rate, 0.006);
  }
});

test("BTC/USD is CoinGecko's at most every five minutes, else mempool.space's", async () => {
  let t = 0;
  // CoinCodex 12% over: refused only when a BTC/USD price is there to see it.
  const v = venues({ cc: 0.006 * 1.12 * 85000, coinGeckoUsd: null, mempoolUsd: 85000 });
  const r = ref.createReferenceRate({ fetchJson: v.fetchJson, now: () => t, log: () => {} });
  await assert.rejects(() => r.get(), /not available/, "mempool.space's price serves");
  for (let i = 0; i < 9; i++) {
    t += ref.TTL_MS;
    await r.get().catch(() => {});
  }
  // Ten reference reads over nine minutes: BTC/USD asked twice.
  assert.equal(v.asked[ref.TICKER_URL], 10);
  assert.equal(v.asked[ref.COINGECKO_RATES_URL], 2);
  assert.equal(v.asked[ref.MEMPOOL_PRICES_URL], 2);
});

test("half the spread of the market, capped", async () => {
  assert.ok(Math.abs(ref.halfSpreadOf(0.00495, 0.00505) - 0.01) < 1e-12);
  assert.ok(Math.abs(ref.halfSpreadOf("0.00495", "0.00505") - 0.01) < 1e-12, "as NonKYC sends them");
  assert.equal(ref.halfSpreadOf(0.004, 0.006), ref.HALF_SPREAD_CAP);
  assert.equal(ref.halfSpreadOf(0.005, 0.004), 0, "a crossed book");
  assert.equal(ref.halfSpreadOf(undefined, 0.005), 0);
  assert.ok(Math.abs(ref.minimumRate({ rate: 0.005, volatility: 0.02, halfSpread: 0.01 }, 0.05) - 0.005 / 1.08) < 1e-15);
  assert.equal(ref.allowance({ volatility: 0.02 }, 0.05), 0.07);

  const book = async (url) => {
    if (url === ref.TICKER_URL) {
      return { symbol: "XBT/BTC", primaryName: "Bitcoin Blake2B", isActive: true, isPaused: false, lastPrice: "0.006", bestBid: "0.00597", bestAsk: "0.00603" };
    }
    throw new Error("down");
  };
  const got = await ref.createReferenceRate({ fetchJson: book, log: () => {} }).get();
  assert.equal(got.source, "NonKYC");
  assert.ok(Math.abs(got.halfSpread - 0.005) < 1e-12, `${got.halfSpread}`);
});
