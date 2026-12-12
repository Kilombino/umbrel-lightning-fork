// The frontend's helpers that hold wording and arithmetic, run under plain
// Node (node --test test/): the ones with no imports, loaded as modules from
// their source, so nothing of the Vue build is needed.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const load = (name) =>
  import(
    `data:text/javascript;base64,${fs
      .readFileSync(new URL(`../src/helpers/${name}.js`, import.meta.url))
      .toString("base64")}`
  );

const bridge = await load("bridge");
const invoices = await load("bitcoin-invoices");
const { default: getErrorMessage } = await load("error-message");

test("a channel's state reads as a phrase, with a forced close's wait", () => {
  assert.equal(bridge.channelState({ state: "active" }).text, "Open");
  assert.equal(bridge.channelState({ state: "inactive" }).variant, "warning");
  assert.equal(
    bridge.channelState({ state: "force-closing", blocksTilMaturity: 140 }).text,
    "Closing (forced): its coins are spendable in 140 blocks"
  );
  assert.equal(
    bridge.channelState({ state: "force-closing", blocksTilMaturity: 1 }).text,
    "Closing (forced): its coins are spendable in 1 block"
  );
  assert.equal(bridge.channelState({ state: "new-thing" }).text, "new-thing");
  assert.equal(bridge.channelState(null).text, "Unknown");
});

test("only an open channel can be closed, and only with a connected peer together", () => {
  assert.deepEqual(bridge.closeOptions({ state: "active" }), { closable: true, coop: true });
  assert.deepEqual(bridge.closeOptions({ state: "inactive" }), { closable: true, coop: false });
  for (const state of ["opening", "closing", "force-closing"]) {
    assert.equal(bridge.closeOptions({ state }).closable, false, state);
  }
});

test("a fee rate field is empty or a whole number of sat/vB", () => {
  assert.deepEqual(bridge.feeRateInput(""), { ok: true, value: undefined });
  assert.deepEqual(bridge.feeRateInput("  "), { ok: true, value: undefined });
  assert.deepEqual(bridge.feeRateInput("12"), { ok: true, value: 12 });
  assert.deepEqual(bridge.feeRateInput(5), { ok: true, value: 5 });
  for (const bad of ["0", "1.5", "-3", "abc", "10001"]) {
    assert.equal(bridge.feeRateInput(bad).ok, false, bad);
  }
});

test("directions are named from the payer's side", () => {
  assert.equal(bridge.directionName("toSHA256"), "Paying SHA256 invoices for BTCB2");
  assert.equal(bridge.directionName("toBLAKE2b"), "Paying BLAKE2b invoices for BTC (SHA256)");
  assert.equal(bridge.directionName("other"), "other");
});

test("durations and the rate's age read in words", () => {
  assert.equal(bridge.duration(1), "1 second");
  assert.equal(bridge.duration(120), "2 minutes");
  assert.equal(bridge.duration(3 * 3600), "3 hours");
  assert.equal(bridge.duration(3 * 86400), "3 days");
  assert.deepEqual(bridge.rateAge({ rateState: "unset" }), { text: "Not set yet", variant: "warning" });
  const expired = bridge.rateAge({ now: 10000, rateSetAt: 10000 - 7200, rateState: "expired" });
  assert.equal(expired.variant, "danger");
  assert.match(expired.text, /^Set 2 hours ago, expired/);
  const fresh = bridge.rateAge({ now: 10000, rateSetAt: 10000 - 60, rateExpiresAt: 10000 + 3600, rateState: "fresh" });
  assert.equal(fresh.text, "Set 60 seconds ago, expires in 60 minutes");
});

test("the rate against the market is said from the payer's side", () => {
  assert.equal(bridge.marketDifference(null), "");
  assert.equal(bridge.marketDifference(0.0001), "At the market rate");
  assert.match(bridge.marketDifference(0.02), /above the market: payers get more/);
  assert.match(bridge.marketDifference(-0.02), /below the market$/);
});

test("a price against the market says what the service's own widening adds", () => {
  assert.equal(invoices.marketComparison(null), "");
  assert.equal(
    invoices.marketComparison({ premium: 0.03, premiumAllowed: 0.06 }),
    "3% above the market rate (up to 6% is allowed)"
  );
  assert.equal(
    invoices.marketComparison({ premium: 0.056, premiumAllowed: 0.08, serviceWidening: 0.03 }),
    "5.6% above the market rate (up to 8% is allowed, including 3% the service added to its fee)"
  );
  assert.equal(invoices.marketComparison({ premium: -0.01, premiumAllowed: 0.08, serviceWidening: 0.03 }), "1% below the market rate");
});

