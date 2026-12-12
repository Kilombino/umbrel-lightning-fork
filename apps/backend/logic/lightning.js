/**
 * All Lightning business logic.
 */

/* eslint-disable id-length, max-lines, max-statements */

const LndError = require("models/errors.js").LndError;
const NodeError = require("models/errors.js").NodeError;

const lndService = require("services/lnd.js");
const bitcoindLogic = require("logic/bitcoind.js");
const spliceLogic = require("logic/splice.js");

const constants = require("utils/const.js");
const convert = require("utils/convert.js");
const nodeHelpers = require("utils/nodeInfo.js");
const { towerSessions } = require("utils/watchtower.js");
const { blocksUntilSpendable, walletTipOf, createMaturingCache } = require("utils/maturing.js");

// When the wallet card's maturing coins can be spent, kept per block.
const maturingCache = createMaturingCache();

const UNIMPLEMENTED_CODE = 12;

const PENDING_OPEN_CHANNELS = "pendingOpenChannels";
const PENDING_CLOSING_CHANNELS = "pendingClosingChannels";
const PENDING_FORCE_CLOSING_CHANNELS = "pendingForceClosingChannels";
const WAITING_CLOSE_CHANNELS = "waitingCloseChannels";
const PENDING_CHANNEL_TYPES = [
  PENDING_OPEN_CHANNELS,
  PENDING_CLOSING_CHANNELS,
  PENDING_FORCE_CLOSING_CHANNELS,
  WAITING_CLOSE_CHANNELS
];

const MAINNET_GENESIS_BLOCK_TIMESTAMP = 1231035305;
const TESTNET_GENESIS_BLOCK_TIMESTAMP = 1296717402;

const FAST_BLOCK_CONF_TARGET = 1;
const NORMAL_BLOCK_CONF_TARGET = 6;
const SLOW_BLOCK_CONF_TARGET = 24;
const CHEAPEST_BLOCK_CONF_TARGET = 144;

const OPEN_CHANNEL_EXTRA_WEIGHT = 10;

const FEE_RATE_TOO_LOW_ERROR = {
  code: "FEE_RATE_TOO_LOW",
  text: "Mempool reject low fee transaction. Increase fee rate."
};

const INSUFFICIENT_FUNDS_ERROR = {
  code: "INSUFFICIENT_FUNDS",
  text: "Not enough confirmed funds for this amount and its fee. Lower the amount, or wait for incoming funds to confirm."
};

const INVALID_ADDRESS = {
  code: "INVALID_ADDRESS",
  text: "Please validate the Bitcoin address is correct."
};

const OUTPUT_IS_DUST_ERROR = {
  code: "OUTPUT_IS_DUST",
  text: "Transaction output is dust."
};

// Converts a byte object into a hex string.
function toHexString(byteObject) {
  const bytes = Object.values(byteObject);

  return bytes
    .map(function(byte) {
      return ("00" + (byte & 0xff).toString(16)).slice(-2); // eslint-disable-line no-magic-numbers
    })
    .join("");
}

// Creates a new invoice; more commonly known as a payment request.
async function addInvoice(amt, memo) {
  const invoice = await lndService.addInvoice(amt, memo);
  invoice.rHashStr = toHexString(invoice.rHash);

  return invoice;
}

// Creates a new managed channel.
// async function addManagedChannel(channelPoint, name, purpose) {
//   const managedChannels = await getManagedChannels();

//   // Create a new managed channel. If one exists, it will be rewritten.
//   // However, Lnd should guarantee chanId is always unique.
//   managedChannels[channelPoint] = {
//     name: name, // eslint-disable-line object-shorthand
//     purpose: purpose, // eslint-disable-line object-shorthand
//   };

//   await setManagedChannels(managedChannels);
// }

// Change your lnd password. Wallet must exist and be unlocked.
async function changePassword(currentPassword, newPassword) {
  return await lndService.changePassword(currentPassword, newPassword);
}

// Closes the channel that corresponds to the given channelPoint. Force close is optional.
async function closeChannel(txHash, index, force) {
  return await lndService.closeChannel(txHash, index, force);
}

// Decode the payment request into useful information.
function decodePaymentRequest(paymentRequest) {
  return lndService.decodePaymentRequest(paymentRequest);
}

