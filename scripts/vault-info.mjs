#!/usr/bin/env node
import { initSuistody, getVault } from "@suistody/core";

const vaultId = process.argv[2];
if (!vaultId) {
  console.error(JSON.stringify({ ok: false, error: "Usage: vault-info.mjs <vault_id>" }));
  process.exit(1);
}

const PACKAGE_ID =
  process.env.PACKAGE_ID ||
  "0x2475f6cb526ee358db80fa3addc01647f4f016e537a4edbeb8cb24a07364a49e";
const NETWORK = process.env.SUI_NETWORK || "testnet";

initSuistody({ packageId: PACKAGE_ID, network: NETWORK });

try {
  const v = await getVault(vaultId);
  if (!v) {
    console.error(JSON.stringify({ ok: false, error: "Vault not found" }));
    process.exit(1);
  }
  console.log(
    JSON.stringify({
      ok: true,
      network: NETWORK,
      vaultId: v.id,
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
    })
  );
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
}
