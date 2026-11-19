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
import snapshotJson from "./data/pools.json";

declare global {
  interface Window { ethereum?: EIP1193Provider & { on?: (e: string, f: (...a: any[]) => void) => void } }
}

const SDK_VERSION = "0.3.10";
const snapshot = snapshotJson as unknown as PoolSnapshot;
const publicClient = createPublicClient({ chain: giwaSepolia, transport: pacedHttp(RPC_URL, 60) }) as PublicClient;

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
  busy: false,
  balances: {} as Record<string, bigint>,
  picking: null as "from" | "to" | null,
};
let quoteSeq = 0;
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
  if (/NATIVE_ROUTE_UNAVAILABLE/.test(String(code))) return "The SDK could not verify the tAMM pool's native router at this block (it may be paused or re-pinned), so it refuses to route. Nothing was sent.";
  if (/INSUFFICIENT_BALANCE/.test(String(code))) return "Your balance is too low for this amount (keep a little ETH for gas).";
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
<main>
  <section class="card">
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
  if (state.quoting && !q) {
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
  if (!state.account) return set("Connect wallet", true);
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

const requestQuote = (delay = 450) => {
  window.clearTimeout(quoteTimer);
  quoteTimer = window.setTimeout(runQuote, delay);
};

const runQuote = async () => {
  const seq = ++quoteSeq;
  state.quote = null; state.tammPlan = null; state.quoteErr = "";
  const tIn = tok(state.from), tOut = tok(state.to);
  const tammPair = [state.from, state.to].some((a) => a.toLowerCase() === TAMM_ADDRESS.toLowerCase());
  if ((!state.routes && !tammPair) || !tIn || !tOut || !state.amount || Number(state.amount) <= 0) { state.quoting = false; showMsg(""); renderAll(); return; }
  if (state.from.toLowerCase() === state.to.toLowerCase()) { showMsg("err", "Pick two different tokens."); renderAll(); return; }
  const pair = [tIn.symbol, tOut.symbol].sort().join("/");
  if (pair === "ETH/WETH") { showMsg("info", "ETH ↔ WETH is a 1:1 wrap, not a swap. Use the WETH contract or pick another token."); renderAll(); return; }
  let amountIn: bigint;
  try { amountIn = parseUnits(state.amount, tIn.decimals); } catch { showMsg("err", `Use at most ${tIn.decimals} decimals for ${tIn.symbol}.`); renderAll(); return; }
  const isTamm = [state.from, state.to].some((a) => a.toLowerCase() === TAMM_ADDRESS.toLowerCase());
  if (isTamm) {
    if (state.from !== NATIVE && state.to !== NATIVE) { showMsg("info", "tAMM trades against <b>ETH</b> only here: its pool is tAMM/WETH and IzSwap routes it through the SDK's V5 native router. Pick ETH on the other side."); renderAll(); return; }
    state.quoting = true; renderAll();
    try {
      const p = await planTamm(publicClient, { side: state.from === NATIVE ? "buy" : "sell", amountIn, slippageBps: state.slippageBps, account: state.account });
      if (seq !== quoteSeq) return;
      state.tammPlan = p; state.tammAt = Date.now(); showMsg("");
    } catch (e) {
      if (seq !== quoteSeq) return;
      state.quoteErr = friendlyError(e);
      showMsg("err", esc(state.quoteErr));
    } finally {
      if (seq === quoteSeq) { state.quoting = false; renderAll(); }
    }
    return;
  }
  state.quoting = true; renderAll();
  try {
    const q = await getQuote(state.routes!, { tokenIn: state.from, tokenOut: state.to, amountIn, slippageBps: state.slippageBps, recipient: state.account ?? undefined });
    if (seq !== quoteSeq) return;
    state.quote = q; showMsg("");
  } catch (e) {
    if (seq !== quoteSeq) return;
    state.quoteErr = friendlyError(e);
    showMsg("err", esc(state.quoteErr));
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
      renderAll(); requestQuote(0);
      return;
    } catch (e) {
      if (attempt === 2) showMsg("err", `Could not initialise the Ammora route client: ${esc(friendlyError(e))}`);
      await new Promise((r) => setTimeout(r, 2500));
    }
  }
};

