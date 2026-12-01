// The market's rate between BTCB2 and bitcoin, against which a service's
// price for paying a Bitcoin invoice is checked before anything is paid.
//
// The rate is NonKYC's XBT_BTC market (see tickerRate), in BTC (SHA256) per
// BTCB2: the market a bridge prices from since the Neoxa exchange was breached
// and closed. CoinCodex's price for the coin, over BTC/USD, bounds it from
// outside the exchange: a NonKYC answer more than OUTSIDE_GAP from it is not
// a rate to check against, and nothing is paid. Without CoinCodex or a BTC/USD
// price, NonKYC alone.
//
// A price is accepted when it is no worse for the payer than that rate by
// more than the premium the user allows, widened by how far the market itself
// moved in the last hour (a service that set its rate at the top of a swing
// must not be refused for the swing) and by half the bid/ask spread (a bridge
// prices from the side of the book a swap trades against, which on a wide
// book sits that far from the ticker's middle).
// Both widenings are capped, so a market in turmoil or a broken book cannot
// open the door to any price at all.
//
// On top of all that, what the service says it widened its own fee by: a
// bridge charges up to three times its fee on the side it is running low on,
// and adds the market's own movement, a book too thin for its largest swap
// and a market far from its day's median. Its quote says only the spread it
// charges in all, not which part is its base fee, so what is above a bridge's
// default fee (BASE_FEE) counts, capped at SERVICE_WIDENING_CAP: honest
// widened quotes are paid, and a service that says more than it does gains
// no more than the cap.
//
// Without a usable rate nothing is paid: the check is never skipped.
const { ValidationError } = require("../models/errors.js");

// NonKYC lists BTCB2 under the ticker XBT since 2026-12-01. The old BTCB2
// symbol is not asked for, as it may be given to another coin, and the
// market's name is checked so that a ticker reused for another coin is not
// read as this one.
const PAIR = "XBT_BTC";
const SYMBOL = "XBT/BTC";
const NAME = "bitcoin blake2b";
const TICKER_URL = `https://api.nonkyc.io/api/v2/market/getbysymbol/${PAIR}`;
// The last hour of NonKYC's market in five-minute bars, to `to` (seconds).
function candlesUrl(to) {
  return `https://api.nonkyc.io/api/v2/market/candles?symbol=${PAIR}&resolution=5&from=${to - WINDOW_SECONDS}&to=${to}&countBack=12&firstDataRequest=1`;
}
// CoinCodex lists BTCB2 as BTCB21 (shown as XBT); its own "BTCB2" is another
// coin, so the answer's slug is checked too.
const COINCODEX_URL = "https://coincodex.com/api/coincodex/get_coin/BTCB21";
const COINCODEX_SLUG = "bitcoin-blake2b";
// How far NonKYC may be from CoinCodex before nothing is paid: the bridge's
// own bound. CoinCodex follows the market minutes late.
const OUTSIDE_GAP = 0.1;
// BTC/USD for CoinCodex's dollar price: CoinGecko's, else mempool.space's.
const COINGECKO_RATES_URL = "https://api.coingecko.com/api/v3/exchange_rates";
const MEMPOOL_PRICES_URL = "https://mempool.space/api/v1/prices";
const TTL_MS = 60 * 1000;
// BTC/USD moves slowly beside BTCB2, and CoinGecko limits how often it is
// asked: once per this long, and a price this old is still used.
const USD_TTL_MS = 5 * 60 * 1000;
const USD_MAX_AGE_MS = 3 * USD_TTL_MS;
// A failed fetch is not retried for this long, so an outage costs one
// request per interval rather than one per payment screen.
const FAILURE_TTL_MS = 15 * 1000;
// How far back the market's own movement counts, and how much it may widen
// what is allowed.
const WINDOW_SECONDS = 60 * 60;
const VOLATILITY_CAP = 0.1;
const HALF_SPREAD_CAP = 0.02;
// A bridge's default fee (bridgerpc.spread), and the most of what a service
// charges above it that is allowed on top.
const BASE_FEE = 0.015;
const SERVICE_WIDENING_CAP = 0.05;

const UNAVAILABLE = "The market rate to check the service's price against is not available right now, so nothing was paid. Try again in a minute.";

