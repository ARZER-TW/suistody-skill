/**
 * agent-state
 * ───────────
 * Architecture layer: Persistent state management.
 *
 * Stores the Privy Sui wallet associated with this Pieverse instance so that
 * subsequent skill invocations reuse the same agent wallet instead of
 * creating a new one each time.
 *
 * File location: ~/.suistody/agent.json
 *
 * Schema:
 *   {
 *     version: 1,
 *     createdAt: ms epoch,
 *     updatedAt: ms epoch,
 *     privyWallet: {
 *       walletId: string,         // "bruzuikg..."
 *       address: string,          // "0x875d..."
 *       pubkeyWithFlag: string,   // "00b8c12a..." (33 bytes hex, leading byte is flag)
 *       chainType: "sui",
 *       network: "testnet" | "mainnet"
 *     },
 *     lastVaultId?: string        // most recently operated vault (convenience)
 *   }
 *
 * Why our own ~/.suistody/ dir rather than ~/.openclaw/ or ~/.purrfectclaw/:
 *   - Pieverse sync-official-skills.sh may rewrite content under ~/.openclaw/workspace/skills/
 *   - Our own namespace is guaranteed not to conflict with Pieverse infrastructure
 *   - Easy to inspect / back up / reset independently
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const STATE_DIR = path.join(os.homedir(), ".suistody");
const STATE_FILE = path.join(STATE_DIR, "agent.json");
const TMP_FILE = path.join(STATE_DIR, "agent.json.tmp");
const STATE_VERSION = 1;

// ─── Directory setup ────────────────────────────────────────────────────────

function ensureStateDir() {
  if (!fs.existsSync(STATE_DIR)) {
    fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  }
}

// ─── Read ──────────────────────────────────────────────────────────────────

/**
 * Read state. Returns null if no state file exists (first use).
 * Throws if state file is corrupt.
 */
export function getState() {
  if (!fs.existsSync(STATE_FILE)) return null;
  let raw;
  try {
    raw = fs.readFileSync(STATE_FILE, "utf8");
  } catch (err) {
    throw new Error(`Failed to read state file ${STATE_FILE}: ${err.message}`);
  }
  try {
    const state = JSON.parse(raw);
    if (state.version !== STATE_VERSION) {
      throw new Error(
        `State file version mismatch: expected ${STATE_VERSION}, got ${state.version}`
      );
    }
    return state;
  } catch (err) {
    throw new Error(
      `State file corrupt (${STATE_FILE}): ${err.message}. Delete it to reset.`
    );
  }
}

// ─── Write ──────────────────────────────────────────────────────────────────

/**
 * Write state atomically (write-to-tmp then rename).
 */
export function saveState(state) {
  ensureStateDir();
  const stateToWrite = {
    ...state,
    version: STATE_VERSION,
    updatedAt: Date.now(),
  };
  const json = JSON.stringify(stateToWrite, null, 2);
  fs.writeFileSync(TMP_FILE, json, { mode: 0o600 });
  fs.renameSync(TMP_FILE, STATE_FILE);
}

// ─── Privy wallet ensure ────────────────────────────────────────────────────

/**
 * Ensure a Privy Sui wallet exists for this instance.
 *
 * Resolution order:
 *   1. Local state file → verify wallet still exists on Privy side → reuse
 *   2. Privy account already has a Sui wallet → reuse the oldest one (by createdAt)
 *   3. Create a new wallet
 *
 * Step 2 prevents orphan wallet accumulation in the Privy account when
 * local state is cleared or moved.
 *
 * Returns { privyWallet: {...}, isNew: boolean, recovered: boolean }.
 *   - isNew=false, recovered=false: wallet found in local state and verified
 *   - isNew=false, recovered=true:  wallet found in Privy account, state rebuilt
 *   - isNew=true,  recovered=false: wallet newly created via Privy API
 *
 * @param {import("@privy-io/node").PrivyClient} privyClient
 * @param {string} network - "testnet" | "mainnet"
 */
export async function ensureWallet(privyClient, network = "testnet") {
  // Fetch full list of Sui wallets on this Privy account (needed in multiple branches)
  let privySuiWallets = [];
  try {
    const page = await privyClient.wallets().list({ chain_type: "sui" });
    privySuiWallets = Array.isArray(page?.data) ? page.data : (page ?? []);
  } catch {
    // Offline-tolerant: if listing fails, fall back to state-only behaviour
  }

  const existing = getState();

  // 1. Local state → verify against Privy account
  if (
    existing?.privyWallet?.walletId &&
    existing.privyWallet.network === network
  ) {
    const found = privySuiWallets.find?.(
      (w) => w.id === existing.privyWallet.walletId
    );
    if (found) {
      return { privyWallet: existing.privyWallet, isNew: false, recovered: false };
    }
    // Otherwise fall through (wallet gone from Privy side)
  }

  // 2. Privy already has a Sui wallet → recover rather than create orphan
  if (privySuiWallets.length > 0) {
    // Pick the oldest (smallest created_at) for determinism
    const oldest = privySuiWallets.reduce((a, b) =>
      (a.created_at ?? 0) <= (b.created_at ?? 0) ? a : b
    );
    if (!oldest.public_key) {
      throw new Error(
        `Privy Sui wallet ${oldest.id} missing public_key field — unexpected API response`
      );
    }
    const privyWallet = {
      walletId: oldest.id,
      address: oldest.address,
      pubkeyWithFlag: oldest.public_key,
      chainType: "sui",
      network,
    };
    saveState({
      version: STATE_VERSION,
      createdAt: existing?.createdAt ?? oldest.created_at ?? Date.now(),
      privyWallet,
      lastVaultId: existing?.lastVaultId,
    });
    return { privyWallet, isNew: false, recovered: true };
  }

  // 3. Nothing exists; create a new wallet
  const created = await privyClient.wallets().create({ chain_type: "sui" });
  // Re-list to pick up public_key for the newly created wallet
  const pageAfter = await privyClient.wallets().list({ chain_type: "sui" });
  const listAfter = Array.isArray(pageAfter?.data) ? pageAfter.data : pageAfter;
  const full = listAfter?.find?.((w) => w.id === created.id);
  if (!full?.public_key) {
    throw new Error(
      `Privy wallet created (${created.id}) but failed to retrieve public_key via list`
    );
  }

  const privyWallet = {
    walletId: created.id,
    address: created.address,
    pubkeyWithFlag: full.public_key,
    chainType: "sui",
    network,
  };
  saveState({
    version: STATE_VERSION,
    createdAt: existing?.createdAt ?? Date.now(),
    privyWallet,
    lastVaultId: existing?.lastVaultId,
  });
  return { privyWallet, isNew: true, recovered: false };
}

// ─── Convenience ────────────────────────────────────────────────────────────

/**
 * Update lastVaultId (so LLM can default "the vault" to the most recent one).
 */
export function rememberVault(vaultId) {
  const existing = getState();
  if (!existing) return;
  saveState({ ...existing, lastVaultId: vaultId });
}
