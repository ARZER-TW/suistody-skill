#!/usr/bin/env node
/**
 * agent-ensure-wallet
 * ───────────────────
 * Ensure a Privy TEE Sui wallet exists for this Pieverse instance.
 * Creates one lazily on first call, reuses it on subsequent calls.
 * Also reports which Suistody vaults have authorized this agent.
 *
 * Output JSON schema (stdout):
 *   {
 *     ok: true,
 *     isNew: boolean,             // true if wallet was created this call
 *     agent: {
 *       address: string,          // 0x + 64 hex — this is what user copies to Dashboard
 *       walletId: string,
 *       network: "testnet" | "mainnet"
 *     },
 *     managedVaults: [            // vaults that have authorized this agent
 *       {
 *         vaultId: string,
 *         agentCapId: string,
 *         balanceSUI: string,
 *         status: "Active" | "Paused",
 *         policy: { maxBudgetSUI, maxPerTxSUI, cooldownSeconds, expiresAt, allowedActions }
 *       },
 *       ...
 *     ],
 *     nextSteps: string[],        // human-readable guidance for the LLM to relay
 *     userMessage: string         // one-liner summary for the LLM to open with
 *   }
 *
 * Error JSON schema:
 *   {
 *     ok: false,
 *     error: string,              // technical category (e.g. "privy_auth_failed")
 *     userMessage: string,        // friendly message for the LLM to relay
 *     details?: string
 *   }
 */

import { PrivyClient } from "@privy-io/node";
import {
  initSuistody,
  getAgentCaps,
  getVault,
} from "@suistody/core";
import { getConfig, getSuistodyDefaults } from "../lib/config-loader.mjs";
import { ensureWallet } from "../lib/agent-state.mjs";

// ─── Error shorthand ────────────────────────────────────────────────────────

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

// ─── Main ───────────────────────────────────────────────────────────────────

async function main() {
  // 1. Load config
  let appId, appSecret, packageId, network;
  try {
    appId = getConfig("PRIVY_APP_ID");
    appSecret = getConfig("PRIVY_APP_SECRET");
    const defaults = getSuistodyDefaults();
    packageId = defaults.packageId;
    network = defaults.network;
  } catch (err) {
    errorOut(
      "config_missing",
      "Suistody agent is not configured yet. Please set PRIVY_APP_ID and PRIVY_APP_SECRET in the Suistody skill's config fields (Pieverse Web UI → My Skills → Suistody → Edit).",
      err.message
    );
  }

  initSuistody({ packageId, network });

  // 2. Construct Privy client
  const privyClient = new PrivyClient({
    appId,
    appSecret,
  });

  // 3. Ensure wallet exists (lazy-create if first time)
  let privyWallet, isNew, recovered;
  try {
    const result = await ensureWallet(privyClient, network);
    privyWallet = result.privyWallet;
    isNew = result.isNew;
    recovered = result.recovered;
  } catch (err) {
    const m = err.message || "";
    if (m.includes("401") || m.toLowerCase().includes("unauthor")) {
      errorOut(
        "privy_auth_failed",
        "Your Privy credentials look invalid. Please verify PRIVY_APP_ID and PRIVY_APP_SECRET in the skill config.",
        m
      );
    }
    if (m.includes("429") || m.toLowerCase().includes("rate")) {
      errorOut(
        "privy_rate_limited",
        "Privy API rate limit hit. Please try again in a minute.",
        m
      );
    }
    errorOut(
      "privy_error",
      "Could not create or verify the agent wallet. Please try again.",
      m
    );
  }

  // 4. Fetch managed vaults (AgentCaps held by this Privy address)
  let managedVaults = [];
  try {
    const agentCaps = await getAgentCaps(privyWallet.address);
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
        });
      } catch {
        // Skip caps whose vault can't be fetched (may have been deleted)
      }
    }
  } catch (err) {
    // Non-fatal: we can still report the wallet even if vault lookup fails
    managedVaults = [];
  }

  // 5. Compose guidance for the LLM
  const nextSteps = [];
  let userMessage;

  if (isNew) {
    nextSteps.push(
      `Share the agent address with the user and tell them to visit https://suistody-dashboard.vercel.app`
    );
    nextSteps.push(
      `In the Dashboard they should: (a) connect their Sui wallet, (b) create or select a vault, (c) authorize ${privyWallet.address} as agent`
    );
    nextSteps.push(
      `After authorizing, the user can come back and ask the agent to operate on the vault`
    );
    userMessage = `Created your Suistody AI agent on Privy TEE. The agent address is ${privyWallet.address}. To let it operate on a vault, authorize this address in the Dashboard.`;
  } else if (managedVaults.length === 0) {
    if (recovered) {
      nextSteps.push(
        `State was missing; recovered existing Privy wallet ${privyWallet.walletId} (no vaults authorized yet)`
      );
    }
    nextSteps.push(
      `Remind the user to authorize ${privyWallet.address} as agent on at least one vault via the Dashboard`
    );
    userMessage = `Your Suistody agent is at ${privyWallet.address} (${network}), but no vault has authorized it yet. Visit the Dashboard to authorize.`;
  } else {
    if (recovered) {
      nextSteps.push(
        `Reconnected to existing Privy wallet ${privyWallet.walletId}`
      );
    }
    userMessage = `Your Suistody agent at ${privyWallet.address} currently manages ${managedVaults.length} vault${managedVaults.length === 1 ? "" : "s"}.`;
  }

  // 6. Emit result
  console.log(
    JSON.stringify(
      {
        ok: true,
        isNew,
        recovered,
        agent: {
          address: privyWallet.address,
          walletId: privyWallet.walletId,
          network: privyWallet.network,
        },
        managedVaults,
        nextSteps,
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
    "Something unexpected went wrong. Please try again.",
    err.stack || err.message
  );
});
