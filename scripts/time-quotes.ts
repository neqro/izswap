/** READ-ONLY timing check of tAMM plans against the public RPC. No keys, no transactions. */
import { createPublicClient, parseEther, parseUnits, formatUnits } from "viem";
import { pacedHttp } from "../src/lib/paced.ts";
import { RPC_URL, giwaSepolia } from "../src/lib/chain.ts";
import { planTamm } from "../src/lib/tamm-v5.ts";
let calls = 0;
const base = pacedHttp(RPC_URL);
const counting: typeof base = (p) => { const t = base(p); const r = t.request; return { ...t, request: (a: any) => { calls++; return r(a); } } as any; };
const client = createPublicClient({ chain: giwaSepolia, transport: counting }) as any;
const head = await client.getBlockNumber(); console.log("head", head);
const go = async (side: "buy" | "sell", amt: bigint, label: string) => {
  const t0 = Date.now(); calls = 0;
  try { const p = await planTamm(client, { side, amountIn: amt, slippageBps: 100 });
    console.log(label, "OK", ((Date.now() - t0) / 1000).toFixed(1) + "s", calls, "calls", "out", formatUnits(p.quotedAmount, side === "buy" ? 6 : 18));
  } catch (e: any) { console.log(label, "ERR", ((Date.now() - t0) / 1000).toFixed(1) + "s", calls, "calls", e?.code, String(e?.shortMessage ?? e?.message).slice(0, 300)); }
};
for (const a of process.argv.slice(2)) { const [s, v] = a.split(":"); await go(s as any, s === "buy" ? parseEther(v!) : parseUnits(v!, 6), a); }
