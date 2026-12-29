import "./style.css";
import {
  createPublicClient,
  createWalletClient,
  custom,
  erc20Abi,
  formatUnits,
  getAddress,
  parseUnits,
  type Address,
  type EIP1193Provider,
  type PublicClient,
  type WalletClient,
} from "viem";
import { isAmmoraError, type AmmoraRouteClient, type AmmoraRouteQuote, type SafeSwapStatus } from "@ammora-protocol/sdk";
import { pacedHttp } from "./lib/paced.ts";
import { AMMORA_URL, BRIDGE_URL, CHAIN_ID, EXPLORER_URL, FAUCET_URL, RPC_URL, giwaSepolia } from "./lib/chain.ts";
import { discoverSince, isAggregationToken, isCurveRegistered, readTokenMeta, type PoolSnapshot, type SnapshotPool, type SnapshotToken } from "./lib/pools.ts";
import { createRouteClient, executeSwap, NATIVE, quote as getQuote } from "./lib/swap.ts";
import { buildTokenList, TAMM_ADDRESS, type UiToken } from "./lib/tokens.ts";
import { executeTamm, planTamm, TAMM_ROUTER, TAMM_V5_POOL, type TammPlan, type TammStatus } from "./lib/tamm-v5.ts";
import { LAUNCH, OWNER_FEE_PRESETS, previewCreateLaunch, previewMigrate, previewRegisterConfig, readCurve, type LaunchpadPreview } from "./lib/launchpad.ts";
import snapshotJson from "./data/pools.json";

declare global {
  interface Window { ethereum?: EIP1193Provider & { on?: (e: string, f: (...a: any[]) => void) => void } }
}

const SDK_VERSION = "0.4.4";
const snapshot = snapshotJson as unknown as PoolSnapshot;
/**
 * All reads go to GIWA's public RPC, never to the wallet provider. Two independent lanes:
 * quotes/balances use the high-priority lane; the background pool scan and metadata checks use
 * the low lane of the same rate budget, so they can never queue in front of a quote.
 */
const publicClient = createPublicClient({ chain: giwaSepolia, transport: pacedHttp(RPC_URL, { lane: "high" }) }) as PublicClient;
const bgClient = createPublicClient({ chain: giwaSepolia, transport: pacedHttp(RPC_URL, { lane: "low" }) }) as PublicClient;
const QUOTE_TIMEOUT_MS = 15_000;

// ---------------------------------------------------------------- state
const state = {
  pools: [...snapshot.pools] as SnapshotPool[],
  tokensMeta: { ...snapshot.tokens } as Record<string, SnapshotToken>,
  tokens: [] as UiToken[],
  routes: null as AmmoraRouteClient | null,
  routesReady: false,
  syncedTo: BigInt(snapshot.scannedToBlock),
  account: null as Address | null,
  walletChain: null as number | null,
  wallet: null as WalletClient | null,
  from: NATIVE as Address,
  to: TAMM_ADDRESS as Address,
  amount: "",
  slippageBps: 100,
  quote: null as AmmoraRouteQuote | null,
  /** ETH <-> tAMM goes through the SDK's ARL V5 pool client + pinned native router, not the aggregation router. */
  tammPlan: null as TammPlan | null,
  tammAt: 0,
  quoteErr: "" as string,
  quoting: false,
  /** inputs (pair + amount + slippage + account) the shown quote belongs to */
  quoteKey: "",
  connecting: false,
  busy: false,
  balances: {} as Record<string, bigint>,
  picking: null as "from" | "to" | null,
};
let quoteSeq = 0;
(window as any).__iz = state; // read-only debugging handle
let quoteTimer: number | undefined;

// ---------------------------------------------------------------- helpers
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const tok = (a: Address) => state.tokens.find((t) => t.address.toLowerCase() === a.toLowerCase());
const tx = (h: string) => `<a href="${EXPLORER_URL}/tx/${h}" target="_blank" rel="noopener">${short(h)} ↗</a>`;
const addr = (a: string) => `<a class="mono" href="${EXPLORER_URL}/address/${a}" target="_blank" rel="noopener">${short(a)} ↗</a>`;
const fmt = (v: bigint, d: number, max = 6) => {
  const s = formatUnits(v, d);
  const [i, f = ""] = s.split(".");
  const intPart = Number(i).toLocaleString("en-US");
  const frac = f.slice(0, Number(i) === 0 ? Math.max(max, (f.match(/^0*/)?.[0].length ?? 0) + 3) : max).replace(/0+$/, "");
  return frac ? `${intPart}.${frac}` : intPart;
};
const colorFor = (sym: string) => {
  let h = 0;
  for (const c of sym) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `linear-gradient(135deg, hsl(${h} 70% 55%), hsl(${(h + 50) % 360} 70% 45%))`;
};
const icon = (t?: UiToken) => `<span class="tok-ico" style="background:${t ? colorFor(t.symbol) : "#333"}">${esc((t?.symbol ?? "?").slice(0, 3))}</span>`;

const friendlyError = (e: any): string => {
  const code = e?.code ?? e?.cause?.code;
  const msg = String(e?.shortMessage ?? e?.message ?? e);
  if (code === 4001 || /user rejected|denied|rejected the request/i.test(msg)) return "You rejected the request in your wallet. Nothing was sent.";
  if (code === -32001 || code === -32002 || /already processing|already pending|Already processing connect/i.test(msg)) return "Your wallet already has a connection request open. Open the wallet extension and approve (or reject) it there; quotes keep working meanwhile.";
  if (e?.name === "QuoteTimeout") return "The quote took longer than 15 s (the public GIWA RPC is slow right now). Retrying automatically; you can also press ↻ Refresh.";
  if (/NATIVE_ROUTE_UNAVAILABLE/.test(String(code))) return "The SDK could not verify the tAMM pool's native router at this block (it may be paused or re-pinned), so it refuses to route. Nothing was sent.";
  if (/INSUFFICIENT_BALANCE/.test(String(code))) return "Your balance is too low for this amount (keep a little ETH for gas).";
  if (/PriceOutsideCurve|exceeds.*(liquidity|curve)|curve.*(bound|complete)/i.test(msg)) return "This amount is more than the pool's curve can fill right now. Try a smaller amount.";
  if (isAmmoraError?.(e) || typeof code === "string") {
    if (/UNSUPPORTED_TOKEN/.test(code)) return "This token is not on Ammora's reviewed aggregation allowlist yet, so the SDK refuses to route it. Try another pair.";
    if (/ROUTE_UNAVAILABLE/.test(code)) return "No reviewed Ammora route exists for this pair right now. Try a token with a registered Ammora pool (e.g. GIWA, GWT, SNOT).";
    if (/RPC|FRESHNESS/i.test(code)) return "The GIWA Sepolia RPC is busy or lagging. Please wait a few seconds; the quote will retry.";
    if (/UNVERIFIED/.test(code)) return "The SDK could not verify the deployment at this block. Refresh in a moment.";
    if (/EXPIRED|STALE/.test(code)) return "The quote expired. A fresh one is being fetched.";
  }
  if (/insufficient funds/i.test(msg)) return "Not enough ETH to cover the amount plus gas. Get test ETH from the faucet.";
  if (/rate limit|-32016/i.test(msg)) return "The public GIWA RPC rate-limited us. Retrying shortly.";
  return `${code ? `[${code}] ` : ""}${msg.slice(0, 240)}`;
};

