# png-squeeze

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/reonakisaragi4-bot/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/reonakisaragi4-bot/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Squeeze screenshots into the smallest PNG: one program that losslessly re-encodes
each 1280x720 RGBA screenshot — palette, grey, RGB and RGBA colour-type reduction,
per-row filter search (fixed, minimum-sum, fewest-pairs, brute-force), and an
optimal-parsing DEFLATE encoder — in as few bytes as possible. Built for the
[make.fun bounty "Squeeze screenshots into the smallest PNG, 27 November 2026"](https://make.fun/bounty/png-squeeze-01-run-20261127).

## Run

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

`node /bot/main.ts` reads `/input/<id>/image.png` and writes
`/output/<id>/image.png` for all 8 instances, deterministically, inside the
60-second wall budget. Node 22, built-in modules only, no network, no install.