// Estimate the cost of opening a channel. We do this by repurposing the existing estimateFee grpc route from lnd. We
// generate our own unused address and then feed that into the existing call. Then we add an extra 10 sats per
// feerateSatPerByte. This is because the actual cost is slightly more than the default one output estimate.
//
// One address serves every estimate this process makes: the fee does not
// depend on which of the wallet's addresses it is, and a new one for each
// keystroke in the amount field would only fill the wallet with unused ones.
let channelEstimateAddress = null;
async function estimateChannelOpenFee(amt, confTarget, sweep) {
  if (!channelEstimateAddress) {
    channelEstimateAddress = (await generateAddress()).address;
  }
  const address = channelEstimateAddress;
  const baseFeeEstimate = await estimateFee(address, amt, confTarget, sweep);

  if (confTarget === 0) {
    const keys = Object.keys(baseFeeEstimate);

    for (const key of keys) {
      if (baseFeeEstimate[key].feeSat) {
        baseFeeEstimate[key].feeSat = String(
          parseInt(baseFeeEstimate[key].feeSat, 10) +
            OPEN_CHANNEL_EXTRA_WEIGHT * baseFeeEstimate[key].feerateSatPerByte
        );
      }
    }
  } else if (baseFeeEstimate.feeSat) {
    baseFeeEstimate.feeSat = String(
      parseInt(baseFeeEstimate.feeSat, 10) +
        OPEN_CHANNEL_EXTRA_WEIGHT * baseFeeEstimate.feerateSatPerByte
    );
  }

  return baseFeeEstimate;
}

// The node's floor (mempoolminfee, BTC/kvB), or null when the node cannot be
// asked right now. A floor that cannot be read is no reason to have no
// estimate at all: lnd's own estimate is still good, and lnd refuses a rate
// under its own floor when the transaction is made.
const MEMPOOL_INFO_TIMEOUT_MS = 5000;
async function mempoolMinFeeOrNull() {
  let timer;
  try {
    const info = await Promise.race([
      bitcoindLogic.getMempoolInfo(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), MEMPOOL_INFO_TIMEOUT_MS);
      }),
    ]);
    const fee = Number(info && info.result && info.result.mempoolminfee);
    return Number.isFinite(fee) && fee > 0 ? fee : null;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Estimate an on chain transaction fee.
async function estimateFee(address, amt, confTarget, sweep) {
  const mempoolInfo = { mempoolminfee: await mempoolMinFeeOrNull() };

  if (sweep) {
    const balance = parseInt(
      (await lndService.getWalletBalance()).confirmedBalance,
      10
    );
    const amtToEstimate = balance;

    if (confTarget === 0) {
      return await estimateFeeGroupSweep(
        address,
        amtToEstimate,
        mempoolInfo.mempoolminfee
      );
    }

    return await estimateFeeSweep(
      address,
      amtToEstimate,
      mempoolInfo.mempoolminfee,
      confTarget,
      0,
      amtToEstimate
    );
  } else {
    try {
      if (confTarget === 0) {
        return await estimateFeeGroup(address, amt, mempoolInfo.mempoolminfee);
      }

      return await estimateFeeWrapper(
        address,
        amt,
        mempoolInfo.mempoolminfee,
        confTarget
      );
    } catch (error) {
      return handleEstimateFeeError(error);
    }
  }
}

// Use binary search strategy to determine the largest amount that can be sent.
async function estimateFeeSweep(
  address,
  fullAmtToEstimate,
  mempoolMinFee,
  confTarget,
  l,
  r
) {
  const amtToEstimate = l + Math.floor((r - l) / 2); // eslint-disable-line no-magic-numbers

  try {
    const successfulEstimate = await lndService.estimateFee(
      address,
      amtToEstimate,
      confTarget
    );

    // Return after we have completed our search.
    if (l === amtToEstimate) {
      // Under the node's floor the rate is raised to it, as for any
      // other send; sending everything, the extra fee comes out of the
      // amount.
      const raised = raiseToFloor(successfulEstimate, mempoolMinFee);
      const extra = Number(raised.feeSat) - Number(successfulEstimate.feeSat);
      raised.sweepAmount = amtToEstimate - (extra > 0 ? extra : 0);
      if (raised.sweepAmount <= 0) {
        throw new NodeError("FEE_RATE_TOO_LOW");
      }

      return raised;
    }

    return await estimateFeeSweep(
      address,
      fullAmtToEstimate,
      mempoolMinFee,
      confTarget,
      amtToEstimate,
      r
    );
  } catch (error) {
    // Return after we have completed our search.
    if (l === amtToEstimate) {
      return handleEstimateFeeError(error);
    }

    return await estimateFeeSweep(
      address,
      fullAmtToEstimate,
      mempoolMinFee,
      confTarget,
      l,
      amtToEstimate
    );
  }
}

async function estimateFeeGroupSweep(address, amt, mempoolMinFee) {
  const calls = [
    estimateFeeSweep(
      address,
      amt,
      mempoolMinFee,
      FAST_BLOCK_CONF_TARGET,
      0,
      amt
    ),
    estimateFeeSweep(
      address,
      amt,
      mempoolMinFee,
      NORMAL_BLOCK_CONF_TARGET,
      0,
      amt
    ),
    estimateFeeSweep(
      address,
      amt,
      mempoolMinFee,
      SLOW_BLOCK_CONF_TARGET,
      0,
      amt
    ),
    estimateFeeSweep(
      address,
      amt,
      mempoolMinFee,
      CHEAPEST_BLOCK_CONF_TARGET,
      0,
      amt
    )
  ];

  const [fast, normal, slow, cheapest] = await Promise.all(
    calls.map(p => p.catch(error => handleEstimateFeeError(error)))
  );

  return {
    fast: fast, // eslint-disable-line object-shorthand
    normal: normal, // eslint-disable-line object-shorthand
    slow: slow, // eslint-disable-line object-shorthand
    cheapest: cheapest // eslint-disable-line object-shorthand
  };
}