// ---------------------------------------------------------------- render shell
$("app").innerHTML = `
<div class="banner">⚠️ <b>Testnet only.</b> IzSwap runs on GIWA Sepolia (chain ${CHAIN_ID}). Tokens have <b>no real value</b>. Not financial advice.
  Need test ETH? <a href="${FAUCET_URL}" target="_blank" rel="noopener">Faucet</a> · <a href="${BRIDGE_URL}" target="_blank" rel="noopener">Bridge</a></div>
<header>
  <div class="brand"><div class="logo">⇄</div><div>IzSwap<small>Built with the Ammora SDK</small></div></div>
  <div class="hdr-right">
    <span class="pill" id="netPill"><span class="dot" id="netDot"></span><span id="netTxt">GIWA Sepolia</span></span>
    <button class="btn" id="connectBtn">Connect wallet</button>
  </div>
</header>
<nav class="tabs">
  <button class="tab on" id="tabSwap">⇄ Swap</button>
  <button class="tab" id="tabLaunch">🚀 Launchpad</button>
</nav>
<main>
  <section class="card" id="swapCard">
    <div class="card-head"><h2>Swap</h2><button class="icon-btn" id="refreshBtn" title="Refresh quote">↻ Refresh</button></div>
    <div class="field">
      <div class="field-top"><span>You pay</span><span id="fromBal"></span></div>
      <div class="field-mid">
        <input class="amount" id="amountIn" inputmode="decimal" autocomplete="off" placeholder="0.0" />
        <button class="token-btn" id="fromBtn"></button>
      </div>
    </div>
    <div class="flip-wrap"><button class="flip" id="flipBtn" title="Switch direction">↓</button></div>
    <div class="field">
      <div class="field-top"><span>You receive (estimated)</span><span id="toBal"></span></div>
      <div class="field-mid">
        <input class="amount" id="amountOut" placeholder="0.0" readonly />
        <button class="token-btn" id="toBtn"></button>
      </div>
    </div>
    <div class="details" id="details">
      <div class="row"><span>Slippage tolerance</span><span class="slip" id="slip"></span></div>
      <div id="quoteRows"></div>
    </div>
    <button class="btn swap-btn" id="swapBtn" disabled>Loading Ammora routes…</button>
    <div class="msg" id="msg"></div>
    <div class="msg" id="walletMsg"></div>
  </section>
  <section class="card" id="launchCard" hidden>
    <div class="card-head"><h2>Launchpad</h2><span class="badge">Ammora Builder · testnet</span></div>
    <p class="muted lp-intro">Run your own launchpad on GIWA Sepolia: register a launch Config with your owner fee,
    launch tokens on a bonding curve, trade them here, and graduate to a liquidity pool.
    Every step is previewed and signed in your own wallet. No custody, testnet value $0.</p>

    <h3 class="lp-h">1 · Operator Config <span class="muted">(once)</span></h3>
    <div class="row"><span>Owner fee</span><span class="slip" id="lpFee"></span></div>
    <div class="row"><span>Registered Config</span><span id="lpConfigState" class="muted">none yet</span></div>
    <button class="btn swap-btn" id="lpRegisterBtn">Preview Config registration</button>

    <h3 class="lp-h">2 · Launch a token</h3>
    <div class="lp-grid">
      <label>Name<input id="lpName" placeholder="Iz Token" maxlength="48" autocomplete="off" /></label>
      <label>Symbol<input id="lpSymbol" placeholder="IZT" maxlength="12" autocomplete="off" /></label>
      <label class="wide">Metadata URI<input id="lpMeta" placeholder="https://…/metadata.json" autocomplete="off" /></label>
      <label>Config ID<input id="lpConfigId" placeholder="from step 1" inputmode="numeric" autocomplete="off" /></label>
    </div>
    <button class="btn swap-btn" id="lpCreateBtn">Preview token launch</button>

    <div class="details" id="lpPreview" hidden>
      <div class="row"><span><b>Transaction plan</b></span><span class="muted">review before signing</span></div>
      <div id="lpPreviewLines"></div>
      <button class="btn swap-btn" id="lpConfirmBtn">Confirm in wallet</button>
      <button class="icon-btn" id="lpCancelBtn">Cancel</button>
    </div>
    <div class="msg" id="lpMsg"></div>

    <h3 class="lp-h">3 · Bonding curves & graduation</h3>
    <p class="muted lp-intro">Live launch curves discovered by the SDK. Buy/sell routes through the Swap tab;
    open a curve for its graduation progress.</p>
    <input id="lpSearch" placeholder="Search symbol or paste curve/token address" autocomplete="off" />
    <div class="lp-list" id="lpList"></div>
    <div class="details" id="lpCurve" hidden></div>
  </section>
  <aside class="side">
    <div class="card">
      <h3>How it works</h3>
      <p>IzSwap is a static front-end. Quotes and transactions are built in your browser by the
      <a href="https://www.npmjs.com/package/@ammora-protocol/sdk" target="_blank" rel="noopener">Ammora SDK</a> (<span class="mono">@ammora-protocol/sdk@${SDK_VERSION}</span>)
      using its reviewed GIWA Sepolia auto-route catalog. You sign every approval and swap in your own wallet. No backend, no keys, no custody.</p>
      <div class="links">
        <a href="${FAUCET_URL}" target="_blank" rel="noopener">💧 GIWA Faucet<small>Free Sepolia test ETH</small></a>
        <a href="${BRIDGE_URL}" target="_blank" rel="noopener">🌉 GIWA Bridge<small>Sepolia → GIWA Sepolia</small></a>
        <a href="${AMMORA_URL}" target="_blank" rel="noopener">🌊 Ammora<small>Season 2 missions</small></a>
        <a href="${EXPLORER_URL}" target="_blank" rel="noopener">🔎 Explorer<small>GIWA Sepolia Blockscout</small></a>
      </div>
    </div>
    <div class="card">
      <h3>Route inventory</h3>
      <p id="poolInfo"><span class="spin"></span> Loading…</p>
    </div>
    <div class="warnbox">
      <b>Heads-up:</b> this is an independent community build for the Ammora Season 2 Builder mission, not an official Ammora app.
      Testnet tokens have no monetary value. Always check what your wallet asks you to sign.
    </div>
  </aside>
</main>
<footer>
  <span><strong>Built with the Ammora SDK</strong> · @ammora-protocol/sdk ${SDK_VERSION} · GIWA Sepolia</span>
  <span>Testnet only · not financial advice · no real value</span>
</footer>
<div class="modal-bg" id="modalBg">
  <div class="modal">
    <div class="modal-head">
      <div class="row"><b>Select a token</b><button class="icon-btn" id="modalClose">✕</button></div>
      <input id="tokSearch" placeholder="Search name, symbol or paste address" autocomplete="off" />
    </div>
    <div class="tok-list" id="tokList"></div>
  </div>
</div>`;

// ---------------------------------------------------------------- UI updates
const showMsg = (kind: "err" | "info" | "ok" | "", html = "") => {
  const m = $("msg");
  m.className = `msg ${kind ? `${kind} show` : ""}`;
  m.innerHTML = html;
};

/** Wallet problems live in their own line so they never hide or block a quote. */
const showWalletMsg = (kind: "err" | "info" | "", html = "") => {
  const m = $("walletMsg");
  m.className = `msg ${kind ? `${kind} show` : ""}`;
  m.innerHTML = html;
};

const renderSlippage = () => {
  const opts = [50, 100, 200];
  const custom = !opts.includes(state.slippageBps);
  $("slip").innerHTML =
    opts.map((b) => `<button data-bps="${b}" class="${state.slippageBps === b ? "on" : ""}">${b / 100}%</button>`).join("") +
    `<input id="slipCustom" placeholder="custom %" value="${custom ? state.slippageBps / 100 : ""}" />`;
};