function positive(value) {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
}

// The market's rate, or null for anything but a well-formed answer for this
// pair and this coin (by the market's name) from a market that is trading:
// the middle one of the last trade, the best bid and the best ask. On a
// market this thin one trade, made by anyone and at any price the book
// allows, would otherwise be the rate a service's
// price is judged by; while orders stand on both sides it moves nothing.
// Without a usable book, the last trade alone. NonKYC sends its numbers as
// strings.
function tickerRate(data) {
  if (!data || typeof data !== "object" || data.symbol !== SYMBOL) {
    return null;
  }
  if (typeof data.primaryName !== "string" || data.primaryName.toLowerCase() !== NAME) {
    return null;
  }
  if (data.isActive !== true || data.isPaused === true || data.pauseBuys === true || data.pauseSells === true) {
    return null;
  }
  const last = positive(data.lastPrice);
  const bid = positive(data.bestBid);
  const ask = positive(data.bestAsk);
  if (!last || !bid || !ask || bid > ask) {
    return last;
  }
  return [last, bid, ask].sort((a, b) => a - b)[1];
}

// The range the market traded in over the last hour, as a fraction of the
// last price, capped. Five-minute bars without trades may be left out of the
// feed, so the twelve it returns can reach further back than an hour; those
// are not counted. A bar's time is in milliseconds. Unreadable candles count
// as no movement, which only ever allows less.
function volatilityOf(data, lastPrice, nowSeconds) {
  if (!data || typeof data !== "object" || !Array.isArray(data.bars) || !positive(lastPrice)) {
    return 0;
  }
  let high = null;
  let low = null;
  for (const candle of data.bars) {
    if (!candle || typeof candle !== "object") {
      continue;
    }
    const time = Number(candle.time) / 1000;
    const h = positive(candle.high);
    const l = positive(candle.low);
    if (!Number.isFinite(time) || time < nowSeconds - WINDOW_SECONDS || time > nowSeconds + WINDOW_SECONDS || !h || !l || l > h) {
      continue;
    }
    high = high === null ? h : Math.max(high, h);
    low = low === null ? l : Math.min(low, l);
  }
  if (high === null) {
    return 0;
  }
  return Math.min(VOLATILITY_CAP, (high - low) / lastPrice);
}

// CoinCodex's dollars per BTCB2, or null for anything but this coin's price.
function coinCodexUsd(data) {
  if (!data || typeof data !== "object" || data.slug !== COINCODEX_SLUG) {
    return null;
  }
  return positive(data.last_price_usd);
}

// Dollars per BTC out of CoinGecko's rate table or mempool.space's prices, or
// null.
function usdOf(data) {
  if (!data || typeof data !== "object") {
    return null;
  }
  if (data.rates && typeof data.rates === "object") {
    return data.rates.usd ? positive(data.rates.usd.value) : null;
  }
  return positive(data.USD);
}

// Whether NonKYC's rate is within OUTSIDE_GAP of CoinCodex's dollar price
// over BTC/USD; true when either of those cannot be read.
function withinOutsideBound(rate, coinCodex, dollars) {
  if (!coinCodex || !dollars) {
    return true;
  }
  const outside = coinCodex / dollars;
  return Math.abs(rate - outside) / Math.min(rate, outside) <= OUTSIDE_GAP;
}

// Half a ticker's bid/ask spread as a fraction of its middle, capped; zero
// without a usable book, which only ever allows less.
function halfSpreadOf(bid, ask) {
  const b = positive(bid);
  const a = positive(ask);
  if (!b || !a || b > a) {
    return 0;
  }
  return Math.min(HALF_SPREAD_CAP, (a - b) / (a + b));
}

// What a service that charges `spread` in all says it widened its fee by:
// what is above BASE_FEE, capped; zero for anything unreadable.
function serviceWidening(spread) {
  const s = Number(spread);
  if (!Number.isFinite(s) || s <= BASE_FEE) {
    return 0;
  }
  return Math.min(SERVICE_WIDENING_CAP, s - BASE_FEE);
}

