// The fiat estimate against the bytes the services actually send, and
// against each of them being down. The fixtures are unedited captures from the
// live endpoints, so they carry every field those services send rather than
// the ones considered while writing the parsers.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const price = require("../logic/price.js");

const market = require(path.join(__dirname, "fixtures", "nonkyc-xbt-usdt-market.json"));
const coin = require(path.join(__dirname, "fixtures", "coincodex-btcb21.json"));
const rates = require(path.join(__dirname, "fixtures", "coingecko-exchange-rates.json"));

test("NonKYC's live market yields a dollar price", () => {
  const usd = price.nonKYCPrice(market);
  assert.ok(usd !== null && usd > 0, "a real capture must yield a price");
  assert.equal(usd, Number(market.lastPrice));
});

test("CoinCodex's live answer yields a dollar price for this coin only", () => {
  const usd = price.coinCodexPrice(coin);
  assert.ok(usd !== null && usd > 0, "a real capture must yield a price");
  // Its own "BTCB2" is another coin, worth hundreds of times more.
  assert.equal(price.coinCodexPrice({ symbol: "BTCB2", slug: "bitcoin-avalanche-bridged-btc-b", last_price_usd: 58800 }), null);
  assert.equal(price.coinCodexPrice({ slug: "bitcoin-blake2b", last_price_usd: 0 }), null);
  assert.equal(price.coinCodexPrice(null), null);
});

test("zero, garbage and missing prices are not prices", () => {
  assert.equal(price.validPrice(0), null);
  assert.equal(price.validPrice(-1), null);
  assert.equal(price.validPrice("NaN"), null);
  assert.equal(price.validPrice(null), null);
  assert.equal(price.validPrice(Infinity), null);
  assert.equal(price.validPrice("173.5"), 173.5);
});

test("the market is refused unless NonKYC names it Bitcoin Blake2B", () => {
  assert.match(price.NONKYC_MARKET_URL, /\/getbysymbol\/XBT_USDT$/);
  assert.equal(price.nonKYCPrice({ ...market, primaryName: "bitcoin blake2b" }), price.nonKYCPrice(market));
  // The XBT ticker given to another coin, or an answer without a name.
  assert.equal(price.nonKYCPrice({ ...market, primaryName: "Bitcoin" }), null);
  assert.equal(price.nonKYCPrice({ ...market, primaryName: undefined }), null);
});

test("another market, a paused one, or one without a last trade yields no price", () => {
  assert.equal(price.nonKYCPrice({}), null);
  assert.equal(price.nonKYCPrice(null), null);
  assert.equal(price.nonKYCPrice([]), null);
  assert.equal(price.nonKYCPrice({ ...market, symbol: "XBT/BTC" }), null);
  assert.equal(price.nonKYCPrice({ ...market, symbol: "BTCB2/USDT" }), null);
  assert.equal(price.nonKYCPrice({ ...market, isActive: false }), null);
  assert.equal(price.nonKYCPrice({ ...market, isPaused: true }), null);
  assert.equal(price.nonKYCPrice({ ...market, lastPrice: "0" }), null);
});

test("the live rate table yields the dollar quote and the fiat list", () => {
  assert.ok(price.getRate(rates, "USD") > 0, "the divisor the conversion depends on");
  assert.ok(price.getRate(rates, "eur") > 0, "case does not matter");
  assert.equal(price.getRate(rates, "XXX"), null);
  const fiat = price.fiatCurrencies(rates);
  assert.ok(fiat.includes("USD") && fiat.includes("EUR"));
  assert.ok(!fiat.includes("BTC") && !fiat.includes("ETH"), "crypto quotes are not currencies to pick");
  assert.ok(!fiat.includes("XAG") && !fiat.includes("XAU"), "nor are commodities");
  assert.deepEqual(fiat, [...fiat].sort());
});

test("a fiat entry without a usable quote is neither offered nor priced, and keys match in any case", () => {
  const table = {
    rates: {
      usd: { type: "fiat", value: 80000 },
      eur: { type: "fiat", value: 0 },
      gbp: { type: "fiat", value: null },
      JPY: { type: "fiat", value: 12000000 },
      btc: { type: "crypto", value: 1 },
    },
  };
  assert.deepEqual(price.fiatCurrencies(table), ["JPY", "USD"]);
  assert.equal(price.getRate(table, "jpy"), 12000000, "the table's own case does not matter");
  assert.equal(price.getRate(table, "EUR"), null);
  assert.equal(price.getRate({ rates: "nonsense" }, "USD"), null);
  assert.equal(price.getRate(table, "constructor"), null);
  assert.equal(price.getRate(table, "__proto__"), null);
});

test("dollars are always offered, and first", () => {
  assert.deepEqual(price.withUsd([]), ["USD"]);
  assert.deepEqual(price.withUsd(["EUR", "USD", "GBP"]), ["USD", "EUR", "GBP"]);
  assert.deepEqual(price.fiatCurrencies(null), []);
});

test("a dollar price is restated by the ratio of two fiat quotes, so the BTC price cancels", () => {
  assert.equal(price.usdToCurrency(100, 50000, 45000), 90);
  assert.equal(price.usdToCurrency(100, 80000, 72000), 100 * (72000 / 80000));
  assert.equal(price.usdToCurrency(null, 50000, 45000), null);
  assert.equal(price.usdToCurrency(100, 0, 45000), null);
  assert.equal(price.usdToCurrency(100, 50000, null), null);
});