test("node states have a phrase, and unknown ones say themselves", () => {
  assert.equal(bridge.nodeState("ready").variant, "success");
  assert.deepEqual(bridge.nodeState("odd"), { text: "odd", variant: "muted" });
  assert.equal(bridge.sha256NodeState("behind").text, "Still syncing");
});

test("amounts, percentages and keys are written the same everywhere", () => {
  assert.equal(invoices.sats(1), "1 sat");
  assert.equal(invoices.sats(0), "0 sats");
  assert.equal(invoices.percent(0.0525), "5.25%");
  assert.equal(invoices.percent("x"), "");
  assert.equal(invoices.shortKey("ab".repeat(33)), `${"ab".repeat(5)}…${"ab".repeat(5)}`);
  assert.equal(invoices.shortKey("short"), "short");
});

test("an error's message is the server's sentence, never an HTML page", () => {
  const fallback = "Fallback.";
  assert.equal(
    getErrorMessage({ response: { status: 409, data: "Two payments are not finished." } }, fallback),
    "Two payments are not finished."
  );
  assert.equal(
    getErrorMessage({ response: { status: 502, headers: { "Content-Type": "text/html" }, data: "<html><body>Bad gateway</body></html>" } }, fallback),
    fallback
  );
  assert.equal(getErrorMessage(null, fallback), fallback);
});

test("the bridge node's backup copy is said in a sentence", () => {
  assert.equal(bridge.sha256BackupText(null, 0), null);
  assert.equal(bridge.sha256BackupText({ state: "off" }, 0).variant, "warning");
  assert.match(bridge.sha256BackupText({ state: "failing", detail: "dropbox: upload (401)" }, 0).text, /failing: dropbox: upload \(401\)\.$/);
  assert.equal(bridge.sha256BackupText({ state: "copied", at: 1000 }, 1000 + 7200).text,
    "Copied off this server to your Channel backups targets 2 hours ago.");
  assert.equal(bridge.sha256BackupText({ state: "odd" }, 0), null);
});

test("the market rate's line says why nothing is quoted, or how it stands", () => {
  assert.equal(bridge.marketLine({ marketRefusal: "quoting nothing while the market settles: …" }).variant, "danger");
  assert.match(bridge.marketLine({ marketRefusal: "no rate yet: reading the market" }).text, /^No rate yet/);
  assert.equal(bridge.marketLine({ rate: 0 }).text, "Reading the market");
  const line = bridge.marketLine({ rate: 0.006, rateSetAt: 1000, now: 1012, rateCrossCheck: 0.00603, rateVolatility: 0.012 });
  assert.equal(line.variant, "muted");
  assert.match(line.text, /^Read 12 seconds ago; its dollar market agrees within 0\.5%; it moved 1\.2% in the last minutes/);
});

test("Advanced Settings refuses a fraction or a too-large number where lnd reads a whole one", async () => {
  const { wholeNumberErrors } = await load("lnd-settings");
  const good = {
    maxpendingchannels: 1, minchansize: 20000, maxchansize: 16777215,
    "coop-close-target-confs": 6, "max-cltv-expiry": 2016, "max-commit-fee-rate-anchors": 10,
    "bitcoin.defaultchanconfs": 2, "bitcoin.basefee": 1000, "bitcoin.feerate": 1,
    "bitcoin.timelockdelta": 80, "wtclient.sweep-fee-rate": 10, "routerrpc.attemptcost": 100,
    "routerrpc.attemptcostppm": 1000, "routerrpc.maxmchistory": 1000,
    "caches.channel-cache-size": 20000, "protocol.wumbo-channels": false,
    "routerrpc.minrtprob": 0.01,
  };
  assert.deepEqual(wholeNumberErrors(good), []);
  assert.deepEqual(wholeNumberErrors({ ...good, "max-commit-fee-rate-anchors": 10000 }), []);
  for (const value of [2.5, 1e20, 0, 10001, ""]) {
    assert.deepEqual(wholeNumberErrors({ ...good, "max-commit-fee-rate-anchors": value }), [
      "Maximum Anchor Channel Commit Fee Rate must be a whole number between 1 and 10000 sat/vB.",
    ]);
  }
  assert.deepEqual(wholeNumberErrors({ ...good, "bitcoin.basefee": 1.5 }), [
    "Base Forwarding Fee must be a whole number of at least 0 msats.",
  ]);
  assert.equal(wholeNumberErrors({ ...good, maxchansize: 20000000 }).length, 1);
  assert.deepEqual(wholeNumberErrors({ ...good, maxchansize: 20000000, "protocol.wumbo-channels": true }), []);
  assert.deepEqual(wholeNumberErrors({ ...good, "max-cltv-expiry": 40 }), [
    "Maximum Payment Lock-up Time must be at least the Timelock Delta.",
  ]);
});

