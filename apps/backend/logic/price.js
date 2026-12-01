// The fiat estimate.
//
// BTCB2 trades on NonKYC, under the ticker XBT there since 2026-12-01, and its
// dollar market there is XBT_USDT, so that pair's last trade is the dollar
// price; USDT is treated as a dollar. It is not XBT_BTC times an outside BTC
// price, the obvious construction: a thin
// BTC market can drift a few percent from the wider market, and multiplying
// by an outside price counts that gap twice. When NonKYC cannot be read, or
// has paused that market, CoinCodex's price for the coin (BTCB21 there, shown
// as XBT) stands in. Other currencies borrow a conversion from Coingecko's
// rate table, the ratio of its BTC-in-currency quote to its BTC-in-dollars
// quote. That cancels BTC out entirely, so Coingecko's opinion of what
// bitcoin (the other chain's coin) is worth cannot reach the result.
//
// With NonKYC and CoinCodex both unreachable there is no price at all; with
// Coingecko unreachable dollars still work and the other currencies do not.
// A pair that has never traded reports zero, and zero shown as a price reads
// as "worth nothing" rather than "unknown", so it is treated as absent. The
// feeds are cached so a page that polls does not turn into a request per
// second.
// NonKYC renamed the ticker from BTCB2 to XBT. The old symbol is not asked
// for, as it may be given to another coin, and the market's name is checked
// so that a ticker reused for another coin is not read as this one.
const NONKYC_MARKET_URL = "https://api.nonkyc.io/api/v2/market/getbysymbol/XBT_USDT";
const NONKYC_SYMBOL = "XBT/USDT";
const NONKYC_NAME = "bitcoin blake2b";
// CoinCodex's own "BTCB2" is another coin: this one is BTCB21, and the
// answer's slug is checked too.
const COINCODEX_URL = "https://coincodex.com/api/coincodex/get_coin/BTCB21";
const COINCODEX_SLUG = "bitcoin-blake2b";
const COINGECKO_RATES_URL = "https://api.coingecko.com/api/v3/exchange_rates";
const USD = "USD";

const PRICE_TTL_MS = 60 * 1000;
const RATES_TTL_MS = 10 * 60 * 1000;
// A failed fetch is not retried for this long, so an outage costs one
// request per interval rather than one per page poll.
const FAILURE_TTL_MS = 15 * 1000;
const REQUEST_TIMEOUT_MS = 15 * 1000;
const HEADERS = {
  "User-Agent": "Mozilla/4.0 (compatible; MSIE 9.0; Windows NT 6.1)",
  Accept: "*/*",
};

// A traded price, or null for one that is not.
function validPrice(lastPrice) {
  const price = Number(lastPrice);
  if (lastPrice === null || lastPrice === undefined || !Number.isFinite(price) || price <= 0) {
    return null;
  }
  return price;
}

// BTCB2 in dollars out of NonKYC's XBT_USDT market, or null if it is not
// this market, names another coin, is not trading, or carries no usable last
// trade.
function nonKYCPrice(market) {
  if (!market || typeof market !== "object" || market.symbol !== NONKYC_SYMBOL) {
    return null;
  }
  if (typeof market.primaryName !== "string" || market.primaryName.toLowerCase() !== NONKYC_NAME) {
    return null;
  }
  if (market.isActive !== true || market.isPaused === true || market.pauseBuys === true || market.pauseSells === true) {
    return null;
  }
  return validPrice(market.lastPrice);
}

// BTCB2 in dollars out of CoinCodex's answer, or null if it is not this coin.
function coinCodexPrice(coin) {
  if (!coin || typeof coin !== "object" || coin.slug !== COINCODEX_SLUG) {
    return null;
  }
  return validPrice(coin.last_price_usd);
}

// A rate table entry by currency code, whatever case the table uses.
function rateEntry(rates, currencyCode) {
  if (!rates || !rates.rates || typeof rates.rates !== "object" || !currencyCode) {
    return null;
  }
  const wanted = String(currencyCode).toLowerCase();
  const key = Object.keys(rates.rates).find(k => k.toLowerCase() === wanted);
  return key === undefined ? null : rates.rates[key];
}

// What Coingecko says one bitcoin is worth in a currency, used only as one
// half of a ratio.
function getRate(rates, currencyCode) {
  const rate = rateEntry(rates, currencyCode);
  return rate ? validPrice(rate.value) : null;
}

// The fiat currencies in a rate table that carry a usable quote: what the
// picker offers beside dollars, and exactly what getPrice can answer for.
function fiatCurrencies(rates) {
  if (!rates || !rates.rates || typeof rates.rates !== "object") {
    return [];
  }
  const codes = Object.keys(rates.rates)
    .filter(code => {
      const entry = rates.rates[code];
      return entry && entry.type === "fiat" && validPrice(entry.value) !== null;
    })
    .map(code => code.toUpperCase())
    .filter(code => /^[A-Z]{3}$/.test(code));
  return [...new Set(codes)].sort();
}