async function estimateFeeWrapper(address, amt, mempoolMinFee, confTarget) {
  const estimate = await lndService.estimateFee(address, amt, confTarget);
  return raiseToFloor(estimate, mempoolMinFee);
}

// An estimate under the node's floor, raised to it. lnd reports its rate in
// whole sat/vB, rounded down, so on a quiet chain every target can read 1
// while the floor is a hair above it; refusing them all left nothing to
// choose. The floor, rounded up, is the cheapest rate the node relays, and
// the total grows with it.
function raiseToFloor(estimate, mempoolMinFee) {
  if (mempoolMinFee === null || mempoolMinFee === undefined) {
    return estimate;
  }
  const floor = Math.ceil(convert(mempoolMinFee, "btc", "sat", "Number") / 1000);
  const rate = Number(estimate.feerateSatPerByte);
  if (!(floor > 0) || rate >= floor) {
    return estimate;
  }
  const fee = Number(estimate.feeSat);
  return {
    ...estimate,
    feeSat: String(rate > 0 ? Math.ceil((fee * floor) / rate) : fee),
    feerateSatPerByte: String(floor),
    satPerVbyte: String(floor),
  };
}

async function estimateFeeGroup(address, amt, mempoolMinFee) {
  const calls = [
    estimateFeeWrapper(address, amt, mempoolMinFee, FAST_BLOCK_CONF_TARGET),
    estimateFeeWrapper(address, amt, mempoolMinFee, NORMAL_BLOCK_CONF_TARGET),
    estimateFeeWrapper(address, amt, mempoolMinFee, SLOW_BLOCK_CONF_TARGET),
    estimateFeeWrapper(address, amt, mempoolMinFee, CHEAPEST_BLOCK_CONF_TARGET)
  ];

  const [fast, normal, slow, cheapest] = await Promise.all(
    calls.map(p => p.catch(error => handleEstimateFeeError(error)))
  );

  return {
    fast: fast, // eslint-disable-line object-shorthand
    normal: normal, // eslint-disable-line object-shorthand
    slow: slow, // eslint-disable-line object-shorthand
    cheapest: cheapest // eslint-disable-line object-shorthand
  };
}

// What an estimate's failure means, for the page. lnd's own reason is kept
// when it is none of the known ones: calling every other failure a bad
// address sent people looking for a problem they did not have.
function handleEstimateFeeError(error) {
  const details = String(
    (error && error.error && error.error.details) || (error && error.message) || ""
  );
  if (details === "FEE_RATE_TOO_LOW") {
    return FEE_RATE_TOO_LOW_ERROR;
  } else if (details === "transaction output is dust") {
    return OUTPUT_IS_DUST_ERROR;
  } else if (details === "insufficient funds available to construct transaction") {
    return INSUFFICIENT_FUNDS_ERROR;
  } else if (/address/i.test(details)) {
    return INVALID_ADDRESS;
  }

  return {
    code: "ESTIMATE_FAILED",
    text: details
      ? `The node could not estimate this fee: ${details}`
      : "The node could not estimate this fee right now.",
  };
}

// Generates a new on chain segwit bitcoin address.
async function generateAddress() {
  return await lndService.generateAddress();
}

// Generates a new 24 word seed phrase.
async function generateSeed() {
  const lndStatus = await getStatus();

  if (lndStatus.operational) {
    const response = await lndService.generateSeed();

    return { seed: response.cipherSeedMnemonic };
  }

  throw new LndError(
    "Lnd is not operational, therefore a seed cannot be created."
  );
}

// Returns the total funds in channels and the total pending funds in channels.
function getChannelBalance() {
  return lndService.getChannelBalance();
}

// Returns a count of all open channels.
function getChannelCount() {
  return lndService
    .getOpenChannels()
    .then(response => ({ count: response.length }));
}

function getChannelPolicy() {
  return lndService.getFeeReport().then(feeReport => feeReport.channelFees);
}

function getForwardingEvents(startTime, endTime, indexOffset) {
  return lndService.getForwardingEvents(startTime, endTime, indexOffset);
}

// Returns a list of all invoices.
async function getInvoices() {
  const invoices = await lndService.getInvoices();

  const reversedInvoices = [];
  for (const invoice of invoices.invoices) {
    reversedInvoices.unshift(invoice);
  }

  return reversedInvoices;
}

// Return all managed channels. Managed channels are channels the user has manually created.
// TODO: how to handle if file becomes corrupt? Suggest simply wiping the file. The channel will still exist.
// function getManagedChannels() {
//   return diskLogic.readManagedChannelsFile();
// }