test("a peer with no alias is named by its public key, not left loading", async () => {
  const { default: peerName, shortPubkey, hasAlias } = await load("peer-name");
  const key = "025996f9dd411c833a5ff4c434966b274662f1a454417888086e28fe798c15c928";
  assert.equal(peerName({ remoteAlias: "ACINQ", remotePubkey: key }), "ACINQ");
  assert.equal(peerName({ remoteAlias: "", remotePubkey: key }), "025996f9…15c928");
  assert.equal(peerName({ remoteAlias: "  ", remotePubkey: key }), "025996f9…15c928");
  assert.equal(peerName({ remotePubkey: "" }), "");

  // Controls, bidi overrides and separators are taken out of an alias.
  assert.equal(peerName({ remoteAlias: "AC\u202EQNI", remotePubkey: key }), "ACQNI");
  assert.equal(peerName({ remoteAlias: "a\u0007b\u2028c", remotePubkey: key }), "abc");
  assert.equal(peerName({ remoteAlias: "\u200B\u202E", remotePubkey: key }), "025996f9…15c928");
  assert.equal(hasAlias({ remoteAlias: "\u202E" }), false);
  assert.equal(hasAlias({ remoteAlias: "ACINQ" }), true);
  assert.equal(peerName(undefined), "");
  assert.equal(shortPubkey("02abcd"), "02abcd");
});

