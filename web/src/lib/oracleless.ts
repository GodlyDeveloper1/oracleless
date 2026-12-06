// Oracleless client: instruction builders, account decoding and the
// pm-AMM pieces the app needs (market PDAs, deposit, swap, claim).
// Plain @solana/web3.js, no Anchor runtime, so it runs in the browser and Node.
import {
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  TransactionInstruction,
  ComputeBudgetProgram,
  AccountInfo,
} from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { Buffer } from "buffer";

export const ORACLELESS_ID = new PublicKey("AveX9HGToPJz7RN6CwviKK8VMgSYu1mq5bCNrNXgwNjB");
export const PM_AMM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
export const METAPLEX_ID = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
export const PROTOCOL_DAO = new PublicKey("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph");
/** pm-AMM devnet mock USDC (6 decimals). */
export const DEVNET_MUSDC = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");

// Anchor discriminators: sha256("global:<name>")[..8] / sha256("account:<Name>")[..8]
const D = {
  createQuestion: [222, 74, 49, 30, 160, 220, 179, 27],
  observe: [204, 78, 178, 115, 194, 147, 65, 74],
  settle: [175, 42, 185, 87, 144, 131, 102, 212],
  sweepFees: [175, 225, 98, 71, 118, 66, 34, 148],
  question: [111, 22, 150, 220, 181, 122, 118, 127],
  // pm-AMM
  depositLiquidity: [245, 99, 59, 25, 151, 71, 233, 249],
  swap: [248, 198, 158, 145, 225, 117, 135, 200],
  claimWinnings: [161, 215, 24, 59, 14, 236, 242, 221],
};

export enum Kind { Lamports = 0, U8 = 1, U16 = 2, U32 = 3, U64 = 4, I64 = 5 }
export enum Cmp { Gt = 0, Gte = 1, Lt = 2, Lte = 3, Eq = 4, Ne = 5 }
export const CMP_SYMBOL = [">", "≥", "<", "≤", "=", "≠"];
export const CMP_WORDS = ["above", "at or above", "below", "at or below", "exactly", "not"];

export enum SwapDir { UsdcToYes = 0, UsdcToNo = 1, YesToUsdc = 2, NoToUsdc = 3, YesToNo = 4, NoToYes = 5 }

const u64 = (v: bigint | number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const i64 = (v: bigint | number) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(v)); return b; };
const u32 = (v: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
const u16 = (v: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
const u8 = (v: number) => Buffer.from([v & 0xff]);
const str = (s: string) => { const d = Buffer.from(s, "utf8"); return Buffer.concat([u32(d.length), d]); };
function i128(v: bigint) {
  const b = Buffer.alloc(16);
  let x = BigInt.asUintN(128, v);
  for (let i = 0; i < 16; i++) { b[i] = Number(x & 0xffn); x >>= 8n; }
  return b;
}
function readI128(b: Buffer, o: number): bigint {
  let x = 0n;
  for (let i = 15; i >= 0; i--) x = (x << 8n) | BigInt(b[o + i]);
  return BigInt.asIntN(128, x);
}
function readU128(b: Buffer, o: number): bigint {
  let x = 0n;
  for (let i = 15; i >= 0; i--) x = (x << 8n) | BigInt(b[o + i]);
  return x;
}

// ---------------------------------------------------------------------------
// PDAs
// ---------------------------------------------------------------------------
export const questionPda = (marketId: bigint) =>
  PublicKey.findProgramAddressSync([Buffer.from("question"), u64(marketId)], ORACLELESS_ID)[0];
export const resolverPda = (question: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("resolver"), question.toBuffer()], ORACLELESS_ID)[0];
export const marketPda = (marketId: bigint) =>
  PublicKey.findProgramAddressSync([Buffer.from("market"), u64(marketId)], PM_AMM_ID)[0];
export const yesMintPda = (m: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("yes_mint"), m.toBuffer()], PM_AMM_ID)[0];
export const noMintPda = (m: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("no_mint"), m.toBuffer()], PM_AMM_ID)[0];
export const vaultPda = (m: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("vault"), m.toBuffer()], PM_AMM_ID)[0];
export const lpPda = (m: PublicKey, owner: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("lp"), m.toBuffer(), owner.toBuffer()], PM_AMM_ID)[0];
export const metadataPda = (mint: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("metadata"), METAPLEX_ID.toBuffer(), mint.toBuffer()], METAPLEX_ID)[0];

