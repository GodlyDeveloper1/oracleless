// Oracleless settler bot.
// Watches every Oracleless market. As soon as a deadline passes it records the
// three readings (each gapSlots apart) and settles, so nobody gets to choose
// the moment the fact is read. Anyone can run this; it only pays transaction fees.
//
//   SETTLER_KEY  the bot's fee-paying key: a JSON array of 64 numbers, or base58
//   RPC_URL      optional, defaults to public devnet
//   RUN_SECONDS  optional, how long to keep watching (default 280; 0 = forever)
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction, ComputeBudgetProgram } from "@solana/web3.js";
import bs58 from "bs58";
import * as O from "../src/lib/oracleless";

const RPC = process.env.RPC_URL || "https://api.devnet.solana.com";
const RUN = Number(process.env.RUN_SECONDS ?? 280);
const POLL_MS = Number(process.env.POLL_MS ?? 3000);
const conn = new Connection(RPC, "confirmed");
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

function loadKey(): Keypair {
  const raw = (process.env.SETTLER_KEY || "").trim();
  if (!raw) throw new Error("SETTLER_KEY is not set");
  return Keypair.fromSecretKey(raw.startsWith("[") ? Uint8Array.from(JSON.parse(raw)) : bs58.decode(raw));
}

async function send(payer: Keypair, ixs: TransactionInstruction[]) {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: payer.publicKey, blockhash, lastValidBlockHeight }).add(...ixs);
  tx.sign(payer);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
  const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  if (res.value.err) throw new Error(`${sig} failed: ${JSON.stringify(res.value.err)}`);
  return sig;
}

async function questions(): Promise<O.QuestionState[]> {
  const accs = await conn.getProgramAccounts(O.ORACLELESS_ID, {
    filters: [{ memcmp: { offset: 0, bytes: bs58.encode(O.QUESTION_DISCRIMINATOR) } }],
  });
  const out: O.QuestionState[] = [];
  for (const a of accs) { try { out.push(O.decodeQuestion(a.pubkey, a.account.data as any)); } catch { /* not a question */ } }
  return out;
}

const strikes = new Map<string, number>();
const STRIKE_LIMIT = 5;

async function tick(payer: Keypair) {
  const now = Math.floor(Date.now() / 1000);
  const due = (await questions()).filter(q => !q.settled && now >= q.endTs && (strikes.get(q.address.toBase58()) ?? 0) < STRIKE_LIMIT);
  if (!due.length) return 0;
  const slot = await conn.getSlot("confirmed");
  let acted = 0;
  for (const q of due) {
    const id = q.address.toBase58();
    try {
      if (q.obsCount < 3) {
        const last = q.obsCount ? q.obsSlots[q.obsCount - 1] : 0;
        if (q.obsCount && slot < last + q.gapSlots) continue; // wait for the gap
        const sig = await send(payer, [O.observeIx(q.address, q.target)]);
        log(`reading ${q.obsCount + 1}/3`, id, sig);
      } else {
        const sig = await send(payer, [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), O.settleIx(q)]);
        log("settled", id, sig);
      }
      acted++;
    } catch (e: any) {
      const n = (strikes.get(id) ?? 0) + 1; strikes.set(id, n);
      log(`error on ${id} (${n}/${STRIKE_LIMIT}):`, String(e?.message ?? e).slice(0, 300));
    }
  }
  return acted;
}

async function main() {
  const payer = loadKey();
  const bal = await conn.getBalance(payer.publicKey);
  log(`settler ${payer.publicKey.toBase58()} on ${RPC.replace(/api-key=[^&]+/, "api-key=***")}, balance ${(bal / 1e9).toFixed(4)} SOL`);
  if (bal < 100_000) log("warning: balance is very low; fund the settler key with devnet SOL");
  const stopAt = RUN > 0 ? Date.now() + RUN * 1000 : Infinity;
  while (Date.now() < stopAt) {
    try { await tick(payer); } catch (e: any) { log("tick failed:", String(e?.message ?? e).slice(0, 200)); }
    await sleep(POLL_MS);
  }
  log("done");
}
main().catch(e => { console.error(e); process.exit(1); });
