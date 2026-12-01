// Running a bridge from this node: the operator's Bridge page. Everything is
// read from or done through Lightning Fork's bridge and, when Lightning Fork
// runs it, the bridge's SHA256 Lightning node (see logic/bridgeOperator.js).
const express = require("express");

const bridgeOperator = require("logic/bridgeOperator.js");
const bridgeSwitch = require("logic/bridgeSwitch.js");
const { ValidationError } = require("models/errors.js");
const stepUp = require("logic/stepUp.js");
const { createJsonErrorHandler } = require("middlewares/jsonErrors.js");

const router = express.Router();
const logic = () => bridgeOperator.instance();

const handle = (fn) => async (req, res, next) => {
  try {
    res.json(await fn(req, res));
  } catch (error) {
    next(error);
  }
};

const body = (req) => req.body || {};

// Whatever the bridge's state: a node that has not turned it on gets
// {enabled: false} and the page explains how. A node that does not answer
// gets {unavailable: sentence}, still a 200: the page shows the sentence and
// keeps asking, and the dashboard's GET helper drops an error's body.
router.get("/", handle(async () => {
  try {
    return await logic().overview();
  } catch (error) {
    // The switch still, so a bridge that keeps Lightning Fork from starting
    // can be turned off from here.
    const toggle = await bridgeSwitch.instance().info().catch(() => null);
    return {
      enabled: null,
      toggle,
      unavailable: error instanceof ValidationError && error.statusCode !== 503
        ? error.message
        : "Lightning Fork is not answering about the bridge yet. It may be starting up.",
    };
  }
}));

// On Umbrel, the switch: {enabled: true|false}. Restarts Lightning Fork.
router.post("/enabled", handle((req) => bridgeSwitch.instance().set(body(req).enabled, body(req).node === undefined ? null : body(req).node)));

// On Umbrel, whether the bridge also pays BLAKE2b invoices for BTC (SHA256):
// {toBLAKE2b: true|false}. Restarts Lightning Fork while the bridge is on.
router.post("/directions", handle((req) => bridgeSwitch.instance().setDirections(body(req).toBLAKE2b)));

// On Umbrel, the fees: {fee, feeToSHA256, feeToBLAKE2b} (fractions; the last
// two null for the fee). Restarts Lightning Fork while the bridge is on.
router.post("/pricing", handle((req) => bridgeSwitch.instance().setPricing(body(req))));

// On Umbrel, how the price is read when Tor cannot: {feedFallback: "off" |
// "direct" | "socks5://host:port"}. Restarts Lightning Fork while the bridge
// is on.
router.post("/feed-fallback", handle((req) => bridgeSwitch.instance().setFeedFallback(body(req).feedFallback)));

// A JSON number only: a form post (which a page elsewhere could make) carries
// strings.
router.post("/rate", handle((req) => {
  if (typeof body(req).rate !== "number") {
    throw new ValidationError("The rate is how much BTC (SHA256) one BTCB2 buys: a positive number such as 0.00483.", 400);
  }
  return logic().setRate(body(req).rate);
}));

router.post("/sha256/address", handle(() => logic().depositAddress()));
// JSON numbers only, as /rate: a form post from a page elsewhere carries
// strings, and this one spends the SHA256 node's coins.
router.post("/sha256/channel", handle((req) => {
  const { peer, amountSat, fundMax } = body(req);
  if (typeof peer !== "string" || (fundMax !== true && typeof amountSat !== "number")) {
    throw new ValidationError("Give the peer as text and the amount as a number of sats, or fundMax.", 400);
  }
  return logic().openChannel({ peer, amountSat, fundMax: fundMax === true });
}));

router.get("/sha256/channels", handle(() => logic().channels()));
// JSON types only, as /sha256/channel.
router.post("/sha256/channels/close", handle((req) => {
  const { channelPoint, force = false, satPerVbyte } = body(req);
  if (typeof channelPoint !== "string" || typeof force !== "boolean" || (satPerVbyte !== undefined && typeof satPerVbyte !== "number")) {
    throw new ValidationError("Give the channel point as text, force as true or false, and any fee rate as a number.", 400);
  }
  return logic().closeChannel({ channelPoint, force, satPerVbyte });
}));
router.post("/sha256/withdraw", handle((req) => {
  const { address, amountSat, sendAll = false, satPerVbyte } = body(req);
  if (typeof address !== "string" || typeof sendAll !== "boolean" ||
    (!sendAll && typeof amountSat !== "number") ||
    (satPerVbyte !== undefined && typeof satPerVbyte !== "number")) {
    throw new ValidationError("Give the address as text, and the amount and any fee rate as numbers.", 400);
  }
  return logic().withdraw({ address, amountSat, sendAll, satPerVbyte });
}));

// The SHA256 node's recovery phrase. A POST, and only when the request says
// it knows what it is asking for, so a stray GET or a prefetch never puts it
// on a screen.
router.post("/sha256/recovery", handle(async (req) => {
  if (body(req).confirm !== true) {
    throw new ValidationError("Confirm that you want the recovery phrase shown.", 400);
  }
  await stepUp.requirePassword(body(req).password, "show the recovery phrase");
  return logic().recoveryPhrase();
}));

// The SHA256 node's channel backup, for restoring its channels anywhere.
// Encrypted with that node's seed, as every lnd channel backup is.
router.get("/sha256/channel-backup", async (req, res, next) => {
  try {
    const backup = await logic().channelBackup();
    res.set("Content-Type", "application/octet-stream");
    res.set("Content-Disposition", "attachment; filename=\"sha256-node-channel.backup\"");
    res.send(backup);
  } catch (error) {
    next(error);
  }
});

// A participant's code is a credential that outlasts this session: the
// dashboard password is asked again, as for a macaroon.
router.post("/participants", handle(async (req) => {
  await stepUp.requirePassword(body(req).password, "invite a participant");
  return logic().issueCode(body(req).label);
}));
router.delete("/participants/:rootKeyId", handle((req) => logic().revokeCode(req.params.rootKeyId)));

// While the bridge is on, its SHA256 node is kept reading what was chosen,
// whether or not this page is open: soon after start (a restore, a
// reinstalled node), then every few minutes (Bitcoin Knots switched chain).
// Nothing happens on a node that does not bridge, or on StartOS.
// Every Umbrel install: a chosen node can be uninstalled, leaving the list
// empty and the SHA256 node pointed at nothing.
if (process.env.DASHBOARD_PLATFORM !== "startos") {
  const keep = () => bridgeSwitch.instance().reconcile().catch(() => {});
  setTimeout(keep, 30 * 1000).unref();
  setInterval(keep, 5 * 60 * 1000).unref();
}

router.use(createJsonErrorHandler("bridge"));

module.exports = router;