export function randomMarketId(): bigint {
  // 48-bit id, like the pm-AMM SDK.
  const a = new Uint32Array(2);
  crypto.getRandomValues(a);
  return (BigInt(a[0] & 0xffff) << 32n) | BigInt(a[1]);
}

// ---------------------------------------------------------------------------
// Question spec
// ---------------------------------------------------------------------------
export interface Spec {
  target: PublicKey;
  expectedOwner: PublicKey;
  kind: Kind;
  offset: number;
  minDataLen: number;
  discriminator?: Uint8Array; // 8 bytes, optional
  comparator: Cmp;
  threshold: bigint;
}

export interface CreateArgs extends Spec {
  creator: PublicKey;
  marketId: bigint;
  endTs: number;
  name: string;   // <= 64 bytes, shown as the pm-AMM market name
  title: string;  // <= 160 bytes, the human question
  initialPriceBps: number;
  gapSlots: number;
  resolverFunding: bigint; // lamports
  collateralMint: PublicKey;
}

export function createQuestionIxs(a: CreateArgs): TransactionInstruction[] {
  const question = questionPda(a.marketId);
  const resolver = resolverPda(question);
  const market = marketPda(a.marketId);
  const yes = yesMintPda(market);
  const no = noMintPda(market);
  const disc = a.discriminator ?? new Uint8Array(8);
  const data = Buffer.concat([
    Buffer.from(D.createQuestion),
    u64(a.marketId), i64(a.endTs), str(a.name), str(a.title), u16(a.initialPriceBps),
    a.expectedOwner.toBuffer(), u8(a.kind), u32(a.offset), u32(a.minDataLen),
    u8(a.discriminator ? 1 : 0), Buffer.from(disc), u8(a.comparator), i128(a.threshold),
    u64(a.gapSlots), u64(a.resolverFunding),
  ]);
  const keys = [
    { pubkey: a.creator, isSigner: true, isWritable: true },
    { pubkey: question, isSigner: false, isWritable: true },
    { pubkey: resolver, isSigner: false, isWritable: true },
    { pubkey: a.target, isSigner: false, isWritable: false },
    { pubkey: market, isSigner: false, isWritable: true },
    { pubkey: a.collateralMint, isSigner: false, isWritable: false },
    { pubkey: yes, isSigner: false, isWritable: true },
    { pubkey: no, isSigner: false, isWritable: true },
    { pubkey: vaultPda(market), isSigner: false, isWritable: true },
    { pubkey: metadataPda(yes), isSigner: false, isWritable: true },
    { pubkey: metadataPda(no), isSigner: false, isWritable: true },
    { pubkey: METAPLEX_ID, isSigner: false, isWritable: false },
    { pubkey: PM_AMM_ID, isSigner: false, isWritable: false },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
  ];
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }),
    new TransactionInstruction({ programId: ORACLELESS_ID, keys, data }),
    // The resolver's collateral account receives the creator half of swap fees.
    createAssociatedTokenAccountIdempotentInstruction(
      a.creator, getAssociatedTokenAddressSync(a.collateralMint, resolver, true), resolver, a.collateralMint),
  ];
}

