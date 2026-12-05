import "./style.css";
import { Buffer } from "buffer";
(window as any).Buffer = Buffer;
import { Connection, PublicKey, TransactionInstruction, AccountInfo } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import bs58 from "bs58";
import * as O from "./lib/oracleless";
import * as W from "./wallet";
import * as U from "./ui";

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
let tickerCache = "";

function renderBar() {
  const pk = W.pubkey();
  const route = location.hash.split("/")[1] || "";
  $("#bar").innerHTML = `<div class="in">
    <a class="logo" href="#/">${U.LOGO}Oracleless</a>
    <nav>
      <a href="#/" class="${route === "" ? "on" : ""}">Markets</a>
      <a href="#/new" class="${route === "new" ? "on" : ""}">Create a market</a>
      <a href="#/how" class="${route === "how" ? "on" : ""}">How it settles</a>
    </nav>
    <span class="net"><i></i>Solana devnet</span>
    <button class="btn ${pk ? "" : "solid"}" id="wbtn">${pk ? O.short(pk) : "Connect wallet"}</button></div>`;
  $("#wbtn").onclick = async () => {
    try { if (W.pubkey()) await W.disconnect(); else await W.connect(); } catch (e) { toast(errText(e), "err"); }
  };
}
W.onChange(() => { renderBar(); route(); });

function renderTicker(rows: { q: O.QuestionState; m: O.PmMarket | null }[]) {
  const items = rows.length
    ? rows.map(({ q, m }) => { const y = Math.round((m ? O.yesPrice(m) : .5) * 100); return `<span>${esc(q.title.slice(0, 70))} <b class="y">YES ${y}¢</b> <b class="n">NO ${100 - y}¢</b> <b class="f">${stateLabel(q)}</b></span>`; })
    : [`<span><b class="f">No oracle.</b> No vote. No dispute window.</span>`, `<span>Markets read the answer from <b class="f">account state</b></span>`, `<span>Trading on the <b class="y">$PREDICT pm-AMM</b></span>`];
  const html = items.join("");
  if (html === tickerCache) return;
  tickerCache = html;
  $("#ticker").innerHTML = `<div class="track">${html}${html}${html}${html}</div>`;
}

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
  return q.obsCount < 3 ? `Reading ${q.obsCount}/3` : "Ready to settle";
}

