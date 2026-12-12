// How long until a mined coin can be spent, said coarsely enough that nobody
// mistakes it for a promise.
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
  return `about ${n} ${name}${n === 1 ? "" : "s"}`;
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
// after "spendable".
export function maturityWhen(blocks) {
  const wait = maturityWait(blocks);
  return wait === "less than an hour" ? "within the hour" : `in ${wait}`;
}

// A block height as people read it: 1,005,839.
export function blockNumber(height) {
  return Number(height || 0).toLocaleString("en-US");
}
