import "./style.css";
import { Buffer } from "buffer";
(window as any).Buffer = Buffer;
import { Connection, PublicKey, TransactionInstruction, AccountInfo, SystemProgram } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, NATIVE_MINT, createSyncNativeInstruction, createCloseAccountInstruction } from "@solana/spl-token";
import bs58 from "bs58";
import * as O from "./lib/oracleless";
import * as W from "./wallet";
import * as U from "./ui";

// Devnet RPC: your own (saved in this browser, e.g. by the deploy page) > build setting > public.
const savedRpc = (() => { try { return localStorage.getItem("oracleless.rpc") || ""; } catch { return ""; } })();
const DEVNET_URL = savedRpc || import.meta.env.VITE_DEVNET_RPC || "https://api.devnet.solana.com";
const DEVNET = new Connection(DEVNET_URL, "confirmed");
const MAINNET = new Connection(import.meta.env.VITE_MAINNET_RPC || "https://solana-rpc.publicnode.com", "confirmed");
// Collateral: SOL by default (wrapped SOL on the pm-AMM). A build can point at another SPL mint.
const COLLATERAL = import.meta.env.VITE_COLLATERAL ? new PublicKey(import.meta.env.VITE_COLLATERAL) : NATIVE_MINT;
const IS_SOL = COLLATERAL.equals(NATIVE_MINT);
const CDEC = IS_SOL ? 9 : Number(import.meta.env.VITE_COLLATERAL_DECIMALS || 6);
const CSYM = IS_SOL ? "SOL" : (import.meta.env.VITE_COLLATERAL_SYMBOL || "mUSDC");
const CUNIT = 10 ** CDEC;
const toUnits = (v: string | number) => BigInt(Math.round(Number(v) * CUNIT));
/** Wrap just enough SOL into the wSOL account to cover `need` (no-op for other mints). */
async function fundIxs(me: PublicKey, need: bigint): Promise<TransactionInstruction[]> {
  if (!IS_SOL) return [];
  const ata = getAssociatedTokenAddressSync(NATIVE_MINT, me);
  const have = (await balances([ata]))[0];
  const ixs: TransactionInstruction[] = [createAssociatedTokenAccountIdempotentInstruction(me, ata, me, NATIVE_MINT)];
  if (need > have) ixs.push(SystemProgram.transfer({ fromPubkey: me, toPubkey: ata, lamports: need - have }), createSyncNativeInstruction(ata));
  return ixs;
}
/** Unwrap all wSOL back to plain SOL (no-op for other mints). */
const unwrapIxs = (me: PublicKey): TransactionInstruction[] => IS_SOL ? [createCloseAccountInstruction(getAssociatedTokenAddressSync(NATIVE_MINT, me), me, me)] : [];
/** Spendable collateral: SOL balance (minus a fee reserve) plus any wSOL, or the token balance. */
async function spendable(me: PublicKey): Promise<bigint> {
  const tok = (await balances([getAssociatedTokenAddressSync(COLLATERAL, me)]))[0];
  if (!IS_SOL) return tok;
  const lam = BigInt(await DEVNET.getBalance(me));
  return tok + (lam > 80_000_000n ? lam - 80_000_000n : 0n);
}
const SYSTEM = new PublicKey("11111111111111111111111111111111");
const PM_MARKET_DISC = new Uint8Array([219, 190, 213, 55, 0, 227, 198, 154]);
const $ = <T extends HTMLElement = HTMLElement>(s: string, r: ParentNode = document) => r.querySelector(s) as T;
const app = $("#app");
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const ex = (a: string, kind = "account", cluster = "devnet") => `https://explorer.solana.com/${kind}/${a}${cluster === "devnet" ? "?cluster=devnet" : ""}`;

// ---------------------------------------------------------------------------
// Number formatting with decimals
// ---------------------------------------------------------------------------
function fmt(v: bigint, decimals: number, maxFrac = 2): string {
  const neg = v < 0n; let x = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const int = x / base; const frac = x % base;
  let s = int.toLocaleString("en-US");
  if (decimals > 0 && maxFrac > 0) {
    const f = frac.toString().padStart(decimals, "0").slice(0, maxFrac).replace(/0+$/, "");
    if (f) s += "." + f;
  }
  return (neg ? "-" : "") + s;
}
function parseUnits(s: string, decimals: number): bigint {
  const [i, f = ""] = s.replace(/,/g, "").trim().split(".");
  if (!/^-?\d*$/.test(i) || !/^\d*$/.test(f)) throw new Error("Threshold must be a number");
  return BigInt(i || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}

// ---------------------------------------------------------------------------
// Templates: facts that already live in account state
// ---------------------------------------------------------------------------
interface Template {
  id: string; name: string; hint: string;
  owner?: PublicKey; kind: O.Kind; offset: number; minLen: number; disc?: Uint8Array;
  unit: (info: AccountInfo<Buffer>, conn: Connection) => Promise<{ decimals: number; unit: string }>;
  noun: string;
}
async function mintDecimals(conn: Connection, mint: PublicKey) {
  const i = await conn.getAccountInfo(mint); return i ? i.data[44] : 0;
}
const TEMPLATES: Template[] = [
  { id: "balance", name: "Token balance", hint: "A vault, treasury or wallet's SPL token account", owner: TOKEN_PROGRAM_ID, kind: O.Kind.U64, offset: 64, minLen: 165,
    unit: async (i, c) => ({ decimals: await mintDecimals(c, new PublicKey(i.data.subarray(0, 32))), unit: "tokens" }), noun: "token balance" },
  { id: "supply", name: "Mint supply", hint: "Total supply of an SPL token", owner: TOKEN_PROGRAM_ID, kind: O.Kind.U64, offset: 36, minLen: 82,
    unit: async i => ({ decimals: i.data[44], unit: "tokens" }), noun: "supply" },
  { id: "supply22", name: "Token Extensions supply", hint: "Supply of a newer Token Extensions mint (PYUSD-style)", owner: TOKEN_2022_PROGRAM_ID, kind: O.Kind.U64, offset: 36, minLen: 82,
    unit: async i => ({ decimals: i.data[44], unit: "tokens" }), noun: "supply" },
  { id: "sol", name: "SOL balance", hint: "Lamports in any account. A wallet owner can move their own, so use it for demos", kind: O.Kind.Lamports, offset: 0, minLen: 0,
    unit: async () => ({ decimals: 9, unit: "SOL" }), noun: "SOL balance" },
  { id: "pm", name: "Another pm-AMM market", hint: "Settle on how a pm-AMM market resolved (1 = YES, 2 = NO)", owner: O.PM_AMM_ID, kind: O.Kind.U8, offset: 313, minLen: 314, disc: PM_MARKET_DISC,
    unit: async () => ({ decimals: 0, unit: "" }), noun: "winning side" },
  { id: "custom", name: "Any field", hint: "Click bytes in the strip to choose an offset", kind: O.Kind.U64, offset: 0, minLen: 8,
    unit: async () => ({ decimals: 0, unit: "" }), noun: "value" },
];

function guessUnits(q: { expectedOwner: PublicKey; kind: O.Kind; offset: number }, info: AccountInfo<Buffer> | null, conn: Connection) {
  const tokenish = q.expectedOwner.equals(TOKEN_PROGRAM_ID) || q.expectedOwner.equals(TOKEN_2022_PROGRAM_ID);
  if (q.kind === O.Kind.Lamports) return Promise.resolve({ decimals: 9, unit: "SOL" });
  if (tokenish && q.offset === 36 && info) return Promise.resolve({ decimals: info.data[44], unit: "tokens" });
  if (tokenish && q.offset === 64 && info) return mintDecimals(conn, new PublicKey(info.data.subarray(0, 32))).then(d => ({ decimals: d, unit: "tokens" }));
  return Promise.resolve({ decimals: 0, unit: "" });
}

// ---------------------------------------------------------------------------
// Who can move this number?
// ---------------------------------------------------------------------------
const UPGRADEABLE = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
interface Control { level: "one" | "program" | "none"; title: string; body: string }
const KNOWN: Record<string, string> = {
  [O.PM_AMM_ID.toBase58()]: "the $PREDICT pm-AMM", [TOKEN_PROGRAM_ID.toBase58()]: "the SPL Token program",
  [TOKEN_2022_PROGRAM_ID.toBase58()]: "the Token Extensions program", [O.ORACLELESS_ID.toBase58()]: "Oracleless",
};
const progName = (p: PublicKey) => KNOWN[p.toBase58()] ?? `program ${O.short(p)}`;
async function controlOf(conn: Connection, target: PublicKey, info: AccountInfo<Buffer>, kind: O.Kind, offset: number): Promise<Control> {
  const owner = info.owner; const d = info.data;
  const tokenish = owner.equals(TOKEN_PROGRAM_ID) || owner.equals(TOKEN_2022_PROGRAM_ID);
  const keyKind = async (k: PublicKey) => { const i = await conn.getAccountInfo(k); return !i || i.owner.equals(SYSTEM) ? { one: true, prog: SYSTEM } : { one: false, prog: i.owner }; };
  if (owner.equals(SYSTEM)) return { level: "one", title: "One key controls this number",
    body: `This is an ordinary wallet. Anyone can send SOL in, but only its owner can take SOL out, so the owner can steer the result. Good for a demo, not for real money.` };
  if (tokenish && kind !== O.Kind.Lamports && offset === 36 && d.length >= 82) {
    if (d.readUInt32LE(0) === 0) return { level: "none", title: "Nobody can mint more",
      body: "The mint authority is gone. Supply can only fall, and only when holders burn their own tokens." };
    const a = new PublicKey(d.subarray(4, 36)); const k = await keyKind(a);
    return k.one ? { level: "one", title: "One key can mint new supply",
      body: `${O.short(a)} can mint at any time. Bet only if that key's holder isn't trading this market.` }
      : { level: "program", title: "Minting follows program rules", body: `New supply is created only through ${progName(k.prog)}, not by a person.` };
  }
  if (tokenish && kind !== O.Kind.Lamports && offset === 64 && d.length >= 165) {
    const a = new PublicKey(d.subarray(32, 64)); const k = await keyKind(a);
    if (k.one) return { level: "one", title: "One wallet controls this balance",
      body: `${O.short(a)} can move these tokens out whenever it likes. Anyone can send tokens in.` };
    if (k.prog.equals(O.PM_AMM_ID)) return { level: "program", title: "A $PREDICT market vault",
      body: "Held by a pm-AMM market. It moves only when traders buy, add liquidity or claim. Pushing it means locking real money until every reading is taken." };
    return { level: "program", title: "Held by a program", body: `These tokens move only by the rules of ${progName(k.prog)}.` };
  }
  if (owner.equals(O.PM_AMM_ID) && d.length >= 40) {
    const a = new PublicKey(d.subarray(8, 40));
    return { level: "one", title: "Its result is set by one authority",
      body: `This pm-AMM market is resolved by ${O.short(a)}. Oracleless reads that result faithfully, but trusts whoever resolved it. Markets made by Oracleless have no such key.` };
  }
  let up = "";
  try { const pi = await conn.getAccountInfo(owner); if (pi?.owner.equals(UPGRADEABLE)) { const pd = await conn.getAccountInfo(new PublicKey(pi.data.subarray(4, 36))); if (pd && pd.data[12] === 1) up = ` That program can still be upgraded by ${O.short(new PublicKey(pd.data.subarray(13, 45)))}.`; } } catch { /* ignore */ }
  return { level: "program", title: "Only a program can change it", body: `${progName(owner)} owns this account, so the number moves only by its rules.${up}` };
}
function controlHTML(c: Control | null) {
  if (!c) return "";
  return `<div class="ctl ${c.level}"><div class="ctl-h"><i></i>Who can move this number?</div><b>${c.title}</b><p>${c.body}</p></div>`;
}

// Real devnet accounts worth betting on. Deadline: 12 Dec 2026, 12:00 UTC.
const FEATURE_END = Date.UTC(2026, 11, 12, 12, 0) / 1000;
const FEATURED = [
  { tpl: "balance", addr: "FAWLrMqBneTLu6CMWxccXPdVcuNRymANCYwUcP6sEKzK", cmp: O.Cmp.Gte, thr: "20000", label: "Biggest $PREDICT vault",
    q: "Will the biggest $PREDICT market vault still hold 20,000 USDC on 12 Dec?", note: "Deposits in the largest of 11,000+ pm-AMM markets on devnet" },
  { tpl: "supply", addr: "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ", cmp: O.Cmp.Gt, thr: "8000000", label: "$PREDICT test USDC supply",
    q: "Will $PREDICT's test USDC supply pass 8M by 12 Dec?", note: "Grows as hackathon builders mint from the faucet" },
  { tpl: "supply", addr: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", cmp: O.Cmp.Lt, thr: "18000000000000", label: "Circle devnet USDC supply",
    q: "Will burns take devnet USDC supply under 18 trillion by 12 Dec?", note: "Circle mints and burns it; no trader controls it" },
  { tpl: "pm", addr: "9kXFdV73gmoKtwhHCDXAwSMAJMtkNjvCYrSkJs1bNpwv", cmp: O.Cmp.Eq, thr: "1", label: "Biggest $PREDICT market's outcome",
    q: "Will the biggest $PREDICT market resolve YES?", note: "Settles on another market's result, which its creator resolves" },
];
const featuredHref = (f: typeof FEATURED[number]) => `#/new/${f.tpl}?a=${f.addr}&c=${f.cmp}&t=${f.thr}&e=${FEATURE_END}&q=${encodeURIComponent(f.q)}`;

// ---------------------------------------------------------------------------
// UI chrome
// ---------------------------------------------------------------------------
function toast(msg: string, kind: "ok" | "err" = "ok", ms = 6000) {
  let t = $(".toast");
  if (!t) { t = document.createElement("div"); t.className = "toast"; document.body.appendChild(t); }
  t.className = "toast" + (kind === "err" ? " err" : "");
  t.innerHTML = msg;
  requestAnimationFrame(() => t.classList.add("show"));
  clearTimeout((t as any)._h); (t as any)._h = setTimeout(() => t.classList.remove("show"), ms);
}
const txLink = (sig: string) => `<a href="${ex(sig, "tx")}" target="_blank" rel="noopener">View transaction</a>`;
function errText(e: any): string {
  const logs: string[] = e?.logs ?? e?.transactionLogs ?? [];
  const m = logs.find(l => l.includes("Error Message:"));
  if (m) return m.split("Error Message:")[1].trim();
  const msg = String(e?.message ?? e);
  if (/User rejected|rejected the request/i.test(msg)) return "You declined the request in your wallet.";
  if (/insufficient lamports|0x1\b/.test(msg)) return "Not enough devnet SOL. Get some at faucet.solana.com.";
  return msg.slice(0, 240);
}


// ---------------------------------------------------------------------------
// Byte grid (market builder): click a byte to pick an offset
// ---------------------------------------------------------------------------
function renderBytes(el: HTMLElement, data: Uint8Array, field: { offset: number; width: number } | null, opts: { pick?: (i: number) => void; max?: number } = {}) {
  const max = Math.min(data.length, opts.max ?? 192);
  const html: string[] = [];
  for (let i = 0; i < max; i++) {
    const b = data[i];
    const inF = field && i >= field.offset && i < field.offset + field.width;
    html.push(`<div class="byte${b === 0 && !inF ? " z" : ""}${inF ? " in" : ""}${opts.pick ? " pick" : ""}" data-i="${i}" title="byte ${i}">${b.toString(16).padStart(2, "0")}</div>`);
  }
  el.innerHTML = html.join("");
  if (opts.pick) el.querySelectorAll<HTMLElement>(".byte").forEach(b => b.addEventListener("click", () => opts.pick!(Number(b.dataset.i))));
}


let stops: Array<() => void> = [];
const stopAll = () => { stops.forEach(f => f()); stops = []; };
let pollTimer: any;

/** "1,234.56" → 1,234<small>.56</small> */
function numHTML(s: string) {
  const i = s.indexOf(".");
  return i < 0 ? s : `${s.slice(0, i)}<small>${s.slice(i)}</small>`;
}
const usd = (v: number) => v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: v !== 0 && Math.abs(v) < 10 ? 4 : 2 });

