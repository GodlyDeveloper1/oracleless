// Exercise the browser deploy path against a local validator with a mock wallet.
import { Connection, Keypair, LAMPORTS_PER_SOL, Transaction } from "@solana/web3.js";
import { readFileSync } from "fs";
import { deployProgram, costs } from "../src/lib/deployer";
const conn = new Connection("http://127.0.0.1:8899", "confirmed");
const kp = Keypair.generate();
let prompts = 0;
const wallet = {
  publicKey: kp.publicKey,
  async signTransaction(t: Transaction) { prompts++; t.partialSign(kp); return t; },
  async signAllTransactions(ts: Transaction[]) { prompts++; ts.forEach(t => t.partialSign(kp)); return ts; },
};
const so = new Uint8Array(readFileSync("../target/deploy/oracleless.so"));
(async () => {
  for (let i = 0; i < 3; i++) await conn.confirmTransaction(await conn.requestAirdrop(kp.publicKey, 2 * LAMPORTS_PER_SOL), "confirmed");
  const c = await costs(conn, so.length);
  const before = await conn.getBalance(kp.publicKey);
  const programKp = Keypair.generate();
  await deployProgram(conn, wallet, so, programKp, m => console.log(m));
  const after = await conn.getBalance(kp.publicKey);
  const prog = await conn.getAccountInfo(programKp.publicKey);
  console.log(`executable=${prog?.executable} prompts=${prompts} spent=${(before - after) / 1e9} predicted=${c.net / 1e9} peak=${c.peak / 1e9}`);
  if (!prog?.executable) process.exit(1);
})().catch(e => { console.error(e); process.exit(1); });
