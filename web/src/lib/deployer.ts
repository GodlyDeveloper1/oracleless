// Upgradeable-loader deploy from a browser wallet, the way the Solana CLI does it:
// the 250-odd buffer writes are signed by a temporary in-memory key (so the wallet
// isn't asked to approve them and nothing expires while it simulates), and the wallet
// only approves funding the buffer and the final deploy. The temporary key never
// holds more than a few thousandths of a SOL and its remainder goes back to the wallet.
import { Buffer } from "buffer";
import bs58 from "bs58";
const bs58encode = (b: Uint8Array) => bs58.encode(b);
import { Connection, Keypair, PublicKey, SystemProgram, TransactionInstruction, Transaction, SYSVAR_RENT_PUBKEY, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";

export interface SignerWallet {
  publicKey: PublicKey;
  signTransaction(t: Transaction): Promise<Transaction>;
  signAllTransactions(t: Transaction[]): Promise<Transaction[]>;
}
export const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
export const CHUNK = 950;
export const BATCH = 25; // kept for the cost display
const u32 = (v: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
const u64 = (v: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };

const initBufferIx = (buffer: PublicKey, authority: PublicKey) => new TransactionInstruction({
  programId: LOADER, keys: [{ pubkey: buffer, isSigner: false, isWritable: true }, { pubkey: authority, isSigner: false, isWritable: false }], data: u32(0),
});
const writeIx = (buffer: PublicKey, authority: PublicKey, offset: number, bytes: Uint8Array) => new TransactionInstruction({
  programId: LOADER, keys: [{ pubkey: buffer, isSigner: false, isWritable: true }, { pubkey: authority, isSigner: true, isWritable: false }],
  data: Buffer.concat([u32(1), u32(offset), u64(bytes.length), Buffer.from(bytes)]),
});
const deployIx = (payer: PublicKey, programData: PublicKey, program: PublicKey, buffer: PublicKey, authority: PublicKey, maxLen: number) => new TransactionInstruction({
  programId: LOADER,
  keys: [
    { pubkey: payer, isSigner: true, isWritable: true },
    { pubkey: programData, isSigner: false, isWritable: true },
    { pubkey: program, isSigner: false, isWritable: true },
    { pubkey: buffer, isSigner: false, isWritable: true },
    { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: authority, isSigner: true, isWritable: false },
  ],
  data: Buffer.concat([u32(2), u64(maxLen)]),
});

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/** Retry an RPC call when the node says "slow down" (429) or the network blips. */
export async function withRetry<T>(fn: () => Promise<T>, log?: (m: string) => void, tries = 8): Promise<T> {
  let wait = 1500;
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e: any) {
      const msg = String(e?.message ?? e);
      if (i >= tries || !/429|Too many|fetch|timed out|503|502|ECONN/i.test(msg)) throw e;
      log?.(`  RPC busy, waiting ${Math.round(wait / 1000)}s and retrying`);
      await sleep(wait); wait = Math.min(wait * 2, 20000);
    }
  }
}

export async function costs(conn: Connection, soLen: number) {
  const maxLen = Math.ceil(soLen * 1.1);
  const buffer = await withRetry(() => conn.getMinimumBalanceForRentExemption(37 + soLen));
  const programData = await withRetry(() => conn.getMinimumBalanceForRentExemption(45 + maxLen));
  const program = await withRetry(() => conn.getMinimumBalanceForRentExemption(36));
  const txs = 2 + Math.ceil(soLen / CHUNK);
  const fees = txs * 5000 + 2 * 5000; // two txs carry a second signature
  return { maxLen, buffer, programData, program, txs, fees, net: programData + program + fees, peak: buffer + programData + program + fees };
}

/**
 * Send one signed batch: one transaction at a time, paced for free-tier RPCs,
 * re-sending anything unconfirmed while the blockhash is still valid, and
 * reporting the first real error instead of hiding it.
 */
const setAuthorityIx = (account: PublicKey, current: PublicKey, next: PublicKey) => new TransactionInstruction({
  programId: LOADER,
  keys: [{ pubkey: account, isSigner: false, isWritable: true }, { pubkey: current, isSigner: true, isWritable: false }, { pubkey: next, isSigner: false, isWritable: false }],
  data: u32(4),
});
const closeBufferIx = (buffer: PublicKey, recipient: PublicKey, authority: PublicKey) => new TransactionInstruction({
  programId: LOADER,
  keys: [{ pubkey: buffer, isSigner: false, isWritable: true }, { pubkey: recipient, isSigner: false, isWritable: true }, { pubkey: authority, isSigner: true, isWritable: false }],
  data: u32(5),
});
const FEE_FUND = 15_000_000; // 0.015 SOL for ~260 write fees (0.0013) with plenty of headroom

