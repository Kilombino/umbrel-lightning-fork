// Wording and numbers for running a bridge: the operator's Bridge window.
// What it is for a payer lives in bitcoin-invoices.js.

const BASE = () => `${process.env.VUE_APP_API_BASE_URL}/v1/bridge`;

export function bridgeUrl(path = "") {
  return `${BASE()}${path}`;
}

// What a direction does, from the payer's side.
export const DIRECTION_NAMES = {
  toSHA256: "Paying SHA256 invoices for BTCB2",
  toBLAKE2b: "Paying BLAKE2b invoices for BTC (SHA256)"
};

export function directionName(name) {
  return DIRECTION_NAMES[name] || name;
}

// The steps of getting a bridge going, as the backend reports them
// (logic/bridgeOperator.js checklist): their titles and what each is for.
export const STEPS = {
  node: {
    title: "Your SHA256 Lightning node",
    hint:
      "Lightning Fork runs it for the bridge, created from your existing recovery phrase. There is nothing new to write down."
  },
  fund: {
    title: "Fund it on the SHA256 chain",
    hint:
      "Send at least 215,000 sats on the SHA256 chain to the node's deposit address: enough for a 200,000-sat channel and what opening it needs."
  },
  channel: {
    title: "Open a channel from it",
    hint:
      "The bridge pays SHA256 invoices out of this channel. A channel to a well-connected node, such as the recommended one, lets it reach most recipients."
  },
  rate: {
    title: "Set your rate",
    hint:
      "How much BTC (SHA256) one BTCB2 buys through your bridge. It has to be renewed before it expires."
  },
  market: {
    title: "Market rate",
    hint:
      "Read from NonKYC every 30 seconds and checked against CoinCodex. While it cannot be read, or the prices disagree, the bridge quotes nothing."
  },
  participants: {
    title: "Invite participants",
    hint:
      "Give a bridge code to each person whose node should pay through your bridge."
  },
  serving: {
    title: "Serving",
    hint: ""
  }
};

// The node recommended for the bridge node's channel: connected to most of the
// SHA256 Lightning network with short per-hop time-locks (40-80 blocks), so
// the bridge reaches about 97% of recipients within its limits through it,
// and it takes channels as small as 20,000 sats. Other nodes use the same
// name: the key is what identifies it.
export const RECOMMENDED_PEER = {
  name: "CoinGate",
  uri:
    "0242a4ae0c5bef18048fbecf995094b74bfb0f7391418d71ed394784373f41e4f3@3.124.63.44:9735"
};

// The channel size recommended for a bridge node, and what opening one needs
// on top: the 10,000 sats lnd keeps on chain to bump a force-close's fees,
// and the funding transaction's fee.
export const RECOMMENDED_CHANNEL_SAT = 200000;
export const CHANNEL_OVERHEAD_SAT = 15000;

// A node's state as a short phrase, and how it should look.
export const NODE_STATES = {
  starting: { text: "Starting", variant: "warning" },
  creating_wallet: { text: "Creating its wallet", variant: "warning" },
  syncing: { text: "Catching up with its chain", variant: "warning" },
  ready: { text: "Ready", variant: "success" },
  locked: { text: "Locked", variant: "danger" },
  unreachable: { text: "Not answering", variant: "danger" },
  not_ours: { text: "Not the bridge's node", variant: "danger" },
  error: { text: "Needs attention", variant: "danger" }
};

export function nodeState(state) {
  return NODE_STATES[state] || { text: state || "Unknown", variant: "muted" };
}

// "3 hours" from a number of seconds, for "set 3 hours ago".
export function duration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const unit = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  if (s < 90) {
    return unit(s, "second");
  }
  if (s < 90 * 60) {
    return unit(Math.round(s / 60), "minute");
  }
  if (s < 36 * 3600) {
    return unit(Math.round(s / 3600), "hour");
  }
  return unit(Math.round(s / 86400), "day");
}

