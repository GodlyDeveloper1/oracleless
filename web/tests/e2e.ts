// End-to-end test on a local validator: Oracleless + pm-AMM.
// Run: npx tsx tests/e2e.ts   (expects a validator on :8899 with both programs loaded)
import {
  Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, Transaction, TransactionInstruction, sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  createMint, getOrCreateAssociatedTokenAccount, mintTo, getAssociatedTokenAddressSync, getAccount, TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import * as O from "../src/lib/oracleless";

const conn = new Connection("http://127.0.0.1:8899", "confirmed");
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
let passed = 0;
function ok(cond: boolean, msg: string) { if (!cond) throw new Error("FAIL: " + msg); passed++; console.log("  ✓", msg); }
async function send(payer: Keypair, ixs: TransactionInstruction[], extra: Keypair[] = []) {
  return sendAndConfirmTransaction(conn, new Transaction().add(...ixs), [payer, ...extra], { commitment: "confirmed" });
}
async function expectFail(p: Promise<unknown>, needle: string, msg: string) {
  try { await p; } catch (e: any) {
    const text = String(e?.message ?? e) + JSON.stringify(e?.logs ?? e?.transactionLogs ?? "");
    ok(text.includes(needle), `${msg} (rejected: ${needle})`); return;
  }
  throw new Error("FAIL: expected failure: " + msg);
}

async function main() {
  const creator = Keypair.generate();
  const trader = Keypair.generate();
  for (const k of [creator, trader]) {
    const sig = await conn.requestAirdrop(k.publicKey, 5 * LAMPORTS_PER_SOL);
    await conn.confirmTransaction(sig, "confirmed");
  }

  // Collateral (stand-in for mUSDC) and the DAO fee account pm-AMM requires.
  const usdc = await createMint(conn, creator, creator.publicKey, null, 6);
  for (const who of [creator, trader]) {
    const ata = await getOrCreateAssociatedTokenAccount(conn, creator, usdc, who.publicKey);
    await mintTo(conn, creator, usdc, ata.address, creator, 1_000_000_000n);
  }
  await getOrCreateAssociatedTokenAccount(conn, creator, usdc, O.PROTOCOL_DAO, true);

  // The fact under test: an SPL mint's supply. "Will supply be ≥ 1,000 tokens?"
  const tgtMint = await createMint(conn, creator, creator.publicKey, null, 0);
  const tgtAta = await getOrCreateAssociatedTokenAccount(conn, creator, tgtMint, creator.publicKey);
  await mintTo(conn, creator, tgtMint, tgtAta.address, creator, 400n);

  const marketId = O.randomMarketId();
  const question = O.questionPda(marketId);
  const market = O.marketPda(marketId);
  const endTs = Math.floor(Date.now() / 1000) + 310;
  const spec = {
    target: tgtMint, expectedOwner: TOKEN_PROGRAM_ID, kind: O.Kind.U64, offset: 36, minDataLen: 82,
    comparator: O.Cmp.Gte, threshold: 1000n,
  };

  console.log("create_question");
  await expectFail(
    send(creator, O.createQuestionIxs({ ...spec, offset: 80, creator: creator.publicKey, marketId, endTs, name: "x", title: "x",
      initialPriceBps: 5000, gapSlots: 20, resolverFunding: 60_000_000n, collateralMint: usdc })),
    "LayoutMismatch", "bad layout is refused at creation");
  await send(creator, O.createQuestionIxs({
    ...spec, creator: creator.publicKey, marketId, endTs,
    name: "Supply >= 1000", title: "Will the test mint's supply reach 1,000?",
    initialPriceBps: 5000, gapSlots: 20, resolverFunding: 60_000_000n, collateralMint: usdc,
  }));
  let q = O.decodeQuestion(question, (await conn.getAccountInfo(question))!.data);
  let pm = O.decodePmMarket((await conn.getAccountInfo(market))!.data);
  ok(pm.authority.equals(O.resolverPda(question)), "pm-AMM market authority is the resolver PDA");
  ok(q.openingValue === 400n, "opening value read on-chain (400)");

  console.log("liquidity + trade");
  await send(creator, O.depositIxs(creator.publicKey, market, usdc, 200_000_000n));
  pm = O.decodePmMarket((await conn.getAccountInfo(market))!.data);
  const p0 = O.yesPrice(pm);
  ok(Math.abs(p0 - 0.5) < 0.02, `seeded YES price ≈ 50% (got ${(p0 * 100).toFixed(1)}%)`);
  await send(trader, O.swapIxs(trader.publicKey, market, pm, O.SwapDir.UsdcToYes, 5_000_000n, 0n));
  pm = O.decodePmMarket((await conn.getAccountInfo(market))!.data);
  ok(O.yesPrice(pm) > p0, "buying YES moves the price up");
  const fee = await getAccount(conn, getAssociatedTokenAddressSync(usdc, O.resolverPda(question), true));
  ok(fee.amount > 0n, "creator half of the swap fee lands in the resolver account");

  console.log("guards before deadline");
  await expectFail(send(trader, [O.observeIx(question, tgtMint)]), "TooEarly", "observe before deadline");
  await expectFail(send(trader, [O.settleIx(q)]), "NeedObservations", "settle without observations");

  // The fact changes: supply goes to 1,400 before the deadline.
  await mintTo(conn, creator, tgtMint, tgtAta.address, creator, 1000n);

  const wait = endTs - Math.floor(Date.now() / 1000) + 3;
  console.log(`waiting ${wait}s for the deadline…`);
  await sleep(wait * 1000);

  console.log("observations");
  await expectFail(send(trader, [O.observeIx(question, tgtAta.address)]), "WrongTarget", "observing a different account");
  await send(trader, [O.observeIx(question, tgtMint)]);
  await expectFail(send(trader, [O.observeIx(question, tgtMint)]), "GapNotReached", "second observation inside the gap");
  for (let i = 1; i < 3; i++) {
    await sleep(10_000);
    await send(trader, [O.observeIx(question, tgtMint)]);
  }
  q = O.decodeQuestion(question, (await conn.getAccountInfo(question))!.data);
  ok(q.obsCount === 3 && q.obsValues.every(v => v === 1400n), "three spaced observations of 1,400");
  ok(q.obsSlots[1] - q.obsSlots[0] >= 20 && q.obsSlots[2] - q.obsSlots[1] >= 20, "observations ≥ 20 slots apart");

  console.log("settle");
  const before = await conn.getBalance(creator.publicKey);
  await send(trader, [O.settleIx(q)]);
  q = O.decodeQuestion(question, (await conn.getAccountInfo(question))!.data);
  pm = O.decodePmMarket((await conn.getAccountInfo(market))!.data);
  ok(q.settled && q.outcome === 1, "question settled YES (median 1,400 ≥ 1,000)");
  ok(pm.resolved && pm.winningSide === 1, "pm-AMM market resolved YES through CPI");
  ok((await conn.getBalance(O.resolverPda(question))) === 0, "resolver emptied");
  ok((await conn.getBalance(creator.publicKey)) > before, "leftover rent returned to creator");
  await expectFail(send(trader, [O.settleIx(q)]), "AlreadySettled", "settling twice");

  console.log("payout");
  const yesBal = (await getAccount(conn, getAssociatedTokenAddressSync(pm.yesMint, trader.publicKey))).amount;
  const usdcBefore = (await getAccount(conn, getAssociatedTokenAddressSync(usdc, trader.publicKey))).amount;
  await send(trader, [O.claimWinningsIx(trader.publicKey, market, pm, yesBal)]);
  const usdcAfter = (await getAccount(conn, getAssociatedTokenAddressSync(usdc, trader.publicKey))).amount;
  ok(usdcAfter - usdcBefore === yesBal, `winner redeemed ${Number(yesBal) / 1e6} YES for USDC 1:1`);

  console.log("sweep fees");
  await getOrCreateAssociatedTokenAccount(conn, creator, usdc, creator.publicKey);
  await send(trader, [O.sweepFeesIx(q, usdc)]);
  const after = await getAccount(conn, getAssociatedTokenAddressSync(usdc, O.resolverPda(question), true));
  ok(after.amount === 0n, "creator fees swept to the creator");

  console.log(`\nALL PASSED (${passed} checks)`);
}

main().catch(e => { console.error(e); process.exit(1); });
