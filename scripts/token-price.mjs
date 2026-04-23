#!/usr/bin/env node
import { initSuistody, getSuiUsdPrice } from "@suistody/core";

const token = (process.argv[2] || "SUI").toUpperCase();

const PACKAGE_ID =
  process.env.PACKAGE_ID ||
  "0x2475f6cb526ee358db80fa3addc01647f4f016e537a4edbeb8cb24a07364a49e";
const NETWORK = process.env.SUI_NETWORK || "testnet";

initSuistody({ packageId: PACKAGE_ID, network: NETWORK });

// Supported tokens in @suistody/core v0.4.0
const SUPPORTED = {
  SUI: getSuiUsdPrice,
  // Future: add helpers for USDC, wETH, etc. when core exposes them
};

if (!SUPPORTED[token]) {
  console.error(
    JSON.stringify({
      ok: false,
      error: `Token "${token}" is not supported yet. Supported: ${Object.keys(SUPPORTED).join(", ")}.`,
    })
  );
  process.exit(1);
}

try {
  const data = await SUPPORTED[token]({ network: NETWORK });
  console.log(
    JSON.stringify({
      ok: true,
      token,
      pair: `${token}/USD`,
      network: NETWORK,
      price: data.price,
      confidence: data.confidence,
      publishTime: data.publishTime,
      source: "Pyth Network (Hermes)",
    })
  );
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
}
