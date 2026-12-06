// Injected-wallet bridge with a picker: Phantom, Solflare, Backpack (no keys ever leave the wallet).
import { Connection, PublicKey, Transaction, TransactionInstruction, Keypair } from "@solana/web3.js";

type Provider = {
  publicKey?: PublicKey | null;
  isConnected?: boolean;
  connect: (o?: any) => Promise<any>;
  disconnect?: () => Promise<void>;
  signTransaction: (t: Transaction) => Promise<Transaction>;
  signAllTransactions: (t: Transaction[]) => Promise<Transaction[]>;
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

/** Sign one or more transactions in a single wallet prompt and send them in order. */
export async function sendAll(conn: Connection, groups: TransactionInstruction[][], extraSigners: Keypair[][] = []): Promise<string[]> {
  if (!provider) throw new Error("Connect a wallet first.");
  const payer = pubkey()!;
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const txs = groups.map((ixs, i) => {
    const t = new Transaction({ feePayer: payer, blockhash, lastValidBlockHeight }).add(...ixs);
    if (extraSigners[i]?.length) t.partialSign(...extraSigners[i]);
    return t;
  });
  const signed = txs.length === 1 ? [await provider.signTransaction(txs[0])] : await provider.signAllTransactions(txs);
  const sigs: string[] = [];
  for (const t of signed) {
    const sig = await conn.sendRawTransaction(t.serialize(), { skipPreflight: false, maxRetries: 5 });
    const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
    if (res.value.err) throw new Error(`Transaction failed: ${JSON.stringify(res.value.err)}`);
    sigs.push(sig);
  }
  return sigs;
}

/** Raw access for the deploy page (signAllTransactions in batches). */
export function raw(): Provider {
  if (!provider) throw new Error("Connect a wallet first.");
  return provider;
}
