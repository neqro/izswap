import type { Address, Hash, PublicClient, WalletClient } from "viem";
import {
  AmmoraV4LaunchCurveClient,
  buildCreateAmmoraV4Launch,
  getAmmoraV4ConfigAtBlock,
  giwaSepoliaAutoRouteDeployment,
  parseAmmoraV4ConfigCreatedReceipt,
  parseAmmoraV4LaunchCreatedReceipt,
  planCreateAmmoraV4Config,
  type AmmoraV4Config,
} from "@ammora-protocol/sdk";

/**
 * IzSwap Launchpad (Ammora Builder Program, GIWA Sepolia testnet).
 *
 * The operator registers their own launch Config once: we clone the economics of
 * the reviewed test profile (Config #10: 9 decimals, 2B supply, 0.0005 WETH
 * graduation threshold, concentrated migration) and point the Partner fee /
 * leftover / LP recipients at the operator's own wallet. The owner fee preset
 * (cliffFeeBps 100/150/200 = 1%/1.5%/2%) is the only economics knob exposed;
 * every preset was simulation-checked against the live registry.
 * Creators then launch tokens under that Config; traders buy/sell on the
 * bonding curve through the existing IzSwap route client. Every transaction is
 * previewed (plan + simulate) and signed in the user's own wallet. No custody.
 */
export const LAUNCH = giwaSepoliaAutoRouteDeployment.contracts.launch;
export const TEMPLATE_CONFIG_ID = 10n;
export const OWNER_FEE_PRESETS = [100, 150, 200] as const;

export type LaunchpadPreview = {
  lines: string[];
  send: () => Promise<Hash>;
};

const cloneConfig = (template: AmmoraV4Config, operator: Address, ownerFeeBps: number): AmmoraV4Config => ({
  ...template,
  cliffFeeBps: ownerFeeBps,
  partnerRecipient: operator,
  leftoverReceiver: operator,
  liquidityDistribution: { ...template.liquidityDistribution, partner: operator },
});

/** Step 1 (operator, once): preview + register the IzSwap launch Config. */
export const previewRegisterConfig = async (
  client: PublicClient,
  wallet: WalletClient,
  operator: Address,
  ownerFeeBps: number,
): Promise<LaunchpadPreview & { expectedConfigId: bigint }> => {
  const block = await client.getBlockNumber();
  const template = await getAmmoraV4ConfigAtBlock(client, LAUNCH.configRegistry, TEMPLATE_CONFIG_ID, block);
  if (!template.enabled) throw new Error("Template Config #10 is disabled; refusing to clone it.");
  const config = cloneConfig(template.config, operator, ownerFeeBps);
  const plan = await planCreateAmmoraV4Config(client, LAUNCH.configRegistry, config, template.segments, operator, operator);
  return {
    expectedConfigId: plan.expectedConfigId,
    lines: [
      `Registry ${LAUNCH.configRegistry}`,
      `Config owner / Partner fee recipient: ${operator}`,
      `Owner fee preset: ${ownerFeeBps / 100}% (cliffFeeBps ${ownerFeeBps})`,
      `Token: ${config.tokenDecimals} decimals, supply ${(config.totalSupply / 10n ** BigInt(config.tokenDecimals)).toLocaleString("en-US")}`,
      `Graduation threshold: ${Number(config.migrationQuoteThreshold) / 1e18} WETH net quote reserve → concentrated pool`,
      `Pool creation fee: ${config.poolCreationFee} wei`,
      `Expected Config ID: ${plan.expectedConfigId} (final ID comes from the receipt)`,
      `Simulation at block ${plan.asOfBlock}: OK. Value: 0 ETH + gas.`,
    ],
    send: async () => {
      const hash = await wallet.sendTransaction({
        account: operator,
        to: plan.transaction.to,
        data: plan.transaction.data,
        value: plan.transaction.value ?? 0n,
      } as any);
      const receipt = await client.waitForTransactionReceipt({ hash });
      const created = parseAmmoraV4ConfigCreatedReceipt(receipt, LAUNCH.configRegistry);
      localStorage.setItem("izswap.launchpad.configId", created.configId.toString());
      localStorage.setItem("izswap.launchpad.ownerFeeBps", String(ownerFeeBps));
      return hash;
    },
  };
};

