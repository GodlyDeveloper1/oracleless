// Injected-wallet bridge with a picker: Phantom, Solflare, Backpack (no keys ever leave the wallet).
import { Connection, PublicKey, Transaction, TransactionInstruction, Keypair } from "@solana/web3.js";

type Provider = {
  publicKey?: PublicKey | null;
  isConnected?: boolean;
  connect: (o?: any) => Promise<any>;
  disconnect?: () => Promise<void>;
  signTransaction: (t: Transaction) => Promise<Transaction>;
  signAllTransactions: (t: Transaction[]) => Promise<Transaction[]>;
  signAndSendTransaction?: (t: Transaction, o?: any) => Promise<{ signature: string } | string>;
  on?: (e: string, f: (...a: any[]) => void) => void;
};

let provider: Provider | null = null;
let listeners: Array<() => void> = [];

export interface WalletInfo { name: string; url: string; color: string; get: () => Provider | undefined }
export function available(): WalletInfo[] {
  const w = window as any;
  return [
    { name: "Phantom", url: "https://phantom.com/download", color: "#2f5bff", get: () => w.phantom?.solana ?? (w.solana?.isPhantom ? w.solana : undefined) },
    { name: "Solflare", url: "https://solflare.com/download", color: "#ffd400", get: () => (w.solflare?.isSolflare || w.solflare ? w.solflare : undefined) },
    { name: "Backpack", url: "https://backpack.app/download", color: "#ff2e2e", get: () => w.backpack?.solana ?? w.backpack },
  ];
}

/** Show the wallet picker; resolves with the chosen wallet's name. */
export function pickWallet(): Promise<string> {
  return new Promise((resolve, reject) => {
    document.querySelector(".wpick")?.remove();
    const list = available();
    const el = document.createElement("div");
    el.className = "wpick";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-modal", "true");
    el.setAttribute("aria-label", "Connect a wallet");
    el.innerHTML = `<div class="wpick-box">
      <div class="wpick-head"><b>Connect a wallet</b><button class="wpick-x" aria-label="Close">×</button></div>
      <p class="wpick-sub">Oracleless runs on Solana devnet. Switch your wallet to devnet before you sign.</p>
      <div class="wpick-list">${list.map((w, i) => {
        const ok = !!w.get();
        return ok
          ? `<button class="wpick-item" data-i="${i}"><i style="background:${w.color}"></i><span>${w.name}</span><em>Detected</em></button>`
          : `<a class="wpick-item off" href="${w.url}" target="_blank" rel="noopener"><i style="background:${w.color}"></i><span>${w.name}</span><em>Install</em></a>`;
      }).join("")}</div>
    </div>`;
    const close = (err?: Error) => { el.classList.remove("on"); setTimeout(() => el.remove(), 200); document.removeEventListener("keydown", onKey); if (err) reject(err); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(new Error("You closed the wallet picker.")); };
    el.addEventListener("click", e => { if (e.target === el) close(new Error("You closed the wallet picker.")); });
    el.querySelector(".wpick-x")!.addEventListener("click", () => close(new Error("You closed the wallet picker.")));
    el.querySelectorAll<HTMLButtonElement>("button.wpick-item").forEach(b => b.addEventListener("click", () => { close(); resolve(list[Number(b.dataset.i)].name); }));
    document.addEventListener("keydown", onKey);
    document.body.appendChild(el);
    requestAnimationFrame(() => { el.classList.add("on"); (el.querySelector("button.wpick-item") as HTMLElement | null ?? el.querySelector(".wpick-x") as HTMLElement).focus(); });
  });
}

export const pubkey = (): PublicKey | null => (provider?.publicKey ? new PublicKey(provider.publicKey.toString()) : null);
export const onChange = (f: () => void) => { listeners.push(f); };
const emit = () => listeners.forEach(f => f());

export async function connect(name?: string) {
  const chosen = name ?? await pickWallet();
  const pick = available().find(l => l.name === chosen)!;
  const p = pick.get();
  if (!p) throw new Error(`${pick.name} isn't installed in this browser. Install it, then reload the page.`);
  await p.connect();
  try { localStorage.setItem("oracleless.wallet", pick.name); } catch {}
  provider = p;
  p.on?.("accountChanged", () => emit());
  p.on?.("disconnect", () => { provider = null; emit(); });
  emit();
  return pubkey()!;
}

