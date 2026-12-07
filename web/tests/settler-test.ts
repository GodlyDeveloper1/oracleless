// Local test for the settler bot: create a market that closes in ~5 minutes,
// run the bot, and check it records three readings and settles with no human input.
// Run with a validator on :8899 that has both programs loaded.
import { Connection, Keypair, LAMPORTS_PER_SOL, Transaction, TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { spawn } from "node:child_process";
import * as O from "../src/lib/oracleless";

const conn = new Connection("http://127.0.0.1:8899", "confirmed");
const send = (p: Keypair, ixs: TransactionInstruction[]) => sendAndConfirmTransaction(conn, new Transaction().add(...ixs), [p], { commitment: "confirmed" });

async function main() {
  const creator = Keypair.generate(), bot = Keypair.generate();
  for (const k of [creator, bot]) await conn.confirmTransaction(await conn.requestAirdrop(k.publicKey, 2 * LAMPORTS_PER_SOL), "confirmed");
  const usdc = await createMint(conn, creator, creator.publicKey, null, 6);
  await getOrCreateAssociatedTokenAccount(conn, creator, usdc, O.PROTOCOL_DAO, true);
  const tgt = await createMint(conn, creator, creator.publicKey, null, 0);
  const ata = await getOrCreateAssociatedTokenAccount(conn, creator, tgt, creator.publicKey);
  await mintTo(conn, creator, tgt, ata.address, creator, 1500n);

  const marketId = O.randomMarketId();
  const endTs = Math.floor(Date.now() / 1000) + 305;
  await send(creator, O.createQuestionIxs({ target: tgt, expectedOwner: TOKEN_PROGRAM_ID, kind: O.Kind.U64, offset: 36, minDataLen: 82,
    comparator: O.Cmp.Gte, threshold: 1000n, creator: creator.publicKey, marketId, endTs, name: "bot test", title: "Will supply be at least 1000?",
    initialPriceBps: 5000, gapSlots: 20, resolverFunding: 60_000_000n, collateralMint: usdc }));
  const qpk = O.questionPda(marketId);
  console.log("market", qpk.toBase58(), "closes", new Date(endTs * 1000).toISOString());

  const child = spawn("npx", ["tsx", "scripts/settler.ts"], { stdio: "inherit",
    env: { ...process.env, SETTLER_KEY: JSON.stringify(Array.from(bot.secretKey)), RPC_URL: "http://127.0.0.1:8899", RUN_SECONDS: "400", POLL_MS: "2000" } });
  const started = Date.now();
  while (Date.now() - started < 420_000) {
    await new Promise(r => setTimeout(r, 5000));
    const q = O.decodeQuestion(qpk, (await conn.getAccountInfo(qpk))!.data as any);
    if (q.settled) {
      const lag = q.obsTs[0] - endTs;
      console.log(`PASS: settled ${q.outcome === 1 ? "YES" : "NO"} at median ${q.finalValue}; first reading ${lag}s after the deadline; readings at slots ${q.obsSlots.join(", ")}`);
      child.kill(); process.exit(q.outcome === 1 && lag < 15 ? 0 : 1);
    }
  }
  console.log("FAIL: not settled in time"); child.kill(); process.exit(1);
}
main().catch(e => { console.error(e); process.exit(1); });
