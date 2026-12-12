import API from "@/helpers/api";
import { toPrecision } from "@/helpers/units";

// Initial state
const state = () => ({
  operational: false,
  calibrating: false,
  version: "",
  ipAddress: "",
  onionAddress: "",
  currentBlock: 0,
  chain: "",
  percent: -1, //for loading state
  initialblockdownload: false,
  depositAddress: "",
  stats: {
    peers: -1,
    mempool: -1,
    hashrate: -1,
    blockchainSize: -1,
  },
  peers: {
    total: 0,
    inbound: 0,
    outbound: 0,
  },
  // BTCB2 in `priceCurrency`, or 0 while no quote can be had. The two are
  // committed together so a poll that lands after a currency switch can
  // never label one currency's figure with another's symbol.
  price: 0,
  priceCurrency: "",
  balance: {
    total: -1, //loading
    confirmed: -1,
    pending: -1,
    pendingIn: -1,
    pendingOut: -1,
    immatureCoinbase: 0,
    // When the first maturing coin can be spent (blocksUntilFirst, coins,
    // firstSpendableHeight, ...), or null when the node doesn't say.
    maturing: null,
  },
  transactions: [
    { type: "loading" },
    { type: "loading" },
    { type: "loading" },
    { type: "loading" },
  ],
  pending: [],
  mempoolFees: { app: "", name: "", fees: null, error: "", minRelayFeeSatPerVbyte: 0 },
  fees: {
    fast: {
      total: "--",
      perByte: "--",
      error: {
        code: "",
        text: "",
      },
    },
    normal: {
      total: "--",
      perByte: "--",
      error: {
        code: "",
        text: "",
      },
    },
    slow: {
      total: "--",
      perByte: "--",
      error: {
        code: "",
        text: "",
      },
    },
    cheapest: {
      total: "--",
      perByte: "--",
      error: {
        code: "",
        text: "",
      },
    },
  },
});

// Functions to update the state directly
const mutations = {
  price(state, { currency, price }) {
    state.price = price;
    state.priceCurrency = currency;
  },
  peers(state, peers) {
    state.peers.total = peers.total || 0;
    state.peers.inbound = peers.inbound || 0;
    state.peers.outbound = peers.outbound || 0;
  },

  balance(state, balance) {
    state.balance.total = parseInt(balance.totalBalance);
    state.balance.confirmed = parseInt(balance.confirmedBalance);
    state.balance.pending = parseInt(balance.unconfirmedBalance);
    // Coinbase outputs not yet deep enough to relay a spend of; counted in
    // none of the balances above. Absent from daemons before .13.
    state.balance.immatureCoinbase =
      parseInt(balance.immatureCoinbaseBalance) || 0;
    state.balance.maturing =
      state.balance.immatureCoinbase > 0 ? balance.maturing || null : null;
  },

  transactions(state, transactions) {
    // Clear previously loaded data
    // state.transactions = [];
    // state.pending = [];

    // Loop through transactions and sort them by type
    // transactions.forEach((transaction) => {
    //     // Only display Bitcoin transactions
    //     if (transaction.type === 'ON_CHAIN_TRANSACTION_SENT' || transaction.type === 'ON_CHAIN_TRANSACTION_RECEIVED') {
    //         if (transaction.numConfirmations > 0) {
    //             state.transactions.push(transaction);
    //         } else {
    //             state.pending.push(transaction);
    //         }
    //     }
    // });
    // console.log(transactions);

    state.transactions = transactions;
  },

  setSyncedToChain(state, syncedToChain) {
    state.syncedToChain = syncedToChain;
  },

  setSync(state, sync) {
    state.percent = Number(toPrecision(parseFloat(sync.percent) * 100, 2));
    state.blockHeight = sync.knownBlockCount;
    state.currentBlock = sync.processedBlocks;
    state.initialblockdownload = sync.initialblockdownload;
  },

  depositAddress(state, address) {
    state.depositAddress = address;
  },

  mempoolFees(state, mempoolFees) {
    state.mempoolFees = mempoolFees;
  },

  // No estimate could be made: no figures from an earlier one stay standing.
  feesUnavailable(state) {
    for (const speed of Object.keys(state.fees)) {
      state.fees[speed].total = "--";
      state.fees[speed].perByte = "N/A";
      state.fees[speed].sweepAmount = 0;
      state.fees[speed].error = {
        code: "ESTIMATE_FAILED",
        text: "Your node could not estimate the fee just now.",
      };
    }
  },

  fees(state, fees) {
    for (const [speed, estimate] of Object.entries(fees)) {
      // If the API returned an error message
      if (estimate.code) {
        state.fees[speed].total = 0;
        state.fees[speed].perByte = "N/A";
        state.fees[speed].error = {
          code: estimate.code,
          text: estimate.text,
        };
      } else {
        state.fees[speed].total = estimate.feeSat;
        state.fees[speed].perByte = estimate.feerateSatPerByte;
        state.fees[speed].sweepAmount = estimate.sweepAmount;
        state.fees[speed].error = false;
      }
    }
  },

};