const renderTokens = () => {
  const f = tok(state.from), t = tok(state.to);
  $("fromBtn").innerHTML = `${icon(f)}${esc(f?.symbol ?? "Select")} ▾`;
  $("toBtn").innerHTML = `${icon(t)}${esc(t?.symbol ?? "Select")} ▾`;
  const bal = (a: Address, el: string, max: boolean) => {
    const b = state.balances[a.toLowerCase()];
    const tk = tok(a);
    $(el).innerHTML = state.account && b !== undefined && tk
      ? `Balance: ${fmt(b, tk.decimals)}${max && b > 0n ? `<button class="max" id="maxBtn">MAX</button>` : ""}`
      : "";
  };
  bal(state.from, "fromBal", true);
  bal(state.to, "toBal", false);
};

const renderTammQuote = (p: TammPlan) => {
  const tIn = tok(state.from), tOut = tok(state.to);
  if (!tIn || !tOut) return;
  ($("amountOut") as HTMLInputElement).value = fmt(p.quotedAmount, tOut.decimals, 8);
  const inF = Number(formatUnits(p.amountIn, tIn.decimals));
  const outF = Number(formatUnits(p.quotedAmount, tOut.decimals));
  const rate = inF > 0 ? outF / inF : 0;
  const fb = p.feeBreakdown as Record<"protocol" | "protocol2" | "creator" | "referral" | "claiming" | "compounding", bigint>;
  const feeTotal = fb.protocol + fb.protocol2 + fb.creator + fb.referral + fb.claiming + fb.compounding;
  // Fees are charged in the input token of the pool swap (ETH/WETH on buys, tAMM on sells).
  const feeTok = tIn;
  const approval = p.side === "sell"
    ? (state.account ? (p.approval?.transactions.length ? `Exact approval of ${fmt(p.amountIn, tIn.decimals)} tAMM to the router ${addr(TAMM_ROUTER.nativeRouter.address)}` : "None needed (allowance already set)") : `Exact tAMM approval to the router ${addr(TAMM_ROUTER.nativeRouter.address)} (never the pool)`)
    : "None needed (you send ETH)";
  $("quoteRows").innerHTML = `
    <div class="row"><span>Rate</span><span>1 ${esc(tIn.symbol)} ≈ ${rate.toLocaleString("en-US", { maximumSignificantDigits: 6 })} ${esc(tOut.symbol)}</span></div>
    <div class="row"><span>Minimum received</span><span><b>${fmt(p.limit, tOut.decimals, 8)} ${esc(tOut.symbol)}</b></span></div>
    <div class="row"><span>Pool fees</span><span>${fmt(feeTotal, feeTok.decimals, 8)} ${esc(feeTok.symbol)}</span></div>
    <div class="row"><span>Route</span><span>ARL V5 pool ${addr(TAMM_V5_POOL)} (tAMM/WETH)</span></div>
    <div class="row"><span>Executes via</span><span>${addr(p.native.router)} <span class="muted">(SDK-pinned V5 native router)</span></span></div>
    <div class="row"><span>Approvals</span><span>${approval}</span></div>
    <div class="row"><span>Quote</span><span class="muted">block ${p.blockNumber} · re-checked before signing</span></div>
    <div class="note">ℹ️ tAMM routes directly through its ARL V5 pool via the SDK's <span class="mono">ArlV5PoolClient</span> and pinned native router, not the Ammora aggregation router. Only ETH ↔ tAMM is supported.</div>`;
};

const renderQuote = () => {
  if (state.tammPlan) return renderTammQuote(state.tammPlan);
  const q = state.quote;
  const rows = $("quoteRows");
  const tIn = tok(state.from), tOut = tok(state.to);
  if (state.quoting && !q && !state.tammPlan) {
    rows.innerHTML = `<div class="row"><span>Quote</span><span><span class="spin"></span> fetching from Ammora…</span></div>`;
    ($("amountOut") as HTMLInputElement).value = "";
    return;
  }
  if (!q || !tIn || !tOut) {
    rows.innerHTML = "";
    ($("amountOut") as HTMLInputElement).value = "";
    return;
  }
  ($("amountOut") as HTMLInputElement).value = fmt(q.expectedAmountOut, tOut.decimals, 8);
  const inF = Number(formatUnits(q.amountIn, tIn.decimals));
  const outF = Number(formatUnits(q.expectedAmountOut, tOut.decimals));
  const rate = inF > 0 ? outF / inF : 0;
  const approvals = q.approvals.length
    ? q.approvals.map((a) => `Exact approval of ${fmt(a.amount, tok(a.token)?.decimals ?? 18)} ${esc(tok(a.token)?.symbol ?? short(a.token))} to ${addr(a.spender)}`).join("<br>")
    : "None needed";
  const hops = q.hops.map((h) => `${h.model.toUpperCase()} pool ${addr(h.pool)}`).join(" → ");
  const secs = Math.max(0, Math.round((q.expiresAtMs - Date.now()) / 1000));
  rows.innerHTML = `
    <div class="row"><span>Rate</span><span>1 ${esc(tIn.symbol)} ≈ ${rate.toLocaleString("en-US", { maximumSignificantDigits: 6 })} ${esc(tOut.symbol)}</span></div>
    <div class="row"><span>Minimum received</span><span><b>${fmt(q.minimumAmountOut, tOut.decimals, 8)} ${esc(tOut.symbol)}</b></span></div>
    ${q.priceImpactBps !== null ? `<div class="row"><span>Price impact</span><span>${(Number(q.priceImpactBps) / 100).toFixed(2)}%</span></div>` : ""}
    ${q.fees.total !== null && q.fees.token ? `<div class="row"><span>Pool fee</span><span>${fmt(q.fees.total, tok(q.fees.token)?.decimals ?? 18)} ${esc(tok(q.fees.token)?.symbol ?? "")}</span></div>` : ""}
    <div class="row"><span>Route</span><span>${hops}</span></div>
    <div class="row"><span>Executes via</span><span>${addr(q.executionTarget)} <span class="muted">(${esc(q.providerId)})</span></span></div>
    <div class="row"><span>Approvals</span><span>${approvals}</span></div>
    <div class="row"><span>Quote</span><span class="muted">block ${q.quoteBlockNumber} · valid ~${secs}s</span></div>`;
};

const renderButton = () => {
  const b = $("swapBtn") as HTMLButtonElement;
  const set = (label: string, enabled: boolean) => { b.textContent = label; b.disabled = !enabled; };
  const tIn = tok(state.from);
  if (state.busy) return set("Confirm in your wallet…", false);
  if (!state.routesReady && !state.tammPlan) return set("Loading Ammora routes…", false);
  if (!state.account) return set(state.connecting ? "Connecting… (check your wallet)" : "Connect wallet", !state.connecting);
  if (state.walletChain !== CHAIN_ID) return set("Switch to GIWA Sepolia", true);
  if (!state.amount || Number(state.amount) <= 0) return set("Enter an amount", false);
  if (tIn) {
    try {
      const amt = parseUnits(state.amount, tIn.decimals);
      const bal = state.balances[state.from.toLowerCase()];
      if (bal !== undefined && amt > bal) return set(`Insufficient ${tIn.symbol} balance`, false);
    } catch { return set("Invalid amount", false); }
  }
  if (state.quoting && !state.quote && !state.tammPlan) return set("Fetching quote…", false);
  if (state.tammPlan) return set(state.tammPlan.side === "buy" ? "Buy tAMM" : "Sell tAMM", true);
  if (!state.quote) return set(state.quoteErr ? "No route available" : "Enter an amount", false);
  set("Swap", true);
};

