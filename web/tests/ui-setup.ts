// Prepare a local validator for a headless UI run: funded wallet, collateral, target mint.
import { Connection, Keypair, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import { writeFileSync } from "fs";
import { PROTOCOL_DAO } from "../src/lib/oracleless";
const conn = new Connection("http://127.0.0.1:8899", "confirmed");
(async () => {
  const kp = Keypair.generate();
  await conn.confirmTransaction(await conn.requestAirdrop(kp.publicKey, 5 * LAMPORTS_PER_SOL), "confirmed");
  const usdc = await createMint(conn, kp, kp.publicKey, null, 6);
  const ata = await getOrCreateAssociatedTokenAccount(conn, kp, usdc, kp.publicKey);
  await mintTo(conn, kp, usdc, ata.address, kp, 1_000_000_000n);
  await getOrCreateAssociatedTokenAccount(conn, kp, usdc, PROTOCOL_DAO, true);
  const target = await createMint(conn, kp, kp.publicKey, null, 6);
  const tAta = await getOrCreateAssociatedTokenAccount(conn, kp, target, kp.publicKey);
  await mintTo(conn, kp, target, tAta.address, kp, 750_000_000n);
  writeFileSync("/tmp/ui.json", JSON.stringify({ secret: Array.from(kp.secretKey), pubkey: kp.publicKey.toBase58(), usdc: usdc.toBase58(), target: target.toBase58() }));
  console.log("ready", kp.publicKey.toBase58());
})();
