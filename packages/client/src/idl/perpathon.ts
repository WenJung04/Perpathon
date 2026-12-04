/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/perpathon.json`.
 */
export type Perpathon = {
  "address": "2GzUApfadEVe7pDQsm4we1oKt2r6HkgdSMkAQiYA3pVq",
  "metadata": {
    "name": "perpathon",
    "version": "0.1.0",
    "spec": "0.1.0",
    "description": "Created with Anchor"
  },
  "instructions": [
    {
      "name": "claim",
      "docs": [
        "Pays the signer their share of a finished league's pot, or refunds",
        "their buy-in if the league was cancelled. Once per player."
      ],
      "discriminator": [
        62,
        198,
        214,
        193,
        213,
        159,
        108,
        210
      ],
      "accounts": [
        {
          "name": "player",
          "signer": true
        },
        {
          "name": "league",
          "writable": true
        },
        {
          "name": "mint",
          "relations": [
            "league"
          ]
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "account",
                "path": "league"
              },
              {
                "kind": "const",
                "value": [
                  6,
                  221,
                  246,
                  225,
                  215,
                  101,
                  161,
                  147,
                  217,
                  203,
                  225,
                  70,
                  206,
                  235,
                  121,
                  172,
                  28,
                  180,
                  133,
                  237,
                  95,
                  91,
                  55,
                  145,
                  58,
                  140,
                  245,
                  133,
                  126,
                  255,
                  0,
                  169
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ],
            "program": {
              "kind": "const",
              "value": [
                140,
                151,
                37,
                143,
                78,
                36,
                137,
                241,
                187,
                61,
                16,
                41,
                20,
                142,
                13,
                131,
                11,
                90,
                19,
                153,
                218,
                255,
                16,
                132,
                4,
                142,
                123,
                216,
                219,
                233,
                248,
                89
              ]
            }
          }
        },
        {
          "name": "playerToken",
          "writable": true
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        }
      ],
      "args": []
    },
    {
      "name": "claimCreatorFee",
      "docs": [
        "Pays the creator their fee from a finished league's pot, once."
      ],
      "discriminator": [
        26,
        97,
        138,
        203,
        132,
        171,
        141,
        252
      ],
      "accounts": [
        {
          "name": "creator",
          "signer": true,
          "relations": [
            "league"
          ]
        },
        {
          "name": "league",
          "writable": true
        },
        {
          "name": "mint",
          "relations": [
            "league"
          ]
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "account",
                "path": "league"
              },
              {
                "kind": "const",
                "value": [
                  6,
                  221,
                  246,
                  225,
                  215,
                  101,
                  161,
                  147,
                  217,
                  203,
                  225,
                  70,
                  206,
                  235,
                  121,
                  172,
                  28,
                  180,
                  133,
                  237,
                  95,
                  91,
                  55,
                  145,
                  58,
                  140,
                  245,
                  133,
                  126,
                  255,
                  0,
                  169
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ],
            "program": {
              "kind": "const",
              "value": [
                140,
                151,
                37,
                143,
                78,
                36,
                137,
                241,
                187,
                61,
                16,
                41,
                20,
                142,
                13,
                131,
                11,
                90,
                19,
                153,
                218,
                255,
                16,
                132,
                4,
                142,
                123,
                216,
                219,
                233,
                248,
                89
              ]
            }
          }
        },
        {
          "name": "creatorToken",
          "writable": true
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        }
      ],
      "args": []
    },
    {
      "name": "createLeague",
      "docs": [
        "Creates a league and its vault; the creator pays rent and may fund the",
        "`market_authority` PDA with SOL for spectator markets."
      ],
      "discriminator": [
        129,
        229,
        70,
        201,
        64,
        57,
        180,
        164
      ],
      "accounts": [
        {
          "name": "creator",
          "writable": true,
          "signer": true
        },
        {
          "name": "league",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  108,
                  101,
                  97,
                  103,
                  117,
                  101
                ]
              },
              {
                "kind": "account",
                "path": "creator"
              },
              {
                "kind": "arg",
                "path": "params.leagueId"
              }
            ]
          }
        },
        {
          "name": "marketAuthority",
          "docs": [
            "Data-less PDA that will sign the pm-AMM calls; receives the SOL budget."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  107,
                  116,
                  95,
                  97,
                  117,
                  116,
                  104
                ]
              },
              {
                "kind": "account",
                "path": "league"
              }
            ]
          }
        },
        {
          "name": "mint"
        },
        {
          "name": "vault",
          "docs": [
            "Holds the pot: the league PDA's associated token account."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "account",
                "path": "league"
              },
              {
                "kind": "const",
                "value": [
                  6,
                  221,
                  246,
                  225,
                  215,
                  101,
                  161,
                  147,
                  217,
                  203,
                  225,
                  70,
                  206,
                  235,
                  121,
                  172,
                  28,
                  180,
                  133,
                  237,
                  95,
                  91,
                  55,
                  145,
                  58,
                  140,
                  245,
                  133,
                  126,
                  255,
                  0,
                  169
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ],
            "program": {
              "kind": "const",
              "value": [
                140,
                151,
                37,
                143,
                78,
                36,
                137,
                241,
                187,
                61,
                16,
                41,
                20,
                142,
                13,
                131,
                11,
                90,
                19,
                153,
                218,
                255,
                16,
                132,
                4,
                142,
                123,
                216,
                219,
                233,
                248,
                89
              ]
            }
          }
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "associatedTokenProgram",
          "address": "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "params",
          "type": {
            "defined": {
              "name": "createLeagueParams"
            }
          }
        }
      ]
    },
    {
      "name": "createSpectatorMarket",
      "docs": [
        "Creator only, in registration or live: creates the pm-AMM market \"will",
        "the player in `slot` survive to the finish?\" for a featured slot",
        "(`slot < MAX_FEATURED`) whose player is still alive, by CPI signed by",
        "the `market_authority` PDA,",
        "which pays the rent. It closes at the league's expected end."
      ],
      "discriminator": [
        217,
        215,
        64,
        72,
        70,
        105,
        81,
        120
      ],
      "accounts": [
        {
          "name": "creator",
          "signer": true,
          "relations": [
            "league"
          ]
        },
        {
          "name": "league",
          "writable": true
        },
        {
          "name": "marketAuthority",
          "docs": [
            "Data-less PDA: the market's authority and rent payer."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  107,
                  116,
                  95,
                  97,
                  117,
                  116,
                  104
                ]
              },
              {
                "kind": "account",
                "path": "league"
              }
            ]
          }
        },
        {
          "name": "market",
          "writable": true
        },
        {
          "name": "collateralMint",
          "docs": [
            "checks that it is a mint."
          ]
        },
        {
          "name": "yesMint",
          "writable": true
        },
        {
          "name": "noMint",
          "writable": true
        },
        {
          "name": "pmVault",
          "docs": [
            "`[\"vault\", market]`."
          ],
          "writable": true
        },
        {
          "name": "yesMetadata",
          "writable": true
        },
        {
          "name": "noMetadata",
          "writable": true
        },
        {
          "name": "tokenMetadataProgram",
          "address": "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "rent",
          "address": "SysvarRent111111111111111111111111111111111"
        },
        {
          "name": "pmAmmProgram",
          "address": "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"
        }
      ],
      "args": [
        {
          "name": "slot",
          "type": "u8"
        },
        {
          "name": "marketId",
          "type": "u64"
        },
        {
          "name": "initialPriceBps",
          "type": "u16"
        }
      ]
    },
    {
      "name": "joinLeague",
      "docs": [
        "Takes one buy-in into the vault and seats the player with starting chips."
      ],
      "discriminator": [
        32,
        4,
        179,
        25,
        65,
        34,
        15,
        127
      ],
      "accounts": [
        {
          "name": "player",
          "writable": true,
          "signer": true
        },
        {
          "name": "league",
          "writable": true
        },
        {
          "name": "mint",
          "relations": [
            "league"
          ]
        },
        {
          "name": "playerToken",
          "writable": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "account",
                "path": "league"
              },
              {
                "kind": "const",
                "value": [
                  6,
                  221,
                  246,
                  225,
                  215,
                  101,
                  161,
                  147,
                  217,
                  203,
                  225,
                  70,
                  206,
                  235,
                  121,
                  172,
                  28,
                  180,
                  133,
                  237,
                  95,
                  91,
                  55,
                  145,
                  58,
                  140,
                  245,
                  133,
                  126,
                  255,
                  0,
                  169
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ],
            "program": {
              "kind": "const",
              "value": [
                140,
                151,
                37,
                143,
                78,
                36,
                137,
                241,
                187,
                61,
                16,
                41,
                20,
                142,
                13,
                131,
                11,
                90,
                19,
                153,
                218,
                255,
                16,
                132,
                4,
                142,
                123,
                216,
                219,
                233,
                248,
                89
              ]
            }
          }
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        }
      ],
      "args": []
    },
    {
      "name": "liquidate",
      "docs": [
        "Permissionless: eliminates a player whose equity is below the",
        "maintenance margin at the current Pyth marks. `price_message` as in",
        "`trade`; the cranker pays the Pro fee. The price must be at most 5 s",
        "old and not behind the newest price the league has used."
      ],
      "discriminator": [
        223,
        179,
        226,
        125,
        48,
        46,
        39,
        74
      ],
      "accounts": [
        {
          "name": "cranker",
          "docs": [
            "Pays the Pyth Pro verification fee, hence writable."
          ],
          "writable": true,
          "signer": true
        },
        {
          "name": "league",
          "writable": true
        },
        {
          "name": "pythProProgram",
          "docs": [
            "verified by CPI to it (see `price.rs`)."
          ],
          "address": "pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt"
        },
        {
          "name": "pythProStorage",
          "docs": [
            "checks it too."
          ],
          "address": "3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL"
        },
        {
          "name": "pythProTreasury",
          "writable": true,
          "address": "opsLibxVY7Vz5eYMmSfX8cLFCFVYTtH6fr6MiifMpA7"
        },
        {
          "name": "instructionsSysvar",
          "address": "Sysvar1nstructions1111111111111111111111111"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "slot",
          "type": "u8"
        },
        {
          "name": "priceMessage",
          "type": "bytes"
        }
      ]
    },
    {
      "name": "resolveSpectatorMarket",
      "docs": [
        "Permissionless: settles the spectator market of `slot` from league",
        "state, YES if the player survived a FINISHED league, otherwise NO (a",
        "CANCELLED league settles NO)."
      ],
      "discriminator": [
        242,
        247,
        135,
        251,
        169,
        202,
        216,
        123
      ],
      "accounts": [
        {
          "name": "cranker",
          "signer": true
        },
        {
          "name": "league"
        },
        {
          "name": "marketAuthority",
          "docs": [
            "Data-less PDA: the market's authority."
          ],
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  107,
                  116,
                  95,
                  97,
                  117,
                  116,
                  104
                ]
              },
              {
                "kind": "account",
                "path": "league"
              }
            ]
          }
        },
        {
          "name": "market",
          "docs": [
            "pm-AMM checks that it is a market whose authority signed."
          ],
          "writable": true
        },
        {
          "name": "pmAmmProgram",
          "address": "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"
        }
      ],
      "args": [
        {
          "name": "slot",
          "type": "u8"
        }
      ]
    },
    {
      "name": "runCheckpoint",
      "docs": [
        "Permissionless: once a stage is over, liquidates players below",
        "maintenance margin, cuts the idle and the bottom of the active, and",
        "starts the next stage. The last checkpoint finishes the league.",
        "`price_message` as in `trade`; the cranker pays the Pro fee. The price",
        "must be at most 5 s old, not behind the newest price the league has",
        "used, and from the checkpoint's deadline on."
      ],
      "discriminator": [
        147,
        30,
        13,
        247,
        10,
        71,
        132,
        145
      ],
      "accounts": [
        {
          "name": "cranker",
          "docs": [
            "Pays the Pyth Pro verification fee, hence writable."
          ],
          "writable": true,
          "signer": true
        },
        {
          "name": "league",
          "writable": true
        },
        {
          "name": "pythProProgram",
          "docs": [
            "verified by CPI to it (see `price.rs`)."
          ],
          "address": "pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt"
        },
        {
          "name": "pythProStorage",
          "docs": [
            "checks it too."
          ],
          "address": "3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL"
        },
        {
          "name": "pythProTreasury",
          "writable": true,
          "address": "opsLibxVY7Vz5eYMmSfX8cLFCFVYTtH6fr6MiifMpA7"
        },
        {
          "name": "instructionsSysvar",
          "address": "Sysvar1nstructions1111111111111111111111111"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "priceMessage",
          "type": "bytes"
        }
      ]
    },
    {
      "name": "startLeague",
      "docs": [
        "Permissionless: goes live with enough players after `start_ts`,",
        "otherwise cancels the league."
      ],
      "discriminator": [
        78,
        99,
        202,
        139,
        86,
        84,
        47,
        32
      ],
      "accounts": [
        {
          "name": "league",
          "writable": true
        }
      ],
      "args": []
    },
    {
      "name": "sweepMarketAuthority",
      "docs": [
        "Creator only: pays the creator what the `market_authority` PDA holds.",
        "The whole balance of `source` (the PDA's token account that collects",
        "the pm-AMM creator fees) moves in any status; all of the PDA's SOL",
        "moves only once the league is FINISHED or CANCELLED (before that it",
        "pays for spectator markets, and stays). Settling markets needs no SOL."
      ],
      "discriminator": [
        196,
        237,
        30,
        93,
        115,
        124,
        9,
        10
      ],
      "accounts": [
        {
          "name": "creator",
          "docs": [
            "Receives the SOL."
          ],
          "writable": true,
          "signer": true,
          "relations": [
            "league"
          ]
        },
        {
          "name": "league"
        },
        {
          "name": "marketAuthority",
          "docs": [
            "Data-less PDA: signs both transfers."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  107,
                  116,
                  95,
                  97,
                  117,
                  116,
                  104
                ]
              },
              {
                "kind": "account",
                "path": "league"
              }
            ]
          }
        },
        {
          "name": "mint",
          "relations": [
            "league"
          ]
        },
        {
          "name": "source",
          "docs": [
            "The market authority's token account that collects the fees (its",
            "associated mUSDC account). Omit it to sweep only SOL."
          ],
          "writable": true,
          "optional": true
        },
        {
          "name": "creatorToken",
          "docs": [
            "Receives the fees."
          ],
          "writable": true
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "trade",
      "docs": [
        "Fills `size_delta` (signed, base asset e6) of a market at its Pyth mark,",
        "settling realised PnL and the taker fee in cash, if the fill is at",
        "least `MIN_TRADE_NOTIONAL_E6` of notional and the player stays within",
        "the league's maximum leverage. The fill counts towards the player's",
        "traded notional for the stage.",
        "",
        "`price_message` is a Pyth Pro update (`solana` format) for SOL, BTC",
        "and ETH. The instruction just before this one must be the ed25519",
        "program's verification of it, in place in this instruction's data",
        "(see `price.rs`). The player pays the Pro fee. The price may be up to",
        "10 s old and up to 10 s behind the newest price the league has used."
      ],
      "discriminator": [
        178,
        144,
        26,
        216,
        241,
        187,
        206,
        130
      ],
      "accounts": [
        {
          "name": "player",
          "docs": [
            "Pays the Pyth Pro verification fee, hence writable."
          ],
          "writable": true,
          "signer": true
        },
        {
          "name": "league",
          "writable": true
        },
        {
          "name": "pythProProgram",
          "docs": [
            "verified by CPI to it (see `price.rs`)."
          ],
          "address": "pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt"
        },
        {
          "name": "pythProStorage",
          "docs": [
            "checks it too."
          ],
          "address": "3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL"
        },
        {
          "name": "pythProTreasury",
          "writable": true,
          "address": "opsLibxVY7Vz5eYMmSfX8cLFCFVYTtH6fr6MiifMpA7"
        },
        {
          "name": "instructionsSysvar",
          "address": "Sysvar1nstructions1111111111111111111111111"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "marketIndex",
          "type": "u8"
        },
        {
          "name": "sizeDelta",
          "type": "i64"
        },
        {
          "name": "priceMessage",
          "type": "bytes"
        }
      ]
    }
  ],
  "accounts": [
    {
      "name": "league",
      "discriminator": [
        65,
        23,
        216,
        206,
        217,
        174,
        87,
        182
      ]
    }
  ],
  "events": [
    {
      "name": "checkpointEvent",
      "discriminator": [
        54,
        237,
        169,
        161,
        81,
        0,
        202,
        205
      ]
    },
    {
      "name": "claimEvent",
      "discriminator": [
        93,
        15,
        70,
        170,
        48,
        140,
        212,
        219
      ]
    },
    {
      "name": "liquidationEvent",
      "discriminator": [
        3,
        13,
        21,
        93,
        173,
        136,
        72,
        144
      ]
    },
    {
      "name": "tradeEvent",
      "discriminator": [
        189,
        219,
        127,
        211,
        78,
        230,
        97,
        238
      ]
    }
  ],
  "errors": [
    {
      "code": 6000,
      "name": "stalePrice",
      "msg": "Oracle price is older than the maximum allowed age"
    },
    {
      "code": 6001,
      "name": "wrongPriceFeed",
      "msg": "Price account does not match the expected feed"
    },
    {
      "code": 6002,
      "name": "alreadyJoined",
      "msg": "Wallet has already joined this league"
    },
    {
      "code": 6003,
      "name": "leagueFull",
      "msg": "League is full"
    },
    {
      "code": 6004,
      "name": "registrationClosed",
      "msg": "Registration is closed"
    },
    {
      "code": 6005,
      "name": "notLive",
      "msg": "League is not live"
    },
    {
      "code": 6006,
      "name": "stageClosed",
      "msg": "The current stage is closed for trading"
    },
    {
      "code": 6007,
      "name": "checkpointNotDue",
      "msg": "Checkpoint is not due yet"
    },
    {
      "code": 6008,
      "name": "notAlive",
      "msg": "Player is not alive"
    },
    {
      "code": 6009,
      "name": "notLiquidatable",
      "msg": "Player is not liquidatable"
    },
    {
      "code": 6010,
      "name": "marginExceeded",
      "msg": "Trade exceeds the maximum leverage"
    },
    {
      "code": 6011,
      "name": "zeroSize",
      "msg": "Trade size must be non-zero"
    },
    {
      "code": 6012,
      "name": "alreadyClaimed",
      "msg": "Payout already claimed"
    },
    {
      "code": 6013,
      "name": "nothingToClaim",
      "msg": "Nothing to claim"
    },
    {
      "code": 6014,
      "name": "invalidParams",
      "msg": "Invalid league parameters"
    },
    {
      "code": 6015,
      "name": "notFinished",
      "msg": "League is not finished"
    },
    {
      "code": 6016,
      "name": "notFeatured",
      "msg": "Player is not featured"
    },
    {
      "code": 6017,
      "name": "marketExists",
      "msg": "Spectator market already exists"
    },
    {
      "code": 6018,
      "name": "mathOverflow",
      "msg": "Arithmetic overflow"
    },
    {
      "code": 6019,
      "name": "unauthorized",
      "msg": "Unauthorized"
    },
    {
      "code": 6020,
      "name": "tooEarly",
      "msg": "League has not reached its start time"
    },
    {
      "code": 6021,
      "name": "alreadyStarted",
      "msg": "League has already started"
    },
    {
      "code": 6022,
      "name": "invalidPrice",
      "msg": "Oracle price is not positive"
    },
    {
      "code": 6023,
      "name": "wrongMarket",
      "msg": "Market is not this player's spectator market"
    },
    {
      "code": 6024,
      "name": "tradeTooSmall",
      "msg": "Trade notional is below the minimum"
    },
    {
      "code": 6025,
      "name": "invalidPriceMessage",
      "msg": "Price message is malformed or has no ed25519 verify instruction before it"
    }
  ],
  "types": [
    {
      "name": "checkpointEvent",
      "docs": [
        "A checkpoint by `run_checkpoint`."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "league",
            "type": "pubkey"
          },
          {
            "name": "index",
            "docs": [
              "0-based index of the checkpoint: the `out_at_checkpoint` of the",
              "players it removed."
            ],
            "type": "u8"
          },
          {
            "name": "marks",
            "docs": [
              "The marks it used, e6, indexed by market."
            ],
            "type": {
              "array": [
                "i64",
                3
              ]
            }
          },
          {
            "name": "cut",
            "docs": [
              "Slots cut."
            ],
            "type": "bytes"
          },
          {
            "name": "liquidated",
            "docs": [
              "Slots liquidated by its margin sweep."
            ],
            "type": "bytes"
          },
          {
            "name": "finished",
            "docs": [
              "It was the last checkpoint: the league is FINISHED."
            ],
            "type": "bool"
          }
        ]
      }
    },
    {
      "name": "claimEvent",
      "docs": [
        "A payout or refund taken by `claim`."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "league",
            "type": "pubkey"
          },
          {
            "name": "player",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "docs": [
              "In base units of the league's mint."
            ],
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "createLeagueParams",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "leagueId",
            "docs": [
              "Distinguishes this creator's leagues (part of the league PDA)."
            ],
            "type": "u64"
          },
          {
            "name": "buyIn",
            "docs": [
              "Buy-in per player, in mint base units."
            ],
            "type": "u64"
          },
          {
            "name": "startTs",
            "type": "i64"
          },
          {
            "name": "checkpointInterval",
            "type": "i64"
          },
          {
            "name": "numCheckpoints",
            "type": "u8"
          },
          {
            "name": "cutBps",
            "type": "u16"
          },
          {
            "name": "maxLeverage",
            "type": "u16"
          },
          {
            "name": "maintBps",
            "type": "u16"
          },
          {
            "name": "creatorFeeBps",
            "type": "u16"
          },
          {
            "name": "marketBudgetLamports",
            "docs": [
              "SOL moved to the `market_authority` PDA to pay for spectator markets."
            ],
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "league",
      "serialization": "bytemuck",
      "repr": {
        "kind": "c"
      },
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "creator",
            "type": "pubkey"
          },
          {
            "name": "mint",
            "type": "pubkey"
          },
          {
            "name": "leagueId",
            "type": "u64"
          },
          {
            "name": "buyIn",
            "docs": [
              "Buy-in per player, in mint base units."
            ],
            "type": "u64"
          },
          {
            "name": "startTs",
            "docs": [
              "Registration closes and the league can start at this time."
            ],
            "type": "i64"
          },
          {
            "name": "checkpointInterval",
            "docs": [
              "Length of every trading stage, in seconds."
            ],
            "type": "i64"
          },
          {
            "name": "stageStartTs",
            "docs": [
              "When the current trading stage began: the time `start_league` made the",
              "league LIVE, then the time of each checkpoint. The next checkpoint is",
              "due `checkpoint_interval` later, so a late start or a late crank delays",
              "the stages that follow instead of shortening them. 0 until LIVE."
            ],
            "type": "i64"
          },
          {
            "name": "pot",
            "docs": [
              "Total buy-ins collected."
            ],
            "type": "u64"
          },
          {
            "name": "totalFinalEquity",
            "docs": [
              "Sum of survivors' `final_equity`, e6 (set at FINISHED)."
            ],
            "type": "u64"
          },
          {
            "name": "tradeCount",
            "type": "u64"
          },
          {
            "name": "volumeNotional",
            "docs": [
              "Cumulative traded notional, e6."
            ],
            "type": "u64"
          },
          {
            "name": "cutBps",
            "docs": [
              "Share of alive players cut at each checkpoint, in basis points."
            ],
            "type": "u16"
          },
          {
            "name": "maxLeverage",
            "type": "u16"
          },
          {
            "name": "maintBps",
            "docs": [
              "Maintenance margin as basis points of notional."
            ],
            "type": "u16"
          },
          {
            "name": "creatorFeeBps",
            "docs": [
              "Creator's share of the pot, in basis points."
            ],
            "type": "u16"
          },
          {
            "name": "numCheckpoints",
            "type": "u8"
          },
          {
            "name": "checkpointsDone",
            "type": "u8"
          },
          {
            "name": "status",
            "type": "u8"
          },
          {
            "name": "playerCount",
            "type": "u8"
          },
          {
            "name": "bump",
            "type": "u8"
          },
          {
            "name": "authBump",
            "docs": [
              "Bump of the `market_authority` PDA."
            ],
            "type": "u8"
          },
          {
            "name": "creatorFeeClaimed",
            "type": "u8"
          },
          {
            "name": "pad",
            "type": {
              "array": [
                "u8",
                1
              ]
            }
          },
          {
            "name": "lastPriceTsUs",
            "docs": [
              "Timestamp of the newest Pyth Pro price the league has used, in",
              "microseconds. A trade's price may trail it by `TRADE_GRACE_US`; a",
              "liquidation's or checkpoint's may not trail it at all. Carved out of",
              "`_reserved`, so leagues created before it read 0."
            ],
            "type": "i64"
          },
          {
            "name": "reserved",
            "docs": [
              "Zeroed space for fields added later, so leagues already on chain keep",
              "a valid layout."
            ],
            "type": {
              "array": [
                "u8",
                248
              ]
            }
          },
          {
            "name": "players",
            "type": {
              "array": [
                {
                  "defined": {
                    "name": "playerSlot"
                  }
                },
                48
              ]
            }
          }
        ]
      }
    },
    {
      "name": "liquidationEvent",
      "docs": [
        "A player eliminated by `liquidate`. A checkpoint's own margin sweep is",
        "reported in `CheckpointEvent::liquidated` instead."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "league",
            "type": "pubkey"
          },
          {
            "name": "player",
            "type": "pubkey"
          },
          {
            "name": "slot",
            "type": "u8"
          },
          {
            "name": "equity",
            "docs": [
              "Equity at the marks, e6: below the maintenance margin."
            ],
            "type": "i64"
          }
        ]
      }
    },
    {
      "name": "playerSlot",
      "docs": [
        "One player's state. Fields are ordered widest first, with an explicit pad,",
        "so the struct has no implicit padding (required by `Pod`)."
      ],
      "serialization": "bytemuck",
      "repr": {
        "kind": "c"
      },
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "owner",
            "type": "pubkey"
          },
          {
            "name": "spectatorMarket",
            "docs": [
              "pm-AMM market on this player surviving (default pubkey = none)."
            ],
            "type": "pubkey"
          },
          {
            "name": "cash",
            "docs": [
              "Free chips, e6."
            ],
            "type": "i64"
          },
          {
            "name": "positions",
            "type": {
              "array": [
                {
                  "defined": {
                    "name": "position"
                  }
                },
                3
              ]
            }
          },
          {
            "name": "finalEquity",
            "docs": [
              "Equity when the player left the league, e6: at the checkpoint marks",
              "when CUT (for display) or at the final marks when SURVIVOR (their share",
              "of the pot). 0 when LIQUIDATED or still ALIVE."
            ],
            "type": "i64"
          },
          {
            "name": "stageNotional",
            "docs": [
              "Notional traded in the current stage, e6. The player is active at the",
              "checkpoint once it reaches `ACTIVE_STAGE_NOTIONAL_E6`."
            ],
            "type": "u64"
          },
          {
            "name": "status",
            "type": "u8"
          },
          {
            "name": "outAtCheckpoint",
            "docs": [
              "`checkpoints_done` when the player left the league (liquidated or cut)."
            ],
            "type": "u8"
          },
          {
            "name": "claimed",
            "docs": [
              "1 once the payout or refund was taken."
            ],
            "type": "u8"
          },
          {
            "name": "joinIndex",
            "docs": [
              "Order of joining (0 = first); the checkpoint ranking tie-break."
            ],
            "type": "u8"
          },
          {
            "name": "pad",
            "type": {
              "array": [
                "u8",
                4
              ]
            }
          }
        ]
      }
    },
    {
      "name": "position",
      "docs": [
        "A signed position in one market. Size is base-asset e6 (positive = long),",
        "entry is the average entry price in e6, and flat is `{ 0, 0 }`."
      ],
      "serialization": "bytemuck",
      "repr": {
        "kind": "c"
      },
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "size",
            "type": "i64"
          },
          {
            "name": "entry",
            "type": "i64"
          }
        ]
      }
    },
    {
      "name": "tradeEvent",
      "docs": [
        "A fill by `trade`."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "league",
            "type": "pubkey"
          },
          {
            "name": "player",
            "type": "pubkey"
          },
          {
            "name": "market",
            "type": "u8"
          },
          {
            "name": "sizeDelta",
            "docs": [
              "Signed size filled, base asset e6."
            ],
            "type": "i64"
          },
          {
            "name": "price",
            "docs": [
              "Fill price (the market's mark), e6."
            ],
            "type": "i64"
          },
          {
            "name": "fee",
            "docs": [
              "Taker fee paid, e6 chips."
            ],
            "type": "i64"
          }
        ]
      }
    }
  ]
};