const renderPoolInfo = () => {
  const reg = state.pools.filter((p) => p.model === "dbc" && p.registered).length;
  const grad = state.pools.filter((p) => p.model === "concentrated" || p.model === "compounding").length;
  $("poolInfo").innerHTML = `${state.pools.length} pools discovered from the reviewed GIWA auto-route factories with <span class="mono">discoverAmmoraPools</span>.
    <b>${reg}</b> launch curves are registered for aggregation and ${grad} graduated pools are passed to the direct provider.
    Synced to block <span class="mono">${state.syncedTo}</span>.
    ${state.routesReady ? "" : `<br><span class="spin"></span> Verifying deployment…`}`;
};

const renderAll = () => { renderTokens(); renderQuote(); renderButton(); renderPoolInfo(); };

// ---------------------------------------------------------------- data
const refreshBalances = async () => {
  if (!state.account) return;
  const acct = state.account;
  const want = [state.from, state.to];
  await Promise.all(want.map(async (a) => {
    try {
      state.balances[a.toLowerCase()] = a === NATIVE
        ? await publicClient.getBalance({ address: acct })
        : await publicClient.readContract({ address: a, abi: erc20Abi, functionName: "balanceOf", args: [acct] });
    } catch { /* keep previous */ }
  }));
  renderTokens(); renderButton();
};

const inputKey = () => `${state.from}|${state.to}|${state.amount}|${state.slippageBps}|${state.account ?? ""}`;
const requestQuote = (delay = 450) => {
  window.clearTimeout(quoteTimer);
  // Inputs changed: hide the old numbers right away (while debouncing) so they can never be mistaken for the new amount.
  if (inputKey() !== state.quoteKey && (state.quote || state.tammPlan || state.quoteErr)) {
    state.quote = null; state.tammPlan = null; state.quoteErr = ""; state.quoteKey = ""; showMsg("");
    if (state.amount && Number(state.amount) > 0) state.quoting = true;
    renderAll();
  }
  quoteTimer = window.setTimeout(() => { void runQuote(); }, delay);
};

class QuoteTimeout extends Error { override name = "QuoteTimeout"; }
const withTimeout = <T,>(p: Promise<T>, ms = QUOTE_TIMEOUT_MS) =>
  new Promise<T>((resolve, reject) => {
    const t = window.setTimeout(() => reject(new QuoteTimeout("quote timed out")), ms);
    p.then((v) => { window.clearTimeout(t); resolve(v); }, (e) => { window.clearTimeout(t); reject(e); });
  });

const isTammAddr = (a: Address) => a.toLowerCase() === TAMM_ADDRESS.toLowerCase();
const isCapacityError = (e: any) => /ROUTE_UNAVAILABLE/.test(String(e?.code)) || /PriceOutsideCurve|exceeds.*(liquidity|curve)/i.test(String(e?.shortMessage ?? e?.message ?? ""));
let timeoutRetries = 0;

/** Quote with the connected account only when it can actually pay; otherwise price it with the SDK's funded quote caller. */
const tammAccountFor = (side: "buy" | "sell", amountIn: bigint) => {
  if (!state.account) return null;
  const bal = state.balances[(side === "buy" ? NATIVE : TAMM_ADDRESS).toLowerCase()];
  const need = side === "buy" ? amountIn + 20_000_000_000_000n : amountIn;
  return bal !== undefined && bal >= need ? state.account : null;
};

const fetchQuote = async (amountIn: bigint): Promise<{ tamm?: TammPlan; route?: AmmoraRouteQuote }> => {
  if ([state.from, state.to].some(isTammAddr)) {
    const side = state.from === NATIVE ? "buy" : "sell";
    return { tamm: await planTamm(publicClient, { side, amountIn, slippageBps: state.slippageBps, account: tammAccountFor(side, amountIn) }) };
  }
  return { route: await getQuote(state.routes!, { tokenIn: state.from, tokenOut: state.to, amountIn, slippageBps: state.slippageBps, recipient: state.account ?? undefined }) };
};

/**
 * When an amount cannot be filled, look for the largest amount that can (bounded: ~6 quotes, cancelled
 * the moment inputs change). Runs after the message is already on screen, so it never delays it.
 */
const probeMax = async (seq: number, amountIn: bigint, tIn: UiToken) => {
  let ok = 0n, bad = amountIn;
  for (let i = 0; i < 3 && ok === 0n; i++) {
    const tryAmt = bad / 10n;
    if (tryAmt === 0n) break;
    try { await withTimeout(fetchQuote(tryAmt)); ok = tryAmt; } catch (e) { if (!isCapacityError(e)) return; bad = tryAmt; }
    if (seq !== quoteSeq) return;
  }
  if (ok === 0n) { if (seq === quoteSeq) showMsg("err", esc(`${state.quoteErr} Even ${fmt(bad, tIn.decimals)} ${tIn.symbol} has no route right now; this pool may be full or paused.`)); return; }
  for (let i = 0; i < 3; i++) {
    const mid = (ok + bad) / 2n;
    try { await withTimeout(fetchQuote(mid)); ok = mid; } catch (e) { if (!isCapacityError(e)) break; bad = mid; }
    if (seq !== quoteSeq) return;
  }
  if (seq !== quoteSeq) return;
  showMsg("err", `${esc(state.quoteErr)} <b>Max that fills now: about ${fmt(ok, tIn.decimals)} ${esc(tIn.symbol)}.</b> <button class="max" id="useMaxFill" data-v="${formatUnits(ok, tIn.decimals)}">Use it</button>`);
};

