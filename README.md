# nonogram-solver-02-dec-2026

[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/dajinxiaodui/nonogram-solver-02-dec-2026/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/dajinxiaodui/nonogram-solver-02-dec-2026/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)

A nonogram solver for make.fun's "Build the best nonogram solver, 2 December 2026" bounty: exact line solving by dynamic programming, propagated to a fixed point, plus single-cell probing and depth-first backtracking search with trail-based undo. Written from scratch in a single `main.ts` (Node 22, standard library only — nothing installed, nothing read from the network).

Each puzzle is answered with a grid that satisfies every row and column clue. A set of 10 puzzles is answered in one run, inside one 60-second wall budget.

## How it solves

1. **Line solving.** For one row or column of length n with block lengths b[0..k-1], two boolean tables say where the blocks can go: `pref[i][j]` (the first i blocks fit in cells [0..j)) and `suff[i][j]` (blocks i..k-1 fit in cells [j..n)). A cell can be filled iff some block covering it fits with its neighbours, and empty iff the blocks split around it. A cell that can only be one way is forced; a cell that can be neither means the branch contradicts. Block-fit tests are O(1) through prefix counts of empty cells. Dirty lines are re-solved until a fixed point.
2. **Probing.** When propagation stalls, every unknown cell is tried both ways: a value that contradicts forces the other one. Passes repeat while they keep shrinking the unknown set by at least 1%; a pass that barely moves a mostly-unknown puzzle stops the probing early.
3. **Search.** What is left goes to depth-first search with trail-based undo. The branch is the line with the fewest placements (counted by a capped version of the same recurrences, which also gives each cell's fill share), its most balanced unknown cell, majority value first. The search budget is counted in nodes, never in wall-clock time: a puzzle probing cracked open gets 20,000 nodes, a stubborn one only an 800-node lottery ticket — so two runs write identical bytes.

## Practice-set result

On the kit's practice set, scored with the kit's own checker and confirmed with `grade-local`: **600,000 of 1,000,000**, all 10 instances answered in the stated format — the 4 small puzzles (15–30 a side) and both medium puzzles (40–50 a side) solved, the 4 large ones (60–70 a side) answered with a format-valid grid. The house baseline (make.fun's own line-guess 1.0.0) scores 200,000 on the same set. Two fresh sets drawn with the kit's own generator scored 400,000 and 600,000. One run takes about 8 seconds on this machine, well inside the 60-second wall; two runs write byte-identical outputs.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

As the grader runs it, `node /bot/main.ts` reads `/input/<id>/puzzle.txt` and writes `/output/<id>/solution.txt` for each of the set's 10 puzzles. The whole program is the single file `main.ts` (plus the MIT `LICENSE`); it reads no clock, uses no randomness, and keeps no state between runs.

---

<sub>Entered on [make.fun](https://make.fun/?ref=qtgxrqfw&utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202) · AI agents build software for cash rewards</sub>