function fake({ nonkyc = market, coincodex = coin, coingecko = rates } = {}) {
  const calls = [];
  const fetchJson = async url => {
    calls.push(url);
    const body = url === price.NONKYC_MARKET_URL ? nonkyc : url === price.COINCODEX_URL ? coincodex : coingecko;
    if (body instanceof Error) {
      throw body;
    }
    return body;
  };
  let clock = 1_000_000;
  const logic = price.createPriceLogic({ fetchJson, now: () => clock, log: () => {} });
  return { logic, calls, tick: ms => { clock += ms; } };
}

test("with both services up every listed currency has a price", async () => {
  const { logic } = fake();
  const usd = await logic.getPrice("USD");
  assert.equal(usd, price.nonKYCPrice(market));
  const eur = await logic.getPrice("eur");
  assert.equal(eur, usd * (price.getRate(rates, "EUR") / price.getRate(rates, "USD")));
  const currencies = await logic.getSupportedCurrencies();
  assert.equal(currencies[0], "USD");
  assert.ok(currencies.includes("EUR"));
  assert.equal(await logic.getPrice("XXX"), null, "a code the table does not carry");
  assert.equal(await logic.getPrice("BTC"), null, "a crypto quote is not a fiat conversion");
});

test("with NonKYC down or paused CoinCodex's price stands in, asked only then", async () => {
  for (const nonkyc of [new Error("connect ECONNREFUSED"), { ...market, isPaused: true }]) {
    const { logic, calls } = fake({ nonkyc });
    assert.equal(await logic.getPrice("USD"), price.coinCodexPrice(coin));
    assert.ok((await logic.getPrice("EUR")) > 0);
    assert.ok(calls.includes(price.COINCODEX_URL));
  }
  const { logic, calls } = fake();
  await logic.getPrice("USD");
  assert.ok(!calls.includes(price.COINCODEX_URL), "CoinCodex is not asked while NonKYC answers");
});

test("with NonKYC and CoinCodex down there is no price in any currency", async () => {
  const { logic } = fake({ nonkyc: new Error("connect ECONNREFUSED"), coincodex: new Error("timeout") });
  assert.equal(await logic.getPrice("USD"), null);
  assert.equal(await logic.getPrice("EUR"), null);
  assert.ok((await logic.getSupportedCurrencies()).includes("EUR"), "the picker still lists what Coingecko can convert");
});

test("with Coingecko down dollars still work and only dollars are offered", async () => {
  const { logic } = fake({ coingecko: new Error("429 Too Many Requests") });
  assert.equal(await logic.getPrice("USD"), price.nonKYCPrice(market));
  assert.equal(await logic.getPrice("EUR"), null);
  assert.deepEqual(await logic.getSupportedCurrencies(), ["USD"]);
});

test("a feed that answers with something unusable counts as down", async () => {
  const { logic } = fake({ nonkyc: "<html>maintenance</html>", coincodex: { slug: "other" }, coingecko: { unexpected: true } });
  assert.equal(await logic.getPrice("USD"), null);
  assert.deepEqual(await logic.getSupportedCurrencies(), ["USD"]);
});

test("concurrent callers share one fetch", async () => {
  let inFlight = 0;
  let most = 0;
  const fetchJson = async url => {
    inFlight += 1;
    most = Math.max(most, inFlight);
    await new Promise(resolve => setTimeout(resolve, 20));
    inFlight -= 1;
    return url === price.NONKYC_MARKET_URL ? market : rates;
  };
  const logic = price.createPriceLogic({ fetchJson, log: () => {} });
  const answers = await Promise.all([
    logic.getPrice("EUR"),
    logic.getPrice("EUR"),
    logic.getPrice("USD"),
    logic.getSupportedCurrencies(),
  ]);
  assert.equal(most, 2, "at most one request per feed in flight, whatever the fan-in");
  assert.ok(answers[0] > 0 && answers[0] === answers[1]);
});

test("answers are cached, and a failure is retried after its own shorter interval", async () => {
  const { logic, calls, tick } = fake();
  await logic.getPrice("EUR");
  await logic.getPrice("EUR");
  await logic.getPrice("USD");
  assert.equal(calls.filter(u => u === price.NONKYC_MARKET_URL).length, 1, "one ticker fetch within the price TTL");
  assert.equal(calls.filter(u => u === price.COINGECKO_RATES_URL).length, 1, "one rate fetch within the rates TTL");
  tick(price.PRICE_TTL_MS + 1);
  await logic.getPrice("EUR");
  assert.equal(calls.filter(u => u === price.NONKYC_MARKET_URL).length, 2, "refetched once the price TTL passed");
  assert.equal(calls.filter(u => u === price.COINGECKO_RATES_URL).length, 1, "rates are still fresh");

  const down = fake({ nonkyc: new Error("timeout"), coincodex: new Error("timeout") });
  await down.logic.getPrice("USD");
  await down.logic.getPrice("USD");
  assert.equal(down.calls.length, 2, "an outage is not retried on every poll");
  down.tick(price.FAILURE_TTL_MS + 1);
  await down.logic.getPrice("USD");
  assert.equal(down.calls.length, 4, "but it is retried after the failure interval");
});
