// Mined coins still maturing: a block's reward paid to the wallet can't be
// spent until a spend of it would relay, which on the BLAKE2b chain is months.
// The node marks them (Lightning Fork releases after 0.21.8-beta-blake2b.24.8);
// with an older node nothing here says when.

// Blocks still to be mined before a spend of a coin spendable from block
// `spendableHeight` can go in the next one, with the wallet's chain at `tip`:
// 0 when it can be spent now, null when that can't be told (no height, or no
// tip). Never 0 for "don't know", which would read as spendable.
function blocksUntilSpendable(spendableHeight, tip) {
  const height = Number(spendableHeight) || 0;
  const at = Number(tip) || 0;
  if (height <= 0 || at <= 0) {
    return null;
  }
  return Math.max(0, height - at - 1);
}

// The wallet's tip as a transaction shows it: its block plus its
// confirmations, less one. The node counts confirmations from the wallet's
// own synced height, which is what it decides spendability by; the chain
// backend's tip can be ahead of it while the wallet catches up.
function walletTipOf(tx) {
  const height = Number(tx && tx.blockHeight) || 0;
  const confirmations = Number(tx && tx.numConfirmations) || 0;
  return height > 0 && confirmations > 0 ? height + confirmations - 1 : 0;
}

// A summary of the maturing coins in a listUnspent answer made with
// includeImmature: how many, how much, and when the first and last can be
// spent, counted from `tip` (null counts when the tip isn't known). Null
// when there are none, or the node doesn't mark them.
function maturingSummary(utxos, tip) {
  const coins = (utxos || []).filter((u) => u && u.immatureCoinbase && Number(u.spendableHeight) > 0);
  if (!coins.length) {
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

// A summary can only change when a block arrives or the maturing total moves,
// so it is kept per (tip, total) and the coin listing behind it runs once for
// each. That also asks an older node, which marks no coins, once a block
// rather than on every poll. `list` lists the coins; `tip` and `immatureSat`
// are the node's current figures.
function createMaturingCache() {
  let key = null;
  let pending = null;
  return function summary({ tip, synced, immatureSat, list }) {
    const k = `${Number(tip) || 0}:${synced ? 1 : 0}:${Number(immatureSat) || 0}`;
    if (k !== key || !pending) {
      key = k;
      pending = Promise.resolve()
        .then(list)
        .then((coins) => maturingSummary(coins && coins.utxos, synced ? tip : 0))
        .catch((error) => {
          // Not kept: the next poll asks again.
          key = null;
          throw error;
        });
    }
    return pending;
  };
}

module.exports = { blocksUntilSpendable, walletTipOf, maturingSummary, createMaturingCache };
