// Upgradeable-loader deploy driven by any wallet that can sign transactions.
import { Buffer } from "buffer";
import { Connection, Keypair, PublicKey, SystemProgram, TransactionInstruction, Transaction, SYSVAR_RENT_PUBKEY, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";

export interface SignerWallet {
  publicKey: PublicKey;
  signTransaction(t: Transaction): Promise<Transaction>;
  signAllTransactions(t: Transaction[]): Promise<Transaction[]>;
}
export const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
export const CHUNK = 950;
export const BATCH = 60;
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

export async function costs(conn: Connection, soLen: number) {
  const maxLen = Math.ceil(soLen * 1.1);
  const buffer = await conn.getMinimumBalanceForRentExemption(37 + soLen);
  const programData = await conn.getMinimumBalanceForRentExemption(45 + maxLen);
  const program = await conn.getMinimumBalanceForRentExemption(36);
  const txs = 2 + Math.ceil(soLen / CHUNK);
  const fees = txs * 5000 + 2 * 5000; // two txs carry a second signature
  return { maxLen, buffer, programData, program, txs, fees, net: programData + program + fees, peak: buffer + programData + program + fees };
}

async function sendBatch(conn: Connection, w: SignerWallet, txs: Transaction[], bh: { blockhash: string; lastValidBlockHeight: number }, log: (m: string) => void) {
  const signed = await w.signAllTransactions(txs);
  let done = 0;
  await Promise.all(signed.map(async t => {
    try {
      const sig = await conn.sendRawTransaction(t.serialize(), { skipPreflight: true, maxRetries: 10 });
      await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
    } catch { /* verified below */ }
    done++; if (done % 20 === 0 || done === signed.length) log(`  written ${done}/${signed.length}`);
  }));
}

export async function deployProgram(conn: Connection, w: SignerWallet, so: Uint8Array, programKp: Keypair, log: (m: string) => void) {
  const me = w.publicKey; const c = await costs(conn, so.length);
  if (await conn.getAccountInfo(programKp.publicKey)) throw new Error("The program account already exists on this network. Nothing to do.");
  const buffer = Keypair.generate();
  log(`Creating upload buffer ${buffer.publicKey.toBase58()}`);
  let bh = await conn.getLatestBlockhash("confirmed");
  const t0 = new Transaction({ feePayer: me, ...bh }).add(
    SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: buffer.publicKey, lamports: c.buffer, space: 37 + so.length, programId: LOADER }),
    initBufferIx(buffer.publicKey, me));
  t0.partialSign(buffer);
  const s0 = await conn.sendRawTransaction((await w.signTransaction(t0)).serialize());
  await conn.confirmTransaction({ signature: s0, ...bh }, "confirmed");

  let chunks: { off: number; bytes: Uint8Array }[] = [];
  for (let off = 0; off < so.length; off += CHUNK) chunks.push({ off, bytes: so.subarray(off, off + CHUNK) });
  for (let pass = 0; pass < 3 && chunks.length; pass++) {
    const batches = Math.ceil(chunks.length / BATCH);
    for (let i = 0; i < chunks.length; i += BATCH) {
      bh = await conn.getLatestBlockhash("confirmed");
      const txs = chunks.slice(i, i + BATCH).map(ch => new Transaction({ feePayer: me, ...bh }).add(writeIx(buffer.publicKey, me, ch.off, ch.bytes)));
      log(`Approve upload batch ${i / BATCH + 1} of ${batches} in your wallet`);
      await sendBatch(conn, w, txs, bh, log);
    }
    const acc = await conn.getAccountInfo(buffer.publicKey, "confirmed");
    const data = acc!.data.subarray(37);
    chunks = chunks.filter(ch => !Buffer.from(data.subarray(ch.off, ch.off + ch.bytes.length)).equals(Buffer.from(ch.bytes)));
    log(chunks.length ? `${chunks.length} chunks missing, retrying` : "Buffer verified byte for byte");
  }
  if (chunks.length) throw new Error(`Some chunks never landed. Buffer ${buffer.publicKey.toBase58()} still holds its rent.`);

  log("Approve the final deploy in your wallet");
  const programData = PublicKey.findProgramAddressSync([programKp.publicKey.toBuffer()], LOADER)[0];
  bh = await conn.getLatestBlockhash("confirmed");
  const tf = new Transaction({ feePayer: me, ...bh }).add(
    SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: programKp.publicKey, lamports: c.program, space: 36, programId: LOADER }),
    deployIx(me, programData, programKp.publicKey, buffer.publicKey, me, c.maxLen));
  tf.partialSign(programKp);
  const sf = await conn.sendRawTransaction((await w.signTransaction(tf)).serialize());
  const r = await conn.confirmTransaction({ signature: sf, ...bh }, "confirmed");
  if (r.value.err) throw new Error(JSON.stringify(r.value.err));
  log(`Deployed ${programKp.publicKey.toBase58()}\nUpgrade authority: ${me.toBase58()}\nTransaction: ${sf}`);
  return sf;
}