// What a price may be above the reference rate: the user's premium, the
// market's movement, half the venue's spread and what the service widened
// its fee by (serviceWidening).
function allowance(reference, premium, widening = 0) {
  return premium + reference.volatility + (reference.halfSpread || 0) + widening;
}

// The worst rate (outgoing per incoming, bitcoin per BTCB2) a price may
// have and still be accepted.
function minimumRate(reference, premium, widening = 0) {
  return reference.rate / (1 + allowance(reference, premium, widening));
}

function defaultFetchJson(url) {
  return require("./price.js").defaultFetchJson(url);
}

function monotonicNow() {
  const { performance } = require("perf_hooks");
  return performance.now();
}

function createReferenceRate({
  fetchJson = defaultFetchJson,
  now = monotonicNow,
  clock = () => Math.floor(Date.now() / 1000),
  log = console.warn,
} = {}) {
  let entry = null;
  let usd = null; // {value, at} on the monotonic clock
  let usdTried = null;

  async function fetchOne(url) {
    try {
      return await fetchJson(url);
    } catch (error) {
      log(`[reference rate] ${url}: ${error && error.message ? error.message : error}`);
      return null;
    }
  }

  // Dollars per BTC, asked for at most every USD_TTL_MS, or null.
  async function btcUsd() {
    if (usdTried === null || now() - usdTried >= USD_TTL_MS) {
      usdTried = now();
      const value = usdOf(await fetchOne(COINGECKO_RATES_URL)) || usdOf(await fetchOne(MEMPOOL_PRICES_URL));
      if (value) {
        usd = { value, at: now() };
      }
    }
    return usd && now() - usd.at <= USD_MAX_AGE_MS ? usd.value : null;
  }

  async function load() {
    const [ticker, candles, coinCodex, dollars] = await Promise.all([
      fetchOne(TICKER_URL),
      fetchOne(candlesUrl(clock())),
      fetchOne(COINCODEX_URL),
      btcUsd(),
    ]);
    const rate = tickerRate(ticker);
    if (!rate) {
      return null;
    }
    const outside = coinCodexUsd(coinCodex);
    if (!outside || !dollars) {
      // NonKYC alone: say so, so that a CoinCodex answer that has changed
      // shape does not turn the bound off unnoticed.
      log(`[reference rate] checking against NonKYC alone: ${!outside ? "CoinCodex's price" : "BTC/USD"} could not be read`);
    }
    if (!withinOutsideBound(rate, outside, dollars)) {
      log(`[reference rate] NonKYC's ${rate} is more than ${OUTSIDE_GAP * 100}% from CoinCodex's price`);
      return null;
    }
    return {
      rate,
      volatility: volatilityOf(candles, rate, clock()),
      halfSpread: halfSpreadOf(ticker.bestBid, ticker.bestAsk),
      at: clock(),
      source: "NonKYC",
    };
  }

  // {rate, volatility, halfSpread, at, source}, or a ValidationError with a
  // sentence.
  async function get() {
    if (!entry || (!entry.pending && now() - entry.at >= entry.ttl)) {
      const pending = load()
        .catch(() => null)
        .then((value) => {
          entry = { value, at: now(), ttl: value ? TTL_MS : FAILURE_TTL_MS };
          return value;
        });
      entry = { pending };
    }
    const value = entry.pending ? await entry.pending : entry.value;
    if (!value) {
      const error = new ValidationError(UNAVAILABLE, 503);
      error.refusal = "reference_unavailable";
      throw error;
    }
    return value;
  }

  return { get };
}

module.exports = {
  createReferenceRate,
  tickerRate,
  coinCodexUsd,
  withinOutsideBound,
  usdOf,
  candlesUrl,
  COINCODEX_URL,
  COINGECKO_RATES_URL,
  MEMPOOL_PRICES_URL,
  OUTSIDE_GAP,
  USD_TTL_MS,
  volatilityOf,
  minimumRate,
  allowance,
  serviceWidening,
  BASE_FEE,
  SERVICE_WIDENING_CAP,
  halfSpreadOf,
  HALF_SPREAD_CAP,
  TICKER_URL,
  VOLATILITY_CAP,
  WINDOW_SECONDS,
  TTL_MS,
  FAILURE_TTL_MS,
};
