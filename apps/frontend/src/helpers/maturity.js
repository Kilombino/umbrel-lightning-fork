// Mined coins still maturing: how long until they can be spent, and the
// sentences the wallet card says it in. Pure functions, tested under plain
// Node (test/helpers.test.mjs).
//
// The block count is exact; turning it into a duration needs an assumed block
// interval. This uses the ten-minute target rather than a measured rate: it is
// stable and documented, and since this chain has run faster than that, the
// estimate reads long, which is the safe direction for a wait. Always "about",
// never a date or a decimal. Sparrow BLAKE2b words the same wait the same way.

const BLOCKS_PER_HOUR = 6;
const BLOCKS_PER_DAY = BLOCKS_PER_HOUR * 24;
const BLOCKS_PER_WEEK = BLOCKS_PER_DAY * 7;
const BLOCKS_PER_MONTH = BLOCKS_PER_DAY * 30;

function unit(count, name) {
  const n = Math.max(1, count);
  if (n === 1) {
    return name === "hour" ? "about an hour" : `about a ${name}`;
  }
  return `about ${n} ${name}s`;
}

// A wait of `blocks` blocks: the blocks still to be mined before a spend can
// go in the next one. The unit is chosen from the rounded count, so the same
// wait never reads two ways a block apart ("72 hours" and "3 days").
export function maturityWait(blocks) {
  const n = Math.max(0, Number(blocks) || 0);
  const hours = Math.round(n / BLOCKS_PER_HOUR);
  if (hours < 1) {
    return "less than an hour";
  }
  if (hours < 72) {
    return unit(hours, "hour");
  }
  const days = Math.round(n / BLOCKS_PER_DAY);
  if (days < 14) {
    return unit(days, "day");
  }
  const weeks = Math.round(n / BLOCKS_PER_WEEK);
  if (weeks < 10) {
    return unit(weeks, "week");
  }
  return unit(Math.round(n / BLOCKS_PER_MONTH), "month");
}

// "in about 3 weeks", or "within the hour" for the last few blocks, for use
// after "can be spent".
export function maturityWhen(blocks) {
  const wait = maturityWait(blocks);
  return wait === "less than an hour" ? "within the hour" : `in ${wait}`;
}

// A block height as people read it: 1,005,839.
export function blockNumber(height) {
  return Number(height || 0).toLocaleString("en-US");
}

// Whether a wait is known: a count of blocks, not null or undefined.
const known = (blocks) => blocks !== null && blocks !== undefined && Number.isFinite(Number(blocks));

// A transaction list row for a block's reward, from the node's fields: the
// wallet's tip is the transaction's block plus its confirmations, less one,
// so the wait is counted from the chain the wallet decides by.
// Returns { mined, maturing, maturingBlocks, spendableHeight }.
export function minedRow(tx) {
  const spendableHeight = Number(tx && tx.spendableHeight) || 0;
  const height = Number(tx && tx.blockHeight) || 0;
  const confirmations = Number(tx && tx.numConfirmations) || 0;
  const mined = Boolean(tx && (tx.coinbase || tx.type === "MINED"));
  if (!mined || spendableHeight <= 0 || height <= 0 || confirmations <= 0) {
    return { mined, maturing: false, maturingBlocks: null, spendableHeight };
  }
  const walletTip = height + confirmations - 1;
  const blocks = spendableHeight - walletTip - 1;
  return { mined, maturing: blocks > 0, maturingBlocks: Math.max(0, blocks), spendableHeight };
}

// The second line of a maturing reward's row.
export function maturingRowLabel(blocks) {
  return known(blocks) ? `Maturing · ${maturityWait(blocks)} left` : "Maturing";
}

// Whether the maturing coins come free at different blocks: several rewards,
// not one reward paying several outputs or rewards from the same block.
export function unlocksApart(maturing) {
  return Boolean(
    maturing && Number(maturing.lastSpendableHeight) > Number(maturing.firstSpendableHeight)
  );
}

// When the maturing coins can be spent, as a clause: "the first can be spent
// in about 3 weeks", "spendable in about 3 weeks", or "" when the node
// doesn't say. `maturing` is the backend's summary ({ coins, blocksUntilFirst,
// blocksUntilLast }) or null.
function whenClause(maturing) {
  if (!maturing || !known(maturing.blocksUntilFirst)) {
    return "";
  }
  return unlocksApart(maturing)
    ? `the first can be spent ${maturityWhen(maturing.blocksUntilFirst)}`
    : `spendable ${maturityWhen(maturing.blocksUntilFirst)}`;
}

// The note above the transaction list. `amount` is the formatted amount with
// its unit ("298 sats").
export function maturingNote(amount, maturing) {
  const base = `Not in your balance yet: ${amount} from mining`;
  if (!maturing || !known(maturing.blocksUntilFirst)) {
    return `${base}, still maturing.`;
  }
  if (unlocksApart(maturing)) {
    const last = known(maturing.blocksUntilLast)
      ? `, the last ${maturityWhen(maturing.blocksUntilLast)}`
      : "";
    return `${base}. The first can be spent ${maturityWhen(maturing.blocksUntilFirst)}${last}.`;
  }
  return `${base}, spendable ${maturityWhen(maturing.blocksUntilFirst)}.`;
}

// One sentence for wherever a send or Max leaves the maturing coins out:
// "Still maturing: 298 sats from mining (the first can be spent in about 3
// weeks)."
export function stillMaturing(amount, maturing) {
  const when = whenClause(maturing);
  return `Still maturing: ${amount} from mining${when ? ` (${when})` : ""}.`;
}

// The unit word after a number, in a sentence: "sats" or "BTC".
export function unitWord(unitName, sats) {
  if (unitName === "btc") {
    return "BTC";
  }
  return Number(sats) === 1 ? "sat" : "sats";
}

// Whether a node's or the dashboard's refusal is about funds, not a fee or
// anything else that says "insufficient".
export function isFundsShortfall(text) {
  return /insufficient funds|not enough (confirmed |spendable )?(on-chain )?funds|not enough witness outputs/i.test(
    String(text || "")
  );
}
