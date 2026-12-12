// Mined coins still maturing: a block's reward paid to the wallet can't be
// spent until a spend of it would relay, which on the BLAKE2b chain is months.
// The node marks them (Lightning Fork releases after 0.21.8-beta-blake2b.24.8);
// with an older node nothing here says when.

// Blocks still to be mined before a spend of a coin spendable from block
// `spendableHeight` can go in the next one, with the chain at `tip`.
function blocksUntilSpendable(spendableHeight, tip) {
  const height = Number(spendableHeight) || 0;
  const at = Number(tip) || 0;
  if (height <= 0 || at <= 0) {
    return 0;
  }
  return Math.max(0, height - at - 1);
}

// A summary of the maturing coins in a listUnspent answer made with
// includeImmature: how many, how much, and when the first can be spent. Null
// when there are none, or the node doesn't mark them.
function maturingSummary(utxos, tip) {
  const coins = (utxos || []).filter((u) => u && u.immatureCoinbase && Number(u.spendableHeight) > 0);
  if (!coins.length || !(Number(tip) > 0)) {
    return null;
  }
  const first = Math.min(...coins.map((u) => Number(u.spendableHeight)));
  const last = Math.max(...coins.map((u) => Number(u.spendableHeight)));
  return {
    coins: coins.length,
    amountSat: coins.reduce((sum, u) => sum + (Number(u.amountSat) || 0), 0),
    firstSpendableHeight: first,
    blocksUntilFirst: blocksUntilSpendable(first, tip),
    lastSpendableHeight: last,
    blocksUntilLast: blocksUntilSpendable(last, tip),
  };
}

module.exports = { blocksUntilSpendable, maturingSummary };
