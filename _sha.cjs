const path = require("path");
const m = require("./host-bridge/manifestDigest.js");
const dir = path.join(__dirname, "host-bridge");
console.log("bridgeSourceSha256 =", m.computeBridgeSourceSha256(dir));
console.log("protocolContractSha256 =", m.computeProtocolContractSha256(dir));