const runQuote = async () => {
  const tIn = tok(state.from), tOut = tok(state.to);
  const key = inputKey();
  const sameInputs = key === state.quoteKey;
  if (sameInputs && state.quoting) return; // identical request already in flight
  const seq = ++quoteSeq;
  state.quoteKey = key;
  // Inputs changed: drop the old quote immediately. Same inputs (auto-refresh): keep showing it until the new one lands.
  if (!sameInputs) { state.quote = null; state.tammPlan = null; timeoutRetries = 0; }
  state.quoteErr = "";
  const tammPair = [state.from, state.to].some(isTammAddr);
  if (!tIn || !tOut || !state.amount || Number(state.amount) <= 0) { state.quote = null; state.tammPlan = null; state.quoting = false; showMsg(""); renderAll(); return; }
  if (state.from.toLowerCase() === state.to.toLowerCase()) { state.quoting = false; showMsg("err", "Pick two different tokens."); renderAll(); return; }
  const pair = [tIn.symbol, tOut.symbol].sort().join("/");
  if (pair === "ETH/WETH") { state.quoting = false; showMsg("info", "ETH ↔ WETH is a 1:1 wrap, not a swap. Use the WETH contract or pick another token."); renderAll(); return; }
  let amountIn: bigint;
  try { amountIn = parseUnits(state.amount, tIn.decimals); } catch { state.quoting = false; showMsg("err", `Use at most ${tIn.decimals} decimals for ${tIn.symbol}.`); renderAll(); return; }
  if (tammPair && state.from !== NATIVE && state.to !== NATIVE) { state.quoting = false; showMsg("info", "tAMM trades against <b>ETH</b> only here: its pool is tAMM/WETH and IzSwap routes it through the SDK's V5 native router. Pick ETH on the other side."); renderAll(); return; }
  if (!tammPair && !state.routes) { state.quoting = true; showMsg("info", "<span class=\"spin\"></span> Verifying the Ammora route deployment; your quote follows in a moment."); renderAll(); return; }
  state.quoting = true; renderAll();
  const t0 = performance.now();
  try {
    let r: Awaited<ReturnType<typeof fetchQuote>>;
    try { r = await withTimeout(fetchQuote(amountIn)); }
    catch (e: any) {
      // ROUTE_UNAVAILABLE is "retryable" in the SDK: a dropped read inside a candidate looks the same as a full curve. Re-check once before blaming the amount.
      if (!/ROUTE_UNAVAILABLE/.test(String(e?.code)) || seq !== quoteSeq) throw e;
      await new Promise((res) => setTimeout(res, 600));
      if (seq !== quoteSeq) return;
      try { r = await withTimeout(fetchQuote(amountIn), Math.max(4_000, QUOTE_TIMEOUT_MS - (performance.now() - t0))); }
      catch (e2: any) { throw e2?.name === "QuoteTimeout" ? e : e2; } // re-check ran out of time: report the original "no route"
    }
    if (seq !== quoteSeq) return;
    state.tammPlan = r.tamm ?? null; state.quote = r.route ?? null; state.tammAt = Date.now(); timeoutRetries = 0;
    (window as any).__izLastQuoteMs = Math.round(performance.now() - t0);
    showMsg("");
  } catch (e: any) {
    console.warn("quote failed", e);
    if (seq !== quoteSeq) return;
    state.quote = null; state.tammPlan = null;
    state.quoteErr = friendlyError(e);
    (window as any).__izLastQuoteMs = Math.round(performance.now() - t0);
    if (e?.name === "QuoteTimeout" && timeoutRetries < 1) { timeoutRetries++; requestQuote(1_500); }
    else if (e?.name === "QuoteTimeout") state.quoteErr = "The GIWA RPC did not answer within 15 s, twice. It is probably overloaded; press ↻ Refresh in a moment.";
    if (isCapacityError(e) && !tammPair) {
      state.quoteErr = `No route can fill ${fmt(amountIn, tIn.decimals)} ${tIn.symbol} → ${tOut.symbol}: the amount is more than this curve can take right now (or the route is closed).`;
      showMsg("err", `${esc(state.quoteErr)} <span class="spin"></span> Checking the largest amount that fills…`);
      void probeMax(seq, amountIn, tIn);
    } else if (/INSUFFICIENT_BALANCE/.test(String(e?.code)) && tammPair && !state.account) {
      state.quoteErr = "That is more tAMM than the pool can price without your wallet. Connect your wallet (the quote then uses your own balance) or enter a smaller amount.";
      showMsg("err", esc(state.quoteErr));
    } else showMsg("err", esc(state.quoteErr));
  } finally {
    if (seq === quoteSeq) { state.quoting = false; renderAll(); }
  }
};

const buildRoutes = async () => {
  state.routesReady = false; renderAll();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { routes } = await createRouteClient(publicClient, state.pools, state.tokensMeta);
      state.routes = routes; state.routesReady = true;
      state.tokens = buildTokenList(state.pools, state.tokensMeta);
      renderAll();
      // only (re)quote if the open request was waiting on the route client
      if (![state.from, state.to].some(isTammAddr) && !state.quote) requestQuote(0);
      return;
    } catch (e) {
      console.warn("route client init failed", e);
      if (attempt === 2) showMsg("err", `Could not initialise the Ammora route client: ${esc(friendlyError(e))}`);
      await new Promise((r) => setTimeout(r, 2500));
    }
  }
};

/** Scan blocks after the bundled snapshot for new reviewed pools (bounded, read-only). */
const syncNewPools = async () => {
  try {
    const head = (await bgClient.getBlockNumber()) - 12n;
    const from = state.syncedTo + 1n;
    if (head - from > 300_000n) { renderPoolInfo(); return false; } // snapshot too old: run `npm run pools:snapshot`
    const fresh = await discoverSince(bgClient, from, head);
    let added = false;
    for (const p of fresh) {
      if (state.pools.some((x) => x.pool.toLowerCase() === p.pool.toLowerCase())) continue;
      for (const a of [p.baseToken, p.quoteToken]) {
        const k = a.toLowerCase();
        if (!state.tokensMeta[k]) {
          try { state.tokensMeta[k] = { address: a, ...(await readTokenMeta(bgClient, a)), aggregationSupported: await isAggregationToken(bgClient, a) }; } catch { /* skip */ }
        }
      }
      if (p.model === "dbc") p.registered = await isCurveRegistered(bgClient, p.pool).catch(() => false);
      state.pools.push(p); added = true;
    }
    state.syncedTo = head; renderPoolInfo();
    return added;
  } catch { return false; }
};

/** Confirm the pinned tAMM address still matches the SDK's TAMM_* constants. */
const checkTamm = async () => {
  try {
    const meta = await readTokenMeta(bgClient, TAMM_ADDRESS);
    const t = tok(TAMM_ADDRESS);
    if (t && (meta.symbol !== t.symbol || meta.decimals !== t.decimals)) t.note = "On-chain metadata differs from the SDK constants";
    state.tokensMeta[TAMM_ADDRESS.toLowerCase()] = { address: TAMM_ADDRESS, ...meta, aggregationSupported: await isAggregationToken(bgClient, TAMM_ADDRESS) };
  } catch { /* ignore */ }
};

// ---------------------------------------------------------------- wallet
// The wallet is used only for accounts, chain and signing. Every read and quote goes to the public RPC.
const chainHex = `0x${CHAIN_ID.toString(16)}`;
let chainSwitch: Promise<void> | null = null;
const ensureChain = () => (chainSwitch ??= (async () => {
  const eth = window.ethereum!;
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: chainHex }] });
  } catch (e: any) {
    if (e?.code === 4902 || /Unrecognized chain|not been added/i.test(String(e?.message))) {
      await eth.request({
        method: "wallet_addEthereumChain",
        params: [{ chainId: chainHex, chainName: giwaSepolia.name, nativeCurrency: giwaSepolia.nativeCurrency, rpcUrls: [RPC_URL], blockExplorerUrls: [EXPLORER_URL] }],
      });
    } else throw e;
  }
  state.walletChain = Number(await eth.request({ method: "eth_chainId" }));
})().finally(() => { chainSwitch = null; }));

const setAccount = (a: string | undefined) => {
  state.account = a ? getAddress(a) : null;
  state.wallet = state.account && window.ethereum
    ? createWalletClient({ account: state.account, chain: giwaSepolia, transport: custom(window.ethereum) })
    : null;
  const btn = $("connectBtn");
  btn.textContent = state.account ? short(state.account) : "Connect wallet";
  btn.className = state.account ? "btn ghost" : "btn";
  updateNet();
  state.balances = {};
  renderAll();
  // re-quote once balances are known (the tAMM plan uses your own address when you can pay)
  void refreshBalances().then(() => requestQuote(0));
};
const updateNet = () => {
  const ok = state.walletChain === CHAIN_ID;
  $("netDot").className = `dot ${state.account ? (ok ? "ok" : "bad") : ""}`;
  $("netTxt").textContent = state.account && !ok ? "Wrong network" : "GIWA Sepolia";
};

