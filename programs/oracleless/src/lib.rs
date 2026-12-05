//! # Oracleless
//!
//! Prediction markets that settle from Solana itself.
//!
//! A question names a target account, the program that must own it, a typed
//! field inside its data (or its lamports), a comparator and a threshold.
//! Trading happens on a $PREDICT pm-AMM market whose resolution authority is a
//! PDA of this program, so no person holds the key that decides the outcome.
//!
//! After the deadline anyone can record observations of the target account.
//! Observations must sit at least `gap_slots` apart, so a value pushed for a
//! single transaction or a single slot cannot decide the market. Once three
//! observations exist, anyone can call `settle`: the median reading is compared
//! with the threshold and the pm-AMM market is resolved through CPI, signed by
//! the resolver PDA.

#![allow(unexpected_cfgs)]

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::{invoke, invoke_signed};
use anchor_lang::solana_program::system_instruction;

declare_id!("AveX9HGToPJz7RN6CwviKK8VMgSYu1mq5bCNrNXgwNjB");

/// $PREDICT pm-AMM program (same ID on devnet and mainnet).
pub const PM_AMM_ID: Pubkey = pubkey!("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
/// Metaplex Token Metadata program (pm-AMM creates YES/NO metadata).
pub const TOKEN_METADATA_ID: Pubkey = pubkey!("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
pub const TOKEN_PROGRAM_ID: Pubkey = pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

const IX_INITIALIZE_MARKET: [u8; 8] = [35, 35, 189, 193, 155, 48, 170, 203];
const IX_RESOLVE_MARKET: [u8; 8] = [155, 23, 80, 173, 46, 74, 23, 239];

pub const QUESTION_SEED: &[u8] = b"question";
pub const RESOLVER_SEED: &[u8] = b"resolver";

pub const OBSERVATIONS: usize = 3;
/// Lower bound on the spacing between observations (~8 seconds).
pub const MIN_GAP_SLOTS: u64 = 20;
/// Upper bound so a market cannot be made unsettleable (~1 day).
pub const MAX_GAP_SLOTS: u64 = 216_000;
/// Rent the resolver may receive to pay for the pm-AMM accounts.
pub const MAX_RESOLVER_FUNDING: u64 = 200_000_000; // 0.2 SOL

#[program]
pub mod oracleless {
    use super::*;

    /// Create a question and its pm-AMM market in one instruction.
    ///
    /// The creator funds the resolver PDA (rent for the market, mints, vault and
    /// token metadata); the resolver then creates the pm-AMM market as its
    /// authority. Leftover lamports return to the creator at settlement.
    pub fn create_question(
        ctx: Context<CreateQuestion>,
        args: CreateQuestionArgs,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(args.end_ts > now + 300, OracleError::BadDeadline);
        require!(
            (MIN_GAP_SLOTS..=MAX_GAP_SLOTS).contains(&args.gap_slots),
            OracleError::BadGap
        );
        require!(
            args.resolver_funding > 0 && args.resolver_funding <= MAX_RESOLVER_FUNDING,
            OracleError::BadFunding
        );
        require!(!args.name.is_empty() && args.name.len() <= 64, OracleError::BadName);
        require!(args.title.len() <= 160, OracleError::BadName);
        let kind = ValueKind::from_u8(args.kind)?;
        Comparator::from_u8(args.comparator)?;

        // The target must exist today and match the spec, so a typo cannot
        // create a market that can never settle.
        let target = &ctx.accounts.target;
        let opening_value = read_value(
            target,
            &args.expected_owner,
            kind,
            args.offset,
            args.min_data_len,
            args.check_discriminator,
            &args.discriminator,
        )?;

        let q = &mut ctx.accounts.question;
        q.creator = ctx.accounts.creator.key();
        q.market_id = args.market_id;
        q.pm_market = ctx.accounts.pm_market.key();
        q.target = target.key();
        q.expected_owner = args.expected_owner;
        q.kind = args.kind;
        q.offset = args.offset;
        q.min_data_len = args.min_data_len;
        q.check_discriminator = args.check_discriminator;
        q.discriminator = args.discriminator;
        q.comparator = args.comparator;
        q.threshold = args.threshold;
        q.end_ts = args.end_ts;
        q.gap_slots = args.gap_slots;
        q.created_ts = now;
        q.opening_value = opening_value;
        q.obs_count = 0;
        q.obs_values = [0; OBSERVATIONS];
        q.obs_slots = [0; OBSERVATIONS];
        q.obs_ts = [0; OBSERVATIONS];
        q.settled = false;
        q.outcome = 0;
        q.final_value = 0;
        q.bump = ctx.bumps.question;
        q.resolver_bump = ctx.bumps.resolver;
        let mut title = [0u8; 160];
        title[..args.title.len()].copy_from_slice(args.title.as_bytes());
        q.title = title;

        // Fund the resolver PDA (system-owned, no data) so it can pay rent.
        invoke(
            &system_instruction::transfer(
                &ctx.accounts.creator.key(),
                &ctx.accounts.resolver.key(),
                args.resolver_funding,
            ),
            &[
                ctx.accounts.creator.to_account_info(),
                ctx.accounts.resolver.to_account_info(),
                ctx.accounts.system_program.to_account_info(),
            ],
        )?;

        // CPI: pm_amm::initialize_market with the resolver PDA as authority.
        let mut data = Vec::with_capacity(8 + 8 + 8 + 4 + args.name.len() + 2);
        data.extend_from_slice(&IX_INITIALIZE_MARKET);
        data.extend_from_slice(&args.market_id.to_le_bytes());
        data.extend_from_slice(&args.end_ts.to_le_bytes());
        data.extend_from_slice(&(args.name.len() as u32).to_le_bytes());
        data.extend_from_slice(args.name.as_bytes());
        data.extend_from_slice(&args.initial_price_bps.to_le_bytes());

        let a = &ctx.accounts;
        let ix = Instruction {
            program_id: PM_AMM_ID,
            accounts: vec![
                AccountMeta::new(a.resolver.key(), true),
                AccountMeta::new(a.pm_market.key(), false),
                AccountMeta::new_readonly(a.collateral_mint.key(), false),
                AccountMeta::new(a.yes_mint.key(), false),
                AccountMeta::new(a.no_mint.key(), false),
                AccountMeta::new(a.vault.key(), false),
                AccountMeta::new(a.yes_metadata.key(), false),
                AccountMeta::new(a.no_metadata.key(), false),
                AccountMeta::new_readonly(TOKEN_METADATA_ID, false),
                AccountMeta::new_readonly(a.system_program.key(), false),
                AccountMeta::new_readonly(TOKEN_PROGRAM_ID, false),
                AccountMeta::new_readonly(a.rent.key(), false),
            ],
            data,
        };
        let qkey = a.question.key();
        let seeds: &[&[u8]] = &[RESOLVER_SEED, qkey.as_ref(), &[ctx.bumps.resolver]];
        invoke_signed(
            &ix,
            &[
                a.resolver.to_account_info(),
                a.pm_market.to_account_info(),
                a.collateral_mint.to_account_info(),
                a.yes_mint.to_account_info(),
                a.no_mint.to_account_info(),
                a.vault.to_account_info(),
                a.yes_metadata.to_account_info(),
                a.no_metadata.to_account_info(),
                a.token_metadata_program.to_account_info(),
                a.system_program.to_account_info(),
                a.token_program.to_account_info(),
                a.rent.to_account_info(),
            ],
            &[seeds],
        )?;

        emit!(QuestionCreated {
            question: qkey,
            pm_market: a.pm_market.key(),
            target: a.target.key(),
            opening_value,
            threshold: args.threshold,
            comparator: args.comparator,
            end_ts: args.end_ts,
        });
        Ok(())
    }

    /// Record one reading of the target account. Permissionless.
    pub fn observe(ctx: Context<Observe>) -> Result<()> {
        let clock = Clock::get()?;
        let q = &mut ctx.accounts.question;
        require!(!q.settled, OracleError::AlreadySettled);
        require!(clock.unix_timestamp >= q.end_ts, OracleError::TooEarly);
        let n = q.obs_count as usize;
        require!(n < OBSERVATIONS, OracleError::EnoughObservations);
        if n > 0 {
            require!(
                clock.slot >= q.obs_slots[n - 1].saturating_add(q.gap_slots),
                OracleError::GapNotReached
            );
        }
        require_keys_eq!(ctx.accounts.target.key(), q.target, OracleError::WrongTarget);
        let value = read_value(
            &ctx.accounts.target,
            &q.expected_owner,
            ValueKind::from_u8(q.kind)?,
            q.offset,
            q.min_data_len,
            q.check_discriminator,
            &q.discriminator,
        )?;
        q.obs_values[n] = value;
        q.obs_slots[n] = clock.slot;
        q.obs_ts[n] = clock.unix_timestamp;
        q.obs_count += 1;
        emit!(Observed {
            question: q.key(),
            index: n as u8,
            value,
            slot: clock.slot,
        });
        Ok(())
    }

    /// Compare the median observation with the threshold and resolve the
    /// pm-AMM market through CPI. Permissionless.
    pub fn settle(ctx: Context<Settle>) -> Result<()> {
        let q = &mut ctx.accounts.question;
        require!(!q.settled, OracleError::AlreadySettled);
        require!(q.obs_count as usize == OBSERVATIONS, OracleError::NeedObservations);

        let median = median3(q.obs_values);
        let yes = Comparator::from_u8(q.comparator)?.eval(median, q.threshold);
        q.final_value = median;
        q.outcome = if yes { 1 } else { 2 };
        q.settled = true;

        let qkey = q.key();
        let bump = q.resolver_bump;
        let seeds: &[&[u8]] = &[RESOLVER_SEED, qkey.as_ref(), &[bump]];

        let mut data = Vec::with_capacity(9);
        data.extend_from_slice(&IX_RESOLVE_MARKET);
        data.push(if yes { 0 } else { 1 }); // Side::Yes = 0, Side::No = 1
        invoke_signed(
            &Instruction {
                program_id: PM_AMM_ID,
                accounts: vec![
                    AccountMeta::new_readonly(ctx.accounts.resolver.key(), true),
                    AccountMeta::new(ctx.accounts.pm_market.key(), false),
                ],
                data,
            },
            &[
                ctx.accounts.resolver.to_account_info(),
                ctx.accounts.pm_market.to_account_info(),
            ],
            &[seeds],
        )?;

        // Return the resolver's unused lamports to the creator.
        let left = ctx.accounts.resolver.lamports();
        if left > 0 {
            invoke_signed(
                &system_instruction::transfer(
                    &ctx.accounts.resolver.key(),
                    &ctx.accounts.creator.key(),
                    left,
                ),
                &[
                    ctx.accounts.resolver.to_account_info(),
                    ctx.accounts.creator.to_account_info(),
                    ctx.accounts.system_program.to_account_info(),
                ],
                &[seeds],
            )?;
        }

        emit!(Settled {
            question: qkey,
            median,
            threshold: q.threshold,
            yes,
        });
        Ok(())
    }

    /// Forward the creator's share of pm-AMM swap fees (paid to the resolver's
    /// token account) to the creator. Permissionless; funds can only go to the
    /// creator's token account.
    pub fn sweep_fees(ctx: Context<SweepFees>) -> Result<()> {
        let amount = ctx.accounts.resolver_collateral.amount;
        require!(amount > 0, OracleError::NothingToSweep);
        let qkey = ctx.accounts.question.key();
        let seeds: &[&[u8]] = &[RESOLVER_SEED, qkey.as_ref(), &[ctx.accounts.question.resolver_bump]];
        anchor_spl::token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                anchor_spl::token::Transfer {
                    from: ctx.accounts.resolver_collateral.to_account_info(),
                    to: ctx.accounts.creator_collateral.to_account_info(),
                    authority: ctx.accounts.resolver.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )
    }
}

// ---------------------------------------------------------------------------
// Reading values from account state
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ValueKind {
    Lamports,
    U8,
    U16,
    U32,
    U64,
    I64,
}

impl ValueKind {
    fn from_u8(v: u8) -> Result<Self> {
        Ok(match v {
            0 => Self::Lamports,
            1 => Self::U8,
            2 => Self::U16,
            3 => Self::U32,
            4 => Self::U64,
            5 => Self::I64,
            _ => return err!(OracleError::BadKind),
        })
    }
    fn width(self) -> usize {
        match self {
            Self::Lamports => 0,
            Self::U8 => 1,
            Self::U16 => 2,
            Self::U32 => 4,
            Self::U64 | Self::I64 => 8,
        }
    }
}

#[derive(Clone, Copy)]
pub enum Comparator {
    Gt,
    Gte,
    Lt,
    Lte,
    Eq,
    Ne,
}

impl Comparator {
    fn from_u8(v: u8) -> Result<Self> {
        Ok(match v {
            0 => Self::Gt,
            1 => Self::Gte,
            2 => Self::Lt,
            3 => Self::Lte,
            4 => Self::Eq,
            5 => Self::Ne,
            _ => return err!(OracleError::BadComparator),
        })
    }
    /// Values are compared as i128 so I64 fields order correctly.
    fn eval(self, value: i128, threshold: i128) -> bool {
        match self {
            Self::Gt => value > threshold,
            Self::Gte => value >= threshold,
            Self::Lt => value < threshold,
            Self::Lte => value <= threshold,
            Self::Eq => value == threshold,
            Self::Ne => value != threshold,
        }
    }
}

fn read_value(
    target: &AccountInfo,
    expected_owner: &Pubkey,
    kind: ValueKind,
    offset: u32,
    min_data_len: u32,
    check_discriminator: bool,
    discriminator: &[u8; 8],
) -> Result<i128> {
    require_keys_eq!(*target.owner, *expected_owner, OracleError::WrongOwner);
    if kind == ValueKind::Lamports {
        return Ok(target.lamports() as i128);
    }
    let data = target.try_borrow_data()?;
    require!(data.len() >= min_data_len as usize, OracleError::LayoutMismatch);
    if check_discriminator {
        require!(data.len() >= 8 && &data[..8] == discriminator, OracleError::LayoutMismatch);
    }
    let start = offset as usize;
    let end = start.checked_add(kind.width()).ok_or(OracleError::LayoutMismatch)?;
    require!(end <= data.len(), OracleError::LayoutMismatch);
    let b = &data[start..end];
    Ok(match kind {
        ValueKind::U8 => b[0] as i128,
        ValueKind::U16 => u16::from_le_bytes(b.try_into().unwrap()) as i128,
        ValueKind::U32 => u32::from_le_bytes(b.try_into().unwrap()) as i128,
        ValueKind::U64 => u64::from_le_bytes(b.try_into().unwrap()) as i128,
        ValueKind::I64 => i64::from_le_bytes(b.try_into().unwrap()) as i128,
        ValueKind::Lamports => unreachable!(),
    })
}

fn median3(mut v: [i128; OBSERVATIONS]) -> i128 {
    v.sort_unstable();
    v[1]
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct CreateQuestionArgs {
    pub market_id: u64,
    pub end_ts: i64,
    pub name: String,
    pub title: String,
    pub initial_price_bps: u16,
    pub expected_owner: Pubkey,
    pub kind: u8,
    pub offset: u32,
    pub min_data_len: u32,
    pub check_discriminator: bool,
    pub discriminator: [u8; 8],
    pub comparator: u8,
    pub threshold: i128,
    pub gap_slots: u64,
    pub resolver_funding: u64,
}

#[derive(Accounts)]
#[instruction(args: CreateQuestionArgs)]
pub struct CreateQuestion<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,

    #[account(
        init,
        payer = creator,
        space = 8 + Question::LEN,
        seeds = [QUESTION_SEED, args.market_id.to_le_bytes().as_ref()],
        bump,
    )]
    pub question: Box<Account<'info, Question>>,

    /// CHECK: system-owned PDA with no data; becomes the pm-AMM authority.
    #[account(mut, seeds = [RESOLVER_SEED, question.key().as_ref()], bump)]
    pub resolver: UncheckedAccount<'info>,

    /// CHECK: account whose state decides the question; validated in handler.
    pub target: UncheckedAccount<'info>,

    /// CHECK: pm-AMM market PDA, created and checked by pm-AMM.
    #[account(
        mut,
        seeds = [b"market", args.market_id.to_le_bytes().as_ref()],
        bump,
        seeds::program = PM_AMM_ID,
    )]
    pub pm_market: UncheckedAccount<'info>,
    /// CHECK: checked by pm-AMM.
    pub collateral_mint: UncheckedAccount<'info>,
    /// CHECK: created by pm-AMM.
    #[account(mut)]
    pub yes_mint: UncheckedAccount<'info>,
    /// CHECK: created by pm-AMM.
    #[account(mut)]
    pub no_mint: UncheckedAccount<'info>,
    /// CHECK: created by pm-AMM.
    #[account(mut)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: created by Metaplex via pm-AMM.
    #[account(mut)]
    pub yes_metadata: UncheckedAccount<'info>,
    /// CHECK: created by Metaplex via pm-AMM.
    #[account(mut)]
    pub no_metadata: UncheckedAccount<'info>,
    /// CHECK: address checked.
    #[account(address = TOKEN_METADATA_ID)]
    pub token_metadata_program: UncheckedAccount<'info>,
    /// CHECK: address checked.
    #[account(address = PM_AMM_ID)]
    pub pm_amm_program: UncheckedAccount<'info>,
    /// CHECK: address checked.
    #[account(address = TOKEN_PROGRAM_ID)]
    pub token_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct Observe<'info> {
    #[account(mut)]
    pub question: Box<Account<'info, Question>>,
    /// CHECK: key compared with question.target in handler.
    pub target: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Settle<'info> {
    #[account(mut)]
    pub question: Box<Account<'info, Question>>,
    /// CHECK: PDA checked by seeds.
    #[account(mut, seeds = [RESOLVER_SEED, question.key().as_ref()], bump = question.resolver_bump)]
    pub resolver: UncheckedAccount<'info>,
    /// CHECK: must be the question's pm-AMM market; pm-AMM checks authority.
    #[account(mut, address = question.pm_market)]
    pub pm_market: UncheckedAccount<'info>,
    /// CHECK: receives the resolver's leftover rent.
    #[account(mut, address = question.creator)]
    pub creator: UncheckedAccount<'info>,
    /// CHECK: address checked.
    #[account(address = PM_AMM_ID)]
    pub pm_amm_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SweepFees<'info> {
    pub question: Box<Account<'info, Question>>,
    /// CHECK: PDA checked by seeds.
    #[account(seeds = [RESOLVER_SEED, question.key().as_ref()], bump = question.resolver_bump)]
    pub resolver: UncheckedAccount<'info>,
    #[account(mut, token::authority = resolver)]
    pub resolver_collateral: Account<'info, anchor_spl::token::TokenAccount>,
    #[account(
        mut,
        token::authority = question.creator,
        token::mint = resolver_collateral.mint,
    )]
    pub creator_collateral: Account<'info, anchor_spl::token::TokenAccount>,
    pub token_program: Program<'info, anchor_spl::token::Token>,
}