export async function disconnect() { await provider?.disconnect?.(); provider = null; try { localStorage.removeItem("oracleless.wallet"); } catch {} emit(); }

/** Reconnect silently to the wallet used last time, if it already trusts this site. */
export async function restore() {
  let name: string | null = null;
  try { name = localStorage.getItem("oracleless.wallet"); } catch {}
  const p = name ? available().find(l => l.name === name)?.get() : undefined;
  if (!p) return;
  try { await p.connect({ onlyIfTrusted: true }); provider = p; emit(); } catch {}
}

/**
 * Send transactions in order. Wallets that support it (Phantom, Solflare, Backpack)
 * sign and send through their own connection; we then watch for confirmation on ours.
 * Each group is built with a fresh blockhash right before its prompt.
 */
export async function sendAll(conn: Connection, groups: TransactionInstruction[][], extraSigners: Keypair[][] = []): Promise<string[]> {
  if (!provider) throw new Error("Connect a wallet first.");
  const payer = pubkey()!;
  const sigs: string[] = [];
  for (let i = 0; i < groups.length; i++) {
    // Finalized: every node and every wallet simulator already knows it.
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("finalized");
    const t = new Transaction({ feePayer: payer, blockhash, lastValidBlockHeight }).add(...groups[i]);
    if (extraSigners[i]?.length) t.partialSign(...extraSigners[i]);
    let sig: string;
    if (provider.signAndSendTransaction) {
      const r = await provider.signAndSendTransaction(t, { skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 5 });
      sig = typeof r === "string" ? r : r.signature;
      await waitFor(conn, sig, null);
    } else {
      const signed = await provider.signTransaction(t);
      sig = await sendAndConfirm(conn, signed);
    }
    // A later step may be simulated against finalized state; let this one finalize first.
    if (i < groups.length - 1) await waitFor(conn, sig, null, "finalized");
    sigs.push(sig);
  }
  return sigs;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * Send a signed transaction and wait until it lands. A wallet may swap in a newer
 * blockhash from its own node, which our RPC can briefly not know yet ("Blockhash
 * not found"), so we resend the same signed bytes for a few seconds instead of failing.
 */
async function sendAndConfirm(conn: Connection, t: Transaction): Promise<string> {
  const raw = t.serialize();
  let sig = "";
  for (let i = 0; ; i++) {
    try { sig = await conn.sendRawTransaction(raw, { skipPreflight: false, preflightCommitment: "processed", maxRetries: 5 }); break; }
    catch (e: any) {
      const msg = String(e?.message ?? e);
      if (/Blockhash not found|block height exceeded|429|Too many/i.test(msg) && i < 6) { await sleep(1500); continue; }
      if (/Blockhash not found/i.test(msg)) { sig = await conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 5 }); break; }
      throw e;
    }
  }
  await waitFor(conn, sig, raw);
  return sig;
}

/** Poll by signature until confirmed; resend raw bytes now and then if we have them. */
async function waitFor(conn: Connection, sig: string, raw: Buffer | Uint8Array | null, level: "confirmed" | "finalized" = "confirmed") {
  const start = Date.now();
  let lastResend = start;
  while (Date.now() - start < 60_000) {
    let st: any = null;
    try { st = (await conn.getSignatureStatuses([sig], { searchTransactionHistory: false })).value[0]; } catch { /* RPC hiccup */ }
    if (st?.err) throw new Error(`Transaction failed: ${JSON.stringify(st.err)}`);
    if (st && (st.confirmationStatus === "finalized" || (level === "confirmed" && st.confirmationStatus === "confirmed"))) return;
    if (raw && Date.now() - lastResend > 6000) { lastResend = Date.now(); try { await conn.sendRawTransaction(raw, { skipPreflight: true }); } catch { /* landed or expired */ } }
    await sleep(1500);
  }
  throw new Error("Devnet never saw this transaction. Make sure your wallet is on Solana Devnet (Phantom: Settings → Developer settings → Testnet mode → Solana Devnet), then try again.");
}

/** Raw access for the deploy page (signAllTransactions in batches). */
export function raw(): Provider {
  if (!provider) throw new Error("Connect a wallet first.");
  return provider;
}
