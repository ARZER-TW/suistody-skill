#!/usr/bin/env node
import { initSuistody, getOwnerCaps, getOwnedVaults } from "@suistody/core";

const ownerAddress = process.argv[2];
if (!ownerAddress) {
  console.error(JSON.stringify({ ok: false, error: "Usage: list-vaults.mjs <owner_address>" }));
  process.exit(1);
}

const PACKAGE_ID =
  process.env.PACKAGE_ID ||
  "0x2475f6cb526ee358db80fa3addc01647f4f016e537a4edbeb8cb24a07364a49e";
const NETWORK = process.env.SUI_NETWORK || "testnet";

initSuistody({ packageId: PACKAGE_ID, network: NETWORK });

try {
  const ownerCaps = await getOwnerCaps(ownerAddress);
  if (ownerCaps.length === 0) {
    console.log(JSON.stringify({ ok: true, network: NETWORK, vaults: [] }));
    process.exit(0);
  }

  const capMap = new Map();
  for (const cap of ownerCaps) capMap.set(cap.vaultId, cap.id);

  const vaults = await getOwnedVaults(ownerAddress);
  const out = vaults.map((v) => ({
    vaultId: v.id,
    ownerCapId: capMap.get(v.id) ?? "unknown",
    balanceSUI: (Number(v.balance) / 1e9).toFixed(4),
    status: v.paused ? "Paused" : "Active",
    policy: {
      maxBudgetSUI: (Number(v.policy.maxBudget) / 1e9).toFixed(4),
      maxPerTxSUI: (Number(v.policy.maxPerTx) / 1e9).toFixed(4),
      cooldownSeconds: Number(v.policy.cooldownMs) / 1000,
      expiresAt: new Date(Number(v.policy.expiresAt)).toISOString(),
      allowedActions: v.policy.allowedActions,
    },
    stats: {
      totalSpentSUI: (Number(v.totalSpent) / 1e9).toFixed(4),
      txCount: Number(v.txCount),
    },
  }));

  console.log(
    JSON.stringify({ ok: true, network: NETWORK, owner: ownerAddress, count: out.length, vaults: out })
  );
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
}
