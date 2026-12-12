// Mined coins still maturing: the summary the wallet card shows, and how the
// transaction list marks a block's reward, against a stub of the lnd service.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const Module = require("module");

process.env.NODE_PATH = path.join(__dirname, "..");
Module._initPaths();

const { blocksUntilSpendable, maturingSummary } = require("utils/maturing.js");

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
  getInfo: async () => ({ blockHeight: state.tip }),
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

test("blocks until spendable: the next block can hold the spend at zero", () => {
  assert.equal(blocksUntilSpendable(1101, 1000), 100);
  assert.equal(blocksUntilSpendable(1001, 1000), 0);
  assert.equal(blocksUntilSpendable(900, 1000), 0);
  assert.equal(blocksUntilSpendable(0, 1000), 0);
  assert.equal(blocksUntilSpendable(1101, 0), 0);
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
  assert.equal(maturingSummary([coin(1, 1200)], 0), null);
});

test("the balance says when maturing coins come free, asking only while there are some", async () => {
  reset({ balance: { totalBalance: "100", immatureCoinbaseBalance: "0" } });
  const plain = await lightning.getWalletBalance();
  assert.equal(plain.maturing, undefined);
  assert.equal(state.listUnspentOpts, undefined, "no extra call without maturing coins");

  reset({ balance: { totalBalance: "100", immatureCoinbaseBalance: "500" }, utxos: [coin(500, 1300)] });
  const mining = await lightning.getWalletBalance();
  assert.deepEqual(state.listUnspentOpts, { includeImmature: true });
  assert.equal(mining.maturing.blocksUntilFirst, 299);
  assert.equal(mining.maturing.coins, 1);

  // An older node lists no maturing coins: the balance is still answered.
  reset({ balance: { totalBalance: "100", immatureCoinbaseBalance: "500" }, utxos: [] });
  assert.equal((await lightning.getWalletBalance()).maturing, null);

  reset({ balance: { totalBalance: "100", immatureCoinbaseBalance: "500" }, unspentError: new Error("down") });
  const failed = await lightning.getWalletBalance();
  assert.equal(failed.totalBalance, "100");
  assert.equal(failed.maturing, null);
});

test("a block's reward is listed as mined, with its wait", async () => {
  reset({
    tip: 1000,
    txs: [
      { txHash: "aa", amount: "625", coinbase: true, spendableHeight: 1100, destAddresses: ["bcrt1q"], label: "" },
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
