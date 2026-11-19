/**
 * READ-ONLY live check against the public GIWA Sepolia RPC.
 * Uses the exact same createRouteClient()/quote() code path as the browser UI.
 * It never creates or uses a private key and never sends a transaction.
 *
 *   npm run verify:quote
 */
import { createPublicClient, formatUnits, parseEther, type Address } from "viem";
import { TAMM_TOKEN_DECIMALS, TAMM_TOKEN_SYMBOL } from "@ammora-protocol/sdk";
import { pacedHttp } from "../src/lib/paced.ts";
import { RPC_URL, giwaSepolia, WETH } from "../src/lib/chain.ts";
import { createRouteClient, NATIVE, quote } from "../src/lib/swap.ts";
import { TAMM_ADDRESS } from "../src/lib/tokens.ts";
import { planTamm, TAMM_V5_POOL } from "../src/lib/tamm-v5.ts";
import type { PoolSnapshot } from "../src/lib/pools.ts";
import snapshotJson from "../src/data/pools.json" with { type: "json" };

const snapshot = snapshotJson as unknown as PoolSnapshot;
const client = createPublicClient({ chain: giwaSepolia, transport: pacedHttp(RPC_URL, 80) });
const chainId = await client.getChainId();
if (chainId !== giwaSepolia.id) throw new Error(`wrong chain ${chainId}`);

const { routes, verificationBlock, aggregationPools, directPools } = await createRouteClient(client, snapshot.pools, snapshot.tokens);
console.log(`chain ${chainId}, verificationBlock ${verificationBlock}, aggregation curves ${aggregationPools.length}, direct pools ${directPools.length}`);

const sym = (a: Address) => (a === NATIVE ? "ETH" : snapshot.tokens[a.toLowerCase()]?.symbol ?? a);
const dec = (a: Address) => (a === NATIVE ? 18 : a.toLowerCase() === TAMM_ADDRESS.toLowerCase() ? TAMM_TOKEN_DECIMALS : snapshot.tokens[a.toLowerCase()]?.decimals ?? 18);

const GIWA_TOKEN = aggregationPools.find((p) => snapshot.tokens[p.baseToken.toLowerCase()]?.symbol === "GIWA")?.baseToken ?? aggregationPools[0]!.baseToken;

const results: unknown[] = [];
const run = async (label: string, tokenIn: Address, tokenOut: Address, amountIn: bigint) => {
  try {
    const q = await quote(routes, { tokenIn, tokenOut, amountIn, slippageBps: 100 });
    const line = {
      label, ok: true,
      tokenIn: `${sym(tokenIn)} ${tokenIn}`, tokenOut: `${sym(tokenOut)} ${tokenOut}`,
      amountIn: `${formatUnits(amountIn, dec(tokenIn))} ${sym(tokenIn)}`,
      expectedOut: `${formatUnits(q.expectedAmountOut, dec(tokenOut))} ${sym(tokenOut)}`,
      minimumOut_1pct: `${formatUnits(q.minimumAmountOut, dec(tokenOut))} ${sym(tokenOut)}`,
      provider: q.providerId, executionTarget: q.executionTarget,
      hops: q.hops.map((h) => `${h.model}:${h.pool}`), approvals: q.approvals.length,
      quoteBlock: q.quoteBlockNumber.toString(),
    };
    results.push(line); console.log(JSON.stringify(line, null, 1));
    return q;
  } catch (e: any) {
    const line = { label, ok: false, code: e?.code, message: (e?.shortMessage ?? e?.message ?? String(e)).slice(0, 200), details: e?.details };
    results.push(line); console.log(JSON.stringify(line, (_, v) => (typeof v === "bigint" ? v.toString() : v), 1));
    return null;
  }
};

const fwd = await run(`ETH -> ${sym(GIWA_TOKEN)}`, NATIVE, GIWA_TOKEN, parseEther("0.0001"));
if (fwd) await run(`${sym(GIWA_TOKEN)} -> ETH (reverse)`, GIWA_TOKEN, NATIVE, fwd.expectedAmountOut / 2n);
await run(`WETH -> ${sym(GIWA_TOKEN)}`, WETH, GIWA_TOKEN, parseEther("0.0001"));
await run(`ETH -> ${TAMM_TOKEN_SYMBOL} via aggregation router (expected: blocked by aggregation token policy)`, NATIVE, TAMM_ADDRESS, parseEther("0.0001"));

// tAMM goes through the SDK's ArlV5PoolClient + pinned V5 native router instead (same code as the UI).
const tamm = async (label: string, side: "buy" | "sell", amountIn: bigint) => {
  try {
    const p = await planTamm(client, { side, amountIn, slippageBps: 100 });
    const inDec = side === "buy" ? 18 : TAMM_TOKEN_DECIMALS, outDec = side === "buy" ? TAMM_TOKEN_DECIMALS : 18;
    const inSym = side === "buy" ? "ETH" : TAMM_TOKEN_SYMBOL, outSym = side === "buy" ? TAMM_TOKEN_SYMBOL : "ETH";
    let simulated: string = "skipped (sell needs the caller's router allowance)";
    if (side === "buy") {
      // eth_call only: the quote caller (the WETH contract) holds ETH, so the router call can be simulated without any key.
      await client.call({ account: p.caller, to: p.transaction.to, data: p.transaction.data, value: p.transaction.value, blockNumber: p.blockNumber });
      simulated = "eth_call OK";
    }
    const line = { label, ok: true, pool: TAMM_V5_POOL, router: p.native.router, amountIn: `${formatUnits(amountIn, inDec)} ${inSym}`,
      expectedOut: `${formatUnits(p.quotedAmount, outDec)} ${outSym}`, minimumOut_1pct: `${formatUnits(p.limit, outDec)} ${outSym}`,
      quoteBlock: p.blockNumber.toString(), simulated };
    results.push(line); console.log(JSON.stringify(line, null, 1));
    return p;
  } catch (e: any) {
    const line = { label, ok: false, code: e?.code, message: (e?.shortMessage ?? e?.message ?? String(e)).slice(0, 200) };
    results.push(line); console.log(JSON.stringify(line, null, 1));
    return null;
  }
};
const buy = await tamm(`ETH -> ${TAMM_TOKEN_SYMBOL} (ARL V5 pool, SDK native router)`, "buy", parseEther("0.0001"));
await tamm(`${TAMM_TOKEN_SYMBOL} -> ETH (ARL V5 pool, SDK native router)`, "sell", buy ? buy.quotedAmount : 10_000n);
console.log("No transaction was sent. No private key was used.");
