import { getAddress, type Address, type PublicClient, type WalletClient } from "viem";
import {
  ArlV5PoolClient,
  decodeArlV5NativeSwapReceipt,
  giwaSepoliaArlV5NativeRouter,
  TAMM_GIWA_SEPOLIA_WETH,
  type ArlV5Deployment,
} from "@ammora-protocol/sdk";
import { CHAIN_ID } from "./chain.ts";

/**
 * $tAMM trades in an ARL V5 compounding pool (tAMM/WETH) created by the V5 factory that the SDK
 * itself pins in `giwaSepoliaArlV5NativeRouter.factory`. That pool is not in the auto-route
 * aggregation catalog, so IzSwap reaches it through the SDK's own V5 clients:
 *   - `ArlV5PoolClient` verifies the factory / implementation / controller / vault / token policy /
 *     fee policy runtime code and wiring, the pool's clone code, factory membership and fee policy,
 *     all at one mined block, before every quote or plan;
 *   - `planNativeSwapExactIn` routes ETH in/out through `giwaSepoliaArlV5NativeRouter` (pinned in the
 *     SDK), after checking the router's runtime hash and wiring, that its execution registry admits
 *     this exact pool, and that its token policy allows router trading for tAMM and WETH.
 * The SDK has no built-in V5 catalog, so the pins below were read on-chain from the SDK-pinned
 * factory (poolImplementation / feeController / feeVault / tokenPolicyRegistry / feePolicy getters),
 * hashed from live runtime code, and every contract is source-verified on the GIWA explorer.
 * Start blocks are each contract's creation block on the explorer.
 */
export const TAMM_V5_POOL = getAddress("0x1EF92A6a9BB4bBed2b385Dd5E688F88e7965BCf8");

export const TAMM_V5_CATALOG: ArlV5Deployment = {
  schemaVersion: 1,
  abiVersion: "arl-public-v5.1",
  chainId: CHAIN_ID,
  revision: "izswap-giwa-sepolia-tamm-v5-20261119",
  contracts: {
    factory: { address: getAddress(giwaSepoliaArlV5NativeRouter.factory), runtimeCodeHash: "0xb1d6bafe3ae8d33cd7ef6644f8d4aba6291366de48eda543993e4782c2b29fb4", startBlock: 36388500n },
    implementation: { address: "0x13bF46FF9d0aEc90f32766205859117475b0FA1C", runtimeCodeHash: "0x9c3dd430818667536993f73183f6942282faa7a43f52eecd3fa6bba3c1bbe6ea", startBlock: 36388500n },
    controller: { address: "0x4Dd884649Fb2DAB27B918cd3e875Cf934a6fFc78", runtimeCodeHash: "0x4c7476883fdeb3f221460c04136a1fd87d72171a125388a1f261d0635d448f10", startBlock: 36388505n },
    vault: { address: "0x1D296F4cf59B378414ba347bd20bAE49B0DfF04c", runtimeCodeHash: "0x2a8e4fc029cd2bafe85ce509a09b4dc326485c64cc3d7548160e13f5298a8562", startBlock: 36388500n },
    tokenPolicy: { address: "0xcD2b401124cc3C01998147CfB0F52111c2ac7611", runtimeCodeHash: "0xdb5e4bb300c932111ac68fe35f79752b6532217abecd31535ac7e59b06eda010", startBlock: 36388476n },
    feePolicy: { address: "0x268E008734335411816739c5c3091bbF61eD3641", runtimeCodeHash: "0x740e954bc72b72e0c1661ef54399fbbda7bedd0d116c8daf2f16ba42346d58f3", startBlock: 36388482n },
  },
  // Swap only. No liquidity, claim, fee-management or creation actions are enabled in IzSwap.
  capabilities: { version: 1, revision: "izswap-swap-only-1", mode: "active", actions: ["swap"], reason: "IzSwap: ETH <-> tAMM swaps only" },
} satisfies ArlV5Deployment;

export const TAMM_ROUTER = giwaSepoliaArlV5NativeRouter;
export const TAMM_WETH = getAddress(TAMM_GIWA_SEPOLIA_WETH);

/**
 * Before a wallet is connected the plan still needs a funded caller for the SDK's balance check.
 * Quotes use accounts that always hold the input asset: WETH (holds ETH) for buys and the pool
 * itself (holds tAMM) for sells. The real plan is re-made with the user's address before signing.
 */