/** Exactly one eth_requestAccounts in flight; a second click re-uses it instead of triggering -32001. */
let connecting: Promise<void> | null = null;
const connect = () => (connecting ??= (async () => {
  if (!window.ethereum) { showWalletMsg("err", `No browser wallet found. Install MetaMask, Rabby or another EIP-1193 wallet, then reload.`); return; }
  state.connecting = true; renderButton();
  const btn = $("connectBtn") as HTMLButtonElement; btn.disabled = true; btn.textContent = "Connecting…";
  try {
    // already authorised? (silent, never opens a popup)
    let accounts = (await window.ethereum.request({ method: "eth_accounts" })) as string[];
    if (!accounts?.length) accounts = (await window.ethereum.request({ method: "eth_requestAccounts" })) as string[];
    state.walletChain = Number(await window.ethereum.request({ method: "eth_chainId" }));
    setAccount(accounts[0]);
    showWalletMsg("");
    if (state.walletChain !== CHAIN_ID) {
      try { await ensureChain(); updateNet(); } catch (e) { showWalletMsg("err", esc(friendlyError(e))); }
    }
  } catch (e) {
    showWalletMsg("err", esc(friendlyError(e)));
  } finally {
    state.connecting = false; btn.disabled = false;
    if (!state.account) btn.textContent = "Connect wallet";
    renderButton();
  }
})().finally(() => { connecting = null; }));

/** On load: eth_accounts only (no popup, no eth_requestAccounts), so it can never collide with a click. */
const silentReconnect = async () => {
  try {
    const accts = (await window.ethereum?.request({ method: "eth_accounts" })) as string[] | undefined;
    if (accts?.length && !state.account) { state.walletChain = Number(await window.ethereum!.request({ method: "eth_chainId" })); setAccount(accts[0]); }
  } catch { /* wallet problems never block quoting */ }
};

const swap = async () => {
  if (!state.account) return connect();
  if (state.walletChain !== CHAIN_ID) { try { await ensureChain(); updateNet(); renderButton(); } catch (e) { showWalletMsg("err", esc(friendlyError(e))); } return; }
  if (state.tammPlan && state.wallet) return swapTamm(state.tammPlan);
  if (!state.routes || !state.quote || !state.wallet) return;
  const q = state.quote;
  const tIn = tok(q.tokenIn) ?? tok(state.from)!, tOut = tok(q.tokenOut) ?? tok(state.to)!;
  state.busy = true; renderButton();
  const steps: string[] = [];
  const paint = (extra = "") => showMsg("info", `<b>Swapping ${fmt(q.amountIn, tIn.decimals)} ${esc(tIn.symbol)} → ${esc(tOut.symbol)}</b><ol class="steps">${steps.map((s) => `<li>${s}</li>`).join("")}</ol>${extra}`);
  steps.push("Preparing the route with the Ammora SDK…"); paint();
  const onStatus = (s: SafeSwapStatus) => {
    const sym = (a: Address) => esc(tok(a)?.symbol ?? short(a));
    switch (s.type) {
      case "quote-refreshed": steps.push("Quote refreshed (the old one expired)."); break;
      case "approval-requested": steps.push(`Approve exactly ${fmt(s.amount, tok(s.token)?.decimals ?? 18)} ${sym(s.token)} in your wallet…`); break;
      case "approval-submitted": steps.push(`Approval sent ${tx(s.hash)}`); break;
      case "approval-confirmed": steps.push(`Approval confirmed ${tx(s.hash)}`); break;
      case "swap-requested": steps.push("Simulated OK. Confirm the swap in your wallet…"); break;
      case "swap-submitted": steps.push(`Swap sent ${tx(s.hash)} · waiting for confirmation…`); break;
      case "swap-confirmed": steps.push(`Swap confirmed in block ${s.blockNumber}`); break;
    }
    paint();
  };
  try {
    const { result } = await executeSwap(state.routes, q, state.wallet, state.account, onStatus);
    const got = result.amountReceived;
    showMsg("ok", `✅ <b>Swap complete.</b> ${got !== null ? `Received <b>${fmt(got, tOut.decimals, 8)} ${esc(tOut.symbol)}</b>. ` : ""}Transaction: ${tx(result.hash)}
      ${result.approvalHashes.length ? `<br>Approvals: ${result.approvalHashes.map(tx).join(", ")}` : ""}`);
    state.amount = ""; ($("amountIn") as HTMLInputElement).value = ""; state.quote = null;
  } catch (e) {
    steps.push(`<span style="color:var(--bad)">${esc(friendlyError(e))}</span>`);
    showMsg("err", `<b>Swap not completed.</b><ol class="steps">${steps.map((s) => `<li>${s}</li>`).join("")}</ol>`);
  } finally {
    state.busy = false; renderAll(); refreshBalances();
  }
};

const swapTamm = async (p: TammPlan) => {
  const tIn = tok(state.from)!, tOut = tok(state.to)!;
  state.busy = true; renderButton();
  const steps: string[] = [];
  const paint = () => showMsg("info", `<b>${p.side === "buy" ? "Buying" : "Selling"} via the tAMM ARL V5 pool: ${fmt(p.amountIn, tIn.decimals)} ${esc(tIn.symbol)} → ${esc(tOut.symbol)}</b><ol class="steps">${steps.map((s) => `<li>${s}</li>`).join("")}</ol>`);
  steps.push("Re-verifying the pool and router with the Ammora SDK for your address…"); paint();
  const onStatus = (s: TammStatus) => {
    switch (s.type) {
      case "approval-requested": steps.push(`Approve exactly ${fmt(s.amount, 6)} tAMM to the V5 native router in your wallet…`); break;
      case "approval-submitted": steps.push(`Approval sent ${tx(s.hash)}`); break;
      case "approval-confirmed": steps.push(`Approval confirmed ${tx(s.hash)}`); break;
      case "simulated": steps.push("Simulated OK (eth_call). Confirm the swap in your wallet…"); break;
      case "swap-submitted": steps.push(`Swap sent ${tx(s.hash)} · waiting for confirmation…`); break;
      case "swap-confirmed": steps.push(`Swap confirmed in block ${s.blockNumber}`); break;
    }
    paint();
  };
  try {
    const r = await executeTamm(publicClient, state.wallet!, state.account!, { side: p.side, amountIn: p.amountIn, slippageBps: state.slippageBps }, onStatus);
    showMsg("ok", `✅ <b>Swap complete.</b> ${r.amountReceived !== null ? `Received <b>${fmt(r.amountReceived, tOut.decimals, 8)} ${esc(tOut.symbol)}</b>. ` : ""}Transaction: ${tx(r.hash)}
      ${r.approvals.length ? `<br>Approvals: ${r.approvals.map(tx).join(", ")}` : ""}`);
    state.amount = ""; ($("amountIn") as HTMLInputElement).value = ""; state.tammPlan = null;
  } catch (e) {
    steps.push(`<span style="color:var(--bad)">${esc(friendlyError(e))}</span>`);
    showMsg("err", `<b>Swap not completed.</b><ol class="steps">${steps.map((s) => `<li>${s}</li>`).join("")}</ol>`);
  } finally {
    state.busy = false; renderAll(); refreshBalances();
  }
};