const ICON: Record<string, string> = {
  app: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="9" rx="2"/><rect x="14" y="3" width="7" height="5" rx="2"/><rect x="14" y="12" width="7" height="9" rx="2"/><rect x="3" y="16" width="7" height="5" rx="2"/></svg>`,
  markets: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 20h18M6 16V9M11 16V5M16 16v-6M21 16v-3"/></svg>`,
  new: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/></svg>`,
  how: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/></svg>`,
  home: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 11l8-7 8 7v9H4z"/></svg>`,
};

function walletPill() {
  const pk = W.pubkey();
  return pk
    ? `<button class="wallet-pill" id="wbtn" title="Disconnect">${O.short(pk)}<i></i></button>`
    : `<button class="btn yel" id="wbtn">Connect wallet</button>`;
}
function bindWallet() {
  const b = $("#wbtn");
  if (!b) return;
  b.onclick = async () => {
    try {
      if (W.pubkey()) { await W.disconnect(); location.hash = "#/"; }
      else { await W.connect(); if (!location.hash.match(/^#\/(app|markets|new|m\/)/)) location.hash = "#/app"; else route(); }
    } catch (e) { toast(errText(e), "err"); }
  };
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------
type Row = { q: O.QuestionState; m: O.PmMarket | null; u?: { decimals: number; unit: string }; c?: Control | null };
async function loadQuestions(): Promise<Row[]> {
  const accs = await DEVNET.getProgramAccounts(O.ORACLELESS_ID, {
    filters: [{ dataSize: O.QUESTION_SIZE }, { memcmp: { offset: 0, bytes: bs58.encode(O.QUESTION_DISCRIMINATOR) } }],
  });
  const qs = accs.map(a => O.decodeQuestion(a.pubkey, a.account.data as Buffer));
  const ms = qs.length ? await DEVNET.getMultipleAccountsInfo(qs.map(q => q.pmMarket)) : [];
  const ts = qs.length ? await DEVNET.getMultipleAccountsInfo(qs.map(q => q.target)) : [];
  const extra = await Promise.all(qs.map(async (q, i) => {
    const ti = ts[i] as AccountInfo<Buffer> | null;
    const u = await guessUnits(q, ti, DEVNET).catch(() => ({ decimals: 0, unit: "" }));
    const c = ti ? await controlOf(DEVNET, q.target, ti, q.kind, q.offset).catch(() => null) : null;
    return { u, c };
  }));
  return qs.map((q, i) => ({ q, m: ms[i] ? O.decodePmMarket(ms[i]!.data as Buffer) : null, ...extra[i] }))
    .sort((a, b) => Number(a.q.settled) - Number(b.q.settled) || a.q.endTs - b.q.endTs);
}
async function balances(accts: PublicKey[]): Promise<bigint[]> {
  const out: bigint[] = [];
  for (let i = 0; i < accts.length; i += 100) {
    const infos = await DEVNET.getMultipleAccountsInfo(accts.slice(i, i + 100));
    infos.forEach(b => out.push(b && b.data.length >= 72 ? (b.data as Buffer).readBigUInt64LE(64) : 0n));
  }
  return out;
}

function sentence(q: { comparator: O.Cmp; threshold: bigint }, noun: string, target: string, decimals: number, unit: string, endTs: number) {
  const d = new Date(endTs * 1000);
  return `Will the ${noun} of ${target} be ${O.CMP_WORDS[q.comparator]} ${fmt(q.threshold, decimals, decimals)} ${unit} on ${d.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZoneName: "short" })}?`.replace(/\s+\?/, "?");
}
function timeLeft(endTs: number) {
  const s = endTs - Math.floor(Date.now() / 1000);
  if (s <= 0) return "Deadline passed";
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h left` : h ? `${h}h ${m}m left` : `${m}m ${s % 60}s left`;
}
function stateLabel(q: O.QuestionState) {
  if (q.settled) return q.outcome === 1 ? "Settled YES" : "Settled NO";
  if (Date.now() / 1000 < q.endTs) return timeLeft(q.endTs);
  return q.obsCount < 3 ? `Reading ${q.obsCount}/3` : "Ready to settle";
}
function stateChip(q: O.QuestionState) {
  if (q.settled) return `<span class="chip ${q.outcome === 1 ? "solid-y" : "solid-n"}">${stateLabel(q)}</span>`;
  if (Date.now() / 1000 >= q.endTs) return `<span class="chip solid-f">${stateLabel(q)}</span>`;
  return `<span class="chip"><i style="color:var(--yellow)"></i>${stateLabel(q)}</span>`;
}
function oddbar(p: number) {
  const y = Math.round(p * 100);
  return `<div style="display:flex;align-items:center;gap:10px"><div class="oddbar"><i style="width:${y}%;background:var(--blue)"></i><i style="width:${100 - y}%;background:var(--red)"></i></div><b style="font-size:13px">${y}%</b></div>`;
}
function marketsTable(rows: Row[], empty: string) {
  if (!rows.length) return `<div class="empty">${empty}</div>`;
  return `<div class="tblwrap"><table class="tbl"><thead><tr><th>Market</th><th>YES price</th><th>Reads</th><th>Status</th></tr></thead><tbody>${rows.map(({ q, m, u, c }) => `
    <tr class="link" data-href="#/m/${q.address.toBase58()}"><td><div class="q">${esc(q.title)}</div><div class="sub">Opened at ${fmt(q.openingValue, u?.decimals ?? 0)}, YES if ${O.CMP_SYMBOL[q.comparator]} ${fmt(q.threshold, u?.decimals ?? 0)} ${u?.unit ?? ""}${c ? ` <span class="ctlchip ${c.level}">${c.level === "one" ? "One key can move it" : c.level === "none" ? "Nobody can mint" : "Program rules only"}</span>` : ""}</div></td>
    <td>${oddbar(m ? O.yesPrice(m) : .5)}</td><td><span class="chip">${O.short(q.target)}</span></td><td>${stateChip(q)}</td></tr>`).join("")}</tbody></table></div>`;
}
function bindRows(root: ParentNode = document) {
  root.querySelectorAll<HTMLElement>("tr.link").forEach(r => r.addEventListener("click", () => { location.hash = r.dataset.href!; }));
}

// ---------------------------------------------------------------------------
// Landing
// ---------------------------------------------------------------------------
async function viewLanding(scrollTo?: string) {
  const SRC = {
    polyDocs: "https://docs.polymarket.com/developers/resolution/UMA",
    ukraine: "https://www.theblock.co/post/348171/polymarket-says-governance-attack-by-uma-whale-to-hijack-a-bets-resolution-is-unprecedented",
    strategy: "https://cointelegraph.com/news/polymarket-dispute-strategys-bitcoin-sale-resolves-no",
    wsj: "https://financemagnates.com/fintech/polymarkets-arbitration-model-faces-conflict-of-interest-questions",
  };
  const USES = [
    { who: "DeFi protocols", q: "Will this vault pass $50M deposited by the end of Q1?", how: "Reads the vault's token account" },
    { who: "Token launches", q: "Will the burn take supply under 900M by launch day?", how: "Reads the mint's total supply" },
    { who: "DAOs", q: "Will this proposal pass?", how: "Reads the vote tally in the proposal account" },
    { who: "Liquid staking", q: "Will JitoSOL supply be above 14M on 31 Dec?", how: "Reads the stake pool's mint" },
  ];
  document.body.innerHTML = `
  <div class="ticker" id="ticker" aria-hidden="true"></div>
  <header class="lnav"><div class="in">
    <a class="logo" href="#/">${U.LOGO}Oracleless</a>
    <nav><a href="#how">How it works</a><a href="#who">Who it's for</a><a href="#security">Security</a><a href="#/markets">Markets</a><a href="#/docs">Docs</a></nav>
    <div class="right"><a class="btn sm" href="#/app">Launch app</a>${walletPill()}</div>
  </div></header>
  <main>
    <section class="wrap hero hero2">
      <div class="h-left">
        <span class="badge"><b>New</b><span>Keyless resolution for the $PREDICT pm-AMM</span></span>
        <h1>${U.words("Prediction markets that settle from")} <span class="hl">${U.words("Solana itself.", 260)}</span></h1>
        <p class="tag3">No oracle. No vote. No dispute.</p>
        <p class="lede">Oracleless markets read their answer straight from a Solana account when the deadline passes. No oracle, no vote, no one who can overrule it.</p>
        <div class="ctas"><a class="btn yel" href="#/start">Try it in 3 minutes</a><a class="btn" href="#/docs">Read the docs</a></div>
      </div>
      <div class="h-right">
        <div class="ps prob">
          <div class="ps-k"><i></i>The problem</div>
          <h3>A token vote decides who won.</h3>
          <p>On today's biggest prediction market, outcomes are proposed by a person and settled by token holders if anyone disputes. It takes 2 hours to 6 days, costs $750 bonds, and it has gone wrong: a $7M market at 9% YES resolved YES after one holder swung the vote.</p>
          <div class="ps-stats"><div><b>2h–6 days</b><span>to pay out</span></div><div><b>$750</b><span>bond per side</span></div><div><b>60%</b><span>of voters also bet</span></div></div>
        </div>
        <div class="ps sol">
          <div class="ps-k"><i></i>What Oracleless solves</div>
          <h3>The chain decides, because the answer is already there.</h3>
          <p>Vault deposits, token supply, treasury balances and market outcomes are numbers in Solana accounts. Oracleless reads them three times after the deadline and settles the pm-AMM market itself.</p>
          <div class="ps-stats"><div><b>~20 s</b><span>to pay out</span></div><div><b>0.00002 SOL</b><span>to settle</span></div><div><b>0</b><span>people with a key</span></div></div>
        </div>
      </div>
      <div class="shot-wrap" style="grid-column:1 / -1"><div class="shot" id="shot">
        <div class="inner">
          <div class="side"><div class="logo" style="color:#fff;font-size:15px;padding:4px 6px 12px">${U.LOGO}Oracleless</div>
            <div class="it on"><i></i>Dashboard</div><div class="it"><i></i>Markets</div><div class="it"><i></i>Create</div></div>
          <div class="grid g12">
            <div class="card c8" style="background:var(--card-2)"><div class="card-h"><span>JitoSOL supply, read live from mainnet</span><span class="chip f">Bytes 36–43</span></div>
              <div class="num n-xl" style="margin-top:14px" id="hval">…</div>
              <canvas class="skyline" id="sky" style="height:120px;margin-top:16px"></canvas></div>
            <div class="card c4" style="background:var(--card-2)"><div class="card-h"><span>Example market</span></div>
              <div style="font-weight:600;margin-top:10px;font-size:14px">Will JitoSOL supply be above 14M on 31 Dec?</div>
              ${U.ring(0.64)}</div>
          </div>
        </div>
      </div></div>
    </section>

    <section class="wrap sec" id="problem">
      <div class="sec-h reveal"><span class="kick">The problem</span><h2>Nobody should vote on who won.</h2><p>On the biggest prediction market, a proposer posts an answer, anyone can dispute it, and a dispute ends in a token-holder vote.</p></div>
      <div class="grid g12">
        <div class="card c7 reveal"><div class="card-h"><span>From deadline to payout</span><b>Same question, two systems</b></div>
          <div class="race" id="race">
            <div><div class="lane-h"><span>Oracle vote (Polymarket + UMA)</span><b id="tClock">Proposed</b></div>
              <div class="track"><i class="slow"></i><span class="seg" style="left:0">Proposal</span><span class="seg" style="left:22%">2h challenge</span><span class="seg" style="left:48%">Dispute</span><span class="seg" style="left:72%">Token vote</span></div>
              <div class="lane-f">About 2 hours if nobody disputes, <a href="${SRC.polyDocs}" target="_blank" rel="noopener">4–6 days</a> if someone does.</div></div>
            <div><div class="lane-h"><span>Oracleless</span><b id="oClock" style="color:var(--yellow)">0s</b></div>
              <div class="track"><i class="fast"></i><span class="seg" style="left:0">3 readings</span><span class="seg" style="left:62%">Settle and pay out</span></div>
              <div class="lane-f">Three readings 20 slots apart, then settle. Four transaction fees, about 0.00002 SOL.</div></div>
          </div></div>
        <div class="card c5 reveal"><div class="card-h"><span>Side by side</span></div>
          <div class="vs" style="margin-top:8px">
            <div></div><div>Oracle vote</div><div>Oracleless</div>
            <div>Who decides</div><div class="r">Token holders</div><div class="g">The account itself</div>
            <div>Can it be overruled</div><div class="r">Yes, by a vote</div><div class="g">No</div>
            <div>Cost to settle</div><div class="r">$750 bonds</div><div class="g">~0.00002 SOL</div>
            <div>Time to payout</div><div class="r">2h to 6 days</div><div class="g">~20 seconds</div>
          </div></div>
        <a class="card c4 case reveal" href="${SRC.ukraine}" target="_blank" rel="noopener"><div class="big">$7M</div><h3>Ukraine mineral deal, March 2025</h3><p>A market at 9% YES resolved YES after a large UMA holder swung the vote. No refunds were issued.</p><span class="src">The Block</span></a>
        <a class="card c4 case reveal" href="${SRC.strategy}" target="_blank" rel="noopener"><div class="big">32 BTC</div><h3>Did Strategy sell Bitcoin?</h3><p>Token holders voted NO after two dispute rounds, though Strategy later disclosed selling 32 BTC inside the window.</p><span class="src">Cointelegraph</span></a>
        <a class="card c4 case reveal" href="${SRC.wsj}" target="_blank" rel="noopener"><div class="big">60%</div><h3>Voters are also bettors</h3><p>At least 60% of active UMA voters are linked to Polymarket accounts, a Wall Street Journal analysis found.</p><span class="src">Finance Magnates, citing the WSJ</span></a>
      </div>
    </section>

    <section class="wrap sec" id="case">
      <div class="sec-h reveal"><span class="kick">Why it matters</span><h2>Remove resolution, don't just speed it up.</h2><p>For every question whose answer is already stored on Solana, there is nothing left to vote on.</p></div>
      <div class="grid g12 case2">
        <div class="card c6 reveal k-y"><h3>Nobody can overrule it</h3><p>Three readings, a median, a settle call. About 20 seconds and a fraction of a cent. No proposer, no bond, no dispute window, and no key that can change the answer.</p></div>
        <div class="card c6 reveal k-b"><h3>It plugs into a live protocol</h3><p>The $PREDICT pm-AMM lists centralized resolution as its first known risk. Oracleless fixes that through the pm-AMM's existing authority field: the authority becomes a program address, and the pm-AMM itself doesn't change.</p></div>
        <div class="card c4 reveal"><h3>Why Solana</h3><p>Every fact is an account with a known layout. Slots are 400ms and fees are tiny, so reading the chain three times costs almost nothing.</p></div>
        <div class="card c4 reveal"><h3>Who uses it first</h3><p>Crypto-native traders and teams betting on numbers they already watch: vault deposits, token burns, DAO votes, staking supply.</p></div>
        <div class="card c4 reveal k-r"><h3>The honest rule</h3><p>Oracleless proves the reading is true. It can't make an account's owner honest, so every market shows who can move its number. Pick facts no single bettor controls.</p></div>
      </div>
    </section>

    <section class="wrap sec" id="how">
      <div class="sec-h reveal"><span class="kick">How it works</span><h2>The answer is already on chain.</h2><p>Vault deposits, token supply and treasury balances are numbers in Solana accounts. Nobody needs to report them. They only need to be read at the right time.</p></div>
      <div class="grid g12">
        <div class="card c4 step reveal"><div class="n">1</div><h3>Point at the answer</h3><p>Name the account, the program that must own it and the bytes that hold the number. The program reads it at creation, so a market can't point at something it can't read.</p></div>
        <div class="card c4 step reveal"><div class="n">2</div><h3>Trade on the pm-AMM</h3><p>YES and NO trade on the $PREDICT pm-AMM. Its resolution authority is an Oracleless program address, so no person holds the key.</p></div>
        <div class="card c4 step reveal"><div class="n">3</div><h3>Anyone settles it</h3><p>After the deadline anyone can record three readings at least 20 slots apart, and an open-source settler bot does it automatically within minutes. The median decides, so a value held for one slot can't win.</p></div>
      </div>
    </section>

    <section class="wrap sec" id="who">
      <div class="sec-h reveal"><span class="kick">Who it's for</span><h2>One settlement layer, four kinds of user.</h2></div>
      <div class="grid g12 who">
        <div class="card c3 reveal w-y"><h3>Traders</h3><p>Outcomes you can check yourself. Every result is three readings of a public account, and nobody can overrule them.</p><a href="#/markets">Browse markets</a></div>
        <div class="card c3 reveal w-b"><h3>Market creators and communities</h3><p>Launch a market about any on-chain fact in about a minute: a vault, a supply, a treasury, another market's result.</p><a href="#/new">Create a market</a></div>
        <div class="card c3 reveal w-r"><h3>Protocols and DAOs</h3><p>Run markets on your own TVL or governance and read the price as a signal of what your community expects.</p><a href="#/docs">How markets are defined</a></div>
        <div class="card c3 reveal"><h3>Developers</h3><p>Open-source Anchor program and a TypeScript client. Create, settle and trade markets from your own code.</p><a href="https://github.com/GodlyDeveloper1/oracleless" target="_blank" rel="noopener">View the code</a></div>
      </div>
    </section>

    <section class="wrap sec" id="security">
      <div class="sec-h reveal"><span class="kick">Security</span><h2>What protects a settlement, and what doesn't.</h2></div>
      <div class="grid g12 sec2">
        <div class="card c4 reveal"><h3>No key can resolve</h3><p>Each pm-AMM market's authority is an Oracleless program address. No private key exists that could sign a different result.</p></div>
        <div class="card c4 reveal"><h3>Three readings, median wins</h3><p>Settlement needs three readings at least 20 slots apart. A value pushed for one slot or one transaction can't decide the market.</p></div>
        <div class="card c4 reveal"><h3>Checked at creation</h3><p>The program verifies the account's owner program and that the field can be read before the market opens.</p></div>
        <div class="card c6 reveal"><h3>Who can move this number?</h3><p>Every market shows who controls its account. If one wallet could steer the result, traders see a red warning before they bet.</p></div>
        <div class="card c6 reveal"><h3>Open source, not yet audited</h3><p>MIT licensed and tested end to end on a local validator. This is a hackathon build on devnet: no audit yet, so don't use it for real money.</p></div>
      </div>
      <div class="addrs reveal">
        <a href="https://explorer.solana.com/address/AveX9HGToPJz7RN6CwviKK8VMgSYu1mq5bCNrNXgwNjB?cluster=devnet" target="_blank" rel="noopener"><small>Oracleless program (devnet)</small><code>AveX9HGToPJz7RN6CwviKK8VMgSYu1mq5bCNrNXgwNjB</code></a>
        <a href="https://explorer.solana.com/address/GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y?cluster=devnet" target="_blank" rel="noopener"><small>$PREDICT pm-AMM program</small><code>GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y</code></a>
      </div>
    </section>

    <section class="wrap sec" id="traction">
      <div class="sec-h reveal"><span class="kick">On chain right now</span><h2>Read live from Solana devnet.</h2><p>These numbers come straight from the program's accounts every time this page loads.</p></div>
      <div class="grid g12 stats3" id="trac">
        <div class="card c4"><b id="t1">…</b><span>markets created</span></div>
        <div class="card c4"><b id="t2">…</b><span>settled with no one deciding</span></div>
        <div class="card c4"><b id="t3">…</b><span>transactions on their pm-AMM markets</span></div>
      </div>
    </section>

    <section class="wrap sec" id="uses">
      <div class="sec-h reveal"><span class="kick">What you can ask</span><h2>If it's in an account, it's a market.</h2><p>These accounts are live on devnet and no trader controls them. Pick one and the builder fills itself in.</p></div>
      <div class="grid g12">${FEATURED.map((f, i) => `
        <a class="card c6 use live reveal" href="${featuredHref(f)}"><div class="card-h"><span>${f.label}</span><span class="chip" id="fv${i}">reading…</span></div><h3>${esc(f.q)}</h3><p>${f.note}</p><span class="go">Create this market</span></a>`).join("")}
      </div>
      <div class="ideas reveal"><span class="dim">The same markets on mainnet:</span>${USES.map(u => `<div class="idea"><small>${u.who}</small><b>${u.q}</b><span>${u.how}</span></div>`).join("")}</div>
      <div class="cta-band reveal"><h2>Open a market the chain will settle.</h2>
        <div><p>Connect a wallet on devnet. Creating a market costs about 0.06 SOL in rent, most of it returned when it settles.</p><button class="btn" style="margin-top:18px" id="bandConnect">${W.pubkey() ? "Open your dashboard" : "Connect wallet"}</button></div></div>
      <p class="dim" style="text-align:center;margin-top:28px;font-size:13px">Oracleless is for facts that live on Solana. Elections and sports still need an oracle.</p>
      <div class="faq reveal" id="faq"><h2>Questions</h2>
        <details><summary>What can a market be about?</summary><p>Any number stored in a Solana account: a token balance, a mint's supply, a SOL balance, a field in a program's account, or another pm-AMM market's result. Facts that aren't on chain, like elections or sports, still need an oracle.</p></details>
        <details><summary>Who settles a market?</summary><p>Anyone. After the deadline, anyone can record the three readings and call settle, and our open-source settler bot does it automatically. The program decides the result; the caller only pays a tiny fee.</p></details>
        <details><summary>Can someone manipulate the result?</summary><p>Not by holding a value for one slot: the median of three spaced readings decides. Someone who controls the account itself can move it, which is why every market shows who controls its number.</p></details>
        <details><summary>Where do winnings come from?</summary><p>From the pm-AMM market's vault, which holds the liquidity and every trader's stake. After settlement, each winning token redeems for 1 SOL.</p></details>
        <details><summary>Is this on mainnet?</summary><p>Not yet. Oracleless is live on Solana devnet and unaudited, so it trades devnet SOL with no real value.</p></details>
      </div>
    </section>
  </main>
  <footer class="lf"><div class="in"><span>Oracleless, open source (MIT). Solana devnet. Unaudited.</span><a href="#/about">About</a><a href="#/docs">Docs</a><a href="#/terms">Terms</a><a href="#/privacy">Privacy</a><a href="https://github.com/GodlyDeveloper1/oracleless" target="_blank" rel="noopener">GitHub</a></div></footer>`;
  bindWallet();
  const goApp = async () => { try { if (!W.pubkey()) await W.connect(); location.hash = "#/app"; } catch (e) { toast(errText(e), "err"); } };
  const bc = document.getElementById("bandConnect"); if (bc) bc.onclick = goApp;
  loadTraction();
  U.reveals();
  if (scrollTo) setTimeout(() => document.getElementById(scrollTo)?.scrollIntoView({ behavior: "smooth" }), 80);
  else window.scrollTo({ top: 0 });

  // product shot flattens as you scroll
  const shot = $("#shot");
  const onScroll = () => {
    const k = Math.min(1, window.scrollY / 420);
    shot.style.setProperty("--tilt", `${22 * (1 - k)}deg`);
    shot.style.setProperty("--sc", `${0.94 + 0.06 * k}`);
  };
  window.addEventListener("scroll", onScroll, { passive: true }); onScroll();
  stops.push(() => window.removeEventListener("scroll", onScroll));

  // race plays when it scrolls into view
  const race = $("#race");
  const io = new IntersectionObserver(es => es.forEach(e => {
    if (!e.isIntersecting) return;
    io.disconnect(); race.classList.add("go");
    const t0 = performance.now();
    const tick = (t: number) => {
      const k = Math.min(1, (t - t0 - 200) / 5200); if (k < 0) { requestAnimationFrame(tick); return; }
      const f = Math.min(1, k * 4.3);
      $("#oClock").textContent = f < 1 ? `${Math.round(f * 20)}s` : "~20s, paid";
      $("#tClock").textContent = k < .22 ? "Proposed" : k < .48 ? "Waiting 2h" : k < .72 ? "Disputed" : k < 1 ? "Voting" : "Up to 6 days";
      if (k < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }), { threshold: .4 });
  io.observe(race);
  U.animateRings();

  const JITOSOL = new PublicKey("J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn");
  MAINNET.getAccountInfo(JITOSOL).then(info => {
    if (!info) throw new Error("no account");
    stops.push(U.skyline($("#sky") as HTMLCanvasElement, info.data, { offset: 36, width: 8 }, { delay: 900, rows: 12 }));
    const v = Number(info.data.readBigUInt64LE(36)) / 1e9;
    const el = $("#hval"); const t0 = performance.now();
    const tick = (t: number) => { const k = Math.min(1, (t - t0) / 1600); const e = 1 - Math.pow(1 - k, 4); el.innerHTML = numHTML(usd(v * e)); if (k < 1) requestAnimationFrame(tick); };
    setTimeout(() => requestAnimationFrame(tick), 900);
  }).catch(() => {
    const demo = new Uint8Array(82); for (let i = 0; i < 36; i++) demo[i] = (i * 53) % 256;
    demo.set([0x8c, 0x1f, 0x52, 0x7e, 0x1c, 0x2b, 0x0f, 0x00], 36); demo[44] = 9;
    stops.push(U.skyline($("#sky") as HTMLCanvasElement, demo, { offset: 36, width: 8 }, { delay: 900, rows: 12 }));
    $("#hval").textContent = "Supply";
  });

  loadQuestions().then(renderTicker).catch(() => renderTicker([]));
  DEVNET.getMultipleAccountsInfo(FEATURED.map(f => new PublicKey(f.addr))).then(async infos => {
    for (let i = 0; i < FEATURED.length; i++) {
      const f = FEATURED[i], inf = infos[i] as AccountInfo<Buffer> | null, el = document.getElementById(`fv${i}`);
      if (!inf || !el) continue;
      const t = TEMPLATES.find(x => x.id === f.tpl)!;
      if (f.tpl === "pm") { const side = inf.data[t.offset]; el.textContent = side === 1 ? "Resolved YES" : side === 2 ? "Resolved NO" : "Not resolved yet"; continue; }
      const u = await t.unit(inf, DEVNET).catch(() => ({ decimals: 0, unit: "" }));
      el.textContent = `Now ${fmt(inf.data.readBigUInt64LE(t.offset), u.decimals, 0)}`;
    }
  }).catch(() => {});
}

function renderTicker(rows: Row[]) {
  const t = $("#ticker"); if (!t) return;
  const items = rows.length
    ? rows.map(({ q, m }) => { const y = Math.round((m ? O.yesPrice(m) : .5) * 100); return `<span>${esc(q.title.slice(0, 70))} <b class="y">YES ${y}%</b> <b class="n">NO ${100 - y}%</b> <b class="f">${stateLabel(q)}</b></span>`; })
    : [`<span><b class="f">No oracle.</b> No vote. No dispute window.</span>`, `<span>Markets read the answer from <b class="f">account state</b></span>`, `<span>Trading on the <b class="y">$PREDICT pm-AMM</b></span>`];
  const html = items.join("");
  t.innerHTML = `<div class="track2">${html}${html}${html}${html}</div>`;
}

// ---------------------------------------------------------------------------
// App shell
// ---------------------------------------------------------------------------
function shell(active: string, title: string, actions = "") {
  const nav = [["app", "Dashboard", "#/app"], ["markets", "Markets", "#/markets"], ["new", "Create market", "#/new"], ["how", "How it works", "#how-page"], ["home", "Home", "#/"]];
  document.body.innerHTML = `<div class="app">
    <aside class="sidebar"><a class="logo" href="#/">${U.LOGO}Oracleless</a>
      ${nav.map(([k, l, h]) => `<a class="it${k === active ? " on" : ""}" href="${h === "#how-page" ? "#/how" : h}">${ICON[k]}${l}</a>`).join("")}
      <div class="net-card"><b><i></i>Solana devnet</b>Markets trade in devnet SOL on the $PREDICT pm-AMM.
        <button id="rpcBtn" style="display:block;margin-top:10px;font-size:12px;font-weight:600;color:var(--yellow)">${savedRpc ? "Using your RPC · change" : "Use your own RPC"}</button></div>
    </aside>
    <div>
      <header class="topbar"><h1>${title}</h1><div class="right">${actions}${walletPill()}</div></header>
      <nav class="mobile-tabs">${nav.slice(0, 3).map(([k, l, h]) => `<a class="${k === active ? "on" : ""}" href="${h}">${l}</a>`).join("")}</nav>
      <div class="main" id="app"></div>
    </div>
  </div>`;
  bindWallet();
  $("#rpcBtn")?.addEventListener("click", () => {
    const v = window.prompt("Devnet RPC URL (for example your Helius devnet URL). Leave empty to use the public one.", savedRpc);
    if (v === null) return;
    try { localStorage.setItem("oracleless.rpc", v.trim()); } catch {}
    location.reload();
  });
  window.scrollTo({ top: 0 });
  return $("#app");
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------
async function viewDashboard() {
  const main = shell("app", "Dashboard", `<a class="btn sm yel" href="#/new">Create market</a>`);
  const me = W.pubkey();
  if (!me) {
    main.innerHTML = `<div class="card" style="text-align:center;padding:60px 24px">
      <div class="num n-lg">Connect a wallet to see your dashboard</div>
      <p class="dim" style="margin:14px auto 24px;max-width:52ch">Your positions, the markets you created, fees you've earned and markets waiting for a reading all show up here.</p>
      <button class="btn yel" id="dConnect">Connect wallet</button></div>`;
    $("#dConnect").onclick = () => W.connect().catch(e => toast(errText(e), "err"));
    return;
  }
  main.innerHTML = `<div class="card"><p class="dim">Loading your dashboard from devnet…</p></div>`;
  let rows: Row[] = [];
  try { rows = await loadQuestions(); } catch (e) { main.innerHTML = `<div class="card"><p class="dim">Couldn't reach devnet: ${esc(errText(e))}</p></div>`; return; }
  const live = rows.filter(r => r.m);
  const atas: PublicKey[] = [getAssociatedTokenAddressSync(COLLATERAL, me)];
  const walletSpend = Number(await spendable(me)) / CUNIT;
  live.forEach(({ m }) => atas.push(getAssociatedTokenAddressSync(m!.yesMint, me), getAssociatedTokenAddressSync(m!.noMint, me)));
  const mine = rows.filter(r => r.q.creator.equals(me));
  mine.forEach(({ q }) => atas.push(getAssociatedTokenAddressSync(COLLATERAL, O.resolverPda(q.address), true)));
  const bals = await balances(atas);
  const usdcBal = walletSpend;
  type Pos = { r: Row; side: "YES" | "NO"; shares: number; price: number; value: number; claimable: boolean; lost: boolean };
  const pos: Pos[] = [];
  live.forEach((r, i) => {
    const y = Number(bals[1 + i * 2]) / CUNIT, n = Number(bals[2 + i * 2]) / CUNIT;
    const p = O.yesPrice(r.m!);
    const add = (side: "YES" | "NO", shares: number) => {
      if (shares <= 0) return;
      const won = r.q.settled && ((side === "YES") === (r.q.outcome === 1));
      const price = r.q.settled ? (won ? 1 : 0) : side === "YES" ? p : 1 - p;
      pos.push({ r, side, shares, price, value: shares * price, claimable: r.q.settled && won, lost: r.q.settled && !won });
    };
    add("YES", y); add("NO", n);
  });
  const feeOf = new Map<string, number>();
  mine.forEach(({ q }, i) => feeOf.set(q.address.toBase58(), Number(bals[1 + live.length * 2 + i]) / CUNIT));
  const posValue = pos.reduce((a, p) => a + p.value, 0);
  const claimable = pos.filter(p => p.claimable).reduce((a, p) => a + p.value, 0);
  const fees = [...feeOf.values()].reduce((a, b) => a + b, 0);
  const total = usdcBal + posValue;
  const yesExp = pos.filter(p => !p.r.q.settled && p.side === "YES").reduce((a, p) => a + p.value, 0);
  const noExp = pos.filter(p => !p.r.q.settled && p.side === "NO").reduce((a, p) => a + p.value, 0);
  const now = Date.now() / 1000;
  const waiting = rows.filter(r => !r.q.settled && now >= r.q.endTs);

  main.innerHTML = `
    <div class="grid g12">
      <div class="card c8 reveal">
        <div class="card-h"><span>Total balance</span><span class="seg"><button class="on">${CSYM}</button></span></div>
        <div class="num n-xl" style="margin-top:16px" id="tot">${numHTML(usd(total))}</div>
        <div class="dim" style="margin-top:8px;font-size:13px">${numHTML(usd(usdcBal))} in your wallet and ${numHTML(usd(posValue))} in ${pos.filter(p => !p.lost).length} position${pos.length === 1 ? "" : "s"}, valued at pm-AMM prices</div>
        <div style="display:flex;height:12px;border-radius:999px;overflow:hidden;margin-top:22px;background:var(--card-2)">
          <i style="width:${total ? (usdcBal / total) * 100 : 0}%;background:#fff"></i><i style="width:${total ? (yesExp / total) * 100 : 0}%;background:var(--blue)"></i><i style="width:${total ? (noExp / total) * 100 : 0}%;background:var(--red)"></i><i style="width:${total ? (claimable / total) * 100 : 0}%;background:var(--yellow)"></i></div>
        <div class="legend"><span><i style="background:#fff"></i>Wallet</span><span><i style="background:var(--blue)"></i>YES positions</span><span><i style="background:var(--red)"></i>NO positions</span><span><i style="background:var(--yellow)"></i>Ready to claim</span></div>
        <div style="display:flex;gap:10px;margin-top:20px;flex-wrap:wrap"><a class="btn sm" href="#/markets">Find a market</a><a class="btn sm" href="https://faucet.solana.com" target="_blank" rel="noopener">Get devnet SOL</a></div>
      </div>
      <div class="card c4 reveal" style="display:grid;gap:12px;align-content:start">
        <div class="card-h"><span>At a glance</span></div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
          <div style="background:var(--card-2);border-radius:14px;padding:14px"><div class="dim" style="font-size:12px">Ready to claim</div><div class="num n-md" style="margin-top:8px;color:var(--yellow)">${numHTML(usd(claimable))}</div></div>
          <div style="background:var(--card-2);border-radius:14px;padding:14px"><div class="dim" style="font-size:12px">Creator fees</div><div class="num n-md" style="margin-top:8px">${numHTML(usd(fees))}</div></div>
          <div style="background:var(--card-2);border-radius:14px;padding:14px"><div class="dim" style="font-size:12px">Open positions</div><div class="num n-md" style="margin-top:8px">${pos.filter(p => !p.r.q.settled).length}</div></div>
          <div style="background:var(--card-2);border-radius:14px;padding:14px"><div class="dim" style="font-size:12px">Markets you made</div><div class="num n-md" style="margin-top:8px">${mine.length}</div></div>
        </div>
        <div style="background:var(--card-2);border-radius:14px;padding:14px"><div class="dim" style="font-size:12px">Waiting for a reading</div><div style="display:flex;justify-content:space-between;align-items:end;margin-top:8px"><div class="num n-md">${waiting.length}</div><span class="dim" style="font-size:12px">anyone can settle these</span></div></div>
      </div>

      <div class="card c12 reveal"><div class="card-h"><span><b>Your positions</b></span><span>${pos.length} total</span></div>
        ${pos.length ? `<div class="tblwrap"><table class="tbl"><thead><tr><th>Market</th><th>Side</th><th>Shares</th><th>Price</th><th>Value</th><th></th></tr></thead><tbody>${pos.map(p => `
          <tr class="link" data-href="#/m/${p.r.q.address.toBase58()}"><td><div class="q">${esc(p.r.q.title)}</div><div class="sub">${stateLabel(p.r.q)}</div></td>
          <td><span class="chip ${p.side === "YES" ? "solid-y" : "solid-n"}">${p.side}</span></td><td>${p.shares.toLocaleString("en-US", { maximumFractionDigits: 2 })}</td>
          <td>${Math.round(p.price * 100)}%</td><td><b>${numHTML(usd(p.value))}</b></td>
          <td>${p.claimable ? `<span class="chip solid-f">Claim</span>` : p.lost ? `<span class="chip">Lost</span>` : `<span class="chip">Trade</span>`}</td></tr>`).join("")}</tbody></table></div>`
          : `<div class="empty">You don't hold any YES or NO yet. <a href="#/markets">Browse markets</a></div>`}
      </div>

      <div class="card c7 reveal"><div class="card-h"><span><b>Markets you created</b></span><a class="chip f" href="#/new">New market</a></div>
        ${mine.length ? `<div class="tblwrap"><table class="tbl"><thead><tr><th>Market</th><th>Status</th><th>Fees</th><th></th></tr></thead><tbody>${mine.map(({ q }) => {
          const f = feeOf.get(q.address.toBase58()) ?? 0;
          return `<tr><td><a class="q" href="#/m/${q.address.toBase58()}">${esc(q.title)}</a></td><td>${stateChip(q)}</td><td>${numHTML(usd(f))}</td>
            <td><button class="btn sm sweep" data-q="${q.address.toBase58()}" ${f > 0 ? "" : "disabled"}>Collect fees</button></td></tr>`;
        }).join("")}</tbody></table></div>` : `<div class="empty">You haven't opened a market yet. <a href="#/new">Create one</a></div>`}
      </div>
      <div class="card c5 reveal"><div class="card-h"><span><b>Waiting for a reading</b></span><span>Anyone can do this</span></div>
        ${waiting.length ? `<div style="display:grid;gap:10px;margin-top:16px">${waiting.map(({ q }) => `
          <a href="#/m/${q.address.toBase58()}" style="display:flex;justify-content:space-between;gap:12px;align-items:center;background:var(--card-2);border-radius:14px;padding:12px 14px">
            <span style="font-weight:600;font-size:14px">${esc(q.title.slice(0, 64))}${q.title.length > 64 ? "…" : ""}</span>${stateChip(q)}</a>`).join("")}</div>`
          : `<div class="empty">Nothing to settle right now.</div>`}
      </div>
    </div>`;
  U.reveals(main); bindRows(main);
  main.querySelectorAll<HTMLButtonElement>(".sweep").forEach(b => b.onclick = async () => {
    const r = mine.find(x => x.q.address.toBase58() === b.dataset.q)!;
    try {
      const sigs = await W.sendAll(DEVNET, [[createAssociatedTokenAccountIdempotentInstruction(me, getAssociatedTokenAddressSync(COLLATERAL, me), me, COLLATERAL), O.sweepFeesIx(r.q, COLLATERAL), ...unwrapIxs(me)]]);
      toast(`Fees collected. ${txLink(sigs[0])}`); viewDashboard();
    } catch (e) { toast(errText(e), "err", 9000); }
  });
}

async function faucet(after: () => void) {
  try {
    const r = await fetch("https://pm-amm-devnet.vercel.app/api/faucet", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet: W.pubkey()!.toBase58() }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || (r.status === 429 ? "The faucet allows one claim per hour. Try again later." : `Faucet error ${r.status}`));
    toast("1,000 mUSDC sent to your wallet."); setTimeout(after, 2500);
  } catch (e: any) {
    toast(`${esc(errText(e))} You can also claim at <a href="https://pm-amm-devnet.vercel.app" target="_blank" rel="noopener">pm-amm-devnet.vercel.app</a>.`, "err", 10000);
  }
}

// ---------------------------------------------------------------------------
// Markets
// ---------------------------------------------------------------------------
async function viewMarkets() {
  const main = shell("markets", "Markets", `<a class="btn sm yel" href="#/new">Create market</a>`);
  main.innerHTML = `<div class="card"><div class="card-h"><span><b>All markets</b></span><span class="seg" id="mf"><button class="on" data-f="open">Open</button><button data-f="settle">Needs settling</button><button data-f="done">Settled</button><button data-f="all">All</button></span></div><div id="mlist"><p class="empty">Loading markets from devnet…</p></div></div>`;
  let rows: Row[] = [];
  try { rows = await loadQuestions(); } catch (e) { $("#mlist").innerHTML = `<p class="empty">Couldn't reach devnet: ${esc(errText(e))}</p>`; return; }
  const now = () => Date.now() / 1000;
  const draw = (f: string) => {
    const pick = rows.filter(r => f === "all" ? true : f === "done" ? r.q.settled : f === "settle" ? !r.q.settled && now() >= r.q.endTs : !r.q.settled && now() < r.q.endTs);
    $("#mlist").innerHTML = marketsTable(pick, f === "open" ? `No open markets. <a href="#/new">Create one</a>` : "Nothing here yet.");
    bindRows($("#mlist"));
  };
  $("#mf").querySelectorAll<HTMLButtonElement>("button").forEach(b => b.onclick = () => { $("#mf").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b)); draw(b.dataset.f!); });
  draw("open");
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------
async function viewNew() {
  const main = shell("new", "Create market");
  const [path, qs = ""] = location.hash.split("?");
  const want = path.split("/")[2];
  const pre = new URLSearchParams(qs);
  let tpl = TEMPLATES.find(t => t.id === want) ?? TEMPLATES[1];
  let info: AccountInfo<Buffer> | null = null;
  let units = { decimals: 0, unit: "" };
  let cmp: O.Cmp = O.Cmp.Gte;
  let customOffset = 0, customKind = O.Kind.U64;
  let skyKey = "";
  if (pre.get("c")) cmp = Number(pre.get("c"));
  const defaultEnd = pre.get("e") ? new Date(Number(pre.get("e")) * 1000) : new Date(Date.now() + 3 * 86400e3);
  const localIso = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

  main.innerHTML = `<div class="grid g12">
    <div class="card c7" style="display:grid;gap:22px;align-content:start">
      <div><div class="card-h"><span><b>Start from a real account</b></span><span class="dim" style="font-size:12px">Live on devnet, not controlled by a trader</span></div>
        <div class="feats">${FEATURED.map(f => `<a class="feat" href="${featuredHref(f)}"><b>${f.label}</b><small>${f.note}</small></a>`).join("")}</div></div>
      <div><div class="card-h"><span><b>1. What should the market read?</b></span></div><div class="tpls" id="tpls"></div></div>
      <label class="f">2. Account address <span class="h">Any devnet account. The program checks its owner and layout before the market opens.</span>
        <input id="addr" placeholder="e.g. 3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ" spellcheck="false" autocomplete="off"></label>
      <div id="customRow" class="grid" style="grid-template-columns:1fr 1fr 1.4fr" hidden>
        <label class="f">Offset <span class="h">Or click a byte</span><input id="coff" type="number" min="0" value="0"></label>
        <label class="f">Type<select id="ckind"><option value="1">u8</option><option value="2">u16</option><option value="3">u32</option><option value="4" selected>u64</option><option value="5">i64</option></select></label>
        <label class="f">Owner program<input id="cowner" spellcheck="false"></label>
      </div>
      <div class="grid" style="grid-template-columns:auto 1fr;align-items:end">
        <div><div style="font-weight:600;font-size:14px;margin-bottom:8px">3. YES if the value is</div><div class="cmps" id="cmps"></div></div>
        <label class="f">Threshold <span class="h" id="thrHint">Raw value</span><input id="thr" inputmode="decimal" placeholder="0"></label>
      </div>
      <div class="grid" style="grid-template-columns:1.3fr 1fr 1fr">
        <label class="f">4. Deadline<input id="end" type="datetime-local" value="${localIso(defaultEnd)}"></label>
        <label class="f">Starting YES price<select id="seed"><option value="5000" selected>50%</option><option value="2500">25%</option><option value="7500">75%</option></select></label>
        <label class="f">Liquidity (${CSYM})<input id="liq" type="number" min="0.1" step="0.1" value="1"></label>
      </div>
      <label class="f">Question shown to traders <span class="h">Written from your choices. Edit it if you like.</span><input id="title" maxlength="160"></label>
    </div>
    <div class="c5" style="display:grid;gap:14px;align-content:start">
      <div class="card" id="scard">
        <div class="card-h"><span id="sowner">Account preview</span><span id="ssize"></span></div>
        <div class="num n-lg" style="margin-top:14px" id="sval">—</div>
        <div class="dim" style="font-size:13px;margin-top:6px" id="sfield">Paste an address to read it live.</div>
        <canvas class="skyline" id="nsky" style="height:110px;margin-top:16px"></canvas>
        <div class="bytes" id="nstrip"></div>
      </div>
      <div id="nctl"></div>
      <div class="card">
        <div class="card-h"><span>Preview</span><span id="nowv"></span></div>
        <div class="sentence" id="sent" style="margin-top:12px">Pick an account to build the question.</div>
        <div class="check" id="chk" style="margin-top:16px" hidden></div>
        <button class="btn yel" id="create" style="width:100%;margin-top:16px" disabled>Create market</button>
        <p class="dim" style="font-size:12px;margin-top:10px">About 0.06 SOL in rent, mostly returned at settlement, plus your liquidity. Two wallet approvals: create, then add liquidity.</p>
      </div>
    </div>
  </div>`;

  const cmpsEl = $("#cmps");
  cmpsEl.innerHTML = O.CMP_SYMBOL.map((s, i) => `<button data-c="${i}" class="${i === cmp ? "on" : ""}" aria-label="${O.CMP_WORDS[i]}">${s}</button>`).join("");
  cmpsEl.querySelectorAll<HTMLButtonElement>("button").forEach(b => b.onclick = () => { cmp = Number(b.dataset.c); cmpsEl.querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b)); update(); });
  const tplsEl = $("#tpls");
  const drawTpls = () => {
    tplsEl.innerHTML = TEMPLATES.map(t => `<button class="tpl ${t === tpl ? "on" : ""}" data-t="${t.id}">${t.name}<small>${t.hint}</small></button>`).join("");
    tplsEl.querySelectorAll<HTMLButtonElement>(".tpl").forEach(b => b.onclick = () => { tpl = TEMPLATES.find(t => t.id === b.dataset.t)!; drawTpls(); $("#customRow").hidden = tpl.id !== "custom"; load(); });
  };
  drawTpls();
  $("#customRow").hidden = tpl.id !== "custom";

  const spec = (): O.Spec | null => {
    if (!info) return null;
    const custom = tpl.id === "custom";
    let owner = tpl.owner ?? info.owner;
    if (custom) { try { owner = new PublicKey(($("#cowner") as HTMLInputElement).value.trim() || info.owner.toBase58()); } catch { owner = info.owner; } }
    const kind = custom ? customKind : tpl.kind;
    const offset = custom ? customOffset : tpl.offset;
    const width = [0, 1, 2, 4, 8, 8][kind];
    return { target: new PublicKey(($("#addr") as HTMLInputElement).value.trim()), expectedOwner: owner, kind, offset,
      minDataLen: kind === O.Kind.Lamports ? 0 : custom ? offset + width : tpl.minLen, discriminator: tpl.disc, comparator: cmp, threshold: 0n };
  };
  let titleEdited = false;
  ($("#title") as HTMLInputElement).oninput = () => { titleEdited = true; update(); };
  const bad = (msg: string) => { const c = $("#chk"); c.hidden = false; c.className = "check bad"; c.textContent = msg; ($("#create") as HTMLButtonElement).disabled = true; };

  function update() {
    const s = spec(); const btn = $("#create") as HTMLButtonElement; const chk = $("#chk");
    if (!s || !info) { btn.disabled = true; return; }
    const r = O.readValue(info, s);
    const width = [0, 1, 2, 4, 8, 8][s.kind];
    const fld = s.kind === O.Kind.Lamports ? null : { offset: s.offset, width };
    renderBytes($("#nstrip"), info.data, fld, { max: 120, pick: tpl.id === "custom" ? (i: number) => { customOffset = i; ($("#coff") as HTMLInputElement).value = String(i); update(); } : undefined });
    const key = `${($("#addr") as HTMLInputElement).value}:${s.offset}:${width}:${s.kind}`;
    if (skyKey !== key) { skyKey = key; stopAll(); stops.push(U.skyline($("#nsky") as HTMLCanvasElement, info.data, fld, { max: 165, rows: 12 })); }
    $("#sowner").innerHTML = `Owner <b>${O.short(info.owner)}</b>`;
    $("#ssize").textContent = `${info.data.length} bytes`;
    $("#sfield").textContent = s.kind === O.Kind.Lamports ? "Lamports held by the account, read live" : `Bytes ${s.offset}–${s.offset + width - 1} as ${["", "u8", "u16", "u32", "u64", "i64"][s.kind]}, read live`;
    $("#thrHint").textContent = units.unit ? `In ${units.unit}${units.decimals ? `, ${units.decimals} decimals` : ""}` : "Raw value";
    let thr = 0n; let thrOk = true;
    try { thr = parseUnits(($("#thr") as HTMLInputElement).value || "0", units.decimals); } catch { thrOk = false; }
    if (!r.ok) { $("#sval").textContent = "—"; $("#nowv").innerHTML = ""; bad(r.reason); }
    else {
      $("#sval").innerHTML = `${numHTML(fmt(r.value, units.decimals))} <span class="dim" style="font-size:.45em">${units.unit}</span>`;
      const yesNow = O.evalCmp(cmp, r.value, thr);
      chk.hidden = false; chk.className = "check"; chk.textContent = "The program can read this field.";
      $("#nowv").innerHTML = `<span class="chip ${yesNow ? "solid-y" : "solid-n"}">Settles ${yesNow ? "YES" : "NO"} right now</span>`;
      btn.disabled = !thrOk;
    }
    const end = Math.floor(new Date(($("#end") as HTMLInputElement).value).getTime() / 1000);
    const auto = sentence({ comparator: cmp, threshold: thr }, tpl.noun, O.short(s.target), units.decimals, units.unit, end);
    if (!titleEdited) ($("#title") as HTMLInputElement).value = auto.slice(0, 160);
    $("#sent").textContent = ($("#title") as HTMLInputElement).value;
  }
  async function load() {
    const a = ($("#addr") as HTMLInputElement).value.trim();
    info = null; ($("#create") as HTMLButtonElement).disabled = true;
    if (!a) return;
    let pk: PublicKey; try { pk = new PublicKey(a); } catch { return bad("That isn't a valid Solana address."); }
    try {
      info = await DEVNET.getAccountInfo(pk) as AccountInfo<Buffer> | null;
      if (!info) return bad("No account at that address on devnet.");
      if (tpl.id === "custom" && !($("#cowner") as HTMLInputElement).value) ($("#cowner") as HTMLInputElement).value = info.owner.toBase58();
      units = tpl.id === "custom" ? { decimals: 0, unit: "" } : await tpl.unit(info, DEVNET).catch(() => ({ decimals: 0, unit: "" }));
      skyKey = ""; update();
      $("#nctl").innerHTML = "";
      const sp = spec(); if (sp) controlOf(DEVNET, pk, info, sp.kind, sp.offset).then(c => { $("#nctl").innerHTML = controlHTML(c); }).catch(() => {});
    } catch (e) { toast(errText(e), "err"); }
  }
  ($("#addr") as HTMLInputElement).addEventListener("change", load);
  ($("#addr") as HTMLInputElement).addEventListener("paste", () => setTimeout(load, 0));
  ["#thr", "#end"].forEach(s => $(s).addEventListener("input", update));
  $("#coff").addEventListener("input", e => { customOffset = Number((e.target as HTMLInputElement).value) || 0; update(); });
  $("#ckind").addEventListener("change", e => { customKind = Number((e.target as HTMLSelectElement).value); update(); });
  $("#cowner").addEventListener("change", update);
  if (pre.get("a")) {
    ($("#addr") as HTMLInputElement).value = pre.get("a")!;
    if (pre.get("t")) ($("#thr") as HTMLInputElement).value = pre.get("t")!;
    if (pre.get("q")) { ($("#title") as HTMLInputElement).value = pre.get("q")!; titleEdited = true; }
    load();
  }

  $("#create").onclick = async () => {
    const btn = $("#create") as HTMLButtonElement;
    try {
      const me = W.pubkey() ?? await W.connect();
      const s = spec()!;
      const threshold = parseUnits(($("#thr") as HTMLInputElement).value || "0", units.decimals);
      const endTs = Math.floor(new Date(($("#end") as HTMLInputElement).value).getTime() / 1000);
      if (endTs < Date.now() / 1000 + 330) throw new Error("Set the deadline at least 6 minutes from now.");
      const liq = toUnits(($("#liq") as HTMLInputElement).value);
      if (Number(liq) < 0.1 * CUNIT) throw new Error(`Add at least 0.1 ${CSYM} of liquidity.`);
      if ((await spendable(me)) < liq) throw new Error(IS_SOL ? `You need about ${(Number(liq) / CUNIT + 0.1).toFixed(2)} devnet SOL. Get some at faucet.solana.com.` : `You need ${Number(liq) / CUNIT} ${CSYM}.`);
      const marketId = O.randomMarketId();
      const title = ($("#title") as HTMLInputElement).value.trim() || "Oracleless market";
      let name = title; while (Buffer.byteLength(name) > 64) name = name.slice(0, -4) + "...";
      btn.disabled = true; btn.textContent = "Waiting for your wallet…";
      const create = O.createQuestionIxs({ ...s, threshold, creator: me, marketId, endTs, name, title: title.slice(0, 160),
        initialPriceBps: Number(($("#seed") as HTMLSelectElement).value), gapSlots: 20, resolverFunding: 60_000_000n, collateralMint: COLLATERAL });
      const deposit = [...await fundIxs(me, liq), ...O.depositIxs(me, O.marketPda(marketId), COLLATERAL, liq)];
      const sigs = await W.sendAll(DEVNET, [create, deposit]);
      toast(`Market created. ${txLink(sigs[0])}`);
      location.hash = `#/m/${O.questionPda(marketId).toBase58()}`;
    } catch (e) { toast(errText(e), "err", 9000); btn.disabled = false; btn.textContent = "Create market"; }
  };
}

// ---------------------------------------------------------------------------
// Market
// ---------------------------------------------------------------------------
async function viewMarket(addr: string) {
  const main = shell("markets", "Market", `<a class="btn sm" href="#/markets">All markets</a>`);
  let qpk: PublicKey; try { qpk = new PublicKey(addr); } catch { main.innerHTML = `<div class="card"><p class="empty">That market address isn't valid. <a href="#/markets">See all markets</a></p></div>`; return; }
  main.innerHTML = `<div class="card"><p class="dim">Loading market…</p></div>`;
  let firstDraw = true;
  let ctlCache: Control | null = null;

  const draw = async () => {
    const qi = await DEVNET.getAccountInfo(qpk);
    if (!qi) { main.innerHTML = `<div class="card"><p class="empty">No Oracleless market at this address on devnet. <a href="#/markets">See all markets</a></p></div>`; return; }
    const q = O.decodeQuestion(qpk, qi.data as Buffer);
    const [mi, ti] = await DEVNET.getMultipleAccountsInfo([q.pmMarket, q.target]);
    const m = mi ? O.decodePmMarket(mi.data as Buffer) : null;
    const units = await guessUnits(q, ti as AccountInfo<Buffer> | null, DEVNET);
    if (!ctlCache && ti) ctlCache = await controlOf(DEVNET, q.target, ti as AccountInfo<Buffer>, q.kind, q.offset).catch(() => null);
    const live = O.readValue(ti as AccountInfo<Buffer> | null, { ...q, discriminator: q.checkDiscriminator ? q.discriminator : undefined });
    const p = m ? O.yesPrice(m) : 0.5;
    const me = W.pubkey();
    let yesBal = 0n, noBal = 0n, usdc = 0n;
    if (me && m) { [yesBal, noBal] = await balances([getAssociatedTokenAddressSync(m.yesMint, me), getAssociatedTokenAddressSync(m.noMint, me)]); usdc = await spendable(me); }
    const now = Date.now() / 1000;
    const afterDeadline = now >= q.endTs;
    const slot = afterDeadline && q.obsCount > 0 && q.obsCount < 3 ? await DEVNET.getSlot() : 0;
    const nextIn = q.obsCount > 0 ? Math.max(0, q.obsSlots[q.obsCount - 1] + q.gapSlots - slot) : 0;
    const liveV = live.ok ? live.value : null;
    const thrN = Number(q.threshold); const curN = liveV !== null ? Number(liveV) : 0;
    const scaleMax = Math.max(thrN, curN, Number(q.openingValue), 1) * 1.25;
    const fmtU = (v: bigint) => `${numHTML(fmt(v, units.decimals))}${units.unit ? ` <span class="dim" style="font-size:.5em">${units.unit}</span>` : ""}`;
    const width = [0, 1, 2, 4, 8, 8][q.kind];
    const yesNow = liveV !== null && O.evalCmp(q.comparator, liveV, q.threshold);
    const focused = (document.activeElement as HTMLInputElement | null)?.id;
    const amtVal = ($("#amt") as HTMLInputElement | null)?.value ?? "0.1";
    const y = Math.round(p * 100);

    const action = q.settled
      ? (me && m && (q.outcome === 1 ? yesBal : noBal) > 0n ? `<button class="btn ${q.outcome === 1 ? "yes" : "no"}" id="claim">Claim ${fmt(q.outcome === 1 ? yesBal : noBal, CDEC, 4)} ${CSYM}</button>` : `<span class="dim">Winners redeem 1 ${CSYM} per winning token.</span>`)
      : !afterDeadline ? `<span class="dim">Readings open at the deadline. A settler bot takes them within minutes, and anyone else can too.</span>`
      : q.obsCount < 3 ? `<button class="btn yel" id="observe" ${nextIn > 0 ? "disabled" : ""}>${nextIn > 0 ? `Next reading in about ${nextIn} slots` : `Record reading ${q.obsCount + 1} of 3`}</button><span class="dim" style="font-size:13px">Anyone can do this for one transaction fee.</span>`
      : `<button class="btn solid" id="settle">Settle market</button><span class="dim" style="font-size:13px">Takes the median and resolves the pm-AMM market.</span>`;

    main.innerHTML = `<div class="grid g12">
      <div class="card c8"><div class="card-h"><span>${stateChip(q)}</span><span>Created ${new Date(q.createdTs * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}</span></div>
        <h2 style="font-weight:600;font-size:clamp(26px,3vw,40px);letter-spacing:-0.045em;line-height:1.08;margin-top:16px;max-width:24ch">${esc(q.title)}</h2>
        <div class="facts"><a class="chip" href="${ex(q.target.toBase58())}" target="_blank" rel="noopener">Reads ${O.short(q.target)}</a><span class="chip">Owner ${O.short(q.expectedOwner)}</span><span class="chip f">${q.kind === O.Kind.Lamports ? "Lamports" : `Bytes ${q.offset}–${q.offset + width - 1}`}</span><a class="chip" href="${ex(q.pmMarket.toBase58())}" target="_blank" rel="noopener">pm-AMM market</a></div></div>
      <div class="card c4"><div class="card-h"><span>${q.settled ? "Result" : afterDeadline ? "Readings" : "Ends in"}</span><b>${new Date(q.endTs * 1000).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</b></div>
        <div style="margin-top:18px">${q.settled ? `<div class="digits" style="color:${q.outcome === 1 ? "var(--blue)" : "var(--red)"}">${q.outcome === 1 ? "YES" : "NO"}</div>` : afterDeadline ? `<div class="digits">${q.obsCount}<small>of 3 recorded</small></div>` : `<div class="digits" id="cd"></div>`}</div>
        <div class="dim" style="font-size:12px;margin-top:14px">Resolver PDA ${O.short(O.resolverPda(q.address))}. No wallet can resolve this market.</div>
        <div id="mctl" style="margin-top:14px">${controlHTML(ctlCache)}</div></div>

      <div class="card c8"><div class="card-h"><span>The fact, read live from devnet</span>${liveV !== null && !q.settled ? `<span class="chip ${yesNow ? "solid-y" : "solid-n"}">Settles ${yesNow ? "YES" : "NO"} right now</span>` : ""}</div>
        <div class="num n-xl" style="margin-top:14px">${liveV !== null ? fmtU(liveV) : "Unreadable"}</div>
        <div class="gauge"><div class="fill" style="width:${Math.min(100, (curN / scaleMax) * 100)}%"></div><div class="thr" style="left:${(thrN / scaleMax) * 100}%"><span>${O.CMP_SYMBOL[q.comparator]} ${fmt(q.threshold, units.decimals)}</span></div></div>
        <canvas class="skyline" id="msky" style="height:110px"></canvas>
        <div class="legend"><span><i style="background:var(--yellow)"></i>The watched field in the account's ${ti ? ti.data.length : 0} bytes</span><span>Opened at ${fmt(q.openingValue, units.decimals)}</span></div>
        <div class="obs">${[0, 1, 2].map(i => i < q.obsCount
          ? `<div class="done"><div class="faint" style="font-size:12px;font-weight:600">Reading ${i + 1}, slot ${q.obsSlots[i].toLocaleString()}</div><b>${fmt(q.obsValues[i], units.decimals)}</b><small>${new Date(q.obsTs[i] * 1000).toLocaleTimeString()}</small></div>`
          : `<div><div class="faint" style="font-size:12px;font-weight:600">Reading ${i + 1}</div><b class="faint">—</b><small class="faint">${afterDeadline ? (i === q.obsCount ? "open now" : "waiting") : "after the deadline"}</small></div>`).join("")}</div>
        ${q.settled ? `<div class="verdict ${q.outcome === 1 ? "y" : "n"}">Settled ${q.outcome === 1 ? "YES" : "NO"} at a median of ${fmt(q.finalValue, units.decimals)}</div>` : ""}
        <div style="display:flex;gap:14px;align-items:center;flex-wrap:wrap;margin-top:16px">${action}</div></div>

      <div class="card c4"><div class="card-h"><span>Price on the pm-AMM</span><span><b style="color:var(--blue)">YES ${y}%</b>&nbsp;&nbsp;<b style="color:var(--red)">NO ${100 - y}%</b></span></div>
        ${U.ring(p)}
        ${!q.settled && !afterDeadline ? `<div style="display:grid;gap:10px;margin-top:18px">
          <label class="f">Amount <span class="h">${CSYM}</span><input id="amt" type="number" min="0.01" step="0.05" value="${esc(amtVal)}"></label>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px"><button class="btn yes" id="buyY">Buy YES</button><button class="btn no" id="buyN">Buy NO</button></div>
          <p class="dim" style="font-size:12px">A 2% fee: half to the market creator, half to the $PREDICT DAO. Prices are the chance of YES and NO; a winning token pays 1 ${CSYM}.</p></div>` : `<p class="dim" style="margin-top:16px;font-size:14px">Trading closed at the deadline.</p>`}
        ${me ? `<div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;margin-top:16px">
            <div style="background:var(--card-2);border-radius:12px;padding:10px"><div class="faint" style="font-size:11px">YES</div><b>${fmt(yesBal, CDEC, 4)}</b></div>
            <div style="background:var(--card-2);border-radius:12px;padding:10px"><div class="faint" style="font-size:11px">NO</div><b>${fmt(noBal, CDEC, 4)}</b></div>
            <div style="background:var(--card-2);border-radius:12px;padding:10px"><div class="faint" style="font-size:11px">${CSYM}</div><b>${fmt(usdc, CDEC, 3)}</b></div></div>
          <a class="btn sm" href="https://faucet.solana.com" target="_blank" rel="noopener" style="margin-top:12px;width:100%">Get devnet SOL</a>`
        : `<button class="btn yel" style="margin-top:16px;width:100%" id="conn">Connect wallet to trade</button>`}
      </div>
    </div>`;

    stopAll();
    if (!q.settled && !afterDeadline) stops.push(U.countdown($("#cd"), q.endTs));
    U.animateRings(main);
    if (ti) stops.push(U.skyline($("#msky") as HTMLCanvasElement, ti.data, q.kind === O.Kind.Lamports ? null : { offset: q.offset, width }, { max: 165, rows: 12, delay: firstDraw ? 200 : -5000 }));
    firstDraw = false;
    if (focused) ($("#" + focused) as HTMLInputElement | null)?.focus();

    const run = async (label: string, ixs: TransactionInstruction[][]) => {
      try { if (!W.pubkey()) await W.connect(); const sigs = await W.sendAll(DEVNET, ixs); toast(`${label}. ${txLink(sigs[sigs.length - 1])}`); await draw(); }
      catch (e) { toast(errText(e), "err", 9000); }
    };
    $("#conn")?.addEventListener("click", () => W.connect().catch(e => toast(errText(e), "err")));
    const buy = (dir: O.SwapDir) => async () => {
      const me2 = W.pubkey() ?? await W.connect();
      const amt = toUnits(($("#amt") as HTMLInputElement).value);
      if (amt <= 0n) return toast("Enter an amount above zero.", "err");
      await run(dir === O.SwapDir.UsdcToYes ? "Bought YES" : "Bought NO", [[...await fundIxs(me2, amt), ...O.swapIxs(me2, q.pmMarket, m!, dir, amt, 0n)]]);
    };
    $("#buyY")?.addEventListener("click", buy(O.SwapDir.UsdcToYes));
    $("#buyN")?.addEventListener("click", buy(O.SwapDir.UsdcToNo));
    $("#observe")?.addEventListener("click", () => run(`Reading ${q.obsCount + 1} recorded`, [[O.observeIx(q.address, q.target)]]));
    $("#settle")?.addEventListener("click", () => run("Market settled", [[O.settleIx(q)]]));
    $("#claim")?.addEventListener("click", () => {
      const me2 = W.pubkey()!;
      run("Winnings claimed", [[createAssociatedTokenAccountIdempotentInstruction(me2, getAssociatedTokenAddressSync(COLLATERAL, me2), me2, COLLATERAL),
        O.claimWinningsIx(me2, q.pmMarket, m!, q.outcome === 1 ? yesBal : noBal), ...unwrapIxs(me2)]]);
    });
  };
  try { await draw(); } catch (e) { main.innerHTML = `<div class="card"><p class="empty">Couldn't load this market: ${esc(errText(e))}</p></div>`; }
  pollTimer = setInterval(() => { if (location.hash.startsWith("#/m/") && !document.querySelector("input:focus")) draw().catch(() => {}); }, 15000);
}

// ---------------------------------------------------------------------------

async function loadTraction() {
  try {
    const accs = await DEVNET.getProgramAccounts(O.ORACLELESS_ID, { filters: [{ memcmp: { offset: 0, bytes: bs58.encode(O.QUESTION_DISCRIMINATOR) } }] });
    const qs = accs.map(a => { try { return O.decodeQuestion(a.pubkey, a.account.data as Buffer); } catch { return null; } }).filter(Boolean) as O.QuestionState[];
    const set = (id: string, v: string) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    set("t1", String(qs.length)); set("t2", String(qs.filter(q => q.settled).length));
    let tx = 0;
    for (const q of qs) { const sigs = await DEVNET.getSignaturesForAddress(q.pmMarket, { limit: 1000 }).catch(() => []); tx += sigs.filter(x => !x.err).length; }
    set("t3", String(tx));
  } catch {
    const t = document.getElementById("trac");
    if (t) t.innerHTML = `<div class="card c12"><b style="font-size:28px">Live on Solana devnet</b><span>Program AveX9HGToPJz7RN6CwviKK8VMgSYu1mq5bCNrNXgwNjB</span></div>`;
  }
}

function pageShell(title: string, inner: string) {
  stopAll();
  document.body.innerHTML = `
  <header class="lnav"><div class="in">
    <a class="logo" href="#/">${U.LOGO}Oracleless</a>
    <nav><a href="#/start">Try it</a><a href="#/markets">Markets</a><a href="#/docs">Docs</a><a href="#/about">About</a></nav>
    <div class="right"><a class="btn sm" href="#/app">Launch app</a>${walletPill()}</div>
  </div></header>
  <main class="wrap doc"><h1>${title}</h1>${inner}</main>
  <footer class="lf"><div class="in"><span>Oracleless, open source (MIT). Solana devnet. Unaudited.</span><a href="#/about">About</a><a href="#/docs">Docs</a><a href="#/terms">Terms</a><a href="#/privacy">Privacy</a><a href="https://github.com/GodlyDeveloper1/oracleless" target="_blank" rel="noopener">GitHub</a></div></footer>`;
  bindWallet(); window.scrollTo({ top: 0 });
}

const EXAMPLE_MARKET = "CpqWW3WuXf5NADr9GUL9T1cZjS3vQcTDkEsqgq4VbzSE";
const SETTLED_MARKET = "9u9bWAs87pi534MCA6gjxP4WyEW15pCgY4rYpzGPTd7M";
async function viewStart() {
  const pk = W.pubkey();
  pageShell("Try it in 3 minutes", `
    <p class="lead">Five steps on Solana devnet. Everything uses free test SOL.</p>
    <ol class="steps">
      <li class="${pk ? "done" : ""}"><div><h3>Connect a wallet</h3><p>Phantom, Solflare or Backpack, switched to <b>Devnet</b> in the wallet's settings.</p>
        ${pk ? `<p class="ok">Connected: ${O.short(pk)}</p>` : `<button class="btn yel" id="sConnect">Connect wallet</button>`}</div></li>
      <li><div><h3>Get test SOL</h3><p>Paste your address at the Solana faucet and choose Devnet. One or two SOL is plenty.</p>
        <p><a class="btn" href="https://faucet.solana.com" target="_blank" rel="noopener">Open the faucet</a> <span class="dim" id="sBal">${pk ? "Checking balance…" : ""}</span></p></div></li>
      <li><div><h3>Open an example market</h3><p>Will the biggest $PREDICT market vault still hold 20,000 USDC on 12 Dec? It reads a real vault account live.</p>
        <p><a class="btn" href="#/m/${EXAMPLE_MARKET}">Open the market</a></p></div></li>
      <li><div><h3>Place a trade</h3><p>Type 0.05 in Amount and press Buy YES or Buy NO. Approve once in your wallet. The price ring moves with your trade.</p></div></li>
      <li><div><h3>See how it settles</h3><p>After the deadline, the settler bot records three readings at least 20 slots apart and settles. Here's one it already settled with nobody pressing anything.</p>
        <p><a class="btn" href="#/m/${SETTLED_MARKET}">See a settled market</a></p></div></li>
    </ol>`);
  document.getElementById("sConnect")?.addEventListener("click", async () => { try { await W.connect(); viewStart(); } catch (e) { toast(errText(e), "err"); } });
  if (pk) DEVNET.getBalance(pk).then(b => { const el = document.getElementById("sBal"); if (el) el.textContent = `Your balance: ${(b / 1e9).toFixed(3)} SOL`; }).catch(() => {});
}

function viewDocs() {
  pageShell("Docs", `
    <p class="lead">How an Oracleless market is defined, how it settles, and how to create one from code.</p>
    <h2>A market definition</h2>
    <table class="tbl doc-t"><tbody>
      <tr><td>target</td><td>The Solana account the market reads.</td></tr>
      <tr><td>expected_owner</td><td>The program that must own that account. Checked at creation and at every reading.</td></tr>
      <tr><td>kind</td><td>What to read: the account's lamports, or an unsigned/signed integer (u8, u16, u32, u64, i64) in its data.</td></tr>
      <tr><td>offset, min_data_len</td><td>Where the value sits in the account's bytes, and the smallest data length allowed.</td></tr>
      <tr><td>comparator, threshold</td><td>YES if the value is &gt;, ≥, &lt;, ≤, = or ≠ the threshold (compared as 128-bit integers).</td></tr>
      <tr><td>end_ts</td><td>The deadline. Trading on the pm-AMM closes then and readings open.</td></tr>
      <tr><td>gap_slots</td><td>Minimum slots between readings, at least 20.</td></tr>
    </tbody></table>
    <h2>Settlement rules</h2>
    <ol><li>After the deadline, anyone calls <code>observe</code>. The program reads the target account itself; callers can't supply a value.</li>
      <li>Each reading must come at least <code>gap_slots</code> after the previous one. Three are needed.</li>
      <li>Anyone calls <code>settle</code>. The median of the three readings is compared with the threshold, and the program resolves the pm-AMM market YES or NO by CPI, signing as its resolver address.</li>
      <li>Winners redeem 1 SOL per winning token from the pm-AMM vault. Leftover rent goes back to the creator.</li></ol>
    <h2>Addresses (devnet)</h2>
    <p>Oracleless program: <a href="https://explorer.solana.com/address/AveX9HGToPJz7RN6CwviKK8VMgSYu1mq5bCNrNXgwNjB?cluster=devnet" target="_blank" rel="noopener"><code>AveX9HGToPJz7RN6CwviKK8VMgSYu1mq5bCNrNXgwNjB</code></a><br>
    $PREDICT pm-AMM: <a href="https://explorer.solana.com/address/GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y?cluster=devnet" target="_blank" rel="noopener"><code>GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y</code></a></p>
    <h2>Create a market from code</h2>
    <p>The TypeScript client lives in <a href="https://github.com/GodlyDeveloper1/oracleless/blob/main/web/src/lib/oracleless.ts" target="_blank" rel="noopener">web/src/lib/oracleless.ts</a>.</p>
    <pre><code>import * as O from "./lib/oracleless";
import { TOKEN_PROGRAM_ID, NATIVE_MINT } from "@solana/spl-token";

const marketId = O.randomMarketId();
const ixs = O.createQuestionIxs({
  target: mint,                    // e.g. a token mint
  expectedOwner: TOKEN_PROGRAM_ID,
  kind: O.Kind.U64, offset: 36, minDataLen: 82,   // mint supply
  comparator: O.Cmp.Gte, threshold: 1_000_000n,
  creator: wallet.publicKey, marketId,
  endTs: Math.floor(Date.now() / 1000) + 86_400,
  name: "supply-check", title: "Will supply reach 1M by tomorrow?",
  initialPriceBps: 5000, gapSlots: 20,
  resolverFunding: 60_000_000n, collateralMint: NATIVE_MINT,
});
// send ixs in one transaction, then add liquidity with O.depositIxs(...)
// after the deadline: O.observeIx(question, target) x3, then O.settleIx(state)</code></pre>
    <p>A ready-made settler loop is in <a href="https://github.com/GodlyDeveloper1/oracleless/blob/main/web/scripts/settler.ts" target="_blank" rel="noopener">web/scripts/settler.ts</a>.</p>`);
}

function viewAbout() {
  pageShell("About", `
    <p class="lead">Oracleless was built by Diaguren Labs for the Solana Foundation's Perps and Prediction Markets hackathon (December 2026).</p>
    <p>We think a lot of prediction markets don't need anyone to decide who won, because the answer is already stored on Solana. Oracleless turns those answers into markets that settle themselves on the $PREDICT pm-AMM.</p>
    <p>It's a working product on devnet, open source under the MIT license. The program hasn't been audited yet.</p>
    <p><a href="https://github.com/GodlyDeveloper1/oracleless" target="_blank" rel="noopener">GitHub</a> · <a href="https://youtu.be/pUWQSljNM68" target="_blank" rel="noopener">Demo video</a></p>`);
}
function viewTerms() {
  pageShell("Terms", `
    <p class="lead">Short and plain, because this is a hackathon build.</p>
    <ul><li>Oracleless runs on Solana devnet. Devnet SOL and tokens have no monetary value.</li>
      <li>The software is provided as is, without warranty. The program is unaudited and may contain bugs.</li>
      <li>Nothing on this site is financial advice. Markets show what traders expect, not what will happen.</li>
      <li>You're responsible for your wallet, your keys and the transactions you approve.</li>
      <li>Don't use Oracleless where prediction markets are illegal for you.</li></ul>`);
}
function viewPrivacy() {
  pageShell("Privacy", `
    <ul><li>There are no accounts, no sign-ups and no analytics on this site.</li>
      <li>Your wallet address and your transactions are public on Solana, like every on-chain action.</li>
      <li>If you set your own RPC address, it's stored only in your browser.</li>
      <li>The site is hosted on Vercel, which may keep standard server logs.</li></ul>`);
}

function route() {
  clearInterval(pollTimer); stopAll();
  document.querySelector(".wpick")?.remove();
  const h = location.hash;
  if (h && !h.startsWith("#/")) { // in-page anchors on the landing page
    if (document.getElementById(h.slice(1))) { document.getElementById(h.slice(1))!.scrollIntoView({ behavior: "smooth" }); return; }
    return viewLanding(h.slice(1));
  }
  const parts = h.replace(/^#\/?/, "").split("/");
  if (parts[0] === "app") return viewDashboard();
  if (parts[0] === "markets") return viewMarkets();
  if (parts[0] === "new") return viewNew();
  if (parts[0] === "m" && parts[1]) return viewMarket(parts[1]);
  if (parts[0] === "how") return viewLanding("how");
  if (parts[0] === "start") return viewStart();
  if (parts[0] === "docs") return viewDocs();
  if (parts[0] === "about") return viewAbout();
  if (parts[0] === "terms") return viewTerms();
  if (parts[0] === "privacy") return viewPrivacy();
  return viewLanding();
}
window.addEventListener("hashchange", route);
W.restore().finally(() => { route(); W.onChange(() => { if (!location.hash.match(/^#\/new/)) route(); }); });
