import "./style.css";
import { Buffer } from "buffer";
(window as any).Buffer = Buffer;
import { Connection, PublicKey, TransactionInstruction, AccountInfo } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import bs58 from "bs58";
import * as O from "./lib/oracleless";
import * as W from "./wallet";

const DEVNET = new Connection(import.meta.env.VITE_DEVNET_RPC || "https://api.devnet.solana.com", "confirmed");
const MAINNET = new Connection(import.meta.env.VITE_MAINNET_RPC || "https://api.mainnet-beta.solana.com", "confirmed");
const COLLATERAL = import.meta.env.VITE_COLLATERAL ? new PublicKey(import.meta.env.VITE_COLLATERAL) : O.DEVNET_MUSDC;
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
  { id: "supply22", name: "Token-2022 supply", hint: "Supply of a Token-2022 mint", owner: TOKEN_2022_PROGRAM_ID, kind: O.Kind.U64, offset: 36, minLen: 82,
    unit: async i => ({ decimals: i.data[44], unit: "tokens" }), noun: "supply" },
  { id: "sol", name: "SOL balance", hint: "Lamports held by any account", kind: O.Kind.Lamports, offset: 0, minLen: 0,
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
// Byte strip
// ---------------------------------------------------------------------------
function renderStrip(el: HTMLElement, data: Uint8Array, field: { offset: number; width: number } | null, opts: { pick?: (i: number) => void; max?: number } = {}) {
  const max = Math.min(data.length, opts.max ?? 192);
  const html: string[] = [];
  for (let i = 0; i < max; i++) {
    const b = data[i];
    const inF = field && i >= field.offset && i < field.offset + field.width;
    html.push(`<div class="byte${b === 0 && !inF ? " z" : ""}${inF ? " in" : ""}${opts.pick ? " pick" : ""}" data-i="${i}" title="byte ${i}" style="animation-delay:${Math.min(i * 6, 900)}ms">${b.toString(16).padStart(2, "0")}</div>`);
  }
  el.innerHTML = html.join("");
  if (opts.pick) el.querySelectorAll<HTMLElement>(".byte").forEach(b => b.addEventListener("click", () => opts.pick!(Number(b.dataset.i))));
}

function countUp(el: HTMLElement, to: number, digits: number, suffix = "") {
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const start = performance.now(); const dur = reduce ? 1 : 1400;
  const tick = (t: number) => {
    const k = Math.min(1, (t - start) / dur); const e = 1 - Math.pow(1 - k, 4);
    el.textContent = (to * e).toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: 0 }) + suffix;
    if (k < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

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

function renderBar() {
  const pk = W.pubkey();
  const route = location.hash.split("/")[1] || "";
  $("#bar").innerHTML = `
    <a class="logo" href="#/"><i><b></b><b></b><b></b></i>Oracleless</a>
    <nav>
      <a href="#/" class="${route === "" ? "on" : ""}">Markets</a>
      <a href="#/new" class="${route === "new" ? "on" : ""}">Create a market</a>
      <a href="#/how" class="${route === "how" ? "on" : ""}">How it settles</a>
    </nav>
    <span class="net">Devnet</span>
    <button class="btn ${pk ? "" : "solid"}" id="wbtn">${pk ? O.short(pk) : "Connect wallet"}</button>`;
  $("#wbtn").onclick = async () => {
    try { if (W.pubkey()) await W.disconnect(); else await W.connect(); } catch (e) { toast(errText(e), "err"); }
  };
}
W.onChange(() => { renderBar(); route(); });

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------
async function loadQuestions(): Promise<{ q: O.QuestionState; m: O.PmMarket | null }[]> {
  const accs = await DEVNET.getProgramAccounts(O.ORACLELESS_ID, {
    filters: [{ dataSize: O.QUESTION_SIZE }, { memcmp: { offset: 0, bytes: bs58.encode(O.QUESTION_DISCRIMINATOR) } }],
  });
  const qs = accs.map(a => O.decodeQuestion(a.pubkey, a.account.data as Buffer));
  const ms = qs.length ? await DEVNET.getMultipleAccountsInfo(qs.map(q => q.pmMarket)) : [];
  return qs.map((q, i) => ({ q, m: ms[i] ? O.decodePmMarket(ms[i]!.data as Buffer) : null }))
    .sort((a, b) => Number(a.q.settled) - Number(b.q.settled) || a.q.endTs - b.q.endTs);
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
  return q.obsCount < 3 ? `Observing ${q.obsCount}/3` : "Ready to settle";
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------
async function viewHome() {
  app.innerHTML = `
  <div class="wrap">
    <section class="hero">
      <h1>Markets that settle from Solana itself.</h1>
      <p class="lede">Many questions are already answered in account state: how much a vault holds, a token's supply, how a vote went. Oracleless reads the answer straight from the account when the deadline passes. No oracle, no vote and no dispute window. Trading runs on the $PREDICT pm-AMM.</p>
      <div class="ctas"><a class="btn solid" href="#/new">Create a market</a><a class="btn" href="#/how">See how it settles</a></div>
      <div class="strip-card" id="heroStrip">
        <div class="strip-head"><span><b>JitoSOL mint</b> on mainnet, read live</span><span id="heroMeta">Reading account…</span></div>
        <div class="strip" id="hstrip"></div>
        <div class="strip-foot"><div class="val"><small>Bytes 36–43 decode to the token's total supply</small><span class="big" id="hval">…</span></div><div class="swatch"></div></div>
      </div>
    </section>
  </div>
  <section class="block"><div class="wrap">
    <h2>Open markets</h2>
    <p class="muted" style="margin-top:12px;max-width:60ch">Every market below resolves from the account it names. Anyone can record the readings and settle it.</p>
    <div class="mlist" id="mlist"><div class="empty">Loading markets from devnet…</div></div>
  </div></section>`;

  // Hero: the real JitoSOL mint, its supply field lit yellow.
  const JITOSOL = new PublicKey("J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn");
  MAINNET.getAccountInfo(JITOSOL).then(info => {
    if (!info) throw new Error("no account");
    renderStrip($("#hstrip"), info.data, { offset: 36, width: 8 }, { max: 82 });
    const supply = info.data.readBigUInt64LE(36);
    $("#heroMeta").textContent = `${info.data.length} bytes, owned by the Token program`;
    setTimeout(() => countUp($("#hval"), Number(supply) / 1e9, 0, " JitoSOL"), 700);
  }).catch(() => {
    const demo = new Uint8Array(82); demo[0] = 1; demo.set([0x8c, 0x1f, 0x52, 0x7e, 0x1c, 0x2b, 0x0f, 0x00], 36); demo[44] = 9; demo[45] = 1;
    renderStrip($("#hstrip"), demo, { offset: 36, width: 8 });
    $("#heroMeta").textContent = "Mainnet RPC unavailable, showing the layout";
    $("#hval").textContent = "Supply";
  });

  try {
    const rows = await loadQuestions();
    const list = $("#mlist");
    if (!rows.length) { list.innerHTML = `<div class="empty">No markets yet. <a href="#/new">Create the first one.</a></div>`; return; }
    list.innerHTML = rows.map(({ q, m }) => {
      const p = m ? O.yesPrice(m) : 0.5;
      const y = Math.round(p * 100);
      return `<a class="mrow" href="#/m/${q.address.toBase58()}">
        <div class="mq"><h3>${esc(q.title)}</h3><div class="meta">Reads ${O.short(q.target)}, opened at ${q.openingValue.toLocaleString("en-US")}</div></div>
        <div class="mp"><div class="y" style="flex-grow:${Math.max(y, 8)}">${y}%</div><div class="n" style="flex-grow:${Math.max(100 - y, 8)}">${100 - y}%</div></div>
        <div class="mstate">${stateLabel(q)}</div></a>`;
    }).join("");
  } catch (e) {
    $("#mlist").innerHTML = `<div class="empty">Couldn't load markets from devnet: ${esc(errText(e))}. Reload to try again.</div>`;
  }
}

function viewHow() {
  app.innerHTML = `
  <div class="wrap"><section class="hero" style="padding-bottom:0">
    <h1 style="max-width:14ch">The answer is already on chain.</h1>
    <p class="lede">A market names one account, the program that must own it, and where the answer sits inside its data. Oracleless checks all three when the market is created, so a market can never point at something it can't read.</p>
  </section></div>
  <section class="block" style="border-top:0"><div class="wrap">
    <div class="timeline" id="tl">
      <div class="deadline"><span>Deadline</span></div>
      <div class="obs" style="left:30%">1</div><div class="obs" style="left:48%">2</div><div class="obs" style="left:66%">3</div>
      <div class="verdict">YES pays 1 USDC</div>
    </div>
    <div class="steps">
      <div><h3>1. Readings, not a single snapshot</h3><p>After the deadline anyone can record a reading. Each one must land at least 20 slots after the last, so a value held for one transaction or one slot can't decide the market.</p></div>
      <div><h3>2. The median decides</h3><p>With three readings recorded, anyone can call settle. The middle value is compared with the threshold, entirely inside the program.</p></div>
      <div><h3>3. pm-AMM resolves by CPI</h3><p>The pm-AMM market's authority is a program address that only settle can sign for. Winners redeem 1 USDC per winning token.</p></div>
    </div>
  </div></section>
  <section class="block"><div class="wrap">
    <h2>Why this belongs on Solana</h2>
    <div class="steps" style="margin-top:32px">
      <div><h3>Everything is an account</h3><p>Balances, supplies, votes and program state all sit in accounts with known layouts. One instruction can read any of them.</p></div>
      <div><h3>Slots are fast and cheap</h3><p>Three spaced readings take seconds and cost a fraction of a cent, so manipulation resistance is nearly free.</p></div>
      <div><h3>Composable settlement</h3><p>The resolver is a PDA, so any pm-AMM market can be handed to Oracleless instead of a person with a key.</p></div>
    </div>
  </div></section>`;
  const tl = $("#tl");
  const io = new IntersectionObserver(es => es.forEach(e => {
    if (!e.isIntersecting) return;
    tl.querySelectorAll<HTMLElement>(".obs").forEach((o, i) => setTimeout(() => o.classList.add("land"), 250 + i * 380));
    setTimeout(() => tl.querySelector(".verdict")!.classList.add("land"), 600);
    io.disconnect();
  }), { threshold: 0.5 });
  io.observe(tl);
}

// ----- create -----
async function viewNew() {
  let tpl = TEMPLATES[1];
  let info: AccountInfo<Buffer> | null = null;
  let units = { decimals: 0, unit: "" };
  let cmp: O.Cmp = O.Cmp.Gte;
  let customOffset = 0, customKind = O.Kind.U64;
  const defaultEnd = new Date(Date.now() + 3 * 86400e3);
  const localIso = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

  app.innerHTML = `<div class="wrap"><section class="hero" style="padding-bottom:20px">
    <h1 style="font-size:clamp(40px,6vw,84px);max-width:14ch">Ask a question the chain can answer.</h1>
  </section>
  <div class="form">
    <div><div style="font-weight:800;margin-bottom:10px">What should the market read?</div><div class="tpls" id="tpls"></div></div>
    <label class="f">Account address <span class="h" id="addrHint">Paste any devnet account. The program will check its owner and layout before the market opens.</span>
      <input id="addr" placeholder="e.g. 3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ" spellcheck="false" autocomplete="off"></label>
    <div class="strip-card" style="margin-top:0" id="scard" hidden>
      <div class="strip-head"><span id="sowner"></span><span id="ssize"></span></div>
      <div class="strip" id="nstrip"></div>
      <div class="strip-foot"><div class="val"><small id="sfield"></small><span class="big" id="sval">…</span></div><div class="swatch"></div></div>
    </div>
    <div class="row3" id="customRow" hidden>
      <label class="f">Offset<input id="coff" type="number" min="0" value="0"></label>
      <label class="f">Type<select id="ckind"><option value="1">u8</option><option value="2">u16</option><option value="3">u32</option><option value="4" selected>u64</option><option value="5">i64</option></select></label>
      <label class="f">Owner program<input id="cowner" spellcheck="false"></label>
    </div>
    <div class="row2">
      <div><div style="font-weight:700;margin-bottom:6px">Resolves YES if the value is</div><div class="cmps" id="cmps"></div></div>
      <label class="f">Threshold <span class="h" id="thrHint"></span><input id="thr" inputmode="decimal" placeholder="0"></label>
    </div>
    <div class="row3">
      <label class="f">Deadline<input id="end" type="datetime-local" value="${localIso(defaultEnd)}"></label>
      <label class="f">Starting YES price<select id="seed"><option value="5000" selected>50%</option><option value="2500">25%</option><option value="7500">75%</option></select></label>
      <label class="f">Your liquidity (mUSDC)<input id="liq" type="number" min="10" value="100"></label>
    </div>
    <label class="f">Question shown to traders <span class="h">Written for you from the choices above. Edit it if you like.</span><input id="title" maxlength="160"></label>
    <div class="sentence" id="sent">Pick an account to build the question.</div>
    <div class="check" id="chk" hidden></div>
    <div style="display:flex;gap:12px;flex-wrap:wrap;align-items:center">
      <button class="btn solid" id="create" disabled>Create market</button>
      <span class="muted" style="font-size:14px">Costs about 0.06 devnet SOL in rent (most is returned at settlement) plus your liquidity. You sign two transactions in one prompt.</span>
    </div>
  </div></div>`;

  const cmpsEl = $("#cmps");
  cmpsEl.innerHTML = O.CMP_SYMBOL.map((s, i) => `<button data-c="${i}" class="${i === cmp ? "on" : ""}" aria-label="${O.CMP_WORDS[i]}">${s}</button>`).join("");
  cmpsEl.querySelectorAll<HTMLButtonElement>("button").forEach(b => b.onclick = () => { cmp = Number(b.dataset.c); cmpsEl.querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b)); update(); });

  const tplsEl = $("#tpls");
  const drawTpls = () => {
    tplsEl.innerHTML = TEMPLATES.map(t => `<button class="tpl ${t === tpl ? "on" : ""}" data-t="${t.id}">${t.name}<small>${t.hint}</small></button>`).join("");
    tplsEl.querySelectorAll<HTMLButtonElement>(".tpl").forEach(b => b.onclick = () => { tpl = TEMPLATES.find(t => t.id === b.dataset.t)!; drawTpls(); $("#customRow").hidden = tpl.id !== "custom"; load(); });
  };
  drawTpls();

  const spec = (): O.Spec | null => {
    if (!info) return null;
    const custom = tpl.id === "custom";
    let owner = tpl.owner ?? info.owner;
    if (custom) { try { owner = new PublicKey(($("#cowner") as HTMLInputElement).value.trim() || info.owner.toBase58()); } catch { owner = info.owner; } }
    const kind = custom ? customKind : tpl.kind;
    const offset = custom ? customOffset : tpl.offset;
    const width = [0, 1, 2, 4, 8, 8][kind];
    return {
      target: new PublicKey(($("#addr") as HTMLInputElement).value.trim()),
      expectedOwner: owner, kind, offset,
      minDataLen: kind === O.Kind.Lamports ? 0 : custom ? offset + width : tpl.minLen,
      discriminator: tpl.disc, comparator: cmp, threshold: 0n,
    };
  };

  let titleEdited = false;
  ($("#title") as HTMLInputElement).oninput = () => { titleEdited = true; update(); };

  function update() {
    const s = spec(); const btn = $("#create") as HTMLButtonElement; const chk = $("#chk");
    if (!s || !info) { btn.disabled = true; return; }
    const r = O.readValue(info, s);
    const width = [0, 1, 2, 4, 8, 8][s.kind];
    renderStrip($("#nstrip"), info.data, s.kind === O.Kind.Lamports ? null : { offset: s.offset, width },
      { max: 256, pick: tpl.id === "custom" ? (i: number) => { customOffset = i; ($("#coff") as HTMLInputElement).value = String(i); update(); } : undefined });
    $("#sowner").innerHTML = `Owner <b>${O.short(info.owner)}</b>`;
    $("#ssize").textContent = `${info.data.length} bytes${info.data.length > 256 ? " (first 256 shown)" : ""}`;
    $("#sfield").textContent = s.kind === O.Kind.Lamports ? "Lamports held by the account" : `Bytes ${s.offset}–${s.offset + width - 1} as ${["", "u8", "u16", "u32", "u64", "i64"][s.kind]}`;
    $("#thrHint").textContent = units.unit ? `In ${units.unit}${units.decimals ? `, ${units.decimals} decimals` : ""}` : "Raw value";
    let thr = 0n; let thrOk = true;
    try { thr = parseUnits(($("#thr") as HTMLInputElement).value || "0", units.decimals); } catch { thrOk = false; }
    if (!r.ok) {
      $("#sval").textContent = "—"; chk.hidden = false; chk.className = "check bad"; chk.textContent = r.reason; btn.disabled = true;
    } else {
      $("#sval").textContent = `${fmt(r.value, units.decimals)} ${units.unit}`;
      const yesNow = O.evalCmp(cmp, r.value, thr);
      chk.hidden = false; chk.className = "check good";
      chk.textContent = `The program can read this field. If the market settled right now it would resolve ${yesNow ? "YES" : "NO"}.`;
      btn.disabled = !thrOk;
    }
    const end = Math.floor(new Date(($("#end") as HTMLInputElement).value).getTime() / 1000);
    const auto = sentence({ comparator: cmp, threshold: thr }, tpl.noun, O.short(s.target), units.decimals, units.unit, end);
    if (!titleEdited) ($("#title") as HTMLInputElement).value = auto.slice(0, 160);
    $("#sent").textContent = ($("#title") as HTMLInputElement).value;
  }

  async function load() {
    const a = ($("#addr") as HTMLInputElement).value.trim();
    info = null; $("#scard").hidden = true; ($("#create") as HTMLButtonElement).disabled = true;
    if (!a) return;
    let pk: PublicKey; try { pk = new PublicKey(a); } catch { const c = $("#chk"); c.hidden = false; c.className = "check bad"; c.textContent = "That isn't a valid Solana address."; return; }
    try {
      info = await DEVNET.getAccountInfo(pk) as AccountInfo<Buffer> | null;
      if (!info) { const c = $("#chk"); c.hidden = false; c.className = "check bad"; c.textContent = "No account at that address on devnet."; return; }
      if (tpl.id === "custom" && !($("#cowner") as HTMLInputElement).value) ($("#cowner") as HTMLInputElement).value = info.owner.toBase58();
      units = tpl.id === "custom" ? { decimals: 0, unit: "" } : await tpl.unit(info, DEVNET).catch(() => ({ decimals: 0, unit: "" }));
      $("#scard").hidden = false;
      update();
    } catch (e) { toast(errText(e), "err"); }
  }
  ($("#addr") as HTMLInputElement).addEventListener("change", load);
  ($("#addr") as HTMLInputElement).addEventListener("paste", () => setTimeout(load, 0));
  ["#thr", "#end"].forEach(s => $(s).addEventListener("input", update));
  $("#coff").addEventListener("input", e => { customOffset = Number((e.target as HTMLInputElement).value) || 0; update(); });
  $("#ckind").addEventListener("change", e => { customKind = Number((e.target as HTMLSelectElement).value); update(); });
  $("#cowner").addEventListener("change", update);

  $("#create").onclick = async () => {
    const btn = $("#create") as HTMLButtonElement;
    try {
      const me = W.pubkey() ?? await W.connect();
      const s = spec()!;
      const threshold = parseUnits(($("#thr") as HTMLInputElement).value || "0", units.decimals);
      const endTs = Math.floor(new Date(($("#end") as HTMLInputElement).value).getTime() / 1000);
      if (endTs < Date.now() / 1000 + 330) throw new Error("Set the deadline at least 6 minutes from now.");
      const liq = BigInt(Math.round(Number(($("#liq") as HTMLInputElement).value) * 1e6));
      if (liq < 10_000_000n) throw new Error("Add at least 10 mUSDC of liquidity.");
      const bal = await DEVNET.getTokenAccountBalance(getAssociatedTokenAddressSync(COLLATERAL, me)).catch(() => null);
      if (!bal || BigInt(bal.value.amount) < liq) throw new Error(`You need ${Number(liq) / 1e6} mUSDC. Use “Get test mUSDC” on any market page, or the pm-AMM faucet.`);
      const marketId = O.randomMarketId();
      const title = ($("#title") as HTMLInputElement).value.trim() || "Oracleless market";
      const name = title.length > 64 ? title.slice(0, 61) + "..." : title;
      btn.disabled = true; btn.textContent = "Waiting for your wallet…";
      const create = O.createQuestionIxs({
        ...s, threshold, creator: me, marketId, endTs, name: Buffer.byteLength(name) > 64 ? name.slice(0, 40) : name, title: title.slice(0, 160),
        initialPriceBps: Number(($("#seed") as HTMLSelectElement).value), gapSlots: 20,
        resolverFunding: 60_000_000n, collateralMint: COLLATERAL,
      });
      const deposit = O.depositIxs(me, O.marketPda(marketId), COLLATERAL, liq);
      const sigs = await W.sendAll(DEVNET, [create, deposit]);
      toast(`Market created. ${txLink(sigs[0])}`);
      location.hash = `#/m/${O.questionPda(marketId).toBase58()}`;
    } catch (e) { toast(errText(e), "err", 9000); btn.disabled = false; btn.textContent = "Create market"; }
  };
}

// ----- market -----
let pollTimer: any;
async function viewMarket(addr: string) {
  let qpk: PublicKey; try { qpk = new PublicKey(addr); } catch { app.innerHTML = `<div class="wrap"><p class="empty">That market address isn't valid. <a href="#/">See all markets.</a></p></div>`; return; }
  app.innerHTML = `<div class="wrap"><p class="empty">Loading market…</p></div>`;
  let first = true;

  const draw = async () => {
    const qi = await DEVNET.getAccountInfo(qpk);
    if (!qi) { app.innerHTML = `<div class="wrap"><p class="empty">No Oracleless market at this address on devnet. <a href="#/">See all markets.</a></p></div>`; return; }
    const q = O.decodeQuestion(qpk, qi.data as Buffer);
    const [mi, ti] = await DEVNET.getMultipleAccountsInfo([q.pmMarket, q.target]);
    const m = mi ? O.decodePmMarket(mi.data as Buffer) : null;
    const units = await guessUnits(q, ti as AccountInfo<Buffer> | null, DEVNET);
    const live = O.readValue(ti as AccountInfo<Buffer> | null, { ...q, discriminator: q.checkDiscriminator ? q.discriminator : undefined });
    const p = m ? O.yesPrice(m) : 0.5;
    const me = W.pubkey();
    let yesBal = 0n, noBal = 0n, usdc = 0n;
    if (me && m) {
      const bals = await DEVNET.getMultipleAccountsInfo([
        getAssociatedTokenAddressSync(m.yesMint, me), getAssociatedTokenAddressSync(m.noMint, me), getAssociatedTokenAddressSync(COLLATERAL, me)]);
      [yesBal, noBal, usdc] = bals.map(b => (b ? (b.data as Buffer).readBigUInt64LE(64) : 0n));
    }
    const now = Date.now() / 1000;
    const afterDeadline = now >= q.endTs;
    const slot = afterDeadline && q.obsCount > 0 && q.obsCount < 3 ? await DEVNET.getSlot() : 0;
    const nextIn = q.obsCount > 0 ? Math.max(0, q.obsSlots[q.obsCount - 1] + q.gapSlots - slot) : 0;
    const liveV = live.ok ? live.value : null;
    const thrN = Number(q.threshold); const curN = liveV !== null ? Number(liveV) : 0;
    const scaleMax = Math.max(thrN, curN, Number(q.openingValue), 1) * 1.25;
    const fmtU = (v: bigint) => `${fmt(v, units.decimals)}${units.unit ? " " + units.unit : ""}`;
    const y = Math.round(p * 100);

    const actions = q.settled
      ? (me && m && (q.outcome === 1 ? yesBal : noBal) > 0n
        ? `<button class="btn ${q.outcome === 1 ? "yes" : "no"}" id="claim">Claim ${fmt(q.outcome === 1 ? yesBal : noBal, 6)} mUSDC</button>` : "")
      : !afterDeadline ? `<p class="muted">Readings open when the deadline passes: ${new Date(q.endTs * 1000).toLocaleString()}.</p>`
      : q.obsCount < 3 ? `<button class="btn yel" id="observe" ${nextIn > 0 ? "disabled" : ""}>${nextIn > 0 ? `Next reading in ~${nextIn} slots` : `Record reading ${q.obsCount + 1} of 3`}</button>`
      : `<button class="btn solid" id="settle">Settle market</button>`;

    app.innerHTML = `<div class="wrap">
      <div class="mhead"><h1>${esc(q.title)}</h1>
        <div class="facts"><span>${stateLabel(q)}</span><span>Reads <a href="${ex(q.target.toBase58())}" target="_blank" rel="noopener">${O.short(q.target)}</a>, owned by ${O.short(q.expectedOwner)}</span><span>${q.kind === O.Kind.Lamports ? "Lamports" : `Bytes ${q.offset}–${q.offset + [0, 1, 2, 4, 8, 8][q.kind] - 1}`}</span><span>Trades on <a href="${ex(q.pmMarket.toBase58())}" target="_blank" rel="noopener">pm-AMM</a></span></div></div>
      <div class="mgrid">
        <div>
          <div style="font-weight:800">The fact, read live from devnet</div>
          <div class="big" style="margin-top:10px">${liveV !== null ? fmtU(liveV) : "Unreadable"}</div>
          <div class="gauge"><div class="fill" style="width:${Math.min(100, (curN / scaleMax) * 100)}%"></div><div class="thr" style="left:${(thrN / scaleMax) * 100}%"><span>${O.CMP_SYMBOL[q.comparator]} ${fmt(q.threshold, units.decimals)}</span></div></div>
          <p style="margin-top:34px">Opened at ${fmtU(q.openingValue)}. YES wins if the median reading is ${O.CMP_WORDS[q.comparator]} ${fmtU(q.threshold)}.${liveV !== null && !q.settled ? ` Right now that would be <b>${O.evalCmp(q.comparator, liveV, q.threshold) ? "YES" : "NO"}</b>.` : ""}</p>
          <div class="obsrow">${[0, 1, 2].map(i => i < q.obsCount
            ? `<div class="done">Reading ${i + 1}<b>${fmtU(q.obsValues[i])}</b><small>slot ${q.obsSlots[i].toLocaleString()}</small></div>`
            : `<div>Reading ${i + 1}<b>—</b><small>${afterDeadline ? "open" : "after deadline"}</small></div>`).join("")}</div>
          ${q.settled ? `<div class="verdictbox ${q.outcome === 1 ? "y" : "n"}">Settled ${q.outcome === 1 ? "YES" : "NO"} at a median of ${fmtU(q.finalValue)}</div>` : ""}
          <div style="margin-top:18px;display:flex;gap:12px;flex-wrap:wrap;align-items:center">${actions}</div>
        </div>
        <div>
          <div style="font-weight:800">Price on the pm-AMM</div>
          <div class="odds"><div class="y" style="flex-grow:${Math.max(y, 6)}"><b>${y}¢</b></div><div class="n" style="flex-grow:${Math.max(100 - y, 6)}"><b>${100 - y}¢</b></div></div>
          ${!q.settled && !afterDeadline ? `<div class="trade">
            <label class="f">Amount (mUSDC)<input id="amt" type="number" min="1" value="10"></label>
            <div class="sides"><button class="btn yes" id="buyY">Buy YES</button><button class="btn no" id="buyN">Buy NO</button></div>
            <p class="muted" style="font-size:14px">pm-AMM charges a 2% fee. Half goes to the market creator, half to the $PREDICT DAO.</p>
          </div>` : `<p class="muted">Trading closed at the deadline.</p>`}
          ${me ? `<p style="margin-top:16px;font-weight:600">You hold ${fmt(yesBal, 6)} YES, ${fmt(noBal, 6)} NO and ${fmt(usdc, 6)} mUSDC.</p>
            <button class="btn" id="faucet" style="margin-top:10px">Get test mUSDC</button>` : `<button class="btn solid" style="margin-top:16px" id="conn">Connect wallet to trade</button>`}
        </div>
      </div>
      <p class="muted" style="margin:22px 0 60px;font-size:14px">Question account <a href="${ex(q.address.toBase58())}" target="_blank" rel="noopener">${q.address.toBase58()}</a>. The pm-AMM market's authority is the resolver PDA ${O.short(O.resolverPda(q.address))}. No wallet can resolve it.</p>
    </div>`;
    if (first) { first = false; }

    const run = async (label: string, ixs: TransactionInstruction[][]) => {
      try { if (!W.pubkey()) await W.connect(); const sigs = await W.sendAll(DEVNET, ixs); toast(`${label}. ${txLink(sigs[sigs.length - 1])}`); await draw(); }
      catch (e) { toast(errText(e), "err", 9000); }
    };
    $("#conn")?.addEventListener("click", () => W.connect().catch(e => toast(errText(e), "err")));
    const buy = (dir: O.SwapDir) => async () => {
      const me2 = W.pubkey() ?? await W.connect();
      const amt = BigInt(Math.round(Number(($("#amt") as HTMLInputElement).value) * 1e6));
      if (amt <= 0n) return toast("Enter an amount above zero.", "err");
      await run(dir === O.SwapDir.UsdcToYes ? "Bought YES" : "Bought NO", [O.swapIxs(me2, q.pmMarket, m!, dir, amt, 0n)]);
    };
    $("#buyY")?.addEventListener("click", buy(O.SwapDir.UsdcToYes));
    $("#buyN")?.addEventListener("click", buy(O.SwapDir.UsdcToNo));
    $("#observe")?.addEventListener("click", () => run(`Reading ${q.obsCount + 1} recorded`, [[O.observeIx(q.address, q.target)]]));
    $("#settle")?.addEventListener("click", () => run("Market settled", [[O.settleIx(q)]]));
    $("#claim")?.addEventListener("click", () => {
      const me2 = W.pubkey()!;
      run("Winnings claimed", [[createAssociatedTokenAccountIdempotentInstruction(me2, getAssociatedTokenAddressSync(COLLATERAL, me2), me2, COLLATERAL),
        O.claimWinningsIx(me2, q.pmMarket, m!, q.outcome === 1 ? yesBal : noBal)]]);
    });
    $("#faucet")?.addEventListener("click", async () => {
      try {
        const r = await fetch("https://pm-amm-devnet.vercel.app/api/faucet", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet: W.pubkey()!.toBase58() }) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || (r.status === 429 ? "The faucet allows one claim per hour. Try again later." : `Faucet error ${r.status}`));
        toast("1,000 mUSDC sent to your wallet."); setTimeout(draw, 2500);
      } catch (e: any) {
        toast(`${esc(errText(e))} You can also claim at <a href="https://pm-amm-devnet.vercel.app" target="_blank" rel="noopener">pm-amm-devnet.vercel.app</a>.`, "err", 10000);
      }
    });
  };
  try { await draw(); } catch (e) { app.innerHTML = `<div class="wrap"><p class="empty">Couldn't load this market: ${esc(errText(e))}</p></div>`; }
  clearInterval(pollTimer);
  pollTimer = setInterval(() => { if (location.hash.startsWith("#/m/") && !document.querySelector("input:focus")) draw().catch(() => {}); }, 15000);
}

// ---------------------------------------------------------------------------
function route() {
  clearInterval(pollTimer);
  const parts = location.hash.replace(/^#\/?/, "").split("/");
  renderBar();
  window.scrollTo({ top: 0 });
  if (parts[0] === "new") return viewNew();
  if (parts[0] === "how") return viewHow();
  if (parts[0] === "m" && parts[1]) return viewMarket(parts[1]);
  return viewHome();
}
window.addEventListener("hashchange", route);
route();