/** Scan blocks after the bundled snapshot for new reviewed pools (bounded, read-only). */
const syncNewPools = async () => {
  try {
    const head = (await publicClient.getBlockNumber()) - 12n;
    const from = state.syncedTo + 1n;
    if (head - from > 300_000n) { renderPoolInfo(); return false; } // snapshot too old: run `npm run pools:snapshot`
    const fresh = await discoverSince(publicClient, from, head);
    let added = false;
    for (const p of fresh) {
      if (state.pools.some((x) => x.pool.toLowerCase() === p.pool.toLowerCase())) continue;
      for (const a of [p.baseToken, p.quoteToken]) {
        const k = a.toLowerCase();
        if (!state.tokensMeta[k]) {
          try { state.tokensMeta[k] = { address: a, ...(await readTokenMeta(publicClient, a)), aggregationSupported: await isAggregationToken(publicClient, a) }; } catch { /* skip */ }
        }
      }
      if (p.model === "dbc") p.registered = await isCurveRegistered(publicClient, p.pool).catch(() => false);
      state.pools.push(p); added = true;
    }
    state.syncedTo = head; renderPoolInfo();
    return added;
  } catch { return false; }
};

/** Confirm the pinned tAMM address still matches the SDK's TAMM_* constants. */
const checkTamm = async () => {
  try {
    const meta = await readTokenMeta(publicClient, TAMM_ADDRESS);
    const t = tok(TAMM_ADDRESS);
    if (t && (meta.symbol !== t.symbol || meta.decimals !== t.decimals)) t.note = "On-chain metadata differs from the SDK constants";
    state.tokensMeta[TAMM_ADDRESS.toLowerCase()] = { address: TAMM_ADDRESS, ...meta, aggregationSupported: await isAggregationToken(publicClient, TAMM_ADDRESS) };
  } catch { /* ignore */ }
};

// ---------------------------------------------------------------- wallet
const chainHex = `0x${CHAIN_ID.toString(16)}`;
const ensureChain = async () => {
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
};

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
  refreshBalances(); renderAll();
};
const updateNet = () => {
  const ok = state.walletChain === CHAIN_ID;
  $("netDot").className = `dot ${state.account ? (ok ? "ok" : "bad") : ""}`;
  $("netTxt").textContent = state.account && !ok ? "Wrong network" : "GIWA Sepolia";
};

const connect = async () => {
  if (!window.ethereum) { showMsg("err", `No browser wallet found. Install MetaMask, Rabby or another EIP-1193 wallet, then reload.`); return; }
  try {
    const accounts = (await window.ethereum.request({ method: "eth_requestAccounts" })) as string[];
    state.walletChain = Number(await window.ethereum.request({ method: "eth_chainId" }));
    if (state.walletChain !== CHAIN_ID) await ensureChain();
    setAccount(accounts[0]);
    requestQuote(0);
  } catch (e) { showMsg("err", esc(friendlyError(e))); }
};

const swap = async () => {
  if (!state.account) return connect();
  if (state.walletChain !== CHAIN_ID) { try { await ensureChain(); updateNet(); renderButton(); } catch (e) { showMsg("err", esc(friendlyError(e))); } return; }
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
$("connectBtn").onclick = () => (state.account ? undefined : connect());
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
window.ethereum?.on?.("accountsChanged", (a: string[]) => setAccount(a[0]));
window.ethereum?.on?.("chainChanged", (c: string) => { state.walletChain = Number(c); updateNet(); renderButton(); });

// keep the quote fresh while the user is looking at it
window.setInterval(() => {
  if (state.busy) return;
  if (state.tammPlan) { if (Date.now() - state.tammAt > 20_000) requestQuote(0); return; }
  if (!state.quote) return;
  if (state.quote.expiresAtMs - Date.now() < 5_000) requestQuote(0);
  else renderQuote();
}, 3_000);

// ---------------------------------------------------------------- boot
state.tokens = buildTokenList(state.pools, state.tokensMeta);
state.to = (state.tokens.find((t) => t.address.toLowerCase() === TAMM_ADDRESS.toLowerCase()) ?? state.tokens.find((t) => t.routable && t.symbol === "GIWA") ?? state.tokens.find((t) => t.routable && t.address !== NATIVE) ?? state.tokens[1]!).address;
renderSlippage(); renderAll();
(async () => {
  await buildRoutes();
  await checkTamm();
  if (await syncNewPools()) await buildRoutes();
  state.tokens = buildTokenList(state.pools, state.tokensMeta); renderAll();
  // silently reconnect if the wallet already authorised this site
  try {
    const accts = (await window.ethereum?.request({ method: "eth_accounts" })) as string[] | undefined;
    if (accts?.length) { state.walletChain = Number(await window.ethereum!.request({ method: "eth_chainId" })); setAccount(accts[0]); }
  } catch { /* ignore */ }
})();
