// Minimal injected-wallet bridge for Phantom and Solflare (no keys ever leave the wallet).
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

export function available(): { name: string; get: () => Provider | undefined }[] {
  const w = window as any;
  return [
    { name: "Phantom", get: () => w.phantom?.solana ?? (w.solana?.isPhantom ? w.solana : undefined) },
    { name: "Solflare", get: () => w.solflare },
  ];
}

export const pubkey = (): PublicKey | null => (provider?.publicKey ? new PublicKey(provider.publicKey.toString()) : null);
export const onChange = (f: () => void) => { listeners.push(f); };
const emit = () => listeners.forEach(f => f());

export async function connect(name?: string) {
  const list = available();
  const pick = (name ? list.find(l => l.name === name) : list.find(l => l.get())) ?? list[0];
  const p = pick.get();
  if (!p) throw new Error(`${pick.name} is not installed in this browser. Install Phantom or Solflare, then reload.`);
  await p.connect();
  provider = p;
  p.on?.("accountChanged", () => emit());
  p.on?.("disconnect", () => { provider = null; emit(); });
  emit();
  return pubkey()!;
}

export async function disconnect() { await provider?.disconnect?.(); provider = null; emit(); }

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
