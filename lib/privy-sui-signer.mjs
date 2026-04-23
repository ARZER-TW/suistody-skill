/**
 * privy-sui-signer
 * ─────────────────
 * Architecture layer: Privy TEE API + Sui signature composition.
 *
 * Purpose: Given any Sui `Transaction`, sign it with a Privy TEE wallet and
 *          submit to Sui blockchain. Hides all Privy API details and Sui
 *          signature format details from the caller.
 *
 * Usage:
 *   const signer = createPrivySuiSigner({
 *     privyClient,         // PrivyClient instance (from @privy-io/node)
 *     suiClient,           // SuiJsonRpcClient instance (from @mysten/sui/jsonRpc)
 *     walletId,            // Privy wallet ID (e.g. "bruzuikg...")
 *     pubkeyWithFlag,      // hex string from Privy: "00" + 64 hex chars (flag||pubkey)
 *     address,             // Sui address (for pre-send sanity check)
 *   });
 *
 *   const result = await signer.signAndExecute(transaction);
 *   // result = { digest, status, effects, objectChanges }
 *
 *   // Or just dry-run without broadcasting:
 *   const dryRun = await signer.dryRun(transaction);
 */

import { blake2b } from "@noble/hashes/blake2.js";

// ─── Constants ──────────────────────────────────────────────────────────────
const SUI_INTENT_TRANSACTION_DATA = new Uint8Array([0, 0, 0]);
// scope=0 (TransactionData), version=0 (V0), appId=0 (Sui)

const SUI_SIG_FLAG_ED25519 = 0x00;

// ─── Error Types ────────────────────────────────────────────────────────────
export class PrivyError extends Error {
  constructor(message, cause) {
    super(`[Privy] ${message}`);
    this.name = "PrivyError";
    this.cause = cause;
  }
}

export class SuiExecutionError extends Error {
  constructor(message, digest, cause) {
    super(`[Sui Execution] ${message}`);
    this.name = "SuiExecutionError";
    this.digest = digest;
    this.cause = cause;
  }
}

export class SignatureFormatError extends Error {
  constructor(message) {
    super(`[Signature Format] ${message}`);
    this.name = "SignatureFormatError";
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────
function hexToBytes(hex) {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0) {
    throw new SignatureFormatError(`Hex string has odd length: ${clean.length}`);
  }
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.substr(i * 2, 2), 16);
  }
  return bytes;
}

function bytesToBase64(bytes) {
  return Buffer.from(bytes).toString("base64");
}

function bytesToHex(bytes) {
  return "0x" + Buffer.from(bytes).toString("hex");
}

// ─── Core signing logic ─────────────────────────────────────────────────────

/**
 * Compose a Sui signature blob from a Privy-returned 64-byte Ed25519 signature.
 *
 * Sui signature wire format: [flag(1B)] || [signature(64B)] || [pubkey(32B)]
 *
 * @param {string} signatureHex - 64-byte Ed25519 signature, hex-encoded (from Privy rawSign)
 * @param {Uint8Array} pubkeyRaw - 32-byte raw Ed25519 public key
 * @returns {string} base64-encoded Sui signature (97 bytes)
 */
function composeSuiSignature(signatureHex, pubkeyRaw) {
  const sigBytes = hexToBytes(signatureHex);
  if (sigBytes.length !== 64) {
    throw new SignatureFormatError(
      `Expected 64-byte Ed25519 signature from Privy, got ${sigBytes.length}`
    );
  }
  if (pubkeyRaw.length !== 32) {
    throw new SignatureFormatError(
      `Expected 32-byte raw pubkey, got ${pubkeyRaw.length}`
    );
  }

  const blob = new Uint8Array(1 + 64 + 32);
  blob[0] = SUI_SIG_FLAG_ED25519;
  blob.set(sigBytes, 1);
  blob.set(pubkeyRaw, 65);
  return bytesToBase64(blob);
}

/**
 * Compute the Sui transaction digest (Blake2b-256 of intent message).
 */
function computeIntentDigest(bcsBytes) {
  const intentMessage = new Uint8Array(
    SUI_INTENT_TRANSACTION_DATA.length + bcsBytes.length
  );
  intentMessage.set(SUI_INTENT_TRANSACTION_DATA, 0);
  intentMessage.set(bcsBytes, SUI_INTENT_TRANSACTION_DATA.length);
  return blake2b(intentMessage, { dkLen: 32 });
}

// ─── Factory ────────────────────────────────────────────────────────────────

