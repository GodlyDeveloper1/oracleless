// Wallet deploy with a temporary upload key:
//  - closes an old wallet-owned buffer and refunds it
//  - survives an interrupted upload and resumes with the stored temp key
//  - asks the wallet for exactly 2 approvals per run, sets the wallet as upgrade authority
import { Connection, Keypair, LAMPORTS_PER_SOL, Transaction, PublicKey, SystemProgram, TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";
import { readFileSync } from "fs";
import { deployProgram, LOADER } from "../src/lib/deployer";
const conn = new Connection("http://127.0.0.1:8899", "confirmed");
const realSend = conn.sendRawTransaction.bind(conn);
let failWrites = 0, writes = 0;
(conn as any).sendRawTransaction = async (...a: any[]) => {
  if (Math.random() < 0.25) throw new Error("429 Too many requests (simulated)");
  writes++; if (failWrites && writes > failWrites) throw new Error("Network down (simulated)");
  return realSend(...a as [any, any]);
};
const kp = Keypair.generate();
let approvals = 0;
const wallet = {
  publicKey: kp.publicKey,
  async signTransaction(t: Transaction) { approvals++; t.partialSign(kp); return t; },
  async signAllTransactions(ts: Transaction[]) { approvals++; ts.forEach(t => t.partialSign(kp)); return ts; },
};
let saved: string | null = null;
const store = { load: () => saved ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(saved))) : null, save: (k: Keypair | null) => { saved = k ? JSON.stringify(Array.from(k.secretKey)) : null; } };
const so = new Uint8Array(readFileSync("../target/deploy/oracleless.so"));
const ok = (c: boolean, m: string) => { if (!c) { console.error("FAIL:", m); process.exit(1); } console.log("  ✓", m); };
(async () => {
  for (let i = 0; i < 3; i++) await conn.confirmTransaction(await conn.requestAirdrop(kp.publicKey, 2 * LAMPORTS_PER_SOL), "confirmed");
  // An old, wallet-owned, empty buffer like the stuck one on devnet.
  const old = Keypair.generate();
  const rent = await conn.getMinimumBalanceForRentExemption(37 + so.length);
  await sendAndConfirmTransaction(conn, new Transaction().add(
    SystemProgram.createAccount({ fromPubkey: kp.publicKey, newAccountPubkey: old.publicKey, lamports: rent, space: 37 + so.length, programId: LOADER }),
    new TransactionInstruction({ programId: LOADER, keys: [{ pubkey: old.publicKey, isSigner: false, isWritable: true }, { pubkey: kp.publicKey, isSigner: false, isWritable: false }], data: Buffer.from([0, 0, 0, 0]) })),
    [kp, old]);
  const programKp = Keypair.generate(); let buf: PublicKey | undefined;
  // the tab is closed part way through the upload
  try { await deployProgram(conn, wallet, so, programKp, m => { console.log(m); if (m.includes("sent 100/")) throw new Error("tab closed (simulated)"); }, old.publicKey, b => buf = b, store); } catch (e: any) { console.log("stopped:", e.message.slice(0, 90)); }
  ok(approvals === 1, `first run asked the wallet once before stopping (got ${approvals})`);
  ok(!(await conn.getAccountInfo(old.publicKey)), "old wallet-owned buffer closed and refunded");
  failWrites = 0; approvals = 0;
  const before = await conn.getBalance(kp.publicKey);
  await deployProgram(conn, wallet, so, programKp, m => console.log(m), buf, undefined, store);
  ok(approvals === 1, `resumed run needed only the final deploy approval (got ${approvals})`);
  const prog = await conn.getAccountInfo(programKp.publicKey);
  ok(!!prog?.executable, "program is executable");
  const pd = PublicKey.findProgramAddressSync([programKp.publicKey.toBuffer()], LOADER)[0];
  const pdi = (await conn.getAccountInfo(pd))!;
  ok(new PublicKey(pdi.data.subarray(13, 45)).equals(kp.publicKey), "upgrade authority is the wallet");
  ok(saved === null, "temporary key cleared after success");
  console.log(`  wallet spent ${(before - (await conn.getBalance(kp.publicKey))) / 1e9} SOL on the resumed run`);
})().catch(e => { console.error(e); process.exit(1); });