// ---------------------------------------------------------------- token modal
const openPicker = (side: "from" | "to") => {
  state.picking = side;
  ($("tokSearch") as HTMLInputElement).value = "";
  renderPicker(); $("modalBg").classList.add("show"); $("tokSearch").focus();
};
const closePicker = () => { state.picking = null; $("modalBg").classList.remove("show"); };
const renderPicker = () => {
  const qq = ($("tokSearch") as HTMLInputElement).value.trim().toLowerCase();
  const list = state.tokens.filter((t) => !qq || t.symbol.toLowerCase().includes(qq) || t.name.toLowerCase().includes(qq) || t.address.toLowerCase() === qq);
  $("tokList").innerHTML = list.length ? list.map((t) => `
    <button class="tok-item" data-addr="${t.address}">
      ${icon(t)}
      <span class="t-main"><div class="t-sym">${esc(t.symbol)}</div><div class="t-name">${esc(t.name)} · ${t.address === NATIVE ? "native" : short(t.address)}</div></span>
      ${t.routable ? (t.note ? `<span class="badge">${esc(t.note)}</span>` : "") : `<span class="badge warn" title="${esc(t.note ?? "")}">no SDK route yet</span>`}
    </button>`).join("") : `<p class="muted" style="padding:12px">No token with a reviewed Ammora route matches.</p>`;
};

// ---------------------------------------------------------------- events
$("connectBtn").onclick = () => { if (!state.account) void connect(); };
$("msg").onclick = (e) => {
  const b = (e.target as HTMLElement).closest("#useMaxFill") as HTMLElement | null;
  if (!b) return;
  state.amount = b.dataset.v!; ($("amountIn") as HTMLInputElement).value = state.amount; renderButton(); requestQuote(0);
};
$("swapBtn").onclick = () => swap();
$("refreshBtn").onclick = () => { requestQuote(0); refreshBalances(); };
$("fromBtn").onclick = () => openPicker("from");
$("toBtn").onclick = () => openPicker("to");
$("modalClose").onclick = closePicker;
$("modalBg").onclick = (e) => { if (e.target === $("modalBg")) closePicker(); };
$("tokSearch").oninput = renderPicker;
$("tokList").onclick = (e) => {
  const b = (e.target as HTMLElement).closest("[data-addr]") as HTMLElement | null;
  if (!b || !state.picking) return;
  const a = b.dataset.addr as Address;
  if (state.picking === "from") { if (a === state.to) state.to = state.from; state.from = a; }
  else { if (a === state.from) state.from = state.to; state.to = a; }
  closePicker(); renderAll(); refreshBalances(); requestQuote(0);
};
$("flipBtn").onclick = () => { [state.from, state.to] = [state.to, state.from]; renderAll(); refreshBalances(); requestQuote(0); };
$("amountIn").oninput = (e) => {
  const v = (e.target as HTMLInputElement).value.replace(",", ".").replace(/[^0-9.]/g, "");
  (e.target as HTMLInputElement).value = v; state.amount = v; renderButton(); requestQuote();
};
$("fromBal").onclick = (e) => {
  if ((e.target as HTMLElement).id !== "maxBtn") return;
  const t = tok(state.from); const b = state.balances[state.from.toLowerCase()];
  if (!t || b === undefined) return;
  const reserve = state.from === NATIVE ? 20_000_000_000_000n : 0n; // keep ~0.00002 ETH for gas
  const v = b > reserve ? b - reserve : 0n;
  state.amount = formatUnits(v, t.decimals); ($("amountIn") as HTMLInputElement).value = state.amount;
  renderButton(); requestQuote(0);
};
$("slip").onclick = (e) => {
  const b = (e.target as HTMLElement).closest("button[data-bps]") as HTMLElement | null;
  if (!b) return;
  state.slippageBps = Number(b.dataset.bps); renderSlippage(); requestQuote(0);
};
$("slip").onchange = (e) => {
  const el = e.target as HTMLInputElement;
  if (el.id !== "slipCustom") return;
  const pct = Number(el.value);
  if (!Number.isFinite(pct) || pct <= 0 || pct > 10) { showMsg("err", "Slippage must be between 0.01% and 10%."); return; }
  state.slippageBps = Math.round(pct * 100); renderSlippage(); requestQuote(0);
};
try {
  window.ethereum?.on?.("accountsChanged", (a: string[]) => setAccount(a[0]));
  window.ethereum?.on?.("chainChanged", (c: string) => { state.walletChain = Number(c); updateNet(); renderButton(); });
} catch { /* ignore wallets without events */ }

// keep the quote fresh while the user is looking at it
window.setInterval(() => {
  if (state.busy || state.quoting) return;
  if (state.tammPlan) { if (Date.now() - state.tammAt > 20_000) requestQuote(0); return; }
  if (!state.quote) return;
  if (state.quote.expiresAtMs - Date.now() < 5_000) requestQuote(0);
  else renderQuote();
}, 3_000);

// ---------------------------------------------------------------- launchpad tab
const lp = {
  feeBps: Number(localStorage.getItem("izswap.launchpad.ownerFeeBps") ?? 150),
  configId: localStorage.getItem("izswap.launchpad.configId") ?? "",
  pending: null as (LaunchpadPreview & { after?: (h: string) => Promise<string> }) | null,
  busy: false,
};
const lpMsg = (kind: "err" | "info" | "ok" | "", html = "") => {
  const m = $("lpMsg"); m.className = `msg ${kind ? `${kind} show` : ""}`; m.innerHTML = html;
};
const showTab = (launch: boolean) => {
  $("swapCard").hidden = launch; $("launchCard").hidden = !launch;
  $("tabSwap").classList.toggle("on", !launch); $("tabLaunch").classList.toggle("on", launch);
  if (launch) renderLpList();
};
$("tabSwap").onclick = () => showTab(false);
$("tabLaunch").onclick = () => showTab(true);

const renderLpFee = () => {
  $("lpFee").innerHTML = OWNER_FEE_PRESETS.map((b) =>
    `<button data-fee="${b}" class="${lp.feeBps === b ? "on" : ""}">${b / 100}%</button>`).join("");
  $("lpConfigState").textContent = lp.configId ? `#${lp.configId} (this browser)` : "none yet";
  const input = $("lpConfigId") as HTMLInputElement;
  if (lp.configId && !input.value) input.value = lp.configId;
};
$("lpFee").onclick = (e) => {
  const b = (e.target as HTMLElement).closest("button[data-fee]") as HTMLElement | null;
  if (!b) return; lp.feeBps = Number(b.dataset.fee); renderLpFee();
};

const requireWallet = async (): Promise<boolean> => {
  if (!state.account || !state.wallet) { await connect(); if (!state.account) { lpMsg("err", "Connect your wallet first."); return false; } }
  if (state.walletChain !== CHAIN_ID) {
    try { await ensureChain(); updateNet(); } catch (e) { lpMsg("err", esc(friendlyError(e))); return false; }
  }
  return true;
};

const showLpPreview = (p: LaunchpadPreview & { after?: (h: string) => Promise<string> }) => {
  lp.pending = p;
  $("lpPreviewLines").innerHTML = p.lines.map((l) => `<div class="row"><span class="mono lp-line">${esc(l)}</span></div>`).join("");
  $("lpPreview").hidden = false;
  lpMsg("info", "Preview ready. Nothing is sent until you confirm in your wallet.");
};
$("lpCancelBtn").onclick = () => { lp.pending = null; $("lpPreview").hidden = true; lpMsg(""); };
$("lpConfirmBtn").onclick = async () => {
  if (!lp.pending || lp.busy) return;
  lp.busy = true; ($("lpConfirmBtn") as HTMLButtonElement).disabled = true;
  try {
    lpMsg("info", "Confirm in your wallet…");
    const hash = await lp.pending.send();
    lpMsg("info", `Sent ${tx(hash)} · waiting for confirmation…`);
    const extra = lp.pending.after ? await lp.pending.after(hash) : "";
    lp.configId = localStorage.getItem("izswap.launchpad.configId") ?? lp.configId;
    renderLpFee();
    lpMsg("ok", `✅ Confirmed. Transaction: ${tx(hash)}${extra}`);
    $("lpPreview").hidden = true; lp.pending = null;
  } catch (e) { lpMsg("err", esc(friendlyError(e))); }
  finally { lp.busy = false; ($("lpConfirmBtn") as HTMLButtonElement).disabled = false; }
};