// Returns a list of all on chain transactions.
async function getOnChainTransactions() {
  try {
    const transactions = await lndService.getOnChainTransactions();
    const openChannels = await lndService.getOpenChannels();
    const closedChannels = await lndService.getClosedChannels();
    const pendingChannelRPC = await lndService.getPendingChannels();
  
    const pendingOpeningChannelTransactions = [];
    for (const pendingChannel of pendingChannelRPC.pendingOpenChannels) {
      const pendingTransaction = pendingChannel.channel.channelPoint
        .split(":")
        .shift();
      pendingOpeningChannelTransactions.push(pendingTransaction);
    }
  
    const pendingClosingChannelTransactions = [];
    for (const pendingGroup of [
      pendingChannelRPC.pendingClosingChannels,
      pendingChannelRPC.pendingForceClosingChannels,
      pendingChannelRPC.waitingCloseChannels
    ]) {
      if (pendingGroup.length === 0) {
        continue;
      }
      for (const pendingChannel of pendingGroup) {
        pendingClosingChannelTransactions.push(pendingChannel.closingTxid);
      }
    }
  
    // A splice moves a channel's funding output: the transaction that
    // opened it is named by its original channel point, open or closed.
    const openChannelTransactions = [];
    for (const channel of openChannels) {
      const openTransaction = (channel.originalChannelPoint || channel.channelPoint).split(":").shift();
      openChannelTransactions.push(openTransaction);
    }
  
    const closedChannelTransactions = [];
    for (const channel of closedChannels) {
      const closedTransaction = channel.closingTxHash.split(":").shift();
      closedChannelTransactions.push(closedTransaction);
  
      const openTransaction = (channel.originalChannelPoint || channel.channelPoint).split(":").shift();
      openChannelTransactions.push(openTransaction);
    }
  
    const reversedTransactions = [];
    for (const transaction of transactions) {
      const txHash = transaction.txHash;
  
      // A block's reward, paid to this wallet, first: it has no inputs,
      // so it is never a channel's transaction. Spendable only once a
      // spend of it would relay, which the node says from which block.
      if (transaction.coinbase) {
        transaction.type = "MINED";
        transaction.blocksUntilSpendable = blocksUntilSpendable(
          transaction.spendableHeight, walletTipOf(transaction)
        );
      } else if (isSpliceLabel(transaction.label)) {
        // A channel resize next: its transaction spends a channel's
        // funding output like a close and creates one like an open.
        transaction.type = "CHANNEL_RESIZE";
      } else if (openChannelTransactions.includes(txHash)) {
        transaction.type = "CHANNEL_OPEN";
      } else if (closedChannelTransactions.includes(txHash)) {
        transaction.type = "CHANNEL_CLOSE";
      } else if (pendingOpeningChannelTransactions.includes(txHash)) {
        transaction.type = "PENDING_OPEN";
      } else if (pendingClosingChannelTransactions.includes(txHash)) {
        transaction.type = "PENDING_CLOSE";
      } else if (transaction.amount < 0) {
        transaction.type = "ON_CHAIN_TRANSACTION_SENT";
      } else if (transaction.amount > 0 && transaction.destAddresses.length > 0) {
        transaction.type = "ON_CHAIN_TRANSACTION_RECEIVED";
  
        // Positive amounts are either incoming transactions or a WaitingCloseChannel. There is no way to determine which
        // until the transaction has at least one confirmation. Then a WaitingCloseChannel will become a pending Closing
        // channel and will have an associated tx id.
      } else if (
        transaction.amount > 0 &&
        transaction.destAddresses.length === 0
      ) {
        transaction.type = "PENDING_CLOSE";
      } else {
        transaction.type = "UNKNOWN";
      }
  
      reversedTransactions.unshift(transaction);
    }
  
    return reversedTransactions;
  } catch(e) {
    console.error('getOnChainTransactions error: ', e.message)
  }
}

// A splice's wallet label, "splice:<scid>:<in|out>".
function isSpliceLabel(label) {
  return String(label || "").startsWith("splice:");
}

function getTxnHashFromChannelPoint(channelPoint) {
  return channelPoint.split(":")[0];
}