export function observeIx(question: PublicKey, target: PublicKey) {
  return new TransactionInstruction({
    programId: ORACLELESS_ID,
    keys: [
      { pubkey: question, isSigner: false, isWritable: true },
      { pubkey: target, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(D.observe),
  });
}

export function settleIx(q: QuestionState) {
  return new TransactionInstruction({
    programId: ORACLELESS_ID,
    keys: [
      { pubkey: q.address, isSigner: false, isWritable: true },
      { pubkey: resolverPda(q.address), isSigner: false, isWritable: true },
      { pubkey: q.pmMarket, isSigner: false, isWritable: true },
      { pubkey: q.creator, isSigner: false, isWritable: true },
      { pubkey: PM_AMM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(D.settle),
  });
}

export function sweepFeesIx(q: QuestionState, mint: PublicKey) {
  const resolver = resolverPda(q.address);
  return new TransactionInstruction({
    programId: ORACLELESS_ID,
    keys: [
      { pubkey: q.address, isSigner: false, isWritable: false },
      { pubkey: resolver, isSigner: false, isWritable: false },
      { pubkey: getAssociatedTokenAddressSync(mint, resolver, true), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(mint, q.creator), isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(D.sweepFees),
  });
}

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------
export interface QuestionState {
  address: PublicKey;
  creator: PublicKey;
  marketId: bigint;
  pmMarket: PublicKey;
  target: PublicKey;
  expectedOwner: PublicKey;
  kind: Kind;
  offset: number;
  minDataLen: number;
  checkDiscriminator: boolean;
  discriminator: Uint8Array;
  comparator: Cmp;
  threshold: bigint;
  endTs: number;
  gapSlots: number;
  createdTs: number;
  openingValue: bigint;
  obsCount: number;
  obsValues: bigint[];
  obsSlots: number[];
  obsTs: number[];
  settled: boolean;
  outcome: 0 | 1 | 2;
  finalValue: bigint;
  title: string;
}

export const QUESTION_SIZE = 8 + 32 + 8 + 32 + 32 + 32 + 1 + 4 + 4 + 1 + 8 + 1 + 16 + 8 + 8 + 8 + 16
  + 1 + 48 + 24 + 24 + 1 + 1 + 16 + 1 + 1 + 160;

export function decodeQuestion(address: PublicKey, data: Buffer): QuestionState {
  let o = 8;
  const pk = () => { const p = new PublicKey(data.subarray(o, o + 32)); o += 32; return p; };
  const creator = pk();
  const marketId = data.readBigUInt64LE(o); o += 8;
  const pmMarket = pk(), target = pk(), expectedOwner = pk();
  const kind = data[o]; o += 1;
  const offset = data.readUInt32LE(o); o += 4;
  const minDataLen = data.readUInt32LE(o); o += 4;
  const checkDiscriminator = data[o] === 1; o += 1;
  const discriminator = new Uint8Array(data.subarray(o, o + 8)); o += 8;
  const comparator = data[o]; o += 1;
  const threshold = readI128(data, o); o += 16;
  const endTs = Number(data.readBigInt64LE(o)); o += 8;
  const gapSlots = Number(data.readBigUInt64LE(o)); o += 8;
  const createdTs = Number(data.readBigInt64LE(o)); o += 8;
  const openingValue = readI128(data, o); o += 16;
  const obsCount = data[o]; o += 1;
  const obsValues = [0, 1, 2].map(i => readI128(data, o + i * 16)); o += 48;
  const obsSlots = [0, 1, 2].map(i => Number(data.readBigUInt64LE(o + i * 8))); o += 24;
  const obsTs = [0, 1, 2].map(i => Number(data.readBigInt64LE(o + i * 8))); o += 24;
  const settled = data[o] === 1; o += 1;
  const outcome = data[o] as 0 | 1 | 2; o += 1;
  const finalValue = readI128(data, o); o += 16;
  o += 2; // bumps
  const titleBytes = data.subarray(o, o + 160);
  const end = titleBytes.indexOf(0);
  const title = Buffer.from(end < 0 ? titleBytes : titleBytes.subarray(0, end)).toString("utf8");
  return {
    address, creator, marketId, pmMarket, target, expectedOwner, kind, offset, minDataLen,
    checkDiscriminator, discriminator, comparator, threshold, endTs, gapSlots, createdTs,
    openingValue, obsCount, obsValues, obsSlots, obsTs, settled, outcome, finalValue, title,
  };
}

export const QUESTION_DISCRIMINATOR = Buffer.from(D.question);

/** Read a value from an account exactly as the program does (for previews). */
export function readValue(info: AccountInfo<Buffer> | null, spec: Pick<Spec, "expectedOwner" | "kind" | "offset" | "minDataLen" | "discriminator">):
  { ok: true; value: bigint } | { ok: false; reason: string } {
  if (!info) return { ok: false, reason: "Account does not exist" };
  if (!info.owner.equals(spec.expectedOwner))
    return { ok: false, reason: `Owned by ${short(info.owner)}, not ${short(spec.expectedOwner)}` };
  if (spec.kind === Kind.Lamports) return { ok: true, value: BigInt(info.lamports) };
  const d = info.data;
  if (d.length < spec.minDataLen) return { ok: false, reason: `Data is ${d.length} bytes, expected ≥ ${spec.minDataLen}` };
  if (spec.discriminator && !Buffer.from(spec.discriminator).equals(d.subarray(0, 8)))
    return { ok: false, reason: "Discriminator does not match" };
  const w = [0, 1, 2, 4, 8, 8][spec.kind];
  if (spec.offset + w > d.length) return { ok: false, reason: "Field runs past the end of the data" };
  const o = spec.offset;
  const value = spec.kind === Kind.U8 ? BigInt(d[o])
    : spec.kind === Kind.U16 ? BigInt(d.readUInt16LE(o))
    : spec.kind === Kind.U32 ? BigInt(d.readUInt32LE(o))
    : spec.kind === Kind.U64 ? d.readBigUInt64LE(o)
    : d.readBigInt64LE(o);
  return { ok: true, value };
}

export function evalCmp(c: Cmp, v: bigint, t: bigint): boolean {
  return [v > t, v >= t, v < t, v <= t, v === t, v !== t][c];
}

export function median3(v: bigint[]): bigint {
  return [...v].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))[1];
}

export const short = (p: PublicKey | string) => { const s = p.toString(); return `${s.slice(0, 4)}…${s.slice(-4)}`; };

// ---------------------------------------------------------------------------
// pm-AMM market (decoder + trading instructions)
// ---------------------------------------------------------------------------
export interface PmMarket {
  authority: PublicKey; marketId: bigint; collateralMint: PublicKey;
  yesMint: PublicKey; noMint: PublicKey; vault: PublicKey;
  startTs: number; endTs: number; lZero: number; reserveYes: number; reserveNo: number;
  resolved: boolean; winningSide: number; name: string;
}

const i80 = (raw: bigint) => {
  const S = 1n << 48n;
  return Number(raw / S) + Number(raw % S) / 2 ** 48;
};

export function decodePmMarket(data: Buffer): PmMarket {
  let o = 8;
  const pk = () => { const p = new PublicKey(data.subarray(o, o + 32)); o += 32; return p; };
  const authority = pk();
  const marketId = data.readBigUInt64LE(o); o += 8;
  const collateralMint = pk(), yesMint = pk(), noMint = pk(), vault = pk();
  const startTs = Number(data.readBigInt64LE(o)); o += 8;
  const endTs = Number(data.readBigInt64LE(o)); o += 8;
  const lZero = i80(readU128(data, o)); o += 16;
  const reserveYes = i80(readU128(data, o)); o += 16;
  const reserveNo = i80(readU128(data, o)); o += 16;
  o += 8 + 16 + 16 + 8 + 8 + 16; // accrual + stats + lp shares
  const resolved = data[o] === 1; o += 1;
  const winningSide = data[o]; o += 1;
  o += 1; // bump
  const nb = data.subarray(o, o + 64); const e = nb.indexOf(0);
  const name = Buffer.from(e < 0 ? nb : nb.subarray(0, e)).toString("utf8");
  return { authority, marketId, collateralMint, yesMint, noMint, vault, startTs, endTs, lZero, reserveYes, reserveNo, resolved, winningSide, name };
}

// pm-AMM pricing (MIT, from sparkfun-labs/pm-amm SDK math): P = Phi((y - x) / L_eff)
export function capitalPhi(z: number): number {
  if (z < -8) return 0; if (z > 8) return 1;
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741, a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  const sign = z < 0 ? -1 : 1; const x = Math.abs(z) / Math.SQRT2; const t = 1 / (1 + p * x);
  const erf = 1 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
  return 0.5 * (1 + sign * erf);
}
export function yesPrice(m: PmMarket, nowSec = Date.now() / 1000): number {
  if (m.resolved) return m.winningSide === 1 ? 1 : 0;
  const left = Math.max(1, m.endTs - nowSec);
  const lEff = m.lZero * Math.sqrt(left);
  if (lEff <= 0) return 0.5;
  return capitalPhi((m.reserveNo - m.reserveYes) / lEff);
}

export function depositIxs(owner: PublicKey, market: PublicKey, mint: PublicKey, amount: bigint) {
  return [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }), new TransactionInstruction({
    programId: PM_AMM_ID,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: vaultPda(market), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(mint, owner), isSigner: false, isWritable: true },
      { pubkey: lpPda(market, owner), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from(D.depositLiquidity), u64(amount)]),
  })];
}