#[account]
pub struct Question {
    pub creator: Pubkey,
    pub market_id: u64,
    pub pm_market: Pubkey,
    pub target: Pubkey,
    pub expected_owner: Pubkey,
    pub kind: u8,
    pub offset: u32,
    pub min_data_len: u32,
    pub check_discriminator: bool,
    pub discriminator: [u8; 8],
    pub comparator: u8,
    pub threshold: i128,
    pub end_ts: i64,
    pub gap_slots: u64,
    pub created_ts: i64,
    pub opening_value: i128,
    pub obs_count: u8,
    pub obs_values: [i128; OBSERVATIONS],
    pub obs_slots: [u64; OBSERVATIONS],
    pub obs_ts: [i64; OBSERVATIONS],
    pub settled: bool,
    pub outcome: u8, // 0 open, 1 YES, 2 NO
    pub final_value: i128,
    pub bump: u8,
    pub resolver_bump: u8,
    pub title: [u8; 160],
}

impl Question {
    pub const LEN: usize = 32 + 8 + 32 + 32 + 32 + 1 + 4 + 4 + 1 + 8 + 1 + 16 + 8 + 8 + 8 + 16
        + 1 + 16 * OBSERVATIONS + 8 * OBSERVATIONS + 8 * OBSERVATIONS + 1 + 1 + 16 + 1 + 1 + 160;
}

