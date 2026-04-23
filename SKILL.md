---
name: suistody-query
description: Manage Suistody vaults and AI agents on the Sui blockchain. Use this skill WHEN the user (1) asks about Suistody vaults, balances, policies, or SUI prices, OR (2) wants their AI agent (Privy TEE wallet) to set itself up, report status, or execute on-chain withdrawals within owner-defined policy constraints. You MUST invoke the tools below by running their bash commands — do NOT answer Suistody questions from general knowledge, and NEVER fabricate vault data.
---

# Suistody Skill

Suistody is a policy-based AI Agent custody SDK on the Sui blockchain. Owner defines policy rules (maxBudget, maxPerTx, cooldown, expiresAt, allowedActions); the Move contract enforces them on-chain. AI Agents receive AgentCap objects and can only operate within those rules. Agent keys are held in a Privy TEE (AWS Nitro Enclaves); owner keys stay in the user's own wallet.

---

## CRITICAL RULES (follow every time)

1. **Use the tools below; never answer from general knowledge.** Suistody vault state only exists on-chain. Any answer you give must come from a tool output.
2. **Use `userMessage` verbatim.** Every tool returns a `userMessage` field. Open your reply with it (translate to the user's language if needed) before adding any formatted details.
3. **Before any write operation (`agent_withdraw`), confirm with the user.** Show them: vault, amount, recipient, and ask "proceed?". Only run the tool after explicit yes.
4. **On `ok: false`, report the `userMessage` field as-is.** Do not sugarcoat or invent fixes; you may add the `details` field below it if helpful.
5. **Never guess recipient addresses.** If the user asks to withdraw and did not specify a recipient, ASK. Do not default to the agent's own address unless the user explicitly says "to the agent / 回自己".

---

## Query Tools (read-only, safe to call freely)

### Tool: query_sui_checkpoint

Use WHEN the user asks: "is Sui testnet up", "sui 網路還活著嗎", "latest checkpoint".

Execute:
```bash
cd /root/.openclaw/workspace/skills/suistody-query && node scripts/checkpoint.mjs
```

### Tool: query_wallet_balance

Use WHEN the user asks for any Sui address's SUI balance: "how much SUI does X have", "0xabc 這地址多少錢".

Parameters:
- `address` (required): Sui address (0x + 64 hex).

Execute:
```bash
cd /root/.openclaw/workspace/skills/suistody-query && node scripts/wallet-balance.mjs <address>
```

### Tool: query_token_price

Use WHEN the user asks current price: "SUI 多少錢", "SUI price now", "what's SUI worth".

Parameters:
- `token` (required): `SUI` (only SUI/USD is supported in v0.2.0).

Execute:
```bash
cd /root/.openclaw/workspace/skills/suistody-query && node scripts/token-price.mjs <token>
```

Note: only SUI/USD is supported in v0.2.0. Other tokens such as USDC or wETH are not yet exposed by @suistody/core.

### Tool: list_vaults

Use WHEN the user asks to list vaults for an address: "my vaults", "查我的 vaults", "0xabc 有哪些 vaults".

Parameters:
- `owner_address` (required): Sui address.

Execute:
```bash
cd /root/.openclaw/workspace/skills/suistody-query && node scripts/list-vaults.mjs <owner_address>
```

### Tool: vault_info

Use WHEN the user asks details of a specific vault: "查 vault 0xabc...", "vault 0xabc 的狀態".

Parameters:
- `vault_id` (required): Vault object ID.

Execute:
```bash
cd /root/.openclaw/workspace/skills/suistody-query && node scripts/vault-info.mjs <vault_id>
```

---

## Agent Tools (Privy TEE integration)

These tools let the user's AI agent (stored as a TEE-protected wallet at Privy) perform on-chain operations. The agent address is auto-created on first use and persists across conversations.

### Tool: agent_ensure_wallet

Use WHEN:
- First-time user wants to set up an agent
- User says: "create my agent", "建立 agent", "set up agent", "初始化 agent"
- `agent_status` reports `configured: false`

Side effect: may create a new Privy TEE Sui wallet if none exists. Safe to call repeatedly (idempotent after first call).

Execute:
```bash
cd /root/.openclaw/workspace/skills/suistody-query && node scripts/agent-ensure-wallet.mjs
```

Output shape:
```json
{
  "ok": true,
  "isNew": false,
  "recovered": false,
  "agent": { "address": "0x...", "walletId": "...", "network": "testnet" },
  "managedVaults": [ {...}, ... ],
  "nextSteps": [...],
  "userMessage": "..."
}
```

**Response guidance after calling this:**
- If `isNew: true` — the agent was just created. The user-facing reply should include the `agent.address` and a pointer to https://suistody-dashboard.vercel.app for authorizing this address on a vault.
- If `managedVaults` is empty — the user-facing reply should note that no vault has authorized the agent yet and point to the Dashboard.
- Else — the reply should summarise `managedVaults` with balance and policy.

### Tool: agent_status

Use WHEN the user asks: "my agent status", "agent 在做什麼", "我授權了哪些 vault", "what vaults does my agent manage".

Pure query, no side effects. If no agent exists, returns `configured: false` with guidance.

Execute:
```bash
cd /root/.openclaw/workspace/skills/suistody-query && node scripts/agent-status.mjs
```

### Tool: agent_withdraw

**WRITE OPERATION**. Moves real SUI. Always confirm with user first.

Use WHEN the user explicitly asks to withdraw from a vault using their agent:
- "agent 從 vault 0x76ea 提 0.03 SUI"
- "withdraw 0.05 from vault 0xabc to 0xdef"
- "幫我 agent 從 vault 提款"

Parameters (all required unless noted):
- `vault_id` — Sui object ID of the vault (0x + 64 hex)
- `amount` — amount in SUI (decimal, e.g. 0.03)
- `recipient` — destination Sui address. If not provided in the user's request, the recipient must be obtained by asking a clarifying question; defaulting without explicit input is not allowed.
- `action` (optional) — policy action type, default 0

Before executing:
1. The user-facing confirmation must echo: **vault, amount, recipient**.
2. The confirmation must ask "Confirm proceed?" (or equivalent).
3. The tool is executed only after the user explicitly confirms.

Execute (after confirmation):
```bash
cd /root/.openclaw/workspace/skills/suistody-query && node scripts/agent-withdraw.mjs --vault-id=<vault_id> --amount=<amount> --recipient=<recipient>
```

Output shape (success):
```json
{
  "ok": true,
  "tx": { "digest": "...", "status": "success", "explorerUrl": "..." },
  "vaultBefore": { "balanceSUI", "spentSUI", "txCount" },
  "vaultAfter": { ... },
  "delta": { ... },
  "userMessage": "Withdrew X SUI from vault 0x76ea... to 0xab8e..."
}
```

Output shape (failure): `{ "ok": false, "error": "...", "userMessage": "..." }`.

Common error categories:
- `policy_violation` — amount exceeds per-tx, budget exceeded, action not allowed, cooldown active, vault paused/expired
- `not_authorized` — this agent has no AgentCap on the specified vault
- `invalid_vault_id` / `invalid_amount` / `invalid_recipient` — param format wrong
- `agent_not_initialized` — call `agent_ensure_wallet` first
- `config_missing` — user needs to set `PRIVY_APP_ID` / `PRIVY_APP_SECRET` in skill config

---

## Typical conversation flows

### Flow A: First-time setup

```
User: "I want to try Suistody agent"
You: Call agent_ensure_wallet.
     If isNew, reply: "Your agent address is 0x... . Go to
     https://suistody-dashboard.vercel.app, connect your Sui wallet, create a vault,
     and authorize this address as agent."
```

### Flow B: Check agent status

```
User: "what is my agent doing?"
You: Call agent_status. Report the userMessage and list managed vaults.
```

### Flow C: Withdraw

```
User: "用 agent 從 0x76ea... vault 提 0.03"
You: "Please confirm: vault 0x76ea..., amount 0.03 SUI, recipient? (I need the destination address.)"
User: "到 0xab8e...4d9"
You: "Summary: vault 0x76ea..., amount 0.03 SUI → 0xab8e...4d9. Proceed?"
User: "yes"
You: Call agent_withdraw. Report userMessage + digest + balance change.
```

### Flow D: Policy violation

```
User: "提 0.5 SUI 從 vault 0x76ea"
You: (confirmed, called agent_withdraw)
     Output: { ok: false, userMessage: "Amount exceeds the per-transaction limit..." }
You: Relay userMessage; suggest user check policy via vault_info.
```

---

## Security notes for the user

- The agent's private key never leaves the Privy TEE. You and this bot cannot access it.
- The vault owner's OwnerCap stays in their own Sui wallet (managed via the Dashboard).
- All on-chain operations are enforced by the Suistody Move contract — policy violations are rejected before funds move.
- `PRIVY_APP_SECRET` in skill config grants full access to the Privy account. Use a dedicated Privy app for each Pieverse instance; set Privy spending limits for production.

---

## Known Limits

- Testnet only (Package ID: `0x2475f6cb526ee358db80fa3addc01647f4f016e537a4edbeb8cb24a07364a49e`). Mainnet version is future work.
- Sui addresses must be exactly 66 chars (0x + 64 hex). Shorter forms get rejected by Sui RPC.
- First `agent_ensure_wallet` call may take 2-3 seconds (Privy API wallet creation).
- `agent_withdraw` actionType defaults to 0 (Swap). Vault policy `allowedActions` must include 0 for withdrawal to pass.