// The convertible currencies with dollars first: dollars need nothing but
// NonKYC or CoinCodex, so a Coingecko outage must not take away the one
// currency that still works.
function withUsd(converted) {
  const currencies = [USD];
  for (const currency of converted) {
    if (!currencies.includes(currency)) {
      currencies.push(currency);
    }
  }
  return currencies;
}

// A dollar price restated in another currency, or null if any input is
// missing or unusable: a dollar figure wearing another currency's symbol is
// worse than no figure.
function usdToCurrency(btcb2Usd, btcPerUsd, btcPerCurrency) {
  if ([btcb2Usd, btcPerUsd, btcPerCurrency].some(v => validPrice(v) === null)) {
    return null;
  }
  return btcb2Usd * (btcPerCurrency / btcPerUsd);
}

// The real fetch: axios, through Umbrel's Tor proxy when one is configured,
// as the upstream price request was. One agent for the process, on both
// schemes, and no redirects followed: a redirect to plain http would
// otherwise leave Tor. Required lazily so the pure functions above load
// without node_modules (the tests inject their own fetcher).
let torAgent;
function proxyAgent() {
  if (torAgent === undefined) {
    torAgent = null;
    if (process.env.TOR_PROXY_IP && process.env.TOR_PROXY_PORT) {
      const { SocksProxyAgent } = require("socks-proxy-agent");
      torAgent = new SocksProxyAgent(`socks5h://${process.env.TOR_PROXY_IP}:${process.env.TOR_PROXY_PORT}`);
    }
  }
  return torAgent;
}

function defaultFetchJson(url) {
  const axios = require("axios");
  const agent = proxyAgent() || undefined;
  return axios({
    url,
    method: "GET",
    httpAgent: agent,
    httpsAgent: agent,
    headers: HEADERS,
    timeout: REQUEST_TIMEOUT_MS,
    maxRedirects: 0,
  }).then(response => response.data);
}

// A clock that only moves forward: the cache must not freeze because the
// wall clock stepped back, which a board without an RTC does at boot.
function monotonicNow() {
  const { performance } = require("perf_hooks");
  return performance.now();
}

function createPriceLogic({ fetchJson = defaultFetchJson, now = monotonicNow, log = console.warn } = {}) {
  // url -> {value, at, ttl} once settled, or {pending} while a fetch is out,
  // so concurrent callers share one request rather than stampede the feed.
  const cache = new Map();

  function cached(url, ttl) {
    const entry = cache.get(url);
    if (entry) {
      if (entry.pending) {
        return entry.pending;
      }
      if (now() - entry.at < entry.ttl) {
        return Promise.resolve(entry.value);
      }
    }
    const pending = (async () => {
      let value = null;
      try {
        value = await fetchJson(url);
      } catch (error) {
        log(`[price] ${url}: ${error && error.message ? error.message : error}`);
        value = null;
      }
      cache.set(url, { value, at: now(), ttl: value === null ? FAILURE_TTL_MS : ttl });
      return value;
    })();
    cache.set(url, { pending });
    return pending;
  }

  // NonKYC's price, else CoinCodex's, asked only when NonKYC has none.
  const getBtcb2Usd = async () => {
    const price = nonKYCPrice(await cached(NONKYC_MARKET_URL, PRICE_TTL_MS));
    if (price !== null) {
      return price;
    }
    return coinCodexPrice(await cached(COINCODEX_URL, PRICE_TTL_MS));
  };
  const getCoinGeckoRates = () => cached(COINGECKO_RATES_URL, RATES_TTL_MS);

  // BTCB2 in `currency`, or null when either feed the answer needs is down
  // or does not carry the currency.
  async function getPrice(currency) {
    const code = String(currency || USD).toUpperCase();
    const btcb2Usd = await getBtcb2Usd();
    if (btcb2Usd === null) {
      return null;
    }
    if (code === USD) {
      return btcb2Usd;
    }
    const rates = await getCoinGeckoRates();
    if (!fiatCurrencies(rates).includes(code)) {
      return null;
    }
    return usdToCurrency(btcb2Usd, getRate(rates, USD), getRate(rates, code));
  }

  async function getSupportedCurrencies() {
    return withUsd(fiatCurrencies(await getCoinGeckoRates()));
  }

  return { getPrice, getSupportedCurrencies };
}

module.exports = {
  ...createPriceLogic(),
  createPriceLogic,
  defaultFetchJson,
  validPrice,
  nonKYCPrice,
  coinCodexPrice,
  getRate,
  fiatCurrencies,
  withUsd,
  usdToCurrency,
  NONKYC_MARKET_URL,
  COINCODEX_URL,
  COINGECKO_RATES_URL,
  PRICE_TTL_MS,
  RATES_TTL_MS,
  FAILURE_TTL_MS,
};
