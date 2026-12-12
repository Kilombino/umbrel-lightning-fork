// BOLT 12 offers: what the dashboard shows and does with them. Amounts cross
// the HTTP API in satoshis, as everywhere else in this dashboard, and the
// node in millisatoshis; ids and hashes are hex over HTTP and bytes at the
// node.
const lndService = require("services/lnd.js");
const { offerFailure } = require("utils/offerFailure.js");
const { LndError, ValidationError } = require("models/errors.js");

const MSAT_PER_SAT = 1000;

function toHex(byteObject) {
  if (!byteObject) {
    return "";
  }
  if (Buffer.isBuffer(byteObject)) {
    return byteObject.toString("hex");
  }
  if (typeof byteObject === "string") {
    return byteObject;
  }
  return Object.values(byteObject)
    .map((byte) => ("00" + (byte & 0xff).toString(16)).slice(-2)) // eslint-disable-line no-magic-numbers
    .join("");
}

function msatToSat(msat) {
  return Number(msat || 0) / MSAT_PER_SAT;
}

function satToMsat(sat) {
  return Math.round(Number(sat || 0) * MSAT_PER_SAT);
}

// The shape the dashboard uses for an offer, from the node's.
function presentOffer(offer) {
  if (!offer) {
    return null;
  }
  return {
    offerId: toHex(offer.offerId),
    bolt12: offer.bolt12,
    description: offer.description,
    amountSat: msatToSat(offer.amountMsat),
    anyAmount: Number(offer.amountMsat || 0) === 0,
    absoluteExpiry: Number(offer.absoluteExpiry || 0),
    createdAt: Number(offer.createdAt || 0),
    active: Boolean(offer.active),
    invoicesIssued: Number(offer.invoicesIssued || 0),
    label: offer.label,
    issuerId: toHex(offer.issuerId),
    numPaths: Number(offer.numPaths || 0),
    // Private: the offer leaves the node id out, so payers reach the node
    // only over its paths, which start at the peers listed here.
    private: !toHex(offer.issuerId) && Number(offer.numPaths || 0) > 0,
    pathPeers: (offer.pathIntroductionNodes || []).map(toHex),
    chains: (offer.chains || []).map(toHex),
    issuer: offer.issuer,
    quantityMax: Number(offer.quantityMax || 0),
    quantityAny: Boolean(offer.quantityAny),
  };
}

function presentInvoiceInfo(invoice) {
  if (!invoice) {
    return null;
  }
  return {
    paymentHash: toHex(invoice.paymentHash),
    amountSat: msatToSat(invoice.amountMsat),
    nodeId: toHex(invoice.nodeId),
    createdAt: Number(invoice.createdAt || 0),
    relativeExpiry: Number(invoice.relativeExpiry || 0),
    numPaths: Number(invoice.numPaths || 0),
    payerId: toHex(invoice.payerId),
    signatureValid: Boolean(invoice.signatureValid),
  };
}

// The node's refusals of a private offer, as sentences a person can act on.
function privateOfferFailure(error) {
  if (!(error instanceof LndError)) {
    return error;
  }
  const detail = String((error.error && error.error.details) || "");
  if (/needs blinded paths, and none could be built/.test(detail)) {
    return new ValidationError(
      "A private offer needs a channel with a peer that is online and relays onion messages, for payers to reach your node through. Open one, or wait for your peers to come online, and try again.",
      400
    );
  }
  if (/remote signer/.test(detail)) {
    return new ValidationError(
      "Private offers aren't available when your node's keys are on a remote signer.",
      400
    );
  }
  return error;
}

async function createOffer({ description, amountSat, absoluteExpiry, label, quantityAny, private: hidden }) {
  let res;
  try {
    res = await lndService.createOffer({
      description,
      amountMsat: satToMsat(amountSat),
      absoluteExpiry,
      label,
      quantityAny,
      noIssuerId: Boolean(hidden),
    });
  } catch (error) {
    throw hidden ? privateOfferFailure(error) : error;
  }
  const offer = presentOffer(res.offer);

  // A node from before private offers ignores the request for one and makes
  // an offer that names it. That offer must not be handed out as private:
  // one made just now is disabled, and the user told to update.
  if (hidden && !offer.private) {
    if (res.created) {
      await lndService.disableOffer(offer.offerId).catch(() => {});
    }
    throw new ValidationError(
      "Your node can't make private offers yet. Update Lightning Fork, then try again.",
      400
    );
  }
  return { offer, created: Boolean(res.created) };
}

