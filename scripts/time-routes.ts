/** READ-ONLY timing: route-client build, background pool scan, ETH->GIWA quotes. No keys, no transactions. */
import { createPublicClient, parseEther, formatUnits } from "viem";
import { pacedHttp } from "../src/lib/paced.ts";
import { RPC_URL, giwaSepolia } from "../src/lib/chain.ts";
import { createRouteClient, NATIVE, quote } from "../src/lib/swap.ts";
import { discoverSince, type PoolSnapshot } from "../src/lib/pools.ts";
import snapshotJson from "../src/data/pools.json" with { type: "json" };
const snap = snapshotJson as unknown as PoolSnapshot;
const client = createPublicClient({ chain: giwaSepolia, transport: pacedHttp(RPC_URL) }) as any;
const scanClient = createPublicClient({ chain: giwaSepolia, transport: pacedHttp(RPC_URL, { lane: "low" }) }) as any;
let t0 = Date.now();
const scan = (async () => { const h = (await scanClient.getBlockNumber()) - 12n; const r = await discoverSince(scanClient, BigInt(snap.scannedToBlock) + 1n, h); console.log("scan", ((Date.now() - t0) / 1000).toFixed(1) + "s", "blocks", h - BigInt(snap.scannedToBlock), "new", r.length); })();
const { routes, aggregationPools } = await createRouteClient(client, snap.pools, snap.tokens);
console.log("routeClient", ((Date.now() - t0) / 1000).toFixed(1) + "s");
const GIWA = aggregationPools.find((p) => snap.tokens[p.baseToken.toLowerCase()]?.symbol === "GIWA")!.baseToken;
for (const v of (process.argv[2] ?? "0.0001,0.01,0.1,1").split(",")) {
  t0 = Date.now();
  try { const q = await quote(routes, { tokenIn: NATIVE, tokenOut: GIWA, amountIn: parseEther(v), slippageBps: 100 }); console.log(`ETH->GIWA ${v}`, "OK", ((Date.now() - t0) / 1000).toFixed(1) + "s", formatUnits(q.expectedAmountOut, snap.tokens[GIWA.toLowerCase()]!.decimals)); }
  catch (e: any) { console.log(`ETH->GIWA ${v}`, "ERR", ((Date.now() - t0) / 1000).toFixed(1) + "s", e?.code, String(e?.shortMessage ?? e?.message).slice(0, 300)); }
}
await scan;
