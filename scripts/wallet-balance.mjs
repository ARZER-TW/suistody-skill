#!/usr/bin/env node
import { initSuistody, getSuiClient } from "@suistody/core";

const address = process.argv[2];
if (!address) {
  console.error(JSON.stringify({ ok: false, error: "Usage: wallet-balance.mjs <address>" }));
  process.exit(1);
}

const PACKAGE_ID =
  process.env.PACKAGE_ID ||
  "0x2475f6cb526ee358db80fa3addc01647f4f016e537a4edbeb8cb24a07364a49e";
const NETWORK = process.env.SUI_NETWORK || "testnet";

initSuistody({ packageId: PACKAGE_ID, network: NETWORK });

try {
  const client = getSuiClient();
  const balance = await client.getBalance({ owner: address });
  const sui = Number(balance.totalBalance) / 1e9;
  console.log(
    JSON.stringify({
      ok: true,
      address,
      network: NETWORK,
      totalBalanceMist: balance.totalBalance,
      totalBalanceSUI: sui.toFixed(4),
      coinObjectCount: balance.coinObjectCount,
    })
  );
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
}