// The age of the rate in words, with how it should look.
export function rateAge(overview) {
  if (!overview || overview.rateState === "unset") {
    return { text: "Not set yet", variant: "warning" };
  }
  const now = overview.now;
  const parts = [];
  if (overview.rateSetAt) {
    parts.push(`set ${duration(now - overview.rateSetAt)} ago`);
  }
  if (overview.rateState === "expired") {
    parts.push("expired; the bridge refuses quotes until it is renewed");
    return { text: capitalise(parts.join(", ")), variant: "danger" };
  }
  if (overview.rateExpiresAt) {
    parts.push(`expires in ${duration(overview.rateExpiresAt - now)}`);
  }
  return {
    text: capitalise(parts.join(", ")),
    variant: overview.rateState === "ageing" ? "warning" : "muted"
  };
}

// The hint Lightning Fork adds to a refusal when Tor alone could not read the
// price (lnrpc/bridgerpc/feed_route.go torRefusalHint).
const TOR_HINT = /\s*\(if NonKYC is refusing Tor, bridgerpc\.feedfallback[^)]*\)/;

// What an operator can do when Tor could not reach NonKYC, where the setting
// is on their platform.
export function torFailedAdvice(platform) {
  const where =
    platform === "startos"
      ? "When Tor Cannot Read the Price in StartOS's Bridge action"
      : "When Tor can't read the price, below,";
  return `Tor could not reach NonKYC. If NonKYC is refusing Tor, ${where} can let the bridge read the price directly or through your proxy instead. Either way NonKYC sees an address, yours or the proxy's.`;
}

// The fallback around Tor as the page summarises it.
export function feedFallbackSummary(value) {
  if (value === "direct") {
    return "Read directly (NonKYC and CoinCodex see your IP address)";
  }
  if (typeof value === "string" && /^socks5h?:\/\//i.test(value)) {
    return `Read through the proxy at ${value.replace(/^socks5h?:\/\//i, "")}`;
  }
  return "Quote nothing until Tor can read it again";
}

// The market rate's state in words, with how it should look: why nothing is
// quoted, or when it was read, its cross-check and how far the market has just
// moved (which widens the fee).
export function marketLine(overview) {
  if (!overview) {
    return { text: "", variant: "muted" };
  }
  if (overview.marketRefusal) {
    let text = capitalise(overview.marketRefusal);
    if (overview.marketRoute === "tor_failed") {
      // Lightning Fork's own hint names its lnd.conf setting: say where
      // the setting is on this platform instead.
      text = `${text.replace(TOR_HINT, "").trim()}. ${torFailedAdvice(overview.platform)}`;
    }
    return { text, variant: "danger" };
  }
  if (!(overview.rate > 0)) {
    return { text: "Reading the market", variant: "warning" };
  }
  const parts = [];
  if (overview.rateSetAt) {
    parts.push(`read ${duration(Math.max(0, overview.now - overview.rateSetAt))} ago`);
  }
  if (overview.rateCrossCheck > 0) {
    const gap = Math.abs(overview.rateCrossCheck / overview.rate - 1);
    parts.push(`its dollar market agrees within ${(gap * 100).toFixed(1)}%`);
  }
  if (overview.marketRoute === "fallback") {
    parts.push("read around Tor, as you allowed, so NonKYC sees your address or your proxy's");
  }
  if (overview.rateVolatility >= 0.005) {
    parts.push(`it moved ${(overview.rateVolatility * 100).toFixed(1)}% in the last minutes, which is added to the fee`);
  }
  return { text: capitalise(parts.join("; ")), variant: "muted" };
}

// How the rate compares with the market, from the payer's side: a higher
// rate gives them more BTC (SHA256) for each BTCB2.
export function marketDifference(difference) {
  const d = Number(difference);
  if (difference === null || !Number.isFinite(d)) {
    return "";
  }
  if (Math.abs(d) < 0.0005) {
    return "At the market rate";
  }
  const pct = `${(Math.abs(d) * 100).toLocaleString(undefined, {
    maximumFractionDigits: 2
  })}%`;
  return d > 0
    ? `${pct} above the market: payers get more than the market gives`
    : `${pct} below the market`;
}

