/** Read-only launchpad verification: simulate Config registration (all fee presets),
 * simulate a token launch under Config #10, and read one live curve's graduation view.
 * Sends nothing; needs no key. Run: npx tsx scripts/verify-launchpad.ts */
import { createPublicClient, http, type Address } from "viem";
import { giwaSepolia, RPC_URL } from "../src/lib/chain.ts";
import { LAUNCH, OWNER_FEE_PRESETS, readCurve } from "../src/lib/launchpad.ts";
import {
  buildCreateAmmoraV4Launch,
  getAmmoraV4ConfigAtBlock,
  planCreateAmmoraV4Config,
} from "@ammora-protocol/sdk";
import snapshot from "../src/data/pools.json" with { type: "json" };

const client = createPublicClient({ chain: giwaSepolia, transport: http(RPC_URL) });
const operator = "0x3195c3F94154364E897711e501e104f40D8e23fb" as Address;
const block = await client.getBlockNumber();
console.log("block", block.toString(), "registry", LAUNCH.configRegistry, "factory", LAUNCH.factory);

const template = await getAmmoraV4ConfigAtBlock(client as any, LAUNCH.configRegistry, 10n, block);
for (const fee of OWNER_FEE_PRESETS) {
  const config = {
    ...template.config,
    cliffFeeBps: fee,
    partnerRecipient: operator,
    leftoverReceiver: operator,
    liquidityDistribution: { ...template.config.liquidityDistribution, partner: operator },
  };
  const plan = await planCreateAmmoraV4Config(client as any, LAUNCH.configRegistry, config, template.segments, operator, operator);
  console.log(`register config fee ${fee / 100}%: simulation OK, expectedConfigId ${plan.expectedConfigId}`);
}

const launchTx = buildCreateAmmoraV4Launch(
  { name: "IzSwap Test", symbol: "IZT", metadataURI: "", creatorMetadataURI: "", tokenDecimals: template.config.tokenDecimals },
  10n,
  template.config.poolCreationFee,
);
await client.call({ account: operator, to: LAUNCH.factory, data: launchTx.data, value: launchTx.value, blockNumber: block });
console.log("create launch under Config #10: simulation OK, value", launchTx.value.toString());

const dbc = (snapshot as any).pools.find((p: any) => p.model === "dbc" && p.registered);
const view = await readCurve(client as any, dbc.pool);
console.log("curve", dbc.pool, view.statusLabel, `progress ${view.progressBps / 100}%`, `fee ${view.currentFeeBps / 100}%`, "config", view.configId.toString());
console.log("ALL LAUNCHPAD CHECKS PASSED (read-only, nothing sent)");
