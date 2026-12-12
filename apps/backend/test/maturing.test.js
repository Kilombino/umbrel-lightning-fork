// Mined coins still maturing: the summary the wallet card shows, and how the
// transaction list marks a block's reward, against a stub of the lnd service.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const Module = require("module");

process.env.NODE_PATH = path.join(__dirname, "..");
Module._initPaths();

const { blocksUntilSpendable, walletTipOf, maturingSummary } = require("utils/maturing.js");

const state = {};
const stub = {
  getWalletBalance: async () => state.balance,
  listUnspent: async (opts) => {
    state.listUnspentOpts = opts;
    if (state.unspentError) {
      throw state.unspentError;
    }
    return { utxos: state.utxos };
  },
  getInfo: async () => ({ blockHeight: state.tip, syncedToChain: state.synced !== false }),
  getOnChainTransactions: async () => state.txs,
  getOpenChannels: async () => [],
  getClosedChannels: async () => [],
  getPendingChannels: async () => ({
    pendingOpenChannels: [], pendingClosingChannels: [], pendingForceClosingChannels: [], waitingCloseChannels: [],
  }),
};
const lndPath = require.resolve("services/lnd.js");
require.cache[lndPath] = { id: lndPath, filename: lndPath, loaded: true, exports: stub };

const lightning = require("logic/lightning.js");

function reset(over = {}) {
  for (const key of Object.keys(state)) {
    delete state[key];
  }
  Object.assign(state, { tip: 1000, utxos: [], txs: [] }, over);
}

const coin = (amountSat, spendableHeight) => ({ amountSat: String(amountSat), immatureCoinbase: true, spendableHeight });

test("blocks until spendable: the next block can hold the spend at zero; unknown is null", () => {
  assert.equal(blocksUntilSpendable(1101, 1000), 100);
  assert.equal(blocksUntilSpendable(1001, 1000), 0);
  assert.equal(blocksUntilSpendable(900, 1000), 0);
  assert.equal(blocksUntilSpendable(0, 1000), null);
  assert.equal(blocksUntilSpendable(1101, 0), null);
  // The wallet's tip from a transaction: its block plus confirmations, less one.
  assert.equal(walletTipOf({ blockHeight: 1000, numConfirmations: 3 }), 1002);
  assert.equal(walletTipOf({ blockHeight: 0, numConfirmations: 0 }), 0);
});

test("the summary names the first and last coin to come free", () => {
  const summary = maturingSummary(
    [{ amountSat: "5", spendableHeight: 0 }, coin(300, 1500), coin(200, 1200)],
    1000
  );
  assert.deepEqual(summary, {
    coins: 2, amountSat: 500,
    firstSpendableHeight: 1200, blocksUntilFirst: 199,
    lastSpendableHeight: 1500, blocksUntilLast: 499,
  });
  assert.equal(maturingSummary([], 1000), null);
  // No tip: which blocks, but not how long.
  const blind = maturingSummary([coin(1, 1200)], 0);
  assert.equal(blind.firstSpendableHeight, 1200);
  assert.equal(blind.blocksUntilFirst, null);
});

test("the balance says when maturing coins come free, only for the wallet card", async () => {
  reset({ balance: { totalBalance: "100", immatureCoinbaseBalance: "500" }, utxos: [coin(500, 1300)] });
  const polled = await lightning.getWalletBalance();
  assert.equal(polled.maturing, undefined);
  assert.equal(state.listUnspentOpts, undefined, "widgets polling the balance cost no extra calls");

  reset({ balance: { totalBalance: "100", immatureCoinbaseBalance: "0" } });
  const plain = await lightning.getWalletBalance({ maturing: true });
  assert.equal(plain.maturing, undefined);
  assert.equal(state.listUnspentOpts, undefined, "no extra call without maturing coins");

  reset({ balance: { totalBalance: "100", immatureCoinbaseBalance: "500" }, utxos: [coin(500, 1300)] });
  const mining = await lightning.getWalletBalance({ maturing: true });
  assert.deepEqual(state.listUnspentOpts, { includeImmature: true });
  assert.equal(mining.maturing.blocksUntilFirst, 299);
  assert.equal(mining.maturing.coins, 1);

  // A wallet still catching up: which block, not how long.
  reset({ balance: { totalBalance: "100", immatureCoinbaseBalance: "500" }, utxos: [coin(500, 1300)], synced: false });
  const syncing = await lightning.getWalletBalance({ maturing: true });
  assert.equal(syncing.maturing.firstSpendableHeight, 1300);
  assert.equal(syncing.maturing.blocksUntilFirst, null);

  // An older node lists no maturing coins: the balance is still answered.
  reset({ balance: { totalBalance: "100", immatureCoinbaseBalance: "500" }, utxos: [] });
  assert.equal((await lightning.getWalletBalance({ maturing: true })).maturing, null);

  reset({ balance: { totalBalance: "100", immatureCoinbaseBalance: "500" }, unspentError: new Error("down") });
  const failed = await lightning.getWalletBalance({ maturing: true });
  assert.equal(failed.totalBalance, "100");
  assert.equal(failed.maturing, null);
});

test("a block's reward is listed as mined, with its wait", async () => {
  reset({
    tip: 1000,
    txs: [
      { txHash: "aa", amount: "625", coinbase: true, spendableHeight: 1100, blockHeight: 990, numConfirmations: 11, destAddresses: ["bcrt1q"], label: "" },
      { txHash: "bb", amount: "5000", coinbase: false, spendableHeight: 0, destAddresses: ["bcrt1q"], label: "" },
    ],
  });
  const txs = await lightning.getOnChainTransactions();
  const mined = txs.find((t) => t.txHash === "aa");
  const deposit = txs.find((t) => t.txHash === "bb");
  assert.equal(mined.type, "MINED");
  assert.equal(mined.blocksUntilSpendable, 99);
  assert.equal(deposit.type, "ON_CHAIN_TRANSACTION_RECEIVED");
  assert.equal(deposit.blocksUntilSpendable, undefined);
});

test("the coin listing behind the summary runs once per block, and a failure isn't kept", async () => {
  const { createMaturingCache } = require("utils/maturing.js");
  const cache = createMaturingCache();
  let calls = 0;
  let fail = false;
  const list = async () => {
    calls += 1;
    if (fail) {
      throw new Error("down");
    }
    return { utxos: [coin(500, 1300)] };
  };
  const at = (tip, immatureSat = 500) => cache({ tip, synced: true, immatureSat, list });
  assert.equal((await at(1000)).blocksUntilFirst, 299);
  await at(1000);
  await at(1000);
  assert.equal(calls, 1, "polls within a block share one listing");
  assert.equal((await at(1001)).blocksUntilFirst, 298);
  assert.equal(calls, 2);
  await at(1001, 900);
  assert.equal(calls, 3, "a new maturing total lists again");
  fail = true;
  await assert.rejects(at(1002));
  fail = false;
  assert.equal((await at(1002)).blocksUntilFirst, 297, "a failure is asked again");
  assert.equal(calls, 5);
});