// ---------------------------------------------------------------------------
// Home
// ---------------------------------------------------------------------------
async function viewHome() {
  app.innerHTML = `<div class="frame">
    <div class="bento">
      <div class="tile span8 hero-tile">
        <h1>${U.words("Markets that settle from Solana itself.")}</h1>
        <p class="lede">Lots of questions are already answered in account state: how much a vault holds, a token's supply, how another market resolved. Oracleless reads the answer <b>straight from the account</b> when the deadline passes. No oracle, no vote, no dispute window.</p>
        <div class="ctas"><a class="btn solid" href="#/new">Create a market</a><a class="btn" href="#/how">See how it settles</a></div>
      </div>
      <div class="tile span4 hatch" style="display:flex;flex-direction:column;justify-content:space-between;gap:24px">
        <div class="k"><span>Who can resolve a market</span><b>Nobody</b></div>
        <div>
          <div class="big">0</div>
          <p class="dim" style="margin-top:10px;max-width:30ch">wallets hold a resolution key. Each pm-AMM market's authority is a program address that only <b style="color:#fff">settle</b> can sign for.</p>
        </div>
        <div class="k"><span>Readings per market</span><b>3, 20+ slots apart</b></div>
      </div>
      <div class="tile span12 cross" style="padding-bottom:22px">
        <div class="k"><span><b>JitoSOL mint</b>, read live from mainnet. One column of dots per byte.</span><span id="heroMeta">Reading account…</span></div>
        <canvas class="skyline" id="sky" style="margin-top:18px"></canvas>
        <div class="legend"><span><i style="background:#ffd400"></i>Bytes 36–43: total supply, the field a market would watch</span><span><i style="background:#fff"></i>Other bytes</span></div>
      </div>
      <div class="tile span4"><div class="k"><span>Decoded supply</span><span>u64, little endian</span></div><div class="mid" id="hval" style="margin-top:16px">…</div><div class="dim" style="margin-top:6px;font-size:14px">JitoSOL</div></div>
      <div class="tile span4"><div class="k"><span>Settles through</span></div><div class="mid" style="margin-top:16px">pm-AMM</div><div class="dim" style="margin-top:6px;font-size:14px">The $PREDICT engine, Paradigm's dynamic AMM, resolved by CPI</div></div>
      <div class="tile span4 noright"><div class="k"><span>Markets on devnet</span></div><div class="mid" id="mcount" style="margin-top:16px">…</div><div class="dim" style="margin-top:6px;font-size:14px" id="mcount2">loading</div></div>
    </div>
    <div class="sec-head reveal"><h2>Open markets</h2><p class="lede" style="margin-top:14px">Every market below reads the account it names. Anyone can record the readings and settle it.</p></div>
    <div class="mlist" id="mlist"><div class="empty">Loading markets from devnet…</div></div>
  </div>`;
  U.reveals();

  const JITOSOL = new PublicKey("J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn");
  MAINNET.getAccountInfo(JITOSOL).then(info => {
    if (!info) throw new Error("no account");
    stops.push(U.skyline($("#sky") as HTMLCanvasElement, info.data, { offset: 36, width: 8 }, { delay: 500 }));
    $("#heroMeta").textContent = `${info.data.length} bytes, owned by the Token program`;
    setTimeout(() => U.countUp($("#hval"), Number(info.data.readBigUInt64LE(36)) / 1e9, 0), 900);
  }).catch(() => {
    const demo = new Uint8Array(82);
    for (let i = 0; i < 36; i++) demo[i] = (i * 53) % 256;
    demo.set([0x8c, 0x1f, 0x52, 0x7e, 0x1c, 0x2b, 0x0f, 0x00], 36); demo[44] = 9; demo[45] = 1;
    stops.push(U.skyline($("#sky") as HTMLCanvasElement, demo, { offset: 36, width: 8 }, { delay: 500 }));
    $("#heroMeta").textContent = "Mainnet RPC busy, showing the mint layout";
    $("#hval").textContent = "Supply";
  });

  try {
    const rows = await loadQuestions();
    renderTicker(rows);
    $("#mcount").textContent = String(rows.length);
    $("#mcount2").textContent = `${rows.filter(r => !r.q.settled).length} open, ${rows.filter(r => r.q.settled).length} settled`;
    const list = $("#mlist");
    if (!rows.length) { list.innerHTML = `<div class="empty">No markets yet. <a href="#/new">Create the first one.</a></div>`; return; }
    list.innerHTML = rows.map(({ q, m }) => {
      const y = Math.round((m ? O.yesPrice(m) : 0.5) * 100);
      return `<a class="mrow reveal" href="#/m/${q.address.toBase58()}">
        <div><h3>${esc(q.title)}</h3><div class="meta">Reads ${O.short(q.target)}, opened at ${q.openingValue.toLocaleString("en-US")}</div></div>
        <div class="odds-mini"><div class="nums"><span style="color:var(--blue)">YES ${y}¢</span><span style="color:var(--red)">NO ${100 - y}¢</span></div>
          <div class="barline"><i style="background:var(--blue);flex-grow:${y}"></i><i style="background:var(--red);flex-grow:${100 - y}"></i></div></div>
        <div class="st">${q.settled ? `<span style="color:${q.outcome === 1 ? "var(--blue)" : "var(--red)"}">${stateLabel(q)}</span>` : stateLabel(q)}</div></a>`;
    }).join("");
    U.reveals(list);
  } catch (e) {
    $("#mcount").textContent = "—"; $("#mcount2").textContent = "devnet unreachable";
    $("#mlist").innerHTML = `<div class="empty">Couldn't load markets from devnet: ${esc(errText(e))}. Reload to try again.</div>`;
  }
}