// Returns a list of all open channels.
const getChannels = async () => {
  try {
    // Daemons before 0.21.3-beta-blake2b.13 do not send unified_sigs, and
    // the proto loader fills in false for it, which would claim that every
    // channel is not chain-bound: so it is only passed on from a daemon
    // known to send it. Unknown if getinfo fails, which hides the row.
    let unifiedSigsReported = false;
    try {
      unifiedSigsReported = nodeHelpers.reportsUnifiedSigs(
        (await lndService.getInfo()).version
      );
    } catch (error) {
      unifiedSigsReported = false;
    }
    // const managedChannelsCall = getManagedChannels();
    const openChannelsCall = await lndService.getOpenChannels();
    const pendingChannels = await lndService.getPendingChannels();
  
    const allChannels = [];
  
    // Combine all pending channel types
    for (const channel of pendingChannels.waitingCloseChannels) {
      channel.type = "WAITING_CLOSING_CHANNEL";
      allChannels.push(channel);
    }
  
    for (const channel of pendingChannels.pendingForceClosingChannels) {
      channel.type = "FORCE_CLOSING_CHANNEL";
      allChannels.push(channel);
    }
  
    for (const channel of pendingChannels.pendingClosingChannels) {
      channel.type = "PENDING_CLOSING_CHANNEL";
      allChannels.push(channel);
    }
  
    for (const channel of pendingChannels.pendingOpenChannels) {
      channel.type = "PENDING_OPEN_CHANNEL";
  
      // Make our best guess as to if this channel was created by us.
      if (channel.channel.remoteBalance === "0") {
        channel.initiator = true;
      } else {
        channel.initiator = false;
      }
  
      // Include commitFee in balance. This helps us avoid the leaky sats issue by making balances more consistent.
      if (channel.initiator) {
        channel.channel.localBalance = String(
          parseInt(channel.channel.localBalance, 10) +
            parseInt(channel.commitFee, 10)
        );
      } else {
        channel.channel.remoteBalance = String(
          parseInt(channel.channel.remoteBalance, 10) +
            parseInt(channel.commitFee, 10)
        );
      }
  
      allChannels.push(channel);
    }
  
    // If we have any pending channels, we need to call get chain transactions to determine how many confirmations are
    // left for each pending channel. This gets the entire history of on chain transactions.
    // TODO: Once pagination is available, we should develop a different strategy.
    let chainTxnCall = null;
    let chainTxns = null;
    if (allChannels.length > 0) {
      chainTxnCall = lndService.getOnChainTransactions();
    }
  
    // Combine open channels
    const openChannels = await openChannelsCall;
  
    for (const channel of openChannels) {
      channel.type = "OPEN";
  
      // Include commitFee in balance. This helps us avoid the leaky sats issue by making balances more consistent.
      if (channel.initiator) {
        channel.localBalance = String(
          parseInt(channel.localBalance, 10) + parseInt(channel.commitFee, 10)
        );
      } else {
        channel.remoteBalance = String(
          parseInt(channel.remoteBalance, 10) + parseInt(channel.commitFee, 10)
        );
      }
  
      allChannels.push(channel);
    }
  
    // Add additional managed channel data if it exists
    // Call this async, because it reads from disk
    // const managedChannels = await managedChannelsCall;
  
    if (chainTxnCall !== null) {
      const chainTxnList = await chainTxnCall;
  
      // Convert list to object for efficient searching
      chainTxns = {};
      for (const txn of chainTxnList) {
        chainTxns[txn.txHash] = txn;
      }
    }
  
    // Iterate through all channels
    for (const channel of allChannels) {
      // Pending channels have an inner channel object.
      if (channel.channel) {
        // Use remotePubkey for consistency with open channels
        channel.remotePubkey = channel.channel.remoteNodePub;
        channel.channelPoint = channel.channel.channelPoint;
        channel.capacity = channel.channel.capacity;
        channel.localBalance = channel.channel.localBalance;
        channel.remoteBalance = channel.channel.remoteBalance;
        channel.unifiedSigs = channel.channel.unifiedSigs;
        // The funding output was spent by a transaction this lnd doesn't
        // recognise (a splice made by a newer version, for instance): the
        // channel is listed as waiting to close but nothing is closing it.
        channel.fundingSpentUnknown = String(channel.channel.chanStatusFlags || "").includes(
          "ChanStatusFundingSpentUnknown"
        );
  
        delete channel.channel;
  
        // Determine the number of confirmation remaining for this channel
  
        // We might have invalid channels that dne in the onChainTxList. Skip these channels
        const knownChannel =
          chainTxns[getTxnHashFromChannelPoint(channel.channelPoint)];
        // A channel the peer funded is not in this wallet's transactions,
        // so its confirmations cannot be counted here; everything below
        // still applies to it.
        if (!knownChannel) {
          channel.managed = false;
          channel.name = "";
          channel.purpose = "";
        } else {
          const numConfirmations = knownChannel.numConfirmations;

          if (channel.type === "FORCE_CLOSING_CHANNEL") {
            // BlocksTilMaturity is provided by Lnd for forced closing channels once they have one confirmation
            channel.remainingConfirmations = channel.blocksTilMaturity;
          } else if (channel.type === "PENDING_CLOSING_CHANNEL") {
            // Lnd seams to be clearing these channels after just one confirmation and thus they never exist in this state.
            // Defaulting to 1 just in case.
            channel.remainingConfirmations = 1;
          } else if (channel.type === "PENDING_OPEN_CHANNEL") {
            // The node says how many it waits for; older nodes don't.
            channel.remainingConfirmations =
              channel.confirmationsUntilActive > 0
                ? channel.confirmationsUntilActive
                : Math.max(0, constants.LN_REQUIRED_CONFIRMATIONS - numConfirmations);
          }
        }
      }
  
      // Fetch remote node alias and set it
      const { alias, addresses } = await getNodeAlias(channel.remotePubkey);
      channel.remoteAlias = alias || "";
      channel.remoteAddresses = addresses || [];

      if (!unifiedSigsReported) {
        delete channel.unifiedSigs;
      }
  
      // If a managed channel exists, set the name and purpose
      // if (Object.prototype.hasOwnProperty.call(managedChannels, channel.channelPoint)) {
      //   channel.managed = true;
      //   channel.name = managedChannels[channel.channelPoint].name;
      //   channel.purpose = managedChannels[channel.channelPoint].purpose;
      // } else {
      //   channel.managed = false;
      //   channel.name = '';
      //   channel.purpose = '';
      // }
    }

    // A resize's time left, at this chain's own pace rather than ten
    // minutes a block.
    if (allChannels.some(channel => channel.pendingSplice)) {
      const blockMinutes = await spliceLogic.recentBlockMinutes();
      for (const channel of allChannels) {
        if (channel.pendingSplice) {
          channel.pendingSplice.blockMinutes = blockMinutes;
        }
      }
    }
  
    return allChannels;
  } catch(e) {
    console.error('Error getting channels: ', e.message);
  }
};