test("Tor unable to read the price: where to allow another way, on each platform", () => {
  const refusal = "quoting nothing without a current market rate: the market could not be read: NonKYC's XBT_BTC market: over Tor: HTTP 403; over Tor on a new circuit: HTTP 403 (if NonKYC is refusing Tor, bridgerpc.feedfallback can read it another way, which shows NonKYC this node's IP address or a proxy's)";
  const umbrel = bridge.marketLine({ marketRefusal: refusal, marketRoute: "tor_failed", platform: "umbrel" });
  assert.equal(umbrel.variant, "danger");
  assert.doesNotMatch(umbrel.text, /bridgerpc\.feedfallback/);
  assert.match(umbrel.text, /HTTP 403\. Tor could not reach NonKYC\. If NonKYC is refusing Tor, When Tor can't read the price, below,/);
  const startos = bridge.marketLine({ marketRefusal: refusal, marketRoute: "tor_failed", platform: "startos" });
  assert.match(startos.text, /When Tor Cannot Read the Price in StartOS's Bridge action/);
  // Any other refusal is shown as it is.
  const other = bridge.marketLine({ marketRefusal: "quoting nothing while the market settles: x", marketRoute: "tor", platform: "umbrel" });
  assert.equal(other.text, "Quoting nothing while the market settles: x");

  const around = bridge.marketLine({ rate: 0.003, rateSetAt: 100, now: 130, marketRoute: "fallback" });
  assert.match(around.text, /read around Tor, as you allowed/);
  assert.doesNotMatch(bridge.marketLine({ rate: 0.003, rateSetAt: 100, now: 130, marketRoute: "tor" }).text, /around Tor/);

  assert.match(bridge.feedFallbackSummary("off"), /Quote nothing/);
  assert.match(bridge.feedFallbackSummary(undefined), /Quote nothing/);
  assert.match(bridge.feedFallbackSummary("direct"), /your IP address/);
  assert.equal(bridge.feedFallbackSummary("socks5://10.0.0.2:1080"), "Read through the proxy at 10.0.0.2:1080");
});

const maturity = await load("maturity");

test("a mined coin's wait reads as a hedged, rounded duration", () => {
  const { maturityWait, maturityWhen, blockNumber } = maturity;
  assert.equal(maturityWait(0), "less than an hour");
  assert.equal(maturityWait(2), "less than an hour");
  assert.equal(maturityWait(3), "about an hour");
  assert.equal(maturityWait(6), "about an hour");
  assert.equal(maturityWait(12), "about 2 hours");
  // The unit comes from the rounded count: 431 and 432 blocks both read
  // as 3 days, not 72 hours and 3 days.
  assert.equal(maturityWait(431), "about 3 days");
  assert.equal(maturityWait(432), "about 3 days");
  assert.equal(maturityWait(13 * 144), "about 13 days");
  assert.equal(maturityWait(14 * 144), "about 2 weeks");
  assert.equal(maturityWait(6480), "about 6 weeks");
  assert.equal(maturityWait(25920), "about 6 months");
  assert.equal(maturityWhen(1), "within the hour");
  assert.equal(maturityWhen(6480), "in about 6 weeks");
  assert.equal(blockNumber(1005839), "1,005,839");
});

test("no wait reads as a count that belongs to the unit above", () => {
  const { maturityWait } = maturity;
  const limit = { hour: 72, day: 14, week: 10, month: Infinity };
  for (let blocks = 3; blocks <= 60000; blocks++) {
    const text = maturityWait(blocks);
    const m = /^about (\d+|an?) (hour|day|week|month)s?$/.exec(text);
    assert.ok(m, `${blocks}: ${text}`);
    const count = /^\d+$/.test(m[1]) ? Number(m[1]) : 1;
    assert.ok(count >= 1 && count < limit[m[2]], `${blocks}: ${text}`);
  }
});

test("a reward's row counts from the wallet's own tip", () => {
  const { minedRow, maturingRowLabel } = maturity;
  // Mined at 1000, 3 confirmations: the wallet is at 1002. Spendable from
  // 1100: 97 blocks still to be mined before a spend fits the next one.
  assert.deepEqual(minedRow({ type: "MINED", blockHeight: 1000, numConfirmations: 3, spendableHeight: 1100 }),
    { mined: true, maturing: true, maturingBlocks: 97, spendableHeight: 1100 });
  // At 1099 a spend fits block 1100: spendable now.
  const ready = minedRow({ coinbase: true, blockHeight: 1000, numConfirmations: 100, spendableHeight: 1100 });
  assert.equal(ready.maturing, false);
  assert.equal(ready.maturingBlocks, 0);
  assert.equal(minedRow({ coinbase: true, blockHeight: 1000, numConfirmations: 99, spendableHeight: 1100 }).maturingBlocks, 1);
  // Not a reward, or a node that doesn't say: nothing marked.
  assert.equal(minedRow({ type: "ON_CHAIN_TRANSACTION_RECEIVED", blockHeight: 1000, numConfirmations: 3 }).mined, false);
  assert.equal(minedRow({ type: "MINED", blockHeight: 1000, numConfirmations: 3, spendableHeight: 0 }).maturing, false);
  assert.equal(maturingRowLabel(97), "Maturing · about 16 hours left");
  assert.equal(maturingRowLabel(1), "Maturing · less than an hour left");
  assert.equal(maturingRowLabel(null), "Maturing");
});

test("the maturing sentences, for one reward, several, and none known", () => {
  const { maturingNote, stillMaturing, unitWord, isFundsShortfall } = maturity;
  const one = { coins: 1, firstSpendableHeight: 3874, lastSpendableHeight: 3874, blocksUntilFirst: 66, blocksUntilLast: 66 };
  const two = { coins: 2, firstSpendableHeight: 3874, lastSpendableHeight: 3905, blocksUntilFirst: 66, blocksUntilLast: 97 };
  // Two outputs, or two rewards, that come free at the same block: one time.
  const together = { coins: 2, firstSpendableHeight: 3874, lastSpendableHeight: 3874, blocksUntilFirst: 66, blocksUntilLast: 66 };
  const unknown = { coins: 2, blocksUntilFirst: null, blocksUntilLast: null };
  assert.equal(maturingNote("149 sats", one), "Not in your balance yet: 149 sats from mining, spendable in about 11 hours.");
  assert.equal(maturingNote("298 sats", two),
    "Not in your balance yet: 298 sats from mining. The first can be spent in about 11 hours, the last in about 16 hours.");
  assert.equal(maturingNote("298 sats", together), "Not in your balance yet: 298 sats from mining, spendable in about 11 hours.");
  assert.equal(stillMaturing("298 sats", together), "Still maturing: 298 sats from mining (spendable in about 11 hours).");
  assert.equal(maturingNote("298 sats", unknown), "Not in your balance yet: 298 sats from mining, still maturing.");
  assert.equal(maturingNote("298 sats", null), "Not in your balance yet: 298 sats from mining, still maturing.");
  assert.equal(stillMaturing("149 sats", one), "Still maturing: 149 sats from mining (spendable in about 11 hours).");
  assert.equal(stillMaturing("298 sats", two), "Still maturing: 298 sats from mining (the first can be spent in about 11 hours).");
  assert.equal(stillMaturing("298 sats", null), "Still maturing: 298 sats from mining.");
  assert.equal(unitWord("sats", 1), "sat");
  assert.equal(unitWord("sats", 298), "sats");
  assert.equal(unitWord("btc", 298), "BTC");
  assert.ok(isFundsShortfall("insufficient funds available to construct transaction"));
  assert.ok(isFundsShortfall("Not enough confirmed funds for this amount and its fee."));
  // lnd's refusal when a channel's funding can't be covered.
  assert.ok(isFundsShortfall("not enough witness outputs to create funding transaction, need 0.01 BTC only have 0.005 BTC available"));
  assert.ok(!isFundsShortfall("insufficient fee"));
  assert.ok(!isFundsShortfall("min relay fee not met"));
});