function capitalise(s) {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

// A node on the SHA256 chain, as the switch found it (logic/sha256Nodes.js).
export const SHA256_NODE_STATES = {
  sha256: { text: "On the SHA256 chain", variant: "success" },
  blake2b: { text: "On the BLAKE2b chain", variant: "muted" },
  "lightning-fork": {
    text: "Lightning Fork reads it, on the BLAKE2b chain",
    variant: "muted"
  },
  behind: { text: "Still syncing", variant: "warning" },
  "other-network": { text: "Not on mainnet", variant: "muted" },
  "other-chain": { text: "On neither chain", variant: "warning" },
  unreachable: { text: "Not answering", variant: "warning" }
};

export function sha256NodeState(state) {
  return SHA256_NODE_STATES[state] || { text: state, variant: "muted" };
}

// Where a link to the SHA256 chain goes, from the overview's sha256Explorer:
// the Mempool app on that chain (its onion when the page is opened over Tor,
// its address, or its port on this host), or the public explorer.
export function sha256ExplorerBase(explorer) {
  if (!explorer) {
    return "https://mempool.space";
  }
  if (window.location.origin.endsWith(".onion") && explorer.hiddenService) {
    return `http://${explorer.hiddenService}`;
  }
  if (explorer.url) {
    return explorer.url.replace(/\/+$/, "");
  }
  if (explorer.port) {
    return `${window.location.protocol}//${window.location.hostname}:${explorer.port}`;
  }
  return "https://mempool.space";
}

// One of the bridge node's channels as the window lists it
// (logic/bridgeOperator.js channelList): what it is doing, and how it looks.
export const CHANNEL_STATES = {
  active: { text: "Open", variant: "success" },
  inactive: { text: "Open, peer not connected", variant: "warning" },
  opening: { text: "Opening", variant: "warning" },
  closing: { text: "Closing", variant: "muted" },
  "force-closing": { text: "Closing (forced)", variant: "muted" }
};

export function channelState(channel) {
  const s = CHANNEL_STATES[channel && channel.state] || {
    text: (channel && channel.state) || "Unknown",
    variant: "muted"
  };
  if (
    channel &&
    channel.state === "force-closing" &&
    channel.blocksTilMaturity > 0
  ) {
    const n = channel.blocksTilMaturity;
    return {
      ...s,
      text: `${s.text}: its coins are spendable in ${n.toLocaleString()} ${
        n === 1 ? "block" : "blocks"
      }`
    };
  }
  return s;
}

// Whether a channel can be closed from the window, and how.
export function closeOptions(channel) {
  if (!channel || !["active", "inactive"].includes(channel.state)) {
    return { closable: false, coop: false };
  }
  return { closable: true, coop: channel.state === "active" };
}

// A fee rate field: empty for the node's own estimate, else a whole number
// of sat/vB. Null when what was typed is neither.
export function feeRateInput(text) {
  const t = String(text === undefined || text === null ? "" : text).trim();
  if (!t) {
    return { ok: true, value: undefined };
  }
  const n = Number(t);
  return Number.isInteger(n) && n >= 1 && n <= 10000
    ? { ok: true, value: n }
    : { ok: false, value: undefined };
}

// The bridge node's channel backup copy off this server, as the overview
// reports it (sha256Backup), in a sentence. Null where the window says
// nothing (StartOS, whose health check says it).
export function sha256BackupText(view, now) {
  if (!view) {
    return null;
  }
  switch (view.state) {
    case "off":
      return {
        text:
          "Not copied off this server: no target is set up in Channel backups. One set up there covers this node too.",
        variant: "warning"
      };
    case "none":
      return {
        text:
          "Copied off this server, to your Channel backups targets, once the node has a channel.",
        variant: "muted"
      };
    case "pending":
      return {
        text: "Being copied off this server to your Channel backups targets.",
        variant: "muted"
      };
    case "failing":
      return {
        text: `Its copy off this server is failing: ${view.detail}.`,
        variant: "danger"
      };
    case "copied":
      return {
        text: `Copied off this server to your Channel backups targets ${duration(
          now - view.at
        )} ago.`,
        variant: "success"
      };
    default:
      return null;
  }
}
