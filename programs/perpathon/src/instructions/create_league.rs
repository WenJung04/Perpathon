use anchor_lang::{
    prelude::*,
    system_program::{self, Transfer},
};
use anchor_spl::{
    associated_token::AssociatedToken,
    token::{Mint, Token, TokenAccount},
};

use crate::{
    constants::{
        LEAGUE_SEED, MARKET_AUTH_SEED, MAX_CHECKPOINTS, MAX_CHECKPOINT_INTERVAL_SECS,
        MAX_CREATOR_FEE_BPS, MAX_CUT_BPS, MAX_LEVERAGE, MAX_MAINT_TIMES_LEVERAGE,
        MAX_START_DELAY_SECS, MIN_CHECKPOINT_INTERVAL_SECS,
    },
    errors::PerpathonError,
    state::{League, REGISTRATION},
};

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct CreateLeagueParams {
    /// Distinguishes this creator's leagues (part of the league PDA).
    pub league_id: u64,
    /// Buy-in per player, in mint base units.
    pub buy_in: u64,
    pub start_ts: i64,
    pub checkpoint_interval: i64,
    pub num_checkpoints: u8,
    pub cut_bps: u16,
    pub max_leverage: u16,
    pub maint_bps: u16,
    pub creator_fee_bps: u16,
    /// SOL moved to the `market_authority` PDA to pay for spectator markets.
    pub market_budget_lamports: u64,
}

impl CreateLeagueParams {
    /// Every failure is `InvalidParams`. `min_budget_lamports` is the rent
    /// floor of the data-less `market_authority` account: a smaller non-zero
    /// transfer would be rejected by the system program.
    pub fn validate(&self, now: i64, min_budget_lamports: u64) -> Result<()> {
        let maint_within_leverage = u32::from(self.maint_bps)
            .checked_mul(u32::from(self.max_leverage))
            .is_some_and(|product| product <= MAX_MAINT_TIMES_LEVERAGE);
        let valid = self.start_ts > now
            && self.start_ts <= now.saturating_add(MAX_START_DELAY_SECS)
            && (MIN_CHECKPOINT_INTERVAL_SECS..=MAX_CHECKPOINT_INTERVAL_SECS)
                .contains(&self.checkpoint_interval)
            && (1..=MAX_CHECKPOINTS).contains(&self.num_checkpoints)
            && (1..=MAX_CUT_BPS).contains(&self.cut_bps)
            && (1..=MAX_LEVERAGE).contains(&self.max_leverage)
            && maint_within_leverage
            && self.creator_fee_bps <= MAX_CREATOR_FEE_BPS
            && self.buy_in > 0
            && (self.market_budget_lamports == 0
                || self.market_budget_lamports >= min_budget_lamports);
        require!(valid, PerpathonError::InvalidParams);
        Ok(())
    }
}