// ---------------------------------------------------------------------------
// How it settles
// ---------------------------------------------------------------------------
function viewHow() {
  app.innerHTML = `<div class="frame">
    <div class="bento">
      <div class="tile span12 hero-tile">
        <h1 style="max-width:14ch">${U.words("The answer is already on chain.")}</h1>
        <p class="lede">A market names one account, the program that must own it, and where the answer sits in its data. Oracleless checks all three when the market is created, so a market can never point at something it can't read.</p>
      </div>
      <div class="tile span12 cross" style="padding:56px 0 0">
        <div class="timeline" id="tl">
          <div class="deadline"><span>Deadline</span></div>
          <div class="gap" style="left:calc(30% + 54px);width:calc(18% - 54px)"><span>≥ 20 slots</span></div>
          <div class="gap" style="left:calc(48% + 54px);width:calc(18% - 54px)"><span>≥ 20 slots</span></div>
          <div class="obs" style="left:30%">1</div><div class="obs" style="left:48%">2</div><div class="obs" style="left:66%">3</div>
          <div class="verdict">Median ≥ threshold: YES</div>
        </div>
      </div>
    </div>
    <div class="bento steps" style="border-top:0">
      <div class="tile span4 reveal"><div class="n">1</div><h3>Readings, not a snapshot</h3><p>After the deadline anyone can record a reading. Each must land at least 20 slots after the last, so a value held for one transaction or one slot can't decide the market.</p></div>
      <div class="tile span4 reveal" style="transition-delay:.1s"><div class="n">2</div><h3>The median decides</h3><p>With three readings recorded, anyone can call settle. The middle value is compared with the threshold inside the program.</p></div>
      <div class="tile span4 noright reveal" style="transition-delay:.2s"><div class="n">3</div><h3>pm-AMM resolves by CPI</h3><p>The pm-AMM market's authority is a program address only settle can sign for. Winners redeem 1 USDC per winning token.</p></div>
    </div>
    <div class="sec-head reveal"><h2>Why this belongs on Solana</h2></div>
    <div class="bento">
      <div class="tile span4 reveal"><h3>Everything is an account</h3><p class="dim" style="margin-top:10px">Balances, supplies, votes and program state all sit in accounts with known layouts. One instruction can read any of them.</p></div>
      <div class="tile span4 reveal" style="transition-delay:.1s"><h3>Slots are fast and cheap</h3><p class="dim" style="margin-top:10px">Three spaced readings take seconds and cost a fraction of a cent, so manipulation resistance is nearly free.</p></div>
      <div class="tile span4 noright reveal" style="transition-delay:.2s"><h3>Settlement is composable</h3><p class="dim" style="margin-top:10px">The resolver is a PDA, so any pm-AMM market can be handed to code instead of a person with a key.</p></div>
    </div>
  </div>`;
  U.reveals();
  const tl = $("#tl");
  const io = new IntersectionObserver(es => es.forEach(e => {
    if (!e.isIntersecting) return;
    tl.querySelectorAll<HTMLElement>(".obs").forEach((o, i) => setTimeout(() => o.classList.add("land"), 200 + i * 420));
    tl.querySelectorAll<HTMLElement>(".gap").forEach((g, i) => setTimeout(() => g.classList.add("land"), 600 + i * 420));
    tl.querySelector(".verdict")!.classList.add("land");
    io.disconnect();
  }), { threshold: 0.5 });
  io.observe(tl);
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------
// ----- create -----
async function viewNew() {
  let tpl = TEMPLATES[1];
  let info: AccountInfo<Buffer> | null = null;
  let units = { decimals: 0, unit: "" };
  let cmp: O.Cmp = O.Cmp.Gte;
  let customOffset = 0, customKind = O.Kind.U64;
  const defaultEnd = new Date(Date.now() + 3 * 86400e3);
  const localIso = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

  app.innerHTML = `<div class="frame">
  <div class="bento"><div class="tile span12 hero-tile" style="padding-bottom:36px"><h1 style="max-width:14ch">${U.words("Ask a question the chain can answer.")}</h1>
    <p class="lede">Point at an account, pick the field that holds the answer, set a threshold. The program checks it can read the field before the market opens.</p></div></div>
  <div class="form">
    <div class="field"><div class="lab">What should the market read?</div><div class="tpls" id="tpls"></div></div>
    <div class="field"><label class="lab" for="addr">Account address<span id="addrHint">Paste any devnet account.</span></label>
      <input id="addr" placeholder="e.g. 3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ" spellcheck="false" autocomplete="off"></div>
    <div id="scard" hidden>
      <div class="bento" style="border-top:0">
        <div class="tile span8"><div class="k"><span id="sowner"></span><span id="ssize"></span></div><canvas class="skyline" id="nsky" style="margin-top:16px;height:160px"></canvas>
          <div class="bytes" id="nstrip"></div></div>
        <div class="tile span4 noright" style="display:flex;flex-direction:column;justify-content:space-between;gap:18px">
          <div class="k"><span id="sfield"></span></div><div><div class="mid" id="sval">…</div><div class="dim" style="margin-top:6px;font-size:14px">Live value of the field</div></div>
          <div id="nowv" class="k"></div></div>
      </div>
    </div>
    <div class="row3" id="customRow" hidden>
      <div class="field"><label class="lab" for="coff">Offset<span>Or click a byte</span></label><input id="coff" type="number" min="0" value="0"></div>
      <div class="field"><label class="lab" for="ckind">Type</label><select id="ckind"><option value="1">u8</option><option value="2">u16</option><option value="3">u32</option><option value="4" selected>u64</option><option value="5">i64</option></select></div>
      <div class="field"><label class="lab" for="cowner">Owner program</label><input id="cowner" spellcheck="false"></div>
    </div>
    <div class="row2">
      <div class="field"><div class="lab">Resolves YES if the value is</div><div class="cmps" id="cmps"></div></div>
      <div class="field"><label class="lab" for="thr">Threshold<span id="thrHint">Raw value</span></label><input id="thr" inputmode="decimal" placeholder="0"></div>
    </div>
    <div class="row3">
      <div class="field"><label class="lab" for="end">Deadline</label><input id="end" type="datetime-local" value="${localIso(defaultEnd)}"></div>
      <div class="field"><label class="lab" for="seed">Starting YES price</label><select id="seed"><option value="5000" selected>50%</option><option value="2500">25%</option><option value="7500">75%</option></select></div>
      <div class="field"><label class="lab" for="liq">Your liquidity<span>mUSDC, at least 10</span></label><input id="liq" type="number" min="10" value="100"></div>
    </div>
    <div class="field"><label class="lab" for="title">Question shown to traders<span>Written from your choices. Edit it if you like.</span></label><input id="title" maxlength="160"></div>
    <div class="sentence" id="sent">Pick an account to build the question.</div>
    <div class="check" id="chk" hidden></div>
    <div class="field" style="grid-template-columns:auto 1fr;align-items:center;gap:18px;border-bottom:0;padding-bottom:64px">
      <button class="btn yel" id="create" disabled>Create market</button>
      <span class="dim" style="font-size:14px">About 0.06 devnet SOL in rent, mostly returned at settlement, plus your liquidity. Two transactions, one wallet prompt.</span>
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
    const fld = s.kind === O.Kind.Lamports ? null : { offset: s.offset, width };
    renderBytes($("#nstrip"), info.data, fld,
      { max: 256, pick: tpl.id === "custom" ? (i: number) => { customOffset = i; ($("#coff") as HTMLInputElement).value = String(i); update(); } : undefined });
    const key = `${info.data.length}:${s.offset}:${width}:${s.kind}`;
    if ((window as any).__skyKey !== key) { (window as any).__skyKey = key; stopAll(); stops.push(U.skyline($("#nsky") as HTMLCanvasElement, info.data, fld, { max: 256 })); }
    $("#sowner").innerHTML = `<span>Owner <b>${O.short(info.owner)}</b></span>`;
    $("#ssize").textContent = `${info.data.length} bytes${info.data.length > 256 ? " (first 256 shown)" : ""}`;
    $("#sfield").textContent = s.kind === O.Kind.Lamports ? "Lamports held by the account" : `Bytes ${s.offset}–${s.offset + width - 1} as ${["", "u8", "u16", "u32", "u64", "i64"][s.kind]}`;
    $("#thrHint").textContent = units.unit ? `In ${units.unit}${units.decimals ? `, ${units.decimals} decimals` : ""}` : "Raw value";
    let thr = 0n; let thrOk = true;
    try { thr = parseUnits(($("#thr") as HTMLInputElement).value || "0", units.decimals); } catch { thrOk = false; }
    if (!r.ok) {
      $("#nowv").innerHTML = ""; $("#sval").textContent = "—"; chk.hidden = false; chk.className = "check bad"; chk.textContent = r.reason; btn.disabled = true;
    } else {
      $("#sval").textContent = `${fmt(r.value, units.decimals)} ${units.unit}`;
      const yesNow = O.evalCmp(cmp, r.value, thr);
      chk.hidden = false; chk.className = "check good";
      chk.textContent = "The program can read this field.";
      $("#nowv").innerHTML = `<span>If it settled now</span><b style="color:${yesNow ? "var(--blue)" : "var(--red)"}">${yesNow ? "YES" : "NO"}</b>`;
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
      $("#scard").hidden = false; (window as any).__skyKey = "";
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

// ---------------------------------------------------------------------------
// Market
// ---------------------------------------------------------------------------
let pollTimer: any;
async function viewMarket(addr: string) {
  let qpk: PublicKey; try { qpk = new PublicKey(addr); } catch { app.innerHTML = `<div class="frame"><p class="empty">That market address isn't valid. <a href="#/">See all markets.</a></p></div>`; return; }
  app.innerHTML = `<div class="frame"><p class="empty">Loading market…</p></div>`;
  let lastSky = "";

  const draw = async () => {
    const qi = await DEVNET.getAccountInfo(qpk);
    if (!qi) { app.innerHTML = `<div class="frame"><p class="empty">No Oracleless market at this address on devnet. <a href="#/">See all markets.</a></p></div>`; return; }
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
    const width = [0, 1, 2, 4, 8, 8][q.kind];
    const yesNow = liveV !== null && O.evalCmp(q.comparator, liveV, q.threshold);
    const focused = (document.activeElement as HTMLInputElement | null)?.id;
    const amtVal = ($("#amt") as HTMLInputElement | null)?.value ?? "10";

    const actions = q.settled
      ? (me && m && (q.outcome === 1 ? yesBal : noBal) > 0n
        ? `<button class="btn ${q.outcome === 1 ? "yes" : "no"}" id="claim">Claim ${fmt(q.outcome === 1 ? yesBal : noBal, 6)} mUSDC</button>` : `<span class="dim">Winners redeem 1 mUSDC per winning token.</span>`)
      : !afterDeadline ? `<span class="dim">Readings open at the deadline, ${new Date(q.endTs * 1000).toLocaleString()}.</span>`
      : q.obsCount < 3 ? `<button class="btn yel" id="observe" ${nextIn > 0 ? "disabled" : ""}>${nextIn > 0 ? `Next reading in about ${nextIn} slots` : `Record reading ${q.obsCount + 1} of 3`}</button><span class="dim" style="font-size:14px">Anyone can do this. It costs one transaction fee.</span>`
      : `<button class="btn solid" id="settle">Settle market</button><span class="dim" style="font-size:14px">Takes the median and resolves the pm-AMM market.</span>`;

    app.innerHTML = `<div class="frame">
      <div class="bento">
        <div class="tile span8" style="padding-top:44px;padding-bottom:30px">
          <h1 class="mq-title">${esc(q.title)}</h1>
          <div class="facts">
            <a href="${ex(q.target.toBase58())}" target="_blank" rel="noopener">Reads ${O.short(q.target)}</a>
            <span>Owner ${O.short(q.expectedOwner)}</span>
            <span>${q.kind === O.Kind.Lamports ? "Lamports" : `Bytes ${q.offset}–${q.offset + width - 1}`}</span>
            <a href="${ex(q.pmMarket.toBase58())}" target="_blank" rel="noopener">pm-AMM market</a>
          </div>
        </div>
        <div class="tile span4 noright hatch" style="display:flex;flex-direction:column;justify-content:space-between;gap:20px">
          <div class="k"><span>${q.settled ? "Status" : afterDeadline ? "Deadline passed" : "Ends in"}</span><b>${new Date(q.endTs * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}</b></div>
          ${q.settled ? `<div class="digits" style="color:${q.outcome === 1 ? "var(--blue)" : "var(--red)"}">Settled ${q.outcome === 1 ? "YES" : "NO"}</div>`
            : afterDeadline ? `<div class="digits">${q.obsCount}<small>of 3 readings</small></div>` : `<div class="digits" id="cd"></div>`}
          <div class="k"><span>Resolver</span><b>PDA ${O.short(O.resolverPda(q.address))}</b></div>
        </div>
        <div class="tile span8">
          <div class="k"><span>The fact, read live from devnet</span><span>${liveV !== null && !q.settled ? `Settling now would give <b style="color:${yesNow ? "var(--blue)" : "var(--red)"}">${yesNow ? "YES" : "NO"}</b>` : ""}</span></div>
          <div class="big" style="margin-top:14px">${liveV !== null ? fmtU(liveV) : "Unreadable"}</div>
          <div class="gauge"><div class="fill" style="width:${Math.min(100, (curN / scaleMax) * 100)}%"></div><div class="thr" style="left:${(thrN / scaleMax) * 100}%"><span>${O.CMP_SYMBOL[q.comparator]} ${fmt(q.threshold, units.decimals)}</span></div></div>
          <canvas class="skyline" id="msky" style="height:130px"></canvas>
          <div class="legend"><span><i style="background:#ffd400"></i>The watched field inside the account's ${ti ? ti.data.length : 0} bytes</span><span>Opened at ${fmtU(q.openingValue)}</span></div>
        </div>
        <div class="tile span4 noright">
          <div class="k"><span>Price on the pm-AMM</span><span><b style="color:var(--blue)">YES ${Math.round(p * 100)}¢</b>&nbsp;&nbsp;<b style="color:var(--red)">NO ${100 - Math.round(p * 100)}¢</b></span></div>
          ${U.ring(p)}
          ${!q.settled && !afterDeadline ? `<div class="trade">
            <input id="amt" type="number" min="1" value="${esc(amtVal)}" aria-label="Amount in mUSDC">
            <div class="sides"><button class="btn yes" id="buyY">Buy YES</button><button class="btn no" id="buyN">Buy NO</button></div>
            <p class="dim" style="font-size:13px">2% fee: half to the market creator, half to the $PREDICT DAO.</p>
          </div>` : `<p class="dim" style="margin-top:14px">Trading closed at the deadline.</p>`}
          ${me ? `<p class="hold">You hold <b>${fmt(yesBal, 6)} YES</b>, <b>${fmt(noBal, 6)} NO</b> and <b>${fmt(usdc, 6)} mUSDC</b>.</p>
            <button class="btn" id="faucet" style="margin-top:12px">Get test mUSDC</button>` : `<button class="btn solid" style="margin-top:16px;width:100%;justify-content:center" id="conn">Connect wallet to trade</button>`}
        </div>
      </div>
      <div class="obsrow">${[0, 1, 2].map(i => i < q.obsCount
        ? `<div class="done"><div class="k"><span>Reading ${i + 1}</span><span>slot ${q.obsSlots[i].toLocaleString()}</span></div><b>${fmtU(q.obsValues[i])}</b><small>${new Date(q.obsTs[i] * 1000).toLocaleTimeString()}</small></div>`
        : `<div><div class="k"><span>Reading ${i + 1}</span></div><b class="dim">—</b><small class="dim">${afterDeadline ? (i === q.obsCount ? "open now" : "waiting") : "after the deadline"}</small></div>`).join("")}</div>
      ${q.settled ? `<div class="verdictbox ${q.outcome === 1 ? "y" : "n"}">Settled ${q.outcome === 1 ? "YES" : "NO"} at a median of ${fmtU(q.finalValue)}</div>` : ""}
      <div class="field" style="grid-auto-flow:column;justify-content:start;align-items:center;gap:16px">${actions}</div>
      <p class="dim" style="padding:18px var(--pad) 56px;font-size:13px">Question account <a href="${ex(q.address.toBase58())}" target="_blank" rel="noopener">${q.address.toBase58()}</a>. The pm-AMM market's authority is the resolver PDA, so no wallet can resolve it.</p>
    </div>`;

    stopAll();
    if (!q.settled && !afterDeadline) stops.push(U.countdown($("#cd"), q.endTs));
    U.animateRings();
    if (ti) {
      const key = q.address.toBase58();
      stops.push(U.skyline($("#msky") as HTMLCanvasElement, ti.data, q.kind === O.Kind.Lamports ? null : { offset: q.offset, width }, { max: 165, rows: 14, delay: lastSky === key ? -5000 : 200 }));
      lastSky = key;
    }
    if (focused) ($("#" + focused) as HTMLInputElement | null)?.focus();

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
  try { await draw(); } catch (e) { app.innerHTML = `<div class="frame"><p class="empty">Couldn't load this market: ${esc(errText(e))}</p></div>`; }
  clearInterval(pollTimer);
  pollTimer = setInterval(() => { if (location.hash.startsWith("#/m/") && !document.querySelector("input:focus")) draw().catch(() => {}); }, 15000);
}

// ---------------------------------------------------------------------------
function route() {
  clearInterval(pollTimer); stopAll();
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
renderTicker([]);
loadQuestions().then(renderTicker).catch(() => {});
