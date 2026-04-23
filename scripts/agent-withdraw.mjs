#!/usr/bin/env node
/**
 * agent-withdraw
 * ──────────────
 * Agent uses Privy TEE to withdraw SUI from a Suistody vault within policy.
 *
 * Usage:
 *   node scripts/agent-withdraw.mjs \
 *     --vault-id=0x<64hex> \
 *     --amount=0.03 \
 *     --recipient=0x<64hex>
 *
 * Flags:
 *   --vault-id   Required. The Suistody vault object ID.
 *   --amount     Required. Amount in SUI (decimal, e.g. 0.03).
 *   --recipient  Required. Destination Sui address.
 *   --action     Optional. Policy action type (default 0 = SWAP).
 *
 * Output JSON:
 *   Success:
 *     {
 *       ok: true,
 *       tx: { digest, status, explorerUrl },
 *       vaultBefore, vaultAfter, delta,
 *       userMessage
 *     }
 *   Failure (policy, config, sign, broadcast):
 *     { ok: false, error, userMessage, details? }
 */

import { PrivyClient } from "@privy-io/node";
import {
  SuiJsonRpcClient,
  getJsonRpcFullnodeUrl,
} from "@mysten/sui/jsonRpc";
import {
  initSuistody,
  buildAgentWithdraw,
  getVault,
  getAgentCaps,
} from "@suistody/core";
import { getConfig, getSuistodyDefaults } from "../lib/config-loader.mjs";
import { getState } from "../lib/agent-state.mjs";
import { createPrivySuiSigner } from "../lib/privy-sui-signer.mjs";

// ─── Abort code → human translation ─────────────────────────────────────────
const ABORT_CODES = {
  1: { tech: "E_VAULT_PAUSED", human: "Vault is paused. Owner must resume it first." },
  2: { tech: "E_VAULT_EXPIRED", human: "Vault policy has expired. Owner must update the policy." },
  3: { tech: "E_ACTION_NOT_ALLOWED", human: "This action type is not allowed by the vault policy." },
  4: { tech: "E_INSUFFICIENT_BALANCE", human: "Vault balance is insufficient." },
  5: { tech: "E_COOLDOWN_ACTIVE", human: "Cooldown still active after the previous agent operation." },
  6: { tech: "E_BUDGET_EXCEEDED", human: "Amount would exceed the vault's total budget cap." },
  7: { tech: "E_AMOUNT_EXCEEDS_MAX_PER_TX", human: "Amount exceeds the per-transaction limit set by vault policy." },
  8: { tech: "E_AGENT_CAP_INVALID", human: "AgentCap is no longer valid (revoked or not matching this vault)." },
};

function humaniseAbort(err, digest) {
  const move =
    err?.executionError?.MoveAbort ??
    err?.cause?.FailedTransaction?.status?.error?.MoveAbort ??
    err?.cause?.FailedTransaction?.effects?.status?.error?.MoveAbort;
  if (move) {
    const info = ABORT_CODES[Number(move.abortCode)] ?? {
      tech: `UNKNOWN_ABORT_${move.abortCode}`,
      human: `Rejected by contract (abort code ${move.abortCode}).`,
    };
    return {
      tech: info.tech,
      human: info.human,
      abortCode: Number(move.abortCode),
      function: move.location?.functionName,
      digest,
    };
  }
  return null;
}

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

// ─── Arg parsing ────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = {};
  for (const a of argv.slice(2)) {
    const m = a.match(/^--([^=]+)=(.*)$/);
    if (m) args[m[1]] = m[2];
    else if (a.startsWith("--")) args[a.slice(2)] = true;
  }
  return args;
}