// Functions to get data from the API
const actions = {
  async getBalance({ commit }) {
    const balance = await API.get(
      `${process.env.VUE_APP_API_BASE_URL}/v1/lnd/wallet/btc`
    );

    if (balance) {
      commit("balance", balance);
    }
  },

  async getSync({ commit }) {
    const sync = await API.get(
      `${process.env.VUE_APP_API_BASE_URL}/v1/bitcoin/sync`
    );

    if (sync) {
      commit("setSync", sync);
    }
  },

  async getTransactions({ commit }) {
    const transactions = await API.get(
      `${process.env.VUE_APP_API_BASE_URL}/v1/lnd/transaction`
    );
    commit("transactions", transactions);
  },


  // Without an argument: refresh the quote for the selected currency, and
  // commit it only if that is still the selected currency when the answer
  // lands. With one: a trial for the picker, which returns the quote (or
  // null) and commits nothing; the picker commits price and currency
  // together once its own guard passes.
  async getPrice({ commit, rootState }, requestedCurrency) {
    const currency = requestedCurrency
      ? String(requestedCurrency).toUpperCase()
      : rootState.system.currency;
    const response = await API.get(
      `${process.env.VUE_APP_API_BASE_URL}/v1/external/price?currency=${encodeURIComponent(
        currency
      )}`
    );
    const quote =
      response && Number.isFinite(Number(response[currency]))
        ? Number(response[currency])
        : null;

    if (requestedCurrency) {
      return quote;
    }
    if (response === undefined) {
      // The same request is already in flight (API.get de-duplicates); its
      // answer will do. Nothing is known yet, so nothing changes.
      return false;
    }
    if (currency !== rootState.system.currency) {
      // The user switched while this was out; the switch brought its own.
      return false;
    }
    // A quote, or 0 when none can be had right now: the hints fall back to
    // the other unit rather than keep showing a figure from before the feed
    // went away.
    commit("price", { currency, price: quote === null ? 0 : quote });
    return quote !== null;
  },

  async getDepositAddress({ commit }) {
    // A POST: a new address changes the wallet, and the write carries the
    // session's CSRF token.
    let address;
    try {
      ({ address } = (
        await API.post(`${process.env.VUE_APP_API_BASE_URL}/v1/lnd/address`)
      ).data);
    } catch (error) {
      address = null;
    }

    if (address) {
      commit("depositAddress", address);
    }
  },

  // The rates the chosen Mempool app recommends, the ones its page shows.
  // Without an app, or when it does not answer, the fee selector uses the
  // node's estimate and says so.
  async getMempoolFees({ commit }) {
    const result = await API.get(
      `${process.env.VUE_APP_API_BASE_URL}/v1/lnd/transaction/mempoolFees`
    );
    if (result && typeof result === "object") {
      commit("mempoolFees", {
        app: result.app || "",
        name: result.name || "",
        fees: result.fees || null,
        error: result.error || "",
        minRelayFeeSatPerVbyte: Number(result.minRelayFeeSatPerVbyte) || 0
      });
    }
  },

  async getFees({ commit }, { address, confTarget, amt, sweep }) {
    const fees = await API.get(
      `${process.env.VUE_APP_API_BASE_URL}/v1/lnd/transaction/estimateFee?address=${address}&confTarget=${confTarget}&amt=${amt}&sweep=${sweep}`
    );

    if (fees) {
      commit("fees", fees);
    } else if (fees === false) {
      // false is a failed request; undefined, the same one still on its way.
      commit("feesUnavailable");
    }
    return fees;
  },
};

const getters = {
  status(state) {
    const data = {
      class: "loading",
      text: "Loading...",
    };

    if (state.operational) {
      data.class = "active";
      data.text = "Operational";
    }

    return data;
  },
  transactions(state) {
    const txs = [];

    //return default "loading" transactions until txs aren't fetched
    if (
      state.transactions &&
      state.transactions.length &&
      state.transactions[0]["type"] === "loading"
    ) {
      return state.transactions;
    }

    if (state.transactions) {
      state.transactions.forEach((tx) => {
        const amount = Number(tx.amount);

        let type = "incoming";
        if (amount < 0) {
          type = "outgoing";
        } else if (amount === 0) {
          //skip self incoming txs of change
          return;
        }

        // if (tx.numConfirmations === 0) {

        // }
        // type = "pending";

        let description = "Unknown";
        // What a Lightning Wallet transaction did, when the type alone
        // doesn't say (a resize either way).
        let channelAction = "";

        // A block's reward paid to this wallet, and while it matures, how
        // many blocks are left before it can be spent.
        let maturingBlocks = 0;
        if (tx.type === "MINED") {
          description = "Mining reward";
          if (Number(tx.spendableHeight) > 0 && Number(tx.numConfirmations) > 0) {
            maturingBlocks = Number(tx.blocksUntilSpendable) || 0;
          }
        } else if (tx.type === "CHANNEL_RESIZE") {
          description = "Lightning Wallet";
          channelAction = "Channel resize";
        } else if (tx.type === "CHANNEL_OPEN" || tx.type === "PENDING_OPEN") {
          description = "Lightning Wallet";
        } else if (tx.type === "CHANNEL_CLOSE" || tx.type === "PENDING_CLOSE") {
          description = "Lightning Wallet";
        } else if (tx.type === "ON_CHAIN_TRANSACTION_SENT") {
          description = "Withdrawal";
        } else if (tx.type === "ON_CHAIN_TRANSACTION_RECEIVED") {
          description = "Deposit";
        }

        txs.push({
          type,
          amount: amount < 0 ? amount * -1 : amount, //for formatting +/- in view
          timestamp: new Date(Number(tx.timeStamp) * 1000),
          description,
          hash: tx.txHash,
          confirmations: tx.numConfirmations,
          channelAction,
          mined: tx.type === "MINED",
          maturingBlocks,
          spendableHeight: Number(tx.spendableHeight) || 0,
        });
      });

      // Sort txs by date
      txs.sort(function(tx1, tx2) {
        return tx2.timestamp - tx1.timestamp;
      });
    }

    return txs;
  },
};

export default {
  namespaced: true,
  state,
  getters,
  actions,
  mutations,
};