const QUOTE_CALLER = { buy: TAMM_WETH, sell: TAMM_V5_POOL } as const;

export type TammSide = "buy" | "sell";
export type TammPlan = Awaited<ReturnType<ArlV5PoolClient["planNativeSwapExactIn"]>> & { side: TammSide; amountIn: bigint; caller: Address };

export const tammPool = (client: PublicClient) => new ArlV5PoolClient(client, () => TAMM_V5_CATALOG, TAMM_V5_POOL);

export const planTamm = async (
  client: PublicClient,
  p: { side: TammSide; amountIn: bigint; slippageBps: number; account?: Address | null; deadlineSeconds?: number },
): Promise<TammPlan> => {
  const caller = p.account ?? QUOTE_CALLER[p.side];
  const block = await client.getBlock({ blockTag: "latest" });
  const plan = await tammPool(client).planNativeSwapExactIn(
    {
      caller,
      recipient: caller,
      asset: p.side === "buy" ? "native-in" : "native-out",
      amount: p.amountIn,
      slippageBps: p.slippageBps,
      deadline: block.timestamp + BigInt(p.deadlineSeconds ?? 600),
      ...(p.side === "buy" && p.account ? { nativeGasReserve: 20_000_000_000_000n } : {}),
    } as Parameters<ArlV5PoolClient["planNativeSwapExactIn"]>[0],
    TAMM_ROUTER,
    block.number,
  );
  return { ...plan, side: p.side, amountIn: p.amountIn, caller };
};

export type TammStatus =
  | { type: "approval-requested"; amount: bigint }
  | { type: "approval-submitted" | "approval-confirmed"; hash: `0x${string}` }
  | { type: "simulated" }
  | { type: "swap-submitted"; hash: `0x${string}` }
  | { type: "swap-confirmed"; hash: `0x${string}`; blockNumber: bigint };

/**
 * Execute with the user's own wallet: re-plan for the connected account (fresh block, real balance),
 * send the SDK's exact approval (sells only, spender = the pinned native router, never the pool),
 * re-plan again, eth_call-simulate the swap, then ask the wallet to sign it.
 */
export const executeTamm = async (
  client: PublicClient,
  wallet: WalletClient,
  account: Address,
  p: { side: TammSide; amountIn: bigint; slippageBps: number },
  onStatus: (s: TammStatus) => void,
) => {
  let plan = await planTamm(client, { ...p, account });
  const approvals: `0x${string}`[] = [];
  if (plan.approval && plan.approval.transactions.length) {
    onStatus({ type: "approval-requested", amount: plan.approval.amount });
    for (const t of plan.approval.transactions) {
      const hash = await wallet.sendTransaction({ account, chain: wallet.chain, to: t.to, data: t.data, value: t.value });
      onStatus({ type: "approval-submitted", hash });
      const r = await client.waitForTransactionReceipt({ hash });
      if (r.status !== "success") throw new Error("Approval transaction reverted");
      approvals.push(hash);
      onStatus({ type: "approval-confirmed", hash });
    }
    plan = await planTamm(client, { ...p, account });
    if (plan.approval?.transactions.length) throw new Error("Allowance still insufficient after approval; please retry.");
  }
  await client.call({ account, to: plan.transaction.to, data: plan.transaction.data, value: plan.transaction.value });
  onStatus({ type: "simulated" });
  const hash = await wallet.sendTransaction({ account, chain: wallet.chain, to: plan.transaction.to, data: plan.transaction.data, value: plan.transaction.value });
  onStatus({ type: "swap-submitted", hash });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`Swap reverted (${hash})`);
  onStatus({ type: "swap-confirmed", hash, blockNumber: receipt.blockNumber });
  // Exactly one NativePoolSwap event from the pinned router, with the reviewed input and minimum, or null.
  const decoded = decodeArlV5NativeSwapReceipt(receipt, {
    binding: TAMM_ROUTER, pool: TAMM_V5_POOL, sender: account, recipient: account,
    nativeInput: p.side === "buy", exactInput: true, amountIn: p.amountIn, minAmountOut: plan.limit,
  });
  return { plan, hash, approvals, receipt, amountReceived: decoded?.amountOut ?? null };
};