// Returns a list of all outgoing payments.
// Newest first. A payment that paid a SHA256 invoice through the service
// carries `bitcoinInvoice` ({amountSat, description, serviceLabel}): what it
// paid there, beside what it cost here.
async function getPayments() {
  const payments = await lndService.getPayments();

  let bitcoinInvoices = null;
  try {
    bitcoinInvoices = require("./bitcoinInvoices.js").instance();
  } catch (error) {
    bitcoinInvoices = null;
  }

  const reversedPayments = [];
  for (const payment of payments.payments) {
    let link = null;
    try {
      link = bitcoinInvoices ? bitcoinInvoices.linkOf(payment.paymentHash, payment.paymentRequest) : null;
    } catch (error) {
      link = null;
    }
    reversedPayments.unshift(link ? { ...payment, bitcoinInvoice: link } : payment);
  }

  // SHA256 invoices paid from this node's own bridge: payments of its SHA256
  // node, which LND's list here does not show. Nothing of this chain was
  // spent on them.
  let own = [];
  try {
    own = bitcoinInvoices ? bitcoinInvoices.ownPayments().filter((o) => o.state === "paid") : [];
  } catch (error) {
    own = [];
  }
  for (const o of own) {
    reversedPayments.push({
      paymentHash: o.paymentHash,
      value: "0",
      valueSat: "0",
      feeSat: "0",
      creationDate: String(o.at),
      status: "SUCCEEDED",
      paymentPreimage: o.preimage,
      paymentRequest: "",
      bitcoinInvoice: { amountSat: o.amountSat, description: o.description, serviceLabel: "Your bridge", source: "own_bridge" },
    });
  }
  reversedPayments.sort((a, b) => Number(b.creationDate || 0) - Number(a.creationDate || 0));

  return reversedPayments;
}

// Returns the full channel details of a pending channel.
async function getPendingChannelDetails(channelType, pubKey) {
  const pendingChannels = await getPendingChannels();

  // make sure correct type is used
  if (!PENDING_CHANNEL_TYPES.includes(channelType)) {
    throw Error("unknown pending channel type: " + channelType);
  }

  const typePendingChannel = pendingChannels[channelType];

  for (let index = 0; index < typePendingChannel.length; index++) {
    const curChannel = typePendingChannel[index];
    if (
      curChannel.channel &&
      curChannel.channel.remoteNodePub &&
      curChannel.channel.remoteNodePub === pubKey
    ) {
      return curChannel.channel;
    }
  }

  throw new Error("Could not find a pending channel for pubKey: " + pubKey);
}

// Returns a list of all pending channels.
function getPendingChannels() {
  return lndService.getPendingChannels();
}

// Returns all associated public uris for this node.
function getPublicUris() {
  return lndService.getInfo().then(info => info.uris);
}

function getGeneralInfo() {
  return lndService.getInfo();
}

function getRecoveryInfo() {
  return lndService.getRecoveryInfo();
}

// Returns the status on lnd syncing to the current chain.
// LND info returns "best_header_timestamp" from getInfo which is the timestamp of the latest Bitcoin block processed
// by LND. Using known date of the genesis block to roughly calculate a percent processed.
async function getSyncStatus() {
  const info = await lndService.getInfo();

  let percentSynced = null;
  let processedBlocks = null;

  if (!info.syncedToChain) {
    const genesisTimestamp = info.testnet
      ? TESTNET_GENESIS_BLOCK_TIMESTAMP
      : MAINNET_GENESIS_BLOCK_TIMESTAMP;

    const currentTime = Math.floor(new Date().getTime() / 1000); // eslint-disable-line no-magic-numbers

    percentSynced = (
      (info.bestHeaderTimestamp - genesisTimestamp) /
      (currentTime - genesisTimestamp)
    ).toFixed(4); // eslint-disable-line no-magic-numbers

    // let's not return a value over the 100% or when processedBlocks > blockHeight
    if (percentSynced < 1.0) {
      processedBlocks = Math.floor(percentSynced * info.blockHeight);
    } else {
      processedBlocks = info.blockHeight;
      percentSynced = (1).toFixed(4);
    }
  } else {
    percentSynced = (1).toFixed(4); // eslint-disable-line no-magic-numbers
    processedBlocks = info.blockHeight;
  }

  return {
    percent: percentSynced,
    knownBlockCount: info.blockHeight,
    processedBlocks: processedBlocks // eslint-disable-line object-shorthand
  };
}