#[derive(Accounts)]
#[instruction(params: CreateLeagueParams)]
pub struct CreateLeague<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(
        init,
        payer = creator,
        space = League::SPACE,
        seeds = [LEAGUE_SEED, creator.key().as_ref(), &params.league_id.to_le_bytes()],
        bump,
    )]
    pub league: AccountLoader<'info, League>,
    /// Data-less PDA that will sign the pm-AMM calls; receives the SOL budget.
    #[account(mut, seeds = [MARKET_AUTH_SEED, league.key().as_ref()], bump)]
    pub market_authority: SystemAccount<'info>,
    pub mint: Account<'info, Mint>,
    /// Holds the pot: the league PDA's associated token account.
    #[account(
        init,
        payer = creator,
        associated_token::mint = mint,
        associated_token::authority = league,
    )]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handle_create_league(ctx: Context<CreateLeague>, params: CreateLeagueParams) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    params.validate(now, Rent::get()?.minimum_balance(0))?;

    if params.market_budget_lamports > 0 {
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.key(),
                Transfer {
                    from: ctx.accounts.creator.to_account_info(),
                    to: ctx.accounts.market_authority.to_account_info(),
                },
            ),
            params.market_budget_lamports,
        )?;
    }

    let mut league = ctx.accounts.league.load_init()?;
    league.creator = ctx.accounts.creator.key();
    league.mint = ctx.accounts.mint.key();
    league.league_id = params.league_id;
    league.buy_in = params.buy_in;
    league.start_ts = params.start_ts;
    league.checkpoint_interval = params.checkpoint_interval;
    league.num_checkpoints = params.num_checkpoints;
    league.cut_bps = params.cut_bps;
    league.max_leverage = params.max_leverage;
    league.maint_bps = params.maint_bps;
    league.creator_fee_bps = params.creator_fee_bps;
    league.status = REGISTRATION;
    league.bump = ctx.bumps.league;
    league.auth_bump = ctx.bumps.market_authority;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_000;
    const RENT_FLOOR: u64 = 890_880;
    const DAY: i64 = 86_400;

    type Mutation = fn(&mut CreateLeagueParams);

    fn valid() -> CreateLeagueParams {
        CreateLeagueParams {
            league_id: 1,
            buy_in: 10_000_000,
            start_ts: NOW + 1,
            checkpoint_interval: 60,
            num_checkpoints: 4,
            cut_bps: 2_500,
            max_leverage: 20,
            maint_bps: 500,
            creator_fee_bps: 500,
            market_budget_lamports: 0,
        }
    }

    fn is_invalid(params: &CreateLeagueParams) -> bool {
        let err = params.validate(NOW, RENT_FLOOR).unwrap_err();
        err == PerpathonError::InvalidParams.into()
    }

    #[test]
    fn defaults_and_limits_are_valid() {
        assert!(valid().validate(NOW, RENT_FLOOR).is_ok());
        let limits = CreateLeagueParams {
            start_ts: NOW + 30 * DAY,
            checkpoint_interval: 7 * DAY,
            num_checkpoints: 10,
            cut_bps: 5_000,
            max_leverage: 50,
            maint_bps: 200,
            creator_fee_bps: 2_000,
            market_budget_lamports: RENT_FLOOR,
            ..valid()
        };
        assert!(limits.validate(NOW, RENT_FLOOR).is_ok());
    }

    #[test]
    fn each_rule_rejects_just_past_its_limit() {
        let cases: &[(&str, Mutation)] = &[
            ("start_ts not in the future", |p| p.start_ts = NOW),
            ("start_ts more than 30 days out", |p| {
                p.start_ts = NOW + 30 * DAY + 1
            }),
            ("interval below 60 s", |p| p.checkpoint_interval = 59),
            ("interval above 7 days", |p| {
                p.checkpoint_interval = 7 * DAY + 1
            }),
            ("zero checkpoints", |p| p.num_checkpoints = 0),
            ("more than 10 checkpoints", |p| p.num_checkpoints = 11),
            ("zero cut", |p| p.cut_bps = 0),
            ("cut above 50%", |p| p.cut_bps = 5_001),
            ("zero leverage", |p| p.max_leverage = 0),
            ("leverage above 50x", |p| p.max_leverage = 51),
            // 500 bps x 21 = 10_500 > 10_000
            ("maintenance x leverage over 10_000", |p| {
                p.max_leverage = 21
            }),
            ("maintenance 501 bps at 20x", |p| p.maint_bps = 501),
            ("maintenance x leverage beyond u16 range", |p| {
                p.maint_bps = u16::MAX;
                p.max_leverage = 50;
            }),
            ("creator fee above 20%", |p| p.creator_fee_bps = 2_001),
            ("zero buy-in", |p| p.buy_in = 0),
            ("budget below the rent floor", |p| {
                p.market_budget_lamports = RENT_FLOOR - 1
            }),
        ];
        for (name, mutate) in cases {
            let mut params = valid();
            mutate(&mut params);
            assert!(is_invalid(&params), "{name} must be rejected");
        }
    }
}
