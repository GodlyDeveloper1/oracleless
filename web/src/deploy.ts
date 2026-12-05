// Deploy the Oracleless program with a browser wallet (Phantom / Solflare).
// The wallet pays and becomes the upgrade authority; no private key is typed anywhere.
// The program-address keypair (chosen from your disk) only signs the creation of the
// program account, the way `solana program deploy` uses target/deploy/*-keypair.json.
import "./style.css";
import { Buffer } from "buffer";
(window as any).Buffer = Buffer;
import { Connection, Keypair } from "@solana/web3.js";
import { deployProgram, costs, BATCH } from "./lib/deployer";
import * as W from "./wallet";
import { ORACLELESS_ID } from "./lib/oracleless";

const $ = (s: string) => document.querySelector(s) as HTMLElement;
const log = (m: string) => { const l = $("#log"); l.textContent += m + "\n"; l.scrollTop = l.scrollHeight; };
const sol = (l: number) => (l / 1e9).toFixed(6);
let so: Uint8Array | null = null;
let programKp: Keypair | null = null;
let conn = new Connection("https://api.devnet.solana.com", "confirmed");

async function refresh() {
  const c = so ? await costs(conn, so.length) : null;
  const me = W.pubkey();
  const bal = me ? await conn.getBalance(me) : 0;
  $("#cost").innerHTML = c ? `
    <p><b>Program size:</b> ${so!.length.toLocaleString()} bytes, ${c.txs} transactions, about ${Math.ceil((c.txs - 2) / BATCH) + 2} wallet prompts.</p>
    <p><b>Spent for good:</b> ${sol(c.net)} SOL (program data rent ${sol(c.programData)} + program account ${sol(c.program)} + fees ${sol(c.fees)}).</p>
    <p><b>Needed in the wallet at the peak:</b> ${sol(c.peak)} SOL. The upload buffer's ${sol(c.buffer)} SOL comes back when the deploy finishes.</p>
    <p><b>Your wallet:</b> ${me ? `${me.toBase58()} holds ${sol(bal)} SOL on ${$("#net").querySelector("select")!.value}` : "not connected"}.</p>` : "<p>Choose the program file to see the exact cost.</p>";
  ($("#go") as HTMLButtonElement).disabled = !(c && programKp && me && bal >= c.peak);
}

async function deploy() {
  const btn = $("#go") as HTMLButtonElement; btn.disabled = true;
  try {
    const p = W.raw();
    await deployProgram(conn, { publicKey: W.pubkey()!, signTransaction: t => p.signTransaction(t), signAllTransactions: t => p.signAllTransactions(t) }, so!, programKp!, log);
    $("#done").hidden = false;
  } catch (e: any) { log("Stopped: " + (e?.message ?? e)); }
  finally { refresh(); }
}

document.querySelector("#app")!.innerHTML = `<div class="frame"><div class="tile" style="padding:48px var(--pad) 80px;border-right:0"><div style="max-width:820px">
  <h1 style="font-weight:900;font-size:clamp(36px,5vw,60px);letter-spacing:-.045em;line-height:.95">Deploy the program from your wallet.</h1>
  <p style="margin-top:18px;max-width:60ch">Your wallet pays and becomes the upgrade authority. Nothing here asks for a private key. The program-address file only signs the creation of the program's own address, exactly as the Solana CLI does.</p>
  <div class="form" style="gap:18px;margin-top:28px">
    <label class="f" style="display:grid;gap:6px;font-weight:700" id="net">Network<select><option value="devnet">Devnet</option><option value="mainnet-beta">Mainnet (real SOL)</option></select></label>
    <label class="f" style="display:grid;gap:6px;font-weight:700">Program file <span class="h">oracleless/target/deploy/oracleless.so</span><input type="file" id="so" accept=".so"></label>
    <label class="f" style="display:grid;gap:6px;font-weight:700">Program address file <span class="h">oracleless/target/deploy/oracleless-keypair.json. Must match ${ORACLELESS_ID.toBase58()}.</span><input type="file" id="kp" accept=".json"></label>
    <div style="display:flex;gap:12px"><button class="btn solid" id="wc">Connect wallet</button><button class="btn yel" id="go" disabled>Deploy</button></div>
    <div class="check" id="cost"><p>Choose the program file to see the exact cost.</p></div>
    <pre id="log" class="log"></pre>
    <div class="check good" id="done" hidden>Done. The app at the home page now talks to the deployed program.</div>
  </div></div></div></div>`;

$("#net").querySelector("select")!.addEventListener("change", e => {
  const v = (e.target as HTMLSelectElement).value;
  conn = new Connection(v === "devnet" ? "https://api.devnet.solana.com" : "https://api.mainnet-beta.solana.com", "confirmed");
  refresh();
});
$("#so").addEventListener("change", async e => { const f = (e.target as HTMLInputElement).files?.[0]; so = f ? new Uint8Array(await f.arrayBuffer()) : null; refresh(); });
$("#kp").addEventListener("change", async e => {
  const f = (e.target as HTMLInputElement).files?.[0]; programKp = null;
  if (f) {
    try {
      const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(await f.text())));
      if (!kp.publicKey.equals(ORACLELESS_ID)) log(`That file is for ${kp.publicKey.toBase58()}, not ${ORACLELESS_ID.toBase58()}.`);
      else { programKp = kp; log(`Program address ${kp.publicKey.toBase58()} loaded`); }
    } catch { log("That file isn't a Solana keypair JSON."); }
  }
  refresh();
});
$("#wc").addEventListener("click", async () => { try { await W.connect(); ($("#wc") as HTMLElement).textContent = W.pubkey()!.toBase58().slice(0, 8) + "…"; refresh(); } catch (e: any) { log(e.message); } });
$("#go").addEventListener("click", deploy);