// Returns the wallet balance and pending confirmation balance.
// The wallet's balance. With `maturing`, while it holds mined coins still
// maturing, also when they can be spent (`maturing`): a getinfo, and a coin
// listing once per block (maturingCache). Only the wallet card asks, not the
// widgets. The wait is counted from the node's tip only while the wallet is
// synced to it; otherwise the summary says when by block, not how long. If
// the calls fail, the balance is still answered.
async function getWalletBalance({ maturing = false } = {}) {
  const balance = await lndService.getWalletBalance();
  if (maturing && Number(balance.immatureCoinbaseBalance) > 0) {
    try {
      const info = await lndService.getInfo();
      balance.maturing = await maturingCache({
        tip: info && info.blockHeight,
        synced: Boolean(info && info.syncedToChain),
        immatureSat: balance.immatureCoinbaseBalance,
        list: () => lndService.listUnspent({ includeImmature: true }),
      });
    } catch (error) {
      balance.maturing = null;
    }
  }
  return balance;
}

// Creates and initialized a Lightning wallet.
async function initializeWallet(password, seed) {
  const lndStatus = await getStatus();

  if (lndStatus.operational) {
    await lndService.initWallet({
      mnemonic: seed,
      password: password // eslint-disable-line object-shorthand
    });

    return;
  }

  throw new LndError(
    "Lnd is not operational, therefore a wallet cannot be created."
  );
}

// Opens a channel to the node with the given public key with the given amount.
async function openChannel(pubKey, ip, port, amt, satPerByte, name, purpose, isPrivate) {
  // eslint-disable-line max-params

  var peers = await lndService.getPeers();

  var existingPeer = false;

  for (const peer of peers) {
    if (peer.pubKey === pubKey) {
      existingPeer = true;
      break;
    }
  }

  if (!existingPeer) {
    await lndService.connectToPeer(pubKey, ip, port);
  }

  // only returns a transactions id
  // TODO: Can we get the channel index from here? The channel point is transaction id:index. It could save us a call
  // to pendingChannelDetails.
  const channel = await lndService.openChannel(pubKey, amt, satPerByte, isPrivate);

  // Lnd only allows one channel to be created with a node per block. By searching pending open channels, we can find
  // a unique identifier for the newly created channe. We will use ChannelPoint.
  const pendingChannel = await getPendingChannelDetails(
    PENDING_OPEN_CHANNELS,
    pubKey
  );

  //No need for disk logic for now
  // await addManagedChannel(pendingChannel.channelPoint, name, purpose);

  return channel;
}

// Pays the given invoice.
async function payInvoice(paymentRequest, amt) {
  const invoice = await decodePaymentRequest(paymentRequest);

  if (invoice.numSatoshis !== "0" && amt) {
    // numSatoshis is returned from lnd as a string
    throw Error("Payment Request with non zero amount and amt value supplied.");
  }

  if (invoice.numSatoshis === "0" && !amt) {
    // numSatoshis is returned from lnd as a string
    throw Error(
      "Payment Request with zero amount requires an amt value supplied."
    );
  }

  const paymentAmount = Number(invoice.numSatoshis) || Number(amt);

  return await lndService.sendPayment(paymentRequest, amt, paymentAmount);
}

// Removes a managed channel.
// TODO: Figure out when an appropriate time to cleanup closed managed channel data. We need it during the closing
// process to display to users.
/*
async function removeManagedChannel(fundingTxId, index) {
  const managedChannels = await getManagedChannels();

  const channelPoint = fundingTxId + ':' + index;

  if (Object.prototype.hasOwnProperty.call(managedChannels, channelPoint)) {
    delete managedChannels[channelPoint];
  }

  return await setManagedChannels(managedChannels);
}
*/

// Send bitcoins on chain to the given address with the given amount. Sats per byte is optional.
function sendCoins(addr, amt, satPerByte, sendAll) {
  // Lnd requires we ignore amt if sendAll is true.
  if (sendAll) {
    return lndService.sendCoins(addr, undefined, satPerByte, sendAll);
  }

  return lndService.sendCoins(addr, amt, satPerByte, sendAll);
}

// Sets the managed channel data store.
// TODO: How to prevent this from getting out of data with multiple calling threads?
// perhaps create a mutex for reading and writing?
// function setManagedChannels(managedChannelsObject) {
//   return diskLogic.writeManagedChannelsFile(managedChannelsObject);
// }

