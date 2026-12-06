// Interrupt a wallet deploy after the first upload batch, then resume it from the buffer.
import { Connection, Keypair, LAMPORTS_PER_SOL, Transaction, PublicKey } from "@solana/web3.js";
import { readFileSync } from "fs";
import { deployProgram } from "../src/lib/deployer";
const conn = new Connection("http://127.0.0.1:8899", "confirmed");
// Behave like a busy public RPC: reject 30% of sends with 429.
const realSend = conn.sendRawTransaction.bind(conn);
(conn as any).sendRawTransaction = async (...a: any[]) => { if (Math.random() < 0.3) throw new Error("429 Too many requests (simulated)"); return realSend(...a as [any, any]); };
const kp = Keypair.generate();
let batches = 0, failAfter = 1;
const wallet = {
  publicKey: kp.publicKey,
  async signTransaction(t: Transaction) { t.partialSign(kp); return t; },
  async signAllTransactions(ts: Transaction[]) { if (++batches > failAfter) throw new Error("429 Too many requests (simulated)"); ts.forEach(t => t.partialSign(kp)); return ts; },
};
const so = new Uint8Array(readFileSync("../target/deploy/oracleless.so"));
(async () => {
  for (let i = 0; i < 3; i++) await conn.confirmTransaction(await conn.requestAirdrop(kp.publicKey, 2 * LAMPORTS_PER_SOL), "confirmed");
  const programKp = Keypair.generate(); let buf: PublicKey | undefined;
  try { await deployProgram(conn, wallet, so, programKp, m => console.log(m), undefined, b => buf = b); } catch (e: any) { console.log("stopped:", e.message); }
  failAfter = 1e9;
  await deployProgram(conn, wallet, so, programKp, m => console.log(m), buf);
  const prog = await conn.getAccountInfo(programKp.publicKey);
  console.log("executable after resume:", prog?.executable);
  if (!prog?.executable) process.exit(1);
})().catch(e => { console.error(e); process.exit(1); });
