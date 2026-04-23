#!/usr/bin/env node
const RPC = process.env.SUI_RPC_URL || "https://fullnode.testnet.sui.io/";

const res = await fetch(RPC, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "sui_getLatestCheckpointSequenceNumber",
    params: [],
  }),
});

if (!res.ok) {
  console.error(JSON.stringify({ ok: false, error: `HTTP ${res.status}` }));
  process.exit(1);
}

const data = await res.json();
console.log(
  JSON.stringify({
    ok: true,
    network: RPC.includes("testnet") ? "testnet" : RPC.includes("mainnet") ? "mainnet" : "custom",
    checkpoint: data.result,
  })
);
