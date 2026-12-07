# Oracleless — submission

**One line:** Prediction markets that settle from Solana itself. No oracle, no vote, no dispute window.

**Links**
- Live app: https://oracleless.vercel.app
- Repo: https://github.com/GodlyDeveloper1/oracleless
- Demo video: https://youtu.be/pUWQSljNM68
- Program (devnet): `AveX9HGToPJz7RN6CwviKK8VMgSYu1mq5bCNrNXgwNjB`
- Trades on the $PREDICT pm-AMM: `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`, collateral is devnet SOL

**Live markets (devnet), each reading a real account no bettor controls:**
- Will the biggest $PREDICT market vault still hold 20,000 USDC on 12 Dec? https://oracleless.vercel.app/#/m/CpqWW3WuXf5NADr9GUL9T1cZjS3vQcTDkEsqgq4VbzSE
- Will $PREDICT's test USDC supply pass 8M by 12 Dec? https://oracleless.vercel.app/#/m/Gnf4ByJ8Gp9waueori5FfLfLv7t4rp9GVLHndHN2arYv
- Will burns take devnet USDC supply under 18 trillion by 12 Dec? https://oracleless.vercel.app/#/m/4gvzduj1b7g3Rg3VVUnAKjvm1n5UcD9KsnVuCJTaRZpD
- Settled by the bot with no human input: https://oracleless.vercel.app/#/m/9u9bWAs87pi534MCA6gjxP4WyEW15pCgY4rYpzGPTd7M

---

## Description (paste into the form)

Prediction markets live or die on resolution, and resolution is still done by people. On the largest one, a proposer posts an answer, anyone can dispute it, and a dispute ends in a token-holder vote that can take 4–6 days. That vote has gone wrong in public: a $7M market at 9% YES resolved YES after one large holder swung it, and a market on whether Strategy sold Bitcoin resolved NO after Strategy had sold 32 BTC in the window.

A big class of questions doesn't need anyone to decide. *Will this vault hold $50M by Q1? Will the burn take supply under 900M? Will the DAO treasury still hold 2M USDC on 1 March? Did that other market resolve YES?* The answer is a number sitting in a Solana account.

**Oracleless** lets anyone open a market on such a number. A market names the account, the program that must own it, the bytes that hold the value (or its lamports), a comparator and a threshold. The program reads the field when the market is created, so a market can never point at something it can't read. Trading runs on the $PREDICT pm-AMM. When the deadline passes, anyone records three readings of the account at least 20 slots apart, then anyone calls settle: the median is compared with the threshold and the pm-AMM market resolves by CPI. An open-source settler bot (GitHub Actions, every 5 minutes) does this automatically, so nobody gets to choose when the fact is read. From the first reading to payout takes about 20 seconds and four transaction fees; on devnet the bot's first run settled a market in 18 seconds.

Nobody holds a resolution key. Oracleless creates each pm-AMM market by CPI with one of its own program addresses (a PDA) as the market's authority, so the only thing that can ever sign `resolve_market` is Oracleless's permissionless `settle`. The pm-AMM's own MAINNET.md lists centralized resolution as its first known risk; Oracleless removes it for every question the chain can answer.

**Built during the hackathon (everything is new):**
- Anchor program: `create_question` (validates the account, funds a resolver PDA, CPIs `pm_amm::initialize_market` with the PDA as authority), `observe` (spaced readings), `settle` (median + CPI `resolve_market`, returns leftover rent), `sweep_fees` (forwards the creator's half of pm-AMM swap fees).
- Templates: SPL token balance, mint supply, Token Extensions supply, SOL balance, another pm-AMM market's outcome, or any field picked by clicking bytes. Featured real devnet accounts fill the builder in one click.
- "Who can move this number?": every market reads who controls its account (a wallet's key, a mint authority, a token account's owner, or only a program's rules) and shows it in the builder, on the market page and in the markets list. A wallet-balance market gets a red warning.
- Settler bot (`web/scripts/settler.ts`): records the readings and settles every market as soon as its deadline passes; tested on a local validator (first reading 1 second after the deadline, settled 24 seconds later).
- Markets trade in SOL: the app wraps and unwraps automatically.
- Web app: market builder that shows the target account's real bytes and lights the watched field; market pages with live value vs threshold, pm-AMM odds, buy YES/NO, readings, settle and claim.
- A browser-wallet deploy page (no private key on the command line).
- Tests: 19-check end-to-end run on a local validator (create → trade → guards → three readings → settle YES → claim → fee sweep) plus a test of the wallet deploy path.

Open-source components used: the $PREDICT pm-AMM program (MIT) via CPI, Anchor, @solana/web3.js, @solana/spl-token.

**Limits, stated plainly:** Oracleless is for facts that live on Solana; elections and sports still need an oracle. An account is only as honest as whoever controls it, so markets should name accounts whose controllers aren't parties to the bet, and the app shows who that is on every market. Three spaced readings stop single-slot manipulation, not someone willing to hold a value for the whole window.

## Why Solana

Everything is an account with a known layout, so one instruction can read any balance, supply or program state. Slots are 400ms and fees are tiny, which makes multi-reading settlement nearly free. PDAs let a program, not a person, own the resolution authority of another protocol's market.

## Why the pm-AMM (for the $PREDICT bounty)

Oracleless markets are about public numbers. As the deadline nears, anyone can read the account and know the likely answer, so late traders are well informed. On a constant-product AMM or LMSR with fixed liquidity, LPs get picked off at the end. The pm-AMM's dynamic liquidity, L_eff = L₀·√(T−t), shrinks depth as expiry approaches, which keeps LP loss spread evenly over the market's life (Paradigm's uniform-LVR result). That is exactly the profile these markets need, and an order book would need active makers we don't have. In return, Oracleless gives the pm-AMM permissionless, keyless resolution through its existing `authority` field, with no change to the pm-AMM program.

Integration depth: market creation and resolution are CPIs from our program; the app trades, provides liquidity and claims winnings directly against pm-AMM; the creator's share of pm-AMM fees flows to the resolver PDA and is swept to the creator by our program.