// Returns if lnd is operation and if the wallet is unlocked.
async function getStatus() {
  const bitcoindStatus = await bitcoindLogic.getStatus();

  // lnd requires bitcoind to be operational.
  if (!bitcoindStatus.operational) {
    return {
      operational: false,
      unlocked: false
    };
  }

  try {
    // The getInfo function requires that the wallet be unlocked in order to succeed. Lnd requires this for all
    // encrypted wallets.
    await lndService.getInfo();

    return {
      operational: true,
      unlocked: true
    };
  } catch (error) {
    // lnd might be active, but not possible to contact
    // using RPC if the wallet is encrypted or not yet created.
    if (error instanceof LndError) {
      const operationalErrors = [
        "wallet locked, unlock it to enable full RPC access",
        "wallet not created, create one to enable full RPC access"
      ];

      if (error.error && operationalErrors.includes(error.error.details)) {
        return {
          operational: true,
          unlocked: false
        };
      }

      return {
        operational: false,
        unlocked: false
      };
    }

    throw error;
  }
}

// Unlock and existing wallet.
async function unlockWallet(password) {
  const lndStatus = await getStatus();

  if (lndStatus.operational) {
    try {
      await lndService.unlockWallet(password);

      return;
    } catch (error) {
      // If it's a command for the UnlockerService (like
      // 'create' or 'unlock') but the wallet is already
      // unlocked, then these methods aren't recognized any
      // more because this service is shut down after
      // successful unlock. That's why the code
      // 'Unimplemented' means something different for these
      // two commands.
      if (error instanceof LndError) {
        // wallet is already unlocked
        if (error.error && error.error.code === UNIMPLEMENTED_CODE) {
          return;
        }
      }

      throw error;
    }
  }

  throw new LndError(
    "Lnd is not operational, therefore the wallet cannot be unlocked."
  );
}

async function getVersion() {
  const info = await lndService.getInfo();
  const unformattedVersion = info.version;

  // Remove all beta/commit info. Fragile, LND may one day GA.
  const version = unformattedVersion.split("-", 1)[0];

  return { version: version }; // eslint-disable-line object-shorthand
}

async function getNodeAlias(pubkey) {
  const includeChannels = false;
  let nodeInfo;
  try {
    nodeInfo = await lndService.getNodeInfo(pubkey, includeChannels);
  } catch (error) {
    return { alias: "", addresses: [] };
  }
  return {
    alias: nodeInfo.node.alias,
    addresses: nodeHelpers.announcedAddresses(nodeInfo.node),
  };
}


function updateChannelPolicy(
  global,
  fundingTxid,
  outputIndex,
  baseFeeMsat,
  feeRate,
  timeLockDelta
) {
  return lndService.updateChannelPolicy(
    global,
    fundingTxid,
    outputIndex,
    baseFeeMsat,
    feeRate,
    timeLockDelta
  );
}

async function getWatchtowerServiceInfo() {
  const info = await lndService.getWatchtowerServiceInfo();
  return {
    listeners: info.listeners,
    pubkey: toHexString(info.pubkey),
    uris: info.uris
  };
}

async function addWatchtower(uri) {
  const response = await lndService.addWatchtower(uri);
  return response;
}

async function removeWatchtower(pubkey) {
  const response = await lndService.removeWatchtower(pubkey);
  return response;
}

async function removeWatchtowerAddress(pubkey, address) {
  const response = await lndService.removeWatchtowerAddress(pubkey, address);
  return response;
}

async function listWatchtowers() {
  const { towers } = await lndService.listWatchtowers();
  // translate pubkey of each tower to hex string
  towers.forEach(tower => {
    tower.pubkey = toHexString(tower.pubkey);
    Object.assign(tower, towerSessions(tower));
  });

  return towers.sort((a, b) => a.pubkey.localeCompare(b.pubkey));
}

async function stopDaemon() {
  const response = await lndService.stopDaemon();
  return response;
}

async function restartLndWithRetries(MAX_TRIES = 60) {
  let tries = 0;

  while (tries < MAX_TRIES) {
    try {
      await stopDaemon();
      break;
    } catch (error) {
      if (error.error?.details === "wallet not created, create one to enable full RPC access") {
        console.log("wallet not created. no longer attempting to stop LND daemon");
        break;
      }
      console.error('Failed to stop LND daemon', error);
      tries++;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

module.exports = {
  raiseToFloor,
  handleEstimateFeeError,
  addInvoice,
  changePassword,
  closeChannel,
  decodePaymentRequest,
  estimateChannelOpenFee,
  estimateFee,
  generateAddress,
  generateSeed,
  getNodeAlias,
  getChannelBalance,
  getChannelPolicy,
  getChannelCount,
  getInvoices,
  getChannels,
  getForwardingEvents,
  getOnChainTransactions,
  getPayments,
  getPendingChannels,
  getPublicUris,
  getStatus,
  getSyncStatus,
  getWalletBalance,
  initializeWallet,
  openChannel,
  payInvoice,
  sendCoins,
  unlockWallet,
  getGeneralInfo,
  getRecoveryInfo,
  getVersion,
  updateChannelPolicy,
  getWatchtowerServiceInfo,
  addWatchtower,
  removeWatchtower,
  removeWatchtowerAddress,
  listWatchtowers,
  stopDaemon,
  restartLndWithRetries
};