function isValidSuiAddress(addr) {
  return typeof addr === "string" && /^0x[a-fA-F0-9]{64}$/.test(addr);
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main() {
  const args = parseArgs(process.argv);

  // Validate vault_id
  const vaultId = args["vault-id"] ?? args["vault"];
  if (!isValidSuiAddress(vaultId)) {
    errorOut(
      "invalid_vault_id",
      `The vault ID must be a 66-character hex string (0x + 64). Got: ${vaultId || "(missing)"}`
    );
  }

  // Validate amount
  const amountSui = Number(args["amount"]);
  if (!Number.isFinite(amountSui) || amountSui <= 0 || amountSui > 1_000_000) {
    errorOut(
      "invalid_amount",
      `Amount must be a positive number in SUI (e.g. 0.03). Got: ${args["amount"] || "(missing)"}`
    );
  }
  const amountMist = BigInt(Math.floor(amountSui * 1e9));

  // Validate recipient
  let recipient = args["recipient"];
  if (!recipient) {
    // Try OWNER_SUI_ADDRESS fallback from config
    recipient = getConfig("OWNER_SUI_ADDRESS", { optional: true });
  }
  if (!isValidSuiAddress(recipient)) {
    errorOut(
      "invalid_recipient",
      "Recipient address is required and must be a 66-char hex Sui address. The user must specify where to send the funds."
    );
  }

  // Action type (default 0 = SWAP)
  const actionType = Number(args["action"] ?? 0);
  if (!Number.isInteger(actionType) || actionType < 0 || actionType > 255) {
    errorOut("invalid_action", `Action type must be a small non-negative integer. Got: ${args["action"]}`);
  }

  // Load Privy config
  let appId, appSecret;
  try {
    appId = getConfig("PRIVY_APP_ID");
    appSecret = getConfig("PRIVY_APP_SECRET");
  } catch (err) {
    errorOut(
      "config_missing",
      "Suistody agent is not configured yet. Set PRIVY_APP_ID and PRIVY_APP_SECRET in the skill config first.",
      err.message
    );
  }

  // Load agent state (must have Privy wallet)
  const state = getState();
  if (!state?.privyWallet?.walletId) {
    errorOut(
      "agent_not_initialized",
      "Your Suistody agent has not been initialized yet. Call the agent_ensure_wallet tool first.",
      "agent-state file is empty or missing privyWallet"
    );
  }

  // Init Suistody + clients
  const { packageId, network } = getSuistodyDefaults();
  initSuistody({ packageId, network });
  const suiClient = new SuiJsonRpcClient({
    url: getJsonRpcFullnodeUrl(network),
  });
  const privyClient = new PrivyClient({ appId, appSecret });
  const signer = createPrivySuiSigner({
    privyClient,
    suiClient,
    walletId: state.privyWallet.walletId,
    pubkeyWithFlag: state.privyWallet.pubkeyWithFlag,
    address: state.privyWallet.address,
  });

  // Find AgentCap for this vault
  let agentCapId;
  try {
    const caps = await getAgentCaps(state.privyWallet.address);
    const match = caps.find((c) => c.vaultId === vaultId);
    if (!match) {
      errorOut(
        "not_authorized",
        `Your agent is not authorized to operate on vault ${vaultId}. Ask the vault owner to authorize this address in the Dashboard.`,
        `Queried ${caps.length} AgentCaps for ${state.privyWallet.address}; none match vault ${vaultId}`
      );
    }
    agentCapId = match.id;
  } catch (err) {
    errorOut(
      "sui_query_failed",
      "Could not look up agent authorizations on Sui. Please try again.",
      err.message
    );
  }

  // Capture vault state before
  let before;
  try {
    before = await getVault(vaultId);
    if (!before) {
      errorOut(
        "vault_not_found",
        `Vault ${vaultId} does not exist on ${network}.`
      );
    }
  } catch (err) {
    errorOut("sui_query_failed", "Could not fetch vault state.", err.message);
  }

  // Build PTB
  const txForDry = buildAgentWithdraw({
    vaultId,
    agentCapId,
    amount: amountMist,
    actionType,
    recipientAddress: recipient,
  });

  // Dry-run first to catch policy violations without spending gas
  try {
    const dry = await signer.dryRun(txForDry);
    const st = dry.effects?.status?.status;
    if (st !== "success") {
      const abort = humaniseAbort({ executionError: { MoveAbort: dry.effects?.status?.error?.MoveAbort } });
      errorOut(
        "policy_violation",
        abort?.human ?? "This operation was rejected during simulation. Likely a policy violation.",
        { rawError: dry.effects?.status?.error, abort }
      );
    }
  } catch (err) {
    const abort = humaniseAbort(err);
    if (abort) {
      errorOut(
        "policy_violation",
        abort.human,
        abort
      );
    }
    errorOut(
      "dryrun_failed",
      "Simulation failed before broadcasting. Please try again or check the vault status.",
      err.message
    );
  }

  // Sign + broadcast
  const txForSend = buildAgentWithdraw({
    vaultId,
    agentCapId,
    amount: amountMist,
    actionType,
    recipientAddress: recipient,
  });

  let result;
  try {
    result = await signer.signAndExecute(txForSend);
  } catch (err) {
    const abort = humaniseAbort(err, err.digest);
    if (abort) {
      errorOut("execution_aborted", abort.human, abort);
    }
    errorOut(
      "broadcast_failed",
      "Transaction signing or broadcasting failed. Please retry.",
      err.message
    );
  }

  if (result.status !== "success") {
    errorOut(
      "tx_failed",
      `Transaction ${result.digest} failed on-chain. See explorer for details.`,
      result.effects?.status?.error
    );
  }

  // Capture vault state after (wait briefly for finalization)
  await new Promise((r) => setTimeout(r, 2500));
  let after;
  try {
    after = await getVault(vaultId);
  } catch {
    // non-fatal
  }

  const fmt = (v) => ({
    balanceSUI: (Number(v.balance) / 1e9).toFixed(4),
    spentSUI: (Number(v.totalSpent) / 1e9).toFixed(4),
    txCount: Number(v.txCount),
  });
  const b = fmt(before);
  const a = after ? fmt(after) : null;
  const delta = a
    ? {
        balanceSUI: (Number(a.balanceSUI) - Number(b.balanceSUI)).toFixed(4),
        spentSUI: (Number(a.spentSUI) - Number(b.spentSUI)).toFixed(4),
        txCount: a.txCount - b.txCount,
      }
    : null;

  const explorerUrl = `https://suiscan.xyz/${network}/tx/${result.digest}`;
  const shortVault = vaultId.slice(0, 10) + "...";
  const shortRecipient = recipient.slice(0, 10) + "...";
  const userMessage = a
    ? `Withdrew ${amountSui} SUI from vault ${shortVault} to ${shortRecipient}. Vault balance: ${a.balanceSUI} SUI (from ${b.balanceSUI}). Digest: ${result.digest}.`
    : `Withdrew ${amountSui} SUI from vault ${shortVault} to ${shortRecipient}. Digest: ${result.digest}. (Post-state fetch failed; re-query with agent_status to see updated balance.)`;

  console.log(
    JSON.stringify(
      {
        ok: true,
        tx: {
          digest: result.digest,
          status: result.status,
          explorerUrl,
        },
        vaultId,
        agentCapId,
        amount: { sui: amountSui, mist: amountMist.toString() },
        recipient,
        vaultBefore: b,
        vaultAfter: a,
        delta,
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
    "Something unexpected went wrong during the withdrawal. Please try again.",
    err.stack || err.message
  );
});