/** Swap on the pm-AMM; creates the user's YES/NO accounts if needed. */
export function swapIxs(owner: PublicKey, market: PublicKey, m: PmMarket, dir: SwapDir, amountIn: bigint, minOut: bigint) {
  const mint = m.collateralMint;
  const userYes = getAssociatedTokenAddressSync(m.yesMint, owner);
  const userNo = getAssociatedTokenAddressSync(m.noMint, owner);
  const isAuthority = m.authority.equals(owner);
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }),
    // pm-AMM pays half of each fee to the DAO's token account; make sure it exists.
    createAssociatedTokenAccountIdempotentInstruction(owner, getAssociatedTokenAddressSync(mint, PROTOCOL_DAO, true), PROTOCOL_DAO, mint),
    createAssociatedTokenAccountIdempotentInstruction(owner, userYes, owner, m.yesMint),
    createAssociatedTokenAccountIdempotentInstruction(owner, userNo, owner, m.noMint),
    new TransactionInstruction({
      programId: PM_AMM_ID,
      keys: [
        { pubkey: owner, isSigner: true, isWritable: true },
        { pubkey: market, isSigner: false, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: m.yesMint, isSigner: false, isWritable: true },
        { pubkey: m.noMint, isSigner: false, isWritable: true },
        { pubkey: m.vault, isSigner: false, isWritable: true },
        { pubkey: getAssociatedTokenAddressSync(mint, owner), isSigner: false, isWritable: true },
        { pubkey: userYes, isSigner: false, isWritable: true },
        { pubkey: userNo, isSigner: false, isWritable: true },
        { pubkey: getAssociatedTokenAddressSync(mint, PROTOCOL_DAO, true), isSigner: false, isWritable: true },
        isAuthority
          ? { pubkey: PM_AMM_ID, isSigner: false, isWritable: false } // Option::None
          : { pubkey: getAssociatedTokenAddressSync(mint, m.authority, true), isSigner: false, isWritable: true },
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      ],
      data: Buffer.concat([Buffer.from(D.swap), u8(dir), u64(amountIn), u64(minOut)]),
    }),
  ];
}

export function claimWinningsIx(owner: PublicKey, market: PublicKey, m: PmMarket, amount: bigint) {
  return new TransactionInstruction({
    programId: PM_AMM_ID,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: false },
      { pubkey: m.collateralMint, isSigner: false, isWritable: false },
      { pubkey: m.yesMint, isSigner: false, isWritable: true },
      { pubkey: m.noMint, isSigner: false, isWritable: true },
      { pubkey: m.vault, isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(m.yesMint, owner), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(m.noMint, owner), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(m.collateralMint, owner), isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from(D.claimWinnings), u64(amount)]),
  });
}