#[event]
pub struct QuestionCreated {
    pub question: Pubkey,
    pub pm_market: Pubkey,
    pub target: Pubkey,
    pub opening_value: i128,
    pub threshold: i128,
    pub comparator: u8,
    pub end_ts: i64,
}

#[event]
pub struct Observed {
    pub question: Pubkey,
    pub index: u8,
    pub value: i128,
    pub slot: u64,
}

#[event]
pub struct Settled {
    pub question: Pubkey,
    pub median: i128,
    pub threshold: i128,
    pub yes: bool,
}

#[error_code]
pub enum OracleError {
    #[msg("Deadline must be at least 5 minutes away")]
    BadDeadline,
    #[msg("Observation gap out of range")]
    BadGap,
    #[msg("Resolver funding out of range")]
    BadFunding,
    #[msg("Name must be 1-64 bytes, title at most 160")]
    BadName,
    #[msg("Unknown value kind")]
    BadKind,
    #[msg("Unknown comparator")]
    BadComparator,
    #[msg("Target account is not owned by the expected program")]
    WrongOwner,
    #[msg("Target account data does not match the expected layout")]
    LayoutMismatch,
    #[msg("Wrong target account")]
    WrongTarget,
    #[msg("Question already settled")]
    AlreadySettled,
    #[msg("Deadline not reached")]
    TooEarly,
    #[msg("All observations already recorded")]
    EnoughObservations,
    #[msg("Observation gap not reached yet")]
    GapNotReached,
    #[msg("Three observations are needed before settling")]
    NeedObservations,
    #[msg("No fees to sweep")]
    NothingToSweep,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn median_and_compare() {
        assert_eq!(median3([5, 1, 9]), 5);
        assert_eq!(median3([7, 7, 1]), 7);
        assert!(Comparator::Gte.eval(10, 10));
        assert!(!Comparator::Gt.eval(10, 10));
        assert!(Comparator::Lt.eval(-1, 0));
    }

    #[test]
    fn question_len_matches_serialization() {
        let q = Question {
            creator: Pubkey::default(),
            market_id: 0,
            pm_market: Pubkey::default(),
            target: Pubkey::default(),
            expected_owner: Pubkey::default(),
            kind: 0,
            offset: 0,
            min_data_len: 0,
            check_discriminator: false,
            discriminator: [0; 8],
            comparator: 0,
            threshold: 0,
            end_ts: 0,
            gap_slots: 0,
            created_ts: 0,
            opening_value: 0,
            obs_count: 0,
            obs_values: [0; 3],
            obs_slots: [0; 3],
            obs_ts: [0; 3],
            settled: false,
            outcome: 0,
            final_value: 0,
            bump: 0,
            resolver_bump: 0,
            title: [0; 160],
        };
        assert_eq!({ let mut v = Vec::new(); q.serialize(&mut v).unwrap(); v.len() }, Question::LEN);
    }
}
