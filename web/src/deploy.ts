// Deploy the Oracleless program with a browser wallet (Phantom / Solflare).
// The wallet pays and becomes the upgrade authority; no private key is typed anywhere.
// The program-address keypair (chosen from your disk) only signs the creation of the
// program account, the way `solana program deploy` uses target/deploy/*-keypair.json.
import "./style.css";
import { Buffer } from "buffer";
(window as any).Buffer = Buffer;
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { deployProgram, costs, BATCH, withRetry } from "./lib/deployer";
import * as W from "./wallet";
import { ORACLELESS_ID } from "./lib/oracleless";

const $ = (s: string) => document.querySelector(s) as HTMLElement;
const log = (m: string) => { const l = $("#log"); l.textContent += m + "\n"; l.scrollTop = l.scrollHeight; };
const sol = (l: number) => (l / 1e9).toFixed(6);
let so: Uint8Array | null = null;
let programKp: Keypair | null = null;
const store = { get: (k: string) => { try { return localStorage.getItem(k) ?? ""; } catch { return ""; } }, set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch {} } };
const defaultRpc = (net: string) => net === "devnet" ? "https://api.devnet.solana.com" : "https://api.mainnet-beta.solana.com";
const net = () => ($("#net select") as HTMLSelectElement).value;
const makeConn = () => new Connection(($("#rpc") as HTMLInputElement).value.trim() || defaultRpc(net()), "confirmed");
let conn = new Connection("https://api.devnet.solana.com", "confirmed");

async function refresh() {
  let c: Awaited<ReturnType<typeof costs>> | null = null; let bal = 0;
  const me = W.pubkey();
  try { c = so ? await costs(conn, so.length) : null; bal = me ? await withRetry(() => conn.getBalance(me)) : 0; }
  catch (e: any) { $("#cost").innerHTML = `<p>Couldn't reach the RPC: ${String(e?.message ?? e).slice(0, 160)}. Wait a minute or paste your own RPC URL above.</p>`; return; }
  $("#cost").innerHTML = c ? `
    <p><b>Program size:</b> ${so!.length.toLocaleString()} bytes, ${c.txs} transactions, 2 wallet approvals.</p>
    <p><b>Spent for good:</b> ${sol(c.net)} SOL (program data rent ${sol(c.programData)} + program account ${sol(c.program)} + fees ${sol(c.fees)}).</p>
    <p><b>Needed in the wallet at the peak:</b> ${sol(c.peak)} SOL. The upload buffer's ${sol(c.buffer)} SOL comes back when the deploy finishes.</p>
    <p><b>Your wallet:</b> ${me ? `${me.toBase58()} holds ${sol(bal)} SOL on ${net()}` : "not connected"}.</p>` : "<p>Choose the program file to see the exact cost.</p>";
  const resuming = !!($("#buf") as HTMLInputElement).value.trim();
  ($("#go") as HTMLButtonElement).disabled = !(c && programKp && me && (resuming ? bal >= c.net + 0.015e9 : bal >= c.peak + 0.015e9));
}

async function deploy() {
  const btn = $("#go") as HTMLButtonElement; btn.disabled = true;
  try {
    const p = W.raw();
    const b = ($("#buf") as HTMLInputElement).value.trim();
    let resume: PublicKey | undefined; if (b) resume = new PublicKey(b);
    await deployProgram(conn, { publicKey: W.pubkey()!, signTransaction: t => p.signTransaction(t), signAllTransactions: t => p.signAllTransactions(t) }, so!, programKp!, log, resume,
      pk => { ($("#buf") as HTMLInputElement).value = pk.toBase58(); store.set("oracleless.buffer." + net(), pk.toBase58()); },
      {
        // Kept in this browser only so an interrupted upload can resume; it only ever holds a few thousandths of a SOL.
        load: () => { const v = store.get("oracleless.temp." + net()); try { return v ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(v))) : null; } catch { return null; } },
        save: k => store.set("oracleless.temp." + net(), k ? JSON.stringify(Array.from(k.secretKey)) : ""),
      });
    store.set("oracleless.buffer." + net(), "");
    $("#done").hidden = false;
  } catch (e: any) { log("Stopped: " + (e?.message ?? e)); }
  finally { refresh(); }
}

document.querySelector("#app")!.innerHTML = `<div class="wrap" style="max-width:860px;padding-top:48px;padding-bottom:80px">
  <h1 style="font-weight:600;font-size:clamp(34px,4.6vw,56px);letter-spacing:-.05em;line-height:1">Deploy the program from your wallet.</h1>
  <p class="dim" style="margin-top:16px;max-width:62ch">Your wallet pays and becomes the upgrade authority. Nothing here asks for a private key. The program-address file only signs the creation of the program's own address, exactly as the Solana CLI does.</p>
  <div class="card" style="display:grid;gap:18px;margin-top:28px">
    <label class="f" id="net">Network<select><option value="devnet">Devnet</option><option value="mainnet-beta">Mainnet (real SOL)</option></select></label>
    <label class="f">RPC URL <span class="h">Optional. Public RPCs rate-limit large uploads; paste your own (for example a free Helius devnet URL) if you see "Too many requests".</span><input id="rpc" placeholder="https://api.devnet.solana.com" spellcheck="false" autocomplete="off"></label>
    <label class="f">Program file <span class="h">oracleless/target/deploy/oracleless.so</span><input type="file" id="so" accept=".so"></label>
    <label class="f">Program address file <span class="h">oracleless/target/deploy/oracleless-keypair.json. Must match ${ORACLELESS_ID.toBase58()}.</span><input type="file" id="kp" accept=".json"></label>
    <label class="f">Resume upload buffer <span class="h">Filled in automatically if an earlier upload stopped part way. Leave empty to start fresh.</span><input id="buf" spellcheck="false" autocomplete="off"></label>
    <div style="display:flex;gap:12px;flex-wrap:wrap"><button class="btn" id="wc">Connect wallet</button><button class="btn yel" id="go" disabled>Deploy</button></div>
    <div class="check" id="cost" style="display:block"><p>Choose the program file to see the exact cost.</p></div>
    <pre id="log" class="log"></pre>
    <div class="check" id="done" hidden>Done. The app now talks to the deployed program.</div>
  </div></div>`;
($("#rpc") as HTMLInputElement).value = store.get("oracleless.rpc");
($("#buf") as HTMLInputElement).value = store.get("oracleless.buffer.devnet");
conn = makeConn();
$("#rpc").addEventListener("change", () => { store.set("oracleless.rpc", ($("#rpc") as HTMLInputElement).value.trim()); conn = makeConn(); refresh(); });
$("#buf").addEventListener("change", refresh);
$("#net").querySelector("select")!.addEventListener("change", () => { ($("#buf") as HTMLInputElement).value = store.get("oracleless.buffer." + net()); conn = makeConn(); refresh(); });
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
