// Upgradeable-loader deploy driven by any wallet that can sign transactions.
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
export const BATCH = 25;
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
async function sendBatch(conn: Connection, w: SignerWallet, txs: Transaction[], bh: { blockhash: string; lastValidBlockHeight: number }, log: (m: string) => void) {
  const nIx = txs[0].instructions.length;
  const signed = await w.signAllTransactions(txs);
  const changed = signed.find(t => t.instructions.length !== nIx);
  if (changed) log(`  note: the wallet added ${changed.instructions.length - nIx} instruction(s) to each transaction`);
  const raw = signed.map(t => { try { return t.serialize(); } catch (e: any) { log(`  couldn't serialize a transaction: ${e.message}`); return null; } });
  const sigs = signed.map(t => t.signature ? bs58encode(t.signature) : "");
  let firstErr = "";
  const pending = new Set(raw.map((_, i) => i).filter(i => raw[i]));
  for (let round = 0; round < 4 && pending.size; round++) {
    const height = await withRetry(() => conn.getBlockHeight("confirmed"), log);
    if (height > bh.lastValidBlockHeight) { log("  signatures expired before they landed; re-signing the rest"); break; }
    let n = 0;
    for (const i of pending) {
      try {
        // Simulate the very first one so a real program error is shown.
        await withRetry(() => conn.sendRawTransaction(raw[i]!, { skipPreflight: !(round === 0 && n === 0), maxRetries: 3 }), log, 5);
      } catch (e: any) {
        const msg = String(e?.message ?? e).slice(0, 220);
        if (!firstErr) { firstErr = msg; log(`  send error: ${msg}`); }
      }
      n++; if (n % 10 === 0) log(`  sent ${n}/${pending.size}`);
      await sleep(350);
    }
    await sleep(2500);
    // Check what landed.
    const ids = [...pending];
    for (let k = 0; k < ids.length; k += 200) {
      const st = await withRetry(() => conn.getSignatureStatuses(ids.slice(k, k + 200).map(i => sigs[i])), log);
      st.value.forEach((v, j) => {
        const i = ids[k + j];
        if (v?.err) { if (!firstErr) { firstErr = JSON.stringify(v.err); log(`  on-chain error: ${firstErr}`); } pending.delete(i); }
        else if (v && (v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized")) pending.delete(i);
      });
    }
    log(`  ${raw.length - pending.size}/${raw.length} landed`);
  }
}

export async function deployProgram(conn: Connection, w: SignerWallet, so: Uint8Array, programKp: Keypair, log: (m: string) => void, resumeBuffer?: PublicKey, onBuffer?: (b: PublicKey) => void) {
  const me = w.publicKey; const c = await costs(conn, so.length);
  if (await withRetry(() => conn.getAccountInfo(programKp.publicKey), log)) throw new Error("The program account already exists on this network. Nothing to do.");
  let bufferPk: PublicKey;
  let bh = await withRetry(() => conn.getLatestBlockhash("confirmed"), log);
  if (resumeBuffer) {
    const acc = await withRetry(() => conn.getAccountInfo(resumeBuffer, "confirmed"), log);
    if (!acc || !acc.owner.equals(LOADER)) throw new Error("That upload buffer doesn't exist on this network.");
    if (acc.data.length !== 37 + so.length) throw new Error("That buffer was made for a different program file.");
    bufferPk = resumeBuffer;
    log(`Resuming upload buffer ${bufferPk.toBase58()}`);
  } else {
    const buffer = Keypair.generate();
    bufferPk = buffer.publicKey;
    log(`Creating upload buffer ${bufferPk.toBase58()}`);
    const t0 = new Transaction({ feePayer: me, ...bh }).add(
      SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: bufferPk, lamports: c.buffer, space: 37 + so.length, programId: LOADER }),
      initBufferIx(bufferPk, me));
    t0.partialSign(buffer);
    const signed0 = await w.signTransaction(t0);
    const s0 = await withRetry(() => conn.sendRawTransaction(signed0.serialize()), log);
    await withRetry(() => conn.confirmTransaction({ signature: s0, ...bh }, "confirmed"), log);
  }
  onBuffer?.(bufferPk);

  const all: { off: number; bytes: Uint8Array }[] = [];
  for (let off = 0; off < so.length; off += CHUNK) all.push({ off, bytes: so.subarray(off, off + CHUNK) });
  const missingNow = async () => {
    const acc = await withRetry(() => conn.getAccountInfo(bufferPk, "confirmed"), log);
    const data = acc!.data.subarray(37);
    return all.filter(ch => !Buffer.from(data.subarray(ch.off, ch.off + ch.bytes.length)).equals(Buffer.from(ch.bytes)));
  };
  let chunks = await missingNow();
  log(`${all.length - chunks.length} of ${all.length} chunks already in the buffer`);
  for (let pass = 0; pass < 6 && chunks.length; pass++) {
    const batches = Math.ceil(chunks.length / BATCH);
    for (let i = 0; i < chunks.length; i += BATCH) {
      bh = await withRetry(() => conn.getLatestBlockhash("confirmed"), log);
      const txs = chunks.slice(i, i + BATCH).map(ch => new Transaction({ feePayer: me, ...bh }).add(writeIx(bufferPk, me, ch.off, ch.bytes)));
      log(`Approve upload batch ${i / BATCH + 1} of ${batches} in your wallet`);
      await sendBatch(conn, w, txs, bh, log);
    }
    chunks = await missingNow();
    log(chunks.length ? `${chunks.length} chunks still missing, sending them again` : "Buffer verified byte for byte");
  }
  if (chunks.length) throw new Error(`Some chunks never landed. Press Deploy again to resume buffer ${bufferPk.toBase58()}.`);

  log("Approve the final deploy in your wallet");
  const programData = PublicKey.findProgramAddressSync([programKp.publicKey.toBuffer()], LOADER)[0];
  bh = await withRetry(() => conn.getLatestBlockhash("confirmed"), log);
  const tf = new Transaction({ feePayer: me, ...bh }).add(
    SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: programKp.publicKey, lamports: c.program, space: 36, programId: LOADER }),
    deployIx(me, programData, programKp.publicKey, bufferPk, me, c.maxLen));
  tf.partialSign(programKp);
  const signedF = await w.signTransaction(tf);
  const sf = await withRetry(() => conn.sendRawTransaction(signedF.serialize()), log);
  const r = await withRetry(() => conn.confirmTransaction({ signature: sf, ...bh }, "confirmed"), log);
  if (r.value.err) throw new Error(JSON.stringify(r.value.err));
  log(`Deployed ${programKp.publicKey.toBase58()}\nUpgrade authority: ${me.toBase58()}\nTransaction: ${sf}`);
  return sf;
}
