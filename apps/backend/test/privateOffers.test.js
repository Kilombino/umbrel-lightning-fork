// Private offers (no node id, offer_issuer_id left out): making one, the
// node's refusals, a node too old to make one, and whether payers can reach
// one, against a stub of the lnd service.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const Module = require("module");

process.env.NODE_PATH = path.join(__dirname, "..");
Module._initPaths();

const { LndError, ValidationError } = require("models/errors.js");

const PEER_A = "02" + "aa".repeat(32);
const PEER_B = "03" + "bb".repeat(32);
const NODE = "02" + "cc".repeat(32);

function offer({ id = "01", issuer = "", paths = [PEER_A], active = true } = {}) {
  return {
    offerId: Buffer.from(id.padStart(64, "0"), "hex"),
    bolt12: "lno1test",
    description: "x",
    active,
    issuerId: issuer ? Buffer.from(issuer, "hex") : Buffer.alloc(0),
    numPaths: paths.length,
    pathIntroductionNodes: paths.map((p) => Buffer.from(p, "hex")),
  };
}

const state = { created: [], disabled: [], next: null, channels: [], channelsError: null, offers: [] };
const stub = {
  createOffer: async (req) => {
    state.created.push(req);
    if (state.next instanceof Error) {
      throw state.next;
    }
    return state.next;
  },
  disableOffer: async (id) => {
    state.disabled.push(id);
  },
  listOffers: async () => ({ offers: state.offers }),
  getNodeInfo: async (pubkey) => ({ node: { alias: pubkey === PEER_A ? "alpha" : "" } }),
  getOpenChannels: async () => {
    if (state.channelsError) {
      throw state.channelsError;
    }
    return state.channels;
  },
};
const lndPath = require.resolve("services/lnd.js");
require.cache[lndPath] = { id: lndPath, filename: lndPath, loaded: true, exports: stub };

const logic = require("logic/offers.js");

function reset() {
  Object.assign(state, { created: [], disabled: [], next: null, channels: [], channelsError: null, offers: [] });
}

test("a private offer asks the node to leave the node id out", async () => {
  reset();
  state.next = { offer: offer(), created: true };
  const res = await logic.createOffer({ description: "x", private: true });
  assert.equal(state.created[0].noIssuerId, true);
  assert.equal(res.offer.private, true);
  assert.deepEqual(res.offer.pathPeers, [PEER_A]);

  state.next = { offer: offer({ issuer: NODE, paths: [] }), created: true };
  const plain = await logic.createOffer({ description: "y" });
  assert.equal(state.created[1].noIssuerId, false);
  assert.equal(plain.offer.private, false);
});

test("the node's refusals read as sentences", async () => {
  reset();
  const refusal = (details) =>
    new LndError("Unable to create offer", { code: 3, details });

  state.next = refusal("an offer without the node id needs blinded paths, and none could be built");
  await assert.rejects(logic.createOffer({ description: "x", private: true }), (err) => {
    assert.ok(err instanceof ValidationError);
    assert.match(err.message, /needs a channel with a peer/);
    return true;
  });

  state.next = refusal("an offer without the node id needs the node key on this node to sign its invoices, not on a remote signer");
  await assert.rejects(logic.createOffer({ description: "x", private: true }), /remote signer/);
});

test("a node too old for private offers: the offer it made is disabled", async () => {
  reset();
  state.next = { offer: offer({ id: "07", issuer: NODE, paths: [] }), created: true };
  await assert.rejects(logic.createOffer({ description: "x", private: true }), /Update Lightning Fork/);
  assert.deepEqual(state.disabled, ["07".padStart(64, "0")]);

  // One that already existed, which the user may be using, is left alone.
  state.next = { offer: offer({ id: "08", issuer: NODE, paths: [] }), created: false };
  await assert.rejects(logic.createOffer({ description: "x", private: true }), /Update Lightning Fork/);
  assert.equal(state.disabled.length, 1);
});

test("whether payers can reach a private offer", async () => {
  reset();
  state.offers = [
    offer({ id: "01", paths: [PEER_A] }),
    offer({ id: "02", paths: [PEER_B] }),
    offer({ id: "03", paths: [PEER_A, PEER_B] }),
    offer({ id: "04", paths: [] }),
    offer({ id: "05", issuer: NODE, paths: [] }),
  ];
  // offer 04 has paths the node doesn't name by peer.
  state.offers[3].numPaths = 1;
  state.channels = [
    { remotePubkey: PEER_A, active: false },
    { remotePubkey: PEER_B, active: true },
  ];
  let offers = await logic.listOffers(false);
  assert.deepEqual(offers.map((o) => o.reach), ["offline", "ok", "ok", "unknown", ""]);
  assert.equal(offers[0].pathPeerAlias, "alpha", "named in the warning");
  assert.equal(offers[1].pathPeerAlias, undefined, "no warning, no lookup");

  state.channels = [{ remotePubkey: PEER_B, active: false }];
  offers = await logic.listOffers(false);
  assert.deepEqual(offers.map((o) => o.reach), ["closed", "offline", "offline", "unknown", ""]);

  state.channelsError = new Error("down");
  offers = await logic.listOffers(false);
  assert.deepEqual(offers.map((o) => o.reach), ["unknown", "unknown", "unknown", "unknown", ""]);
});
