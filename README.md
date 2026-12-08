# Oracleless

**Prediction markets that settle from Solana itself.**

Many questions people want to trade are already facts in Solana account state: how much a vault holds, a token's supply, a treasury's SOL, how another market resolved. Oracleless lets anyone open a market on such a fact. When the deadline passes, the program reads the answer straight from the account. No oracle, no vote, no dispute window, and no one holding a resolution key.

Trading runs on the [$PREDICT pm-AMM](https://predict-pm-amm.dev) (Paradigm's dynamic pm-AMM on Solana). Oracleless creates each pm-AMM market by CPI and makes a **program address the market's authority**, so the only way to resolve it is Oracleless's permissionless `settle`.

**Live:** [oracleless.vercel.app](https://oracleless.vercel.app) · [Try it in 3 minutes](https://oracleless.vercel.app/#/start) · [Docs](https://oracleless.vercel.app/#/docs) · [Demo video](https://youtu.be/pUWQSljNM68) · Program (devnet) [`AveX9HGToPJz7RN6CwviKK8VMgSYu1mq5bCNrNXgwNjB`](https://explorer.solana.com/address/AveX9HGToPJz7RN6CwviKK8VMgSYu1mq5bCNrNXgwNjB?cluster=devnet)

## The problem

Prediction markets break at resolution. On the largest one, a person proposes the answer, anyone can dispute it, and a dispute ends in a token-holder vote that can take days. It has gone wrong in public: a $7M market at 9% YES resolved YES after one large holder swung the vote. Many questions crypto traders bet on don't need anyone to decide, because the answer is already a number in a Solana account.

## How a market works

1. **Create.** The creator names a target account, the program that must own it, a typed field (offset + `u8/u16/u32/u64/i64`, or the account's lamports), an optional 8-byte discriminator, a comparator and a threshold. The program reads the field once at creation, so a market can never point at something it can't read. In the same instruction it funds a resolver PDA and calls `pm_amm::initialize_market` with that PDA as authority.
2. **Trade.** Anyone buys YES/NO on the pm-AMM. The creator half of the 2% swap fee goes to the resolver's token account, and anyone can forward it to the creator with `sweep_fees`.
3. **Observe.** After the deadline anyone can call `observe`. Each reading must be at least `gap_slots` (minimum 20, about 8 seconds) after the previous one, so a value pushed for one transaction or one slot can't decide the market.
4. **Settle.** With three readings recorded, anyone can call `settle`. The median is compared with the threshold, the pm-AMM market is resolved YES/NO through CPI signed by the resolver PDA, and the resolver's leftover rent goes back to the creator. Winners redeem 1 SOL per winning token on the pm-AMM. An open-source settler bot (`web/scripts/settler.ts`, GitHub Actions) does steps 3 and 4 automatically.

## Templates

| Template | Owner program | Field |
|---|---|---|
| Token balance (vaults, treasuries, TVL) | SPL Token | `u64` at 64 |
| Mint supply | SPL Token | `u64` at 36 |
| Token Extensions supply | Token-2022 | `u64` at 36 |
| SOL balance | any | lamports |
| Another pm-AMM market's outcome | pm-AMM | `u8` at 313, `Market` discriminator |
| Any field | any | click bytes in the strip |

## Security

- **No key can resolve.** Each pm-AMM market's authority is an Oracleless PDA; no private key can sign a different result.
- **Three readings, median wins.** Readings must be at least 20 slots apart, so a value held for one slot or one transaction can't decide a market.
- **Checked at creation.** The program verifies the account's owner program and that the field is readable before the market opens.
- **Who can move this number?** Every market shows who controls its account (a wallet key, a mint authority, a token account owner, or only program rules). Wallet-controlled markets get a red warning.
- **Limits.** Open source (MIT), tested end to end on a local validator, **not audited**, devnet only. Someone who controls the target account, or holds a value for the whole reading window, can move the result; pick accounts no bettor controls.

## Why Solana

Everything is an account with a known layout, and one instruction can read any of them. Slots are fast and cheap, so three spaced readings cost a fraction of a cent. And because the resolver is a PDA, any pm-AMM market can be handed to code instead of to a person with a key. The pm-AMM's own [MAINNET.md](https://github.com/sparkfun-labs/pm-amm/blob/main/MAINNET.md) lists centralized resolution as its first known risk; Oracleless removes it for every question the chain can answer.

## Deployments

| | Devnet |
|---|---|
| Oracleless program | `AveX9HGToPJz7RN6CwviKK8VMgSYu1mq5bCNrNXgwNjB` |
| pm-AMM program | `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` |
| Collateral | devnet SOL (wrapped automatically) |
| Demo video | https://youtu.be/pUWQSljNM68 |

## Repository

```
programs/oracleless/src/lib.rs   Anchor program (create_question, observe, settle, sweep_fees)
web/src/lib/oracleless.ts        TypeScript client: instructions, decoders, pm-AMM helpers
web/src/main.ts                  Web app (markets, builder with live byte strip, market page)
web/src/lib/deployer.ts          Deploys the program from a browser wallet (no CLI keys)
web/tests/e2e.ts                 End-to-end test on a local validator (19 checks)
web/tests/deploy.ts              Tests the wallet deploy path on a local validator
```

## Build and test

```bash
# program: SBPF v3 is required on devnet and mainnet (SIMD-0500), so use Agave 4.4+ tools
cargo-build-sbf --arch v3
cargo test

# local validator with both programs, then the end-to-end test
solana-test-validator --reset \
  --bpf-program AveX9HGToPJz7RN6CwviKK8VMgSYu1mq5bCNrNXgwNjB target/deploy/oracleless.so \
  --bpf-program GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y <pm_amm.so>
cd web && npm install && npm run e2e

# web app
npm run dev
```

The local test uses a pm-AMM build with the Metaplex metadata CPI stubbed out, because the validator has no Metaplex program. Devnet uses the real pm-AMM.

## Known limits

- The value in an account is only as honest as whoever controls it. A treasury owner can move their own treasury; markets should name accounts whose controllers aren't parties to the bet, or price that in.
- pm-AMM rejects some large trades on short markets seeded far from 50% (its solvency guard). The app seeds at 50% by default.
- Three readings resist single-slot manipulation, not an attacker willing to hold a value for the whole observation window.

MIT licensed.

## Settler bot

Settlement is permissionless, but nobody should be able to choose *when* a fact is read. `web/scripts/settler.ts` watches every Oracleless market and, as soon as a deadline passes, records the three readings and settles. In a local test the first reading landed 1 second after the deadline and the market settled 24 seconds later.

It runs on GitHub Actions every 5 minutes (`.github/workflows/settler.yml`), watching for about 5 minutes each run. GitHub can delay scheduled runs, so anyone can also run it themselves:

```
cd web && SETTLER_KEY='[...]' npx tsx scripts/settler.ts
```

The bot's key only pays transaction fees (about 0.000005 SOL each). It has no power over any market.


## What's next

- Mainnet deployment after an audit of the program.
- Featured markets on real mainnet vaults, supplies and DAO tallies.
- A settler network: anyone can run the bot, with a small settle reward.
- An SDK package so protocols can open markets on their own metrics from code.
