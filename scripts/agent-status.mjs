#!/usr/bin/env node
/**
 * agent-status
 * ────────────
 * Pure query: what's the current state of this user's Suistody AI agent?
 *
 * No side effects. Does not create wallets, does not write state.
 * If no agent has been set up yet, returns a friendly message directing the
 * LLM to suggest running agent_ensure_wallet.
 *
 * Output JSON schema (stdout):
 *   Case A — agent exists:
 *     {
 *       ok: true,
 *       configured: true,
 *       agent: { address, walletId, network },
 *       managedVaults: [...],                     // same shape as agent-ensure-wallet
 *       summary: {
 *         vaultCount: number,
 *         totalManagedBalanceSUI: string,         // sum across all managed vaults
 *         activeVaultCount: number,
 *         pausedVaultCount: number
 *       },
 *       userMessage: string
 *     }
 *
 *   Case B — agent not yet configured:
 *     {
 *       ok: true,
 *       configured: false,
 *       userMessage: "No Suistody agent configured yet.",
 *       nextSteps: ["Run agent_ensure_wallet to set up your agent"]
 *     }
 *
 *   Case C — error:
 *     { ok: false, error, userMessage, details? }
 */

import {
  initSuistody,
  getAgentCaps,
  getVault,
} from "@suistody/core";
import { getSuistodyDefaults } from "../lib/config-loader.mjs";
import { getState } from "../lib/agent-state.mjs";

function errorOut(error, userMessage, details) {
  console.log(
    JSON.stringify({
      ok: false,
      error,
      userMessage,
      details,
    })
  );
  process.exit(1);
}

async function main() {
  // 1. Read local state (no Privy API call — pure query)
  let state;
  try {
    state = getState();
  } catch (err) {
    errorOut(
      "state_corrupt",
      "Local agent state file appears to be corrupt. Please run agent_ensure_wallet to rebuild it.",
      err.message
    );
  }

  // Case B — no agent yet
  if (!state?.privyWallet?.walletId) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          configured: false,
          userMessage:
            "No Suistody agent has been set up yet. Use agent_ensure_wallet first.",
          nextSteps: [
            "Call the agent_ensure_wallet tool to create or recover your AI agent wallet",
          ],
        },
        null,
        2
      )
    );
    return;
  }

  // 2. Init Suistody SDK for on-chain queries
  const { packageId, network } = getSuistodyDefaults();
  initSuistody({ packageId, network });

  // 3. Query all AgentCaps held by this agent address
  let agentCaps;
  try {
    agentCaps = await getAgentCaps(state.privyWallet.address);
  } catch (err) {
    errorOut(
      "sui_query_failed",
      "Could not query Sui network for agent authorizations. Please try again.",
      err.message
    );
  }

  // 4. Expand each AgentCap into vault details
  const managedVaults = [];
  for (const cap of agentCaps) {
    try {
      const v = await getVault(cap.vaultId);
      if (!v) continue;
      managedVaults.push({
        vaultId: v.id,
        agentCapId: cap.id,
        balanceSUI: (Number(v.balance) / 1e9).toFixed(4),
        status: v.paused ? "Paused" : "Active",
        policy: {
          maxBudgetSUI: (Number(v.policy.maxBudget) / 1e9).toFixed(4),
          maxPerTxSUI: (Number(v.policy.maxPerTx) / 1e9).toFixed(4),
          cooldownSeconds: Number(v.policy.cooldownMs) / 1000,
          expiresAt: new Date(Number(v.policy.expiresAt)).toISOString(),
          allowedActions: v.policy.allowedActions,
        },
        remainingBudgetSUI: (
          Number(v.policy.maxBudget - v.totalSpent) / 1e9
        ).toFixed(4),
        totalSpentSUI: (Number(v.totalSpent) / 1e9).toFixed(4),
        txCount: Number(v.txCount),
      });
    } catch {
      // Skip caps whose vault can't be fetched
    }
  }

  // 5. Compute summary stats
  const totalBalance = managedVaults.reduce(
    (sum, v) => sum + Number(v.balanceSUI),
    0
  );
  const activeCount = managedVaults.filter((v) => v.status === "Active").length;
  const pausedCount = managedVaults.filter((v) => v.status === "Paused").length;

  // 6. Compose user-facing message
  let userMessage;
  if (managedVaults.length === 0) {
    userMessage = `Your Suistody agent at ${state.privyWallet.address} has no authorized vaults yet. Visit https://suistody-dashboard.vercel.app to authorize it on a vault.`;
  } else {
    const paused = pausedCount > 0 ? ` (${pausedCount} paused)` : "";
    userMessage = `Your Suistody agent manages ${managedVaults.length} vault${managedVaults.length === 1 ? "" : "s"} on ${state.privyWallet.network}${paused}. Total managed balance: ${totalBalance.toFixed(4)} SUI.`;
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        configured: true,
        agent: {
          address: state.privyWallet.address,
          walletId: state.privyWallet.walletId,
          network: state.privyWallet.network,
        },
        managedVaults,
        summary: {
          vaultCount: managedVaults.length,
          totalManagedBalanceSUI: totalBalance.toFixed(4),
          activeVaultCount: activeCount,
          pausedVaultCount: pausedCount,
        },
        userMessage,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  errorOut(
    "unexpected_error",
    "Something went wrong while reading agent status. Please try again.",
    err.stack || err.message
  );
});