$("lpRegisterBtn").onclick = async () => {
  if (!(await requireWallet())) return;
  lpMsg("info", "<span class=\"spin\"></span> Reading template Config and simulating registration…");
  try {
    const p = await previewRegisterConfig(publicClient, state.wallet!, state.account!, lp.feeBps);
    showLpPreview({ ...p, after: async () => `<br>Config <b>#${esc(localStorage.getItem("izswap.launchpad.configId") ?? "?")}</b> registered. You can launch tokens under it below.` });
  } catch (e) { lpMsg("err", esc(friendlyError(e))); }
};

$("lpCreateBtn").onclick = async () => {
  if (!(await requireWallet())) return;
  const name = ($("lpName") as HTMLInputElement).value.trim();
  const symbol = ($("lpSymbol") as HTMLInputElement).value.trim().toUpperCase();
  const meta = ($("lpMeta") as HTMLInputElement).value.trim();
  const cfgRaw = ($("lpConfigId") as HTMLInputElement).value.trim();
  if (!name || !symbol) return lpMsg("err", "Enter a token name and symbol.");
  if (!/^\d+$/.test(cfgRaw)) return lpMsg("err", "Enter the Config ID from step 1 (register a Config first if you have none).");
  lpMsg("info", "<span class=\"spin\"></span> Reading Config and simulating the launch…");
  try {
    const p = await previewCreateLaunch(publicClient, state.wallet!, state.account!, BigInt(cfgRaw), name, symbol, meta);
    showLpPreview({ ...p, after: async (h) => {
      const r = await p.onReceipt(h as `0x${string}`);
      return `<br>Token ${addr(r.token)} · Curve ${addr(r.curve)}<br>Trade it from the curve list below or the Swap tab.`;
    } });
  } catch (e) { lpMsg("err", esc(friendlyError(e))); }
};

const curvePools = () => state.pools.filter((p) => p.model === "dbc");
const renderLpList = () => {
  const q = ($("lpSearch") as HTMLInputElement).value.trim().toLowerCase();
  const rows = curvePools()
    .map((p) => ({ p, t: state.tokensMeta[p.baseToken.toLowerCase()] }))
    .filter(({ p, t }) => !q || t?.symbol.toLowerCase().includes(q) || t?.name.toLowerCase().includes(q) || p.pool.toLowerCase() === q || p.baseToken.toLowerCase() === q)
    .slice(0, 40);
  $("lpList").innerHTML = rows.length ? rows.map(({ p, t }) => `
    <div class="lp-item">
      ${icon(t ? { address: p.baseToken, symbol: t.symbol, name: t.name, decimals: t.decimals, routable: !!p.registered } as UiToken : undefined)}
      <span class="t-main"><div class="t-sym">${esc(t?.symbol ?? short(p.baseToken))} ${p.registered ? "" : '<span class="badge warn">not registered</span>'}</div>
      <div class="t-name">${esc(t?.name ?? "")} · curve ${short(p.pool)}</div></span>
      <button class="icon-btn" data-lp-buy="${p.baseToken}">Buy</button>
      <button class="icon-btn" data-lp-sell="${p.baseToken}">Sell</button>
      <button class="icon-btn" data-lp-curve="${p.pool}">Graduation</button>
    </div>`).join("")
    : `<p class="muted" style="padding:12px">No bonding curve matches.</p>`;
};
$("lpSearch").oninput = renderLpList;
$("lpList").onclick = async (e) => {
  const el = e.target as HTMLElement;
  const buy = el.closest("[data-lp-buy]") as HTMLElement | null;
  const sell = el.closest("[data-lp-sell]") as HTMLElement | null;
  const curveBtn = el.closest("[data-lp-curve]") as HTMLElement | null;
  if (buy || sell) {
    const token = (buy?.dataset.lpBuy ?? sell?.dataset.lpSell) as Address;
    if (buy) { state.from = NATIVE; state.to = token; } else { state.from = token; state.to = NATIVE; }
    showTab(false); renderAll(); refreshBalances(); requestQuote(0);
    return;
  }
  if (!curveBtn) return;
  const curve = curveBtn.dataset.lpCurve as Address;
  const box = $("lpCurve"); box.hidden = false;
  box.innerHTML = `<div class="row"><span>Curve ${addr(curve)}</span><span><span class="spin"></span> reading…</span></div>`;
  try {
    const v = await readCurve(publicClient, curve);
    const pct = Math.min(100, v.progressBps / 100);
    box.innerHTML = `
      <div class="row"><span><b>Graduation</b></span><span>${esc(v.statusLabel)}</span></div>
      <div class="lp-bar"><div style="width:${pct.toFixed(2)}%"></div></div>
      <div class="row"><span>Progress</span><span>${pct.toFixed(2)}% · ${fmt(v.quoteReserve, 18, 8)} / ${fmt(v.migrationQuoteThreshold, 18, 8)} WETH</span></div>
      <div class="row"><span>Curve fee now</span><span>${v.currentFeeBps / 100}%</span></div>
      <div class="row"><span>Config</span><span>#${v.configId} · Partner ${addr(v.partnerRecipient)}</span></div>
      <div class="row"><span>Creator</span><span>${addr(v.creator)}</span></div>
      ${v.migrated ? `<div class="row"><span>Canonical pool</span><span>${addr(v.canonicalPool)}</span></div>` : ""}
      ${v.ready && !v.migrated ? `<button class="btn swap-btn" id="lpMigrateBtn">Preview migration</button>` : ""}`;
    const mig = document.getElementById("lpMigrateBtn");
    if (mig) mig.onclick = async () => {
      if (!(await requireWallet())) return;
      try { showLpPreview(await previewMigrate(publicClient, state.wallet!, state.account!, curve)); }
      catch (err) { lpMsg("err", esc(friendlyError(err))); }
    };
  } catch (err) {
    box.innerHTML = `<div class="row"><span>Curve ${addr(curve)}</span><span>${esc(friendlyError(err))}</span></div>`;
  }
};
renderLpFee();

// ---------------------------------------------------------------- boot
state.tokens = buildTokenList(state.pools, state.tokensMeta);
state.to = (state.tokens.find((t) => t.address.toLowerCase() === TAMM_ADDRESS.toLowerCase()) ?? state.tokens.find((t) => t.routable && t.symbol === "GIWA") ?? state.tokens.find((t) => t.routable && t.address !== NATIVE) ?? state.tokens[1]!).address;
renderSlippage(); renderAll();
// Boot: nothing here waits on the wallet, and the pool scan never sits in front of a quote.
void silentReconnect();
if (state.amount) requestQuote(0);
(async () => {
  await buildRoutes();
  // background, on its own RPC lane
  void (async () => {
    await checkTamm();
    if (await syncNewPools()) {
      const { routes } = await createRouteClient(publicClient, state.pools, state.tokensMeta).catch(() => ({ routes: null }));
      if (routes) state.routes = routes;
    }
    state.tokens = buildTokenList(state.pools, state.tokensMeta); renderAll();
  })();
})();