async function listOffers(activeOnly) {
  const res = await lndService.listOffers(activeOnly);
  const offers = (res.offers || []).map(presentOffer);
  if (offers.some((offer) => offer.private && offer.active)) {
    let channels = null;
    try {
      channels = await lndService.getOpenChannels();
    } catch (error) {
      // Without the channels, nothing is said about reaching the offers.
    }
    const aliases = {};
    for (const offer of offers) {
      offer.reach = offer.private ? privateOfferReach(offer, channels) : "";
      // The peer's name, for the warning on one that can't be paid.
      const peer = offer.pathPeers[0];
      if (peer && (offer.reach === "offline" || offer.reach === "closed")) {
        if (!(peer in aliases)) {
          aliases[peer] = await lndService
            .getNodeInfo(peer, false)
            .then((info) => (info && info.node && info.node.alias) || "")
            .catch(() => "");
        }
        offer.pathPeerAlias = aliases[peer];
      }
    }
  }
  return offers;
}

// Whether payers can reach a private offer now, from the channels with the
// peers its paths start at: "ok" when one of them is active, "offline" when
// there are channels but none is active, "closed" when there are none, and
// "unknown" when that can't be told (the node doesn't say which peers, or
// the channels couldn't be listed).
function privateOfferReach(offer, channels) {
  if (!channels || !offer.pathPeers.length) {
    return "unknown";
  }
  const withPeers = channels.filter((channel) => offer.pathPeers.includes(channel.remotePubkey));
  if (withPeers.some((channel) => channel.active)) {
    return "ok";
  }

  return withPeers.length ? "offline" : "closed";
}

async function disableOffer(offerId) {
  await lndService.disableOffer(offerId);
}

async function enableOffer(offerId) {
  await lndService.enableOffer(offerId);
}

// Decode any BOLT 12 string. The dashboard uses this to tell what the user
// pasted and to show it before paying.
async function decode(bolt12) {
  const res = await lndService.decodeBolt12(bolt12);
  return {
    type: res.type,
    forThisChain: Boolean(res.forThisChain),
    // Whether it sets option_blake2b, read from the string: the chain fields
    // can't tell an offer from the SHA256 chain apart (true, false, or null
    // for an invoice request or a string that can't be read).
    blake2b: require("../utils/bolt12Features.js").setsBlake2b(bolt12),
    valid: Boolean(res.valid),
    validationError: res.validationError || "",
    ours: Boolean(res.ours),
    offerId: toHex(res.offerId),
    offer: presentOffer(res.offer),
    invoiceRequest: res.invoiceRequest
      ? {
          payerId: toHex(res.invoiceRequest.payerId),
          amountSat: msatToSat(res.invoiceRequest.amountMsat),
          quantity: Number(res.invoiceRequest.quantity || 0),
          payerNote: res.invoiceRequest.payerNote,
        }
      : null,
    invoice: presentInvoiceInfo(res.invoice),
  };
}

async function fetchInvoice({ offer, amountSat, quantity, payerNote, timeoutSeconds }) {
  let res;
  try {
    res = await lndService.fetchOfferInvoice({
      offer,
      amountMsat: satToMsat(amountSat),
      quantity,
      payerNote,
      timeoutSeconds,
    });
  } catch (error) {
    throw offerFailure(error);
  }
  return {
    bolt12: res.bolt12,
    invoice: presentInvoiceInfo(res.invoice),
    offerId: toHex(res.offerId),
  };
}

async function pay({ offer, invoice, amountSat, quantity, payerNote, timeoutSeconds }) {
  let res;
  try {
    res = await lndService.payOffer({
      offer,
      invoice,
      amountMsat: satToMsat(amountSat),
      quantity,
      payerNote,
      timeoutSeconds,
    });
  } catch (error) {
    // Raw: whether a cut-off payment went through is for the caller to
    // say (logic/mobile.js and the web route each do), never "failed".
    throw error;
  }
  return {
    bolt12: res.bolt12,
    paymentHash: toHex(res.paymentHash),
    paymentPreimage: toHex(res.paymentPreimage),
    amountSat: msatToSat(res.amountMsat),
    feeSat: msatToSat(res.feeMsat),
  };
}

async function listInvoices(offerId) {
  const res = await lndService.listOfferInvoices(offerId);
  return (res.invoices || []).map((inv) => ({
    paymentHash: toHex(inv.paymentHash),
    offerId: toHex(inv.offerId),
    payerId: toHex(inv.payerId),
    amountSat: msatToSat(inv.amountMsat),
    quantity: Number(inv.quantity || 0),
    createdAt: Number(inv.createdAt || 0),
    bolt12: inv.bolt12,
    state: inv.state,
    amountPaidSat: msatToSat(inv.amountPaidMsat),
  }));
}

module.exports = {
  privateOfferReach,
  createOffer,
  listOffers,
  disableOffer,
  enableOffer,
  decode,
  fetchInvoice,
  pay,
  listInvoices,
};