/** Who controls an upgradeable-loader buffer (null if none / not a buffer). */
function bufferAuthority(data: Buffer): PublicKey | null {
  if (data.length < 37 || data.readUInt32LE(0) !== 1 || data[4] !== 1) return null;
  return new PublicKey(data.subarray(5, 37));
}

export interface TempKeyStore { load(): Keypair | null; save(k: Keypair | null): void }

export async function deployProgram(
  conn: Connection, w: SignerWallet, so: Uint8Array, programKp: Keypair, log: (m: string) => void,
  resumeBuffer?: PublicKey, onBuffer?: (b: PublicKey) => void, tempStore?: TempKeyStore,
) {
  const me = w.publicKey; const c = await costs(conn, so.length);
  if (await withRetry(() => conn.getAccountInfo(programKp.publicKey), log)) throw new Error("The program account already exists on this network. Nothing to do.");

  // 1. Pick up an earlier buffer if we can still write to it, else start a new one.
  let temp = tempStore?.load() ?? null;
  let bufferPk: PublicKey | null = null;
  const setupIxs: TransactionInstruction[] = [];
  const setupSigners: Keypair[] = [];
  if (resumeBuffer) {
    const acc = await withRetry(() => conn.getAccountInfo(resumeBuffer, "confirmed"), log);
    const auth = acc && acc.owner.equals(LOADER) ? bufferAuthority(acc.data) : null;
    if (acc && auth && temp && auth.equals(temp.publicKey) && acc.data.length === 37 + so.length) {
      bufferPk = resumeBuffer; log(`Resuming upload buffer ${bufferPk.toBase58()}`);
    } else if (acc && auth && auth.equals(me)) {
      log(`Closing old buffer ${resumeBuffer.toBase58()} so its ${(acc.lamports / 1e9).toFixed(4)} SOL comes back to you`);
      setupIxs.push(closeBufferIx(resumeBuffer, me, me));
    } else if (acc) log("That buffer can't be resumed from here; starting a fresh one.");
  }
  if (!bufferPk) {
    temp = Keypair.generate(); tempStore?.save(temp);
    const buffer = Keypair.generate();
    bufferPk = buffer.publicKey;
    setupIxs.push(
      SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: bufferPk, lamports: c.buffer, space: 37 + so.length, programId: LOADER }),
      initBufferIx(bufferPk, temp.publicKey),
    );
    setupSigners.push(buffer);
    log(`New upload buffer ${bufferPk.toBase58()}, written by a temporary key`);
  }
  const tempBal = await withRetry(() => conn.getBalance(temp!.publicKey), log);
  if (tempBal < FEE_FUND / 2) setupIxs.push(SystemProgram.transfer({ fromPubkey: me, toPubkey: temp!.publicKey, lamports: FEE_FUND - tempBal }));
  if (setupIxs.length) {
    log("Approve 1 of 2 in your wallet: fund the upload");
    const bh0 = await withRetry(() => conn.getLatestBlockhash("confirmed"), log);
    const t0 = new Transaction({ feePayer: me, ...bh0 }).add(...setupIxs);
    if (setupSigners.length) t0.partialSign(...setupSigners);
    const signed0 = await w.signTransaction(t0);
    const fresh = await withRetry(() => conn.getBlockHeight("confirmed"), log);
    if (fresh > bh0.lastValidBlockHeight) throw new Error("That approval took too long and expired. Press Deploy again.");
    const s0 = await withRetry(() => conn.sendRawTransaction(signed0.serialize()), log);
    const r0 = await withRetry(() => conn.confirmTransaction({ signature: s0, ...bh0 }, "confirmed"), log);
    if (r0.value.err) throw new Error(`Funding failed: ${JSON.stringify(r0.value.err)}`);
  }
  onBuffer?.(bufferPk);

  // 2. Write every missing chunk, signed by the temporary key. No wallet prompts.
  const all: { off: number; bytes: Uint8Array }[] = [];
  for (let off = 0; off < so.length; off += CHUNK) all.push({ off, bytes: so.subarray(off, off + CHUNK) });
  const missingNow = async () => {
    const acc = await withRetry(() => conn.getAccountInfo(bufferPk!, "confirmed"), log);
    const data = acc!.data.subarray(37);
    return all.filter(ch => !Buffer.from(data.subarray(ch.off, ch.off + ch.bytes.length)).equals(Buffer.from(ch.bytes)));
  };
  let chunks = await missingNow();
  log(`${all.length - chunks.length} of ${all.length} chunks already in the buffer. Uploading the rest (no approvals needed)…`);
  let firstErr = "";
  for (let pass = 0; pass < 6 && chunks.length; pass++) {
    let bh = await withRetry(() => conn.getLatestBlockhash("confirmed"), log);
    let sentSince = 0;
    const sigs: string[] = [];
    for (let i = 0; i < chunks.length; i++) {
      if (sentSince >= 40) { bh = await withRetry(() => conn.getLatestBlockhash("confirmed"), log); sentSince = 0; }
      const t = new Transaction({ feePayer: temp!.publicKey, ...bh }).add(writeIx(bufferPk!, temp!.publicKey, chunks[i].off, chunks[i].bytes));
      t.sign(temp!);
      try {
        sigs.push(await withRetry(() => conn.sendRawTransaction(t.serialize(), { skipPreflight: !(pass === 0 && i === 0), maxRetries: 3 }), log, 6));
      } catch (e: any) {
        const msg = String(e?.message ?? e).slice(0, 220);
        if (!firstErr) { firstErr = msg; log(`  send error: ${msg}`); }
      }
      sentSince++;
      if ((i + 1) % 25 === 0 || i === chunks.length - 1) log(`  sent ${i + 1}/${chunks.length}`);
      await sleep(300);
    }
    await sleep(3000);
    chunks = await missingNow();
    log(chunks.length ? `${chunks.length} chunks still missing, sending them again` : "Buffer verified byte for byte");
  }
  if (chunks.length) throw new Error(`Some chunks never landed${firstErr ? ` (${firstErr})` : ""}. Press Deploy again to resume buffer ${bufferPk.toBase58()}.`);

  // 3. Hand the buffer to the wallet, then the wallet deploys and becomes upgrade authority.
  log("Handing the buffer to your wallet");
  {
    const bh = await withRetry(() => conn.getLatestBlockhash("confirmed"), log);
    const t = new Transaction({ feePayer: temp!.publicKey, ...bh }).add(setAuthorityIx(bufferPk, temp!.publicKey, me));
    t.sign(temp!);
    const sig = await withRetry(() => conn.sendRawTransaction(t.serialize()), log);
    const r = await withRetry(() => conn.confirmTransaction({ signature: sig, ...bh }, "confirmed"), log);
    if (r.value.err) throw new Error(`Couldn't hand over the buffer: ${JSON.stringify(r.value.err)}`);
  }
  log("Approve 2 of 2 in your wallet: deploy");
  const programData = PublicKey.findProgramAddressSync([programKp.publicKey.toBuffer()], LOADER)[0];
  const bhf = await withRetry(() => conn.getLatestBlockhash("confirmed"), log);
  const tf = new Transaction({ feePayer: me, ...bhf }).add(
    SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: programKp.publicKey, lamports: c.program, space: 36, programId: LOADER }),
    deployIx(me, programData, programKp.publicKey, bufferPk, me, c.maxLen));
  tf.partialSign(programKp);
  const signedF = await w.signTransaction(tf);
  const sf = await withRetry(() => conn.sendRawTransaction(signedF.serialize()), log);
  const rf = await withRetry(() => conn.confirmTransaction({ signature: sf, ...bhf }, "confirmed"), log);
  if (rf.value.err) throw new Error(`Deploy failed: ${JSON.stringify(rf.value.err)}`);
  log(`Deployed ${programKp.publicKey.toBase58()}\nUpgrade authority: ${me.toBase58()}\nTransaction: ${sf}`);

  // 4. Return the temporary key's leftover fee money.
  try {
    const left = await withRetry(() => conn.getBalance(temp!.publicKey), log);
    if (left > 5000) {
      const bh = await withRetry(() => conn.getLatestBlockhash("confirmed"), log);
      const t = new Transaction({ feePayer: temp!.publicKey, ...bh }).add(SystemProgram.transfer({ fromPubkey: temp!.publicKey, toPubkey: me, lamports: left - 5000 }));
      t.sign(temp!);
      await withRetry(() => conn.sendRawTransaction(t.serialize()), log);
      log(`Returned ${((left - 5000) / 1e9).toFixed(6)} SOL of unused fee money to your wallet`);
    }
    tempStore?.save(null);
  } catch { /* harmless: a few thousandths of devnet SOL */ }
  return sf;
}