/** Step 2 (creator): preview + launch a token under a registered Config. */
export const previewCreateLaunch = async (
  client: PublicClient,
  wallet: WalletClient,
  creator: Address,
  configId: bigint,
  name: string,
  symbol: string,
  metadataURI: string,
): Promise<LaunchpadPreview & { onReceipt: (h: Hash) => Promise<{ token: Address; curve: Address }> }> => {
  const block = await client.getBlockNumber();
  const snap = await getAmmoraV4ConfigAtBlock(client, LAUNCH.configRegistry, configId, block);
  if (!snap.enabled) throw new Error(`Config #${configId} is disabled.`);
  const tx = buildCreateAmmoraV4Launch(
    { name, symbol, metadataURI, creatorMetadataURI: metadataURI, tokenDecimals: snap.config.tokenDecimals },
    configId,
    snap.config.poolCreationFee,
  );
  // Simulate from the creator before asking for a signature.
  await client.call({ account: creator, to: LAUNCH.factory, data: tx.data, value: tx.value, blockNumber: block });
  return {
    lines: [
      `Factory ${LAUNCH.factory}`,
      `Config #${configId} (owner ${snap.identity.owner}, owner fee ${snap.config.cliffFeeBps / 100}%)`,
      `Token: ${name} (${symbol}), ${snap.config.tokenDecimals} decimals`,
      `Metadata: ${metadataURI}`,
      `Creator: ${creator}`,
      `Value: ${tx.value} wei (pool creation fee) + gas. Simulation at block ${block}: OK.`,
    ],
    send: () =>
      wallet.sendTransaction({ account: creator, to: LAUNCH.factory, data: tx.data, value: tx.value } as any),
    onReceipt: async (hash) => {
      const receipt = await client.waitForTransactionReceipt({ hash });
      const created = parseAmmoraV4LaunchCreatedReceipt(receipt, LAUNCH.factory);
      return { token: created.token, curve: created.curve };
    },
  };
};

export type CurveView = {
  status: number;
  statusLabel: string;
  currentFeeBps: number;
  quoteReserve: bigint;
  migrationQuoteThreshold: bigint;
  progressBps: number;
  ready: boolean;
  migrated: boolean;
  canonicalPool: Address;
  creator: Address;
  partnerRecipient: Address;
  configId: bigint;
};

const STATUS = ["Not started", "Trading on curve", "Ready to migrate", "Migrated"] as const;

/** Graduation view for one bonding curve (read-only). */
export const readCurve = async (client: PublicClient, curve: Address): Promise<CurveView> => {
  const c = new AmmoraV4LaunchCurveClient(client, curve, {
    launchFactory: LAUNCH.factory,
    feePolicy: LAUNCH.feePolicy,
  });
  const block = await client.getBlockNumber();
  const [state, progress] = await Promise.all([c.getStateAtBlock(block), c.getMigrationProgressAtBlock(block)]);
  return {
    status: state.status,
    statusLabel: STATUS[state.status] ?? `Status ${state.status}`,
    currentFeeBps: state.currentFeeBps,
    quoteReserve: state.quoteReserve,
    migrationQuoteThreshold: state.migrationQuoteThreshold,
    progressBps: progress.progressBps,
    ready: progress.ready,
    migrated: progress.migrated,
    canonicalPool: progress.canonicalPool,
    creator: state.creator,
    partnerRecipient: state.partnerRecipient,
    configId: state.configId,
  };
};

/** Permissionless migration once the curve is ReadyToMigrate. Preview first. */
export const previewMigrate = async (
  client: PublicClient,
  wallet: WalletClient,
  caller: Address,
  curve: Address,
): Promise<LaunchpadPreview> => {
  const c = new AmmoraV4LaunchCurveClient(client, curve, {
    launchFactory: LAUNCH.factory,
    feePolicy: LAUNCH.feePolicy,
  });
  const plan = await c.planMigrate();
  return {
    lines: [
      `Curve ${curve}`,
      `Migration creates the canonical concentrated pool; caller ${caller} pays gas only.`,
      `Planned at block ${plan.asOfBlock}. Value: ${plan.transaction.value ?? 0n} wei + gas.`,
    ],
    send: () =>
      wallet.sendTransaction({
        account: caller,
        to: plan.transaction.to,
        data: plan.transaction.data,
        value: plan.transaction.value ?? 0n,
      } as any),
  };
};