/**
 * Create a signer bound to a specific Privy wallet + Sui client.
 *
 * @param {object} config
 * @param {import("@privy-io/node").PrivyClient} config.privyClient
 * @param {import("@mysten/sui/jsonRpc").SuiJsonRpcClient} config.suiClient
 * @param {string} config.walletId - Privy wallet ID
 * @param {string} config.pubkeyWithFlag - Privy public_key hex (33 bytes = flag + pubkey)
 * @param {string} [config.address] - Sui address (for sanity check)
 */
export function createPrivySuiSigner({
  privyClient,
  suiClient,
  walletId,
  pubkeyWithFlag,
  address,
}) {
  if (!privyClient) throw new Error("privyClient is required");
  if (!suiClient) throw new Error("suiClient is required");
  if (!walletId) throw new Error("walletId is required");
  if (!pubkeyWithFlag) throw new Error("pubkeyWithFlag is required");

  const pubkeyBytes = hexToBytes(pubkeyWithFlag);
  if (pubkeyBytes.length !== 33) {
    throw new SignatureFormatError(
      `pubkeyWithFlag must be 33 bytes (flag + 32B pubkey), got ${pubkeyBytes.length}`
    );
  }
  if (pubkeyBytes[0] !== SUI_SIG_FLAG_ED25519) {
    throw new SignatureFormatError(
      `pubkeyWithFlag flag byte is ${pubkeyBytes[0]}, expected ${SUI_SIG_FLAG_ED25519} (Ed25519)`
    );
  }
  const rawPubkey = pubkeyBytes.slice(1);

  /**
   * Sign a Sui transaction with the Privy TEE wallet.
   *
   * @param {import("@mysten/sui/transactions").Transaction} transaction
   * @returns {Promise<{ bcsBytesBase64: string, signatureBase64: string, digest: string }>}
   */
  async function sign(transaction) {
    // Sanity: set sender if not already
    if (address && !transaction.blockData?.sender) {
      transaction.setSender(address);
    }

    // Step 1: build to BCS
    const bcsBytes = await transaction.build({ client: suiClient });

    // Step 2: compute intent digest
    const digest = computeIntentDigest(bcsBytes);
    const digestHex = bytesToHex(digest);

    // Step 3: call Privy TEE to sign the digest
    let signResp;
    try {
      signResp = await privyClient.wallets().rawSign(walletId, {
        params: { hash: digestHex },
      });
    } catch (err) {
      throw new PrivyError(`rawSign failed: ${err.message}`, err);
    }

    if (!signResp?.signature) {
      throw new PrivyError(
        `rawSign returned no signature: ${JSON.stringify(signResp)}`
      );
    }

    // Step 4: compose Sui signature blob
    const signatureBase64 = composeSuiSignature(signResp.signature, rawPubkey);

    return {
      bcsBytesBase64: bytesToBase64(bcsBytes),
      signatureBase64,
      digest: digestHex,
    };
  }

  /**
   * Sign + submit + wait for result.
   *
   * @param {import("@mysten/sui/transactions").Transaction} transaction
   * @param {object} [options]
   * @param {boolean} [options.showObjectChanges=true]
   * @param {boolean} [options.showEffects=true]
   * @returns {Promise<{ digest: string, status: "success"|"failure", effects: object, objectChanges?: object[], error?: string }>}
   */
  async function signAndExecute(transaction, options = {}) {
    const { showObjectChanges = true, showEffects = true } = options;

    const { bcsBytesBase64, signatureBase64 } = await sign(transaction);

    let result;
    try {
      result = await suiClient.executeTransactionBlock({
        transactionBlock: bcsBytesBase64,
        signature: signatureBase64,
        options: {
          showEffects,
          showObjectChanges,
        },
      });
    } catch (err) {
      throw new SuiExecutionError(
        `executeTransactionBlock failed: ${err.message}`,
        undefined,
        err
      );
    }

    const status = result.effects?.status?.status ?? "unknown";
    if (status === "failure") {
      throw new SuiExecutionError(
        `Transaction failed on-chain: ${result.effects?.status?.error ?? "unknown"}`,
        result.digest
      );
    }

    return {
      digest: result.digest,
      status,
      effects: result.effects,
      objectChanges: result.objectChanges,
    };
  }

  /**
   * Dry-run a transaction without broadcasting. Useful to check gas, effects,
   * and policy compliance before committing.
   */
  async function dryRun(transaction) {
    if (address && !transaction.blockData?.sender) {
      transaction.setSender(address);
    }
    const bcsBytes = await transaction.build({ client: suiClient });
    return suiClient.dryRunTransactionBlock({
      transactionBlock: bytesToBase64(bcsBytes),
    });
  }

  return { sign, signAndExecute, dryRun };
}
