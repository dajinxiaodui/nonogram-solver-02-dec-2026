// Nonogram solver for make.fun's "Build the best nonogram solver, 2 December 2026" bounty.
// Plain Node 22, standard library only. One run answers a whole set of 10 puzzles
// (reads /input/<id>/puzzle.txt, writes /output/<id>/solution.txt), inside one 60 s
// wall budget shared by the set.
//
// Method: exact line solving by dynamic programming, propagated to a fixed point,
// plus depth-first backtracking search with trail-based undo when propagation
// stalls. Every budget is counted in work (search nodes), never in wall-clock
// time, and there is no randomness, so two runs write identical bytes.
//
// Line solving, for one row or column of length n with block lengths b[0..k-1]:
//   pref[i][j] = the first i blocks fit in cells [0..j); suff[i][j] = blocks
//   i..k-1 fit in cells [j..n). A cell can be filled iff some block covering it
//   fits with its neighbours, and empty iff the blocks split around it. A cell
//   that can only be one way is forced; a cell that can be neither means the
//   branch contradicts. Counting versions of the same recurrences (capped) give
//   each line's number of placements and each cell's fill share, which pick the
//   search branch: the line with the fewest placements, its most balanced
//   unknown cell, majority value first.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = -1;
const EMPTY = 0;
const FILLED = 1;
const COUNT_CAP = 1000000;

// Search budgets in nodes (one node = one propagate + branch choice). Counted
// in work only, so the run is deterministic. A puzzle probing leaves mostly
// unknown is a lottery ticket (small budget); one probing cracked open gets
// a generous budget. Tuned so the whole practice set fits well inside the
// 60 s wall on this machine and, with margin, in the grader.
const NODES_CRACKABLE = 20000;
const NODES_HARD = 800;

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

interface Puzzle {
  width: number;
  height: number;
  rows: number[][];
  cols: number[][];
}

function readPuzzle(text: string): Puzzle {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0]!.split(' ').map(Number);
  const clue = (l: string): number[] => (l.trim() === '0' ? [] : l.trim().split(' ').map(Number));
  return {
    width: width!,
    height: height!,
    rows: lines.slice(1, 1 + height!).map(clue),
    cols: lines.slice(1 + height!, 1 + height! + width!).map(clue),
  };
}

// One puzzle's solver state.
class Solver {
  width: number;
  height: number;
  rows: number[][];
  cols: number[][];
  grid: Int8Array; // -1 unknown, 0 empty, 1 filled
  unknown: number;
  trail: number[] = []; // indices set since the current search level began, in order
  rowDirty: Uint8Array;
  colDirty: Uint8Array;
  queued: Uint8Array;
  queue: number[] = []; // line ids: 0..height-1 rows, height..height+width-1 cols
  qHead = 0;
  nodes = 0;
  nodeBudget = NODES_CRACKABLE;
  aborted = false;
  // Scratch for one line analysis. Sized for the longest line / most blocks.
  pref: Uint8Array[];
  suff: Uint8Array[];
  pe: Int32Array;
  fwd: Float64Array[];
  bwd: Float64Array[];

  constructor(p: Puzzle) {
    this.width = p.width;
    this.height = p.height;
    this.rows = p.rows;
    this.cols = p.cols;
    this.grid = new Int8Array(p.width * p.height).fill(UNKNOWN);
    this.unknown = p.width * p.height;
    this.rowDirty = new Uint8Array(p.height).fill(1);
    this.colDirty = new Uint8Array(p.width).fill(1);
    this.queued = new Uint8Array(p.height + p.width);
    const maxLen = Math.max(p.width, p.height);
    const maxBlocks = Math.max(
      ...p.rows.map((c) => c.length),
      ...p.cols.map((c) => c.length),
    );
    this.pref = Array.from({ length: maxBlocks + 1 }, () => new Uint8Array(maxLen + 1));
    this.suff = Array.from({ length: maxBlocks + 1 }, () => new Uint8Array(maxLen + 2));
    this.pe = new Int32Array(maxLen + 1);
    this.fwd = Array.from({ length: maxBlocks + 1 }, () => new Float64Array(maxLen + 1));
    this.bwd = Array.from({ length: maxBlocks + 1 }, () => new Float64Array(maxLen + 2));
  }

  // Cell access for a line: row r -> grid[r*W + c]; col c -> grid[r*W + c].
  lineCell(isRow: boolean, idx: number, pos: number): number {
    return isRow ? this.grid[idx * this.width + pos]! : this.grid[pos * this.width + idx]!;
  }

  setCell(r: number, c: number, v: number): void {
    const i = r * this.width + c;
    if (this.grid[i] === UNKNOWN) this.unknown--;
    this.grid[i] = v;
    this.trail.push(i);
    this.rowDirty[r] = 1;
    this.colDirty[c] = 1;
  }

  undoTo(mark: number): void {
    while (this.trail.length > mark) {
      const i = this.trail.pop()!;
      this.grid[i] = UNKNOWN;
      this.unknown++;
      this.rowDirty[(i / this.width) | 0] = 1;
      this.colDirty[i % this.width] = 1;
    }
  }

  // Analyse one line. Returns 'ok' (forced cells applied), 'contradiction', or
  // 'solved-line' is not distinguished: forced cells are applied directly.
  // cells: the line's values, length n. clue: block lengths.
  // apply: when true, forced cells are written into the grid.
  analyzeLine(isRow: boolean, idx: number, cells: Int8Array, n: number, clue: number[]): boolean {
    const k = clue.length;
    const pref = this.pref;
    const suff = this.suff;
    // Prefix counts of EMPTY cells, so a block's fit is one subtraction.
    const pe = this.pe;
    pe[0] = 0;
    for (let j = 0; j < n; j++) pe[j + 1] = pe[j]! + (cells[j]! === EMPTY ? 1 : 0);
    // pref[0][j]: no filled cell in [0..j).
    pref[0]![0] = 1;
    for (let j = 1; j <= n; j++) pref[0]![j] = pref[0]![j - 1]! && cells[j - 1]! !== FILLED ? 1 : 0;
    for (let i = 1; i <= k; i++) {
      const L = clue[i - 1]!;
      const row = pref[i]!;
      row[0] = 0;
      for (let j = 1; j <= n; j++) {
        let ok = 0;
        if (cells[j - 1]! !== FILLED && pref[i]![j - 1]!) ok = 1;
        else if (j >= L) {
          const s = j - L;
          const fits = pe[j]! - pe[s]! === 0 ? 1 : 0;
          if (fits) {
            if (s === 0) ok = i === 1 ? 1 : 0;
            else if (cells[s - 1]! !== FILLED && pref[i - 1]![s - 1]!) ok = 1;
          }
        }
        row[j] = ok;
      }
    }
    if (!pref[k]![n]) return false;
    // suff[k][j]: no filled cell in [j..n).
    suff[k]![n] = 1;
    for (let j = n - 1; j >= 0; j--) suff[k]![j] = suff[k]![j + 1]! && cells[j]! !== FILLED ? 1 : 0;
    for (let i = k - 1; i >= 0; i--) {
      const L = clue[i]!;
      const row = suff[i]!;
      row[n] = 0;
      for (let j = n - 1; j >= 0; j--) {
        let ok = 0;
        if (cells[j]! !== FILLED && suff[i]![j + 1]!) ok = 1;
        else {
          const e = j + L;
          if (e <= n) {
            const fits = pe[e]! - pe[j]! === 0 ? 1 : 0;
            if (fits) {
              if (e === n) ok = i === k - 1 ? 1 : 0;
              else if (cells[e]! !== FILLED && suff[i + 1]![e + 1]!) ok = 1;
            }
          }
        }
        row[j] = ok;
      }
    }
    // Forced cells.
    for (let c = 0; c < n; c++) {
      if (cells[c]! !== UNKNOWN) continue;
      let canEmpty = 0;
      for (let i = 0; i <= k; i++) {
        if (pref[i]![c] && suff[i]![c + 1]) { canEmpty = 1; break; }
      }
      let canFill = 0;
      for (let b = 0; b < k && !canFill; b++) {
        const L = clue[b]!;
        for (let s = c - L + 1; s <= c; s++) {
          if (s < 0) continue;
          const e = s + L - 1;
          if (e >= n) break;
          if (pe[e + 1]! - pe[s]! !== 0) continue;
          const before = s === 0 ? b === 0 : cells[s - 1]! !== FILLED && !!pref[b]![s - 1];
          if (!before) continue;
          const after = e + 1 >= n ? b === k - 1 : cells[e + 1]! !== FILLED && !!suff[b + 1]![e + 2];
          if (after) { canFill = 1; break; }
        }
      }
      if (!canEmpty && !canFill) return false;
      if (canFill && !canEmpty) {
        if (isRow) this.setCell(idx, c, FILLED);
        else this.setCell(c, idx, FILLED);
      } else if (canEmpty && !canFill) {
        if (isRow) this.setCell(idx, c, EMPTY);
        else this.setCell(c, idx, EMPTY);
      }
    }
    return true;
  }

  // Read one line's cells into a scratch buffer.
  readLine(isRow: boolean, idx: number, buf: Int8Array): number {
    const n = isRow ? this.width : this.height;
    for (let p = 0; p < n; p++) buf[p] = this.lineCell(isRow, idx, p);
    return n;
  }

  // Propagate all dirty lines to a fixed point. Returns false on contradiction.
  propagate(): boolean {
    const buf = new Int8Array(Math.max(this.width, this.height));
    this.queue.length = 0;
    this.qHead = 0;
    this.queued.fill(0);
    const enqueue = (id: number): void => {
      if (!this.queued[id]) { this.queued[id] = 1; this.queue.push(id); }
    };
    for (let r = 0; r < this.height; r++) if (this.rowDirty[r]) enqueue(r);
    for (let c = 0; c < this.width; c++) if (this.colDirty[c]) enqueue(this.height + c);
    this.rowDirty.fill(0);
    this.colDirty.fill(0);
    while (this.qHead < this.queue.length) {
      const id = this.queue[this.qHead++]!;
      this.queued[id] = 0;
      const isRow = id < this.height;
      const idx = isRow ? id : id - this.height;
      const n = this.readLine(isRow, idx, buf);
      const clue = isRow ? this.rows[idx]! : this.cols[idx]!;
      const mark = this.trail.length;
      if (!this.analyzeLine(isRow, idx, buf, n, clue)) return false;
      // Newly set cells dirtied their crossing lines; enqueue them.
      for (let t = mark; t < this.trail.length; t++) {
        const i = this.trail[t]!;
        const r = (i / this.width) | 0;
        const c = i % this.width;
        if (isRow) enqueue(this.height + c);
        else enqueue(r);
      }
      if (isRow) this.rowDirty[idx] = 0; else this.colDirty[idx] = 0;
    }
    return true;
  }

  // Counting DP for one line: number of placements (capped) and, for each
  // unknown cell, the capped number of placements filling it.
  countLine(cells: Int8Array, n: number, clue: number[], fillWays: Float64Array): number {
    const k = clue.length;
    const fwd = this.fwd;
    const bwd = this.bwd;
    const pe = this.pe;
    pe[0] = 0;
    for (let j = 0; j < n; j++) pe[j + 1] = pe[j]! + (cells[j]! === EMPTY ? 1 : 0);
    fwd[0]![0] = 1;
    for (let j = 1; j <= n; j++) fwd[0]![j] = cells[j - 1]! !== FILLED ? fwd[0]![j - 1]! : 0;
    for (let i = 1; i <= k; i++) {
      const L = clue[i - 1]!;
      const row = fwd[i]!;
      row[0] = 0;
      for (let j = 1; j <= n; j++) {
        let v = cells[j - 1]! !== FILLED ? fwd[i]![j - 1]! : 0;
        if (j >= L) {
          const s = j - L;
          const fits = pe[j]! - pe[s]! === 0 ? 1 : 0;
          if (fits) {
            if (s === 0) { if (i === 1) v += 1; }
            else if (cells[s - 1]! !== FILLED) v += fwd[i - 1]![s - 1]!;
          }
        }
        row[j] = v > COUNT_CAP ? COUNT_CAP : v;
      }
    }
    const total = fwd[k]![n]!;
    if (total <= 1) return total;
    bwd[k]![n] = 1;
    for (let j = n - 1; j >= 0; j--) bwd[k]![j] = cells[j]! !== FILLED ? bwd[k]![j + 1]! : 0;
    for (let i = k - 1; i >= 0; i--) {
      const L = clue[i]!;
      const row = bwd[i]!;
      row[n] = 0;
      for (let j = n - 1; j >= 0; j--) {
        let v = cells[j]! !== FILLED ? bwd[i]![j + 1]! : 0;
        const e = j + L;
        if (e <= n) {
          const fits = pe[e]! - pe[j]! === 0 ? 1 : 0;
          if (fits) {
            if (e === n) { if (i === k - 1) v += 1; }
            else if (cells[e]! !== FILLED) v += bwd[i + 1]![e + 1]!;
          }
        }
        row[j] = v > COUNT_CAP ? COUNT_CAP : v;
      }
    }
    for (let c = 0; c < n; c++) {
      if (cells[c]! !== UNKNOWN) { fillWays[c] = -1; continue; }
      let ways = 0;
      for (let b = 0; b < k; b++) {
        const L = clue[b]!;
        for (let s = c - L + 1; s <= c; s++) {
          if (s < 0) continue;
          const e = s + L - 1;
          if (e >= n) break;
          if (pe[e + 1]! - pe[s]! !== 0) continue;
          const before = s === 0 ? (b === 0 ? 1 : 0) : cells[s - 1]! !== FILLED ? fwd[b]![s - 1]! : 0;
          if (!before) continue;
          const after = e + 1 >= n ? (b === k - 1 ? 1 : 0) : cells[e + 1]! !== FILLED ? bwd[b + 1]![e + 2]! : 0;
          if (!after) continue;
          ways += before * after;
          if (ways > COUNT_CAP) ways = COUNT_CAP;
        }
      }
      fillWays[c] = ways;
    }
    return total;
  }

  // Probe one cell with value v: set it, propagate, and undo the trial
  // unless it solved the puzzle. Returns 'contradiction' | 'solved' | 'unknown'.
  probeCell(r: number, c: number, v: number): string {
    const mark = this.trail.length;
    this.setCell(r, c, v);
    const ok = this.propagate();
    if (!ok) { this.undoTo(mark); return 'contradiction'; }
    if (this.unknown === 0) return 'solved';
    this.undoTo(mark);
    return 'unknown';
  }

  // One full probing pass: for every unknown cell, try both values; a value
  // that contradicts forces the other one. Returns { fixed, solved }.
  probePass(): { fixed: number; solved: boolean } {
    let fixed = 0;
    const total = this.width * this.height;
    for (let idx = 0; idx < total; idx++) {
      if (this.grid[idx] !== UNKNOWN) continue;
      const r = (idx / this.width) | 0;
      const c = idx % this.width;
      const f = this.probeCell(r, c, FILLED);
      if (f === 'solved') return { fixed: fixed + 1, solved: true };
      if (f === 'contradiction') {
        this.setCell(r, c, EMPTY);
        if (!this.propagate()) return { fixed, solved: false };
        fixed++;
        if (this.unknown === 0) return { fixed, solved: true };
        continue;
      }
      const e = this.probeCell(r, c, EMPTY);
      if (e === 'solved') return { fixed: fixed + 1, solved: true };
      if (e === 'contradiction') {
        this.setCell(r, c, FILLED);
        if (!this.propagate()) return { fixed, solved: false };
        fixed++;
        if (this.unknown === 0) return { fixed, solved: true };
      }
    }
    return { fixed, solved: false };
  }
  // with the fewest placements (> 1); its unknown cell whose fill share is
  // closest to a half, majority value first. Returns [row, col, value] or null.
  chooseBranch(): [number, number, number] | null {
    const buf = new Int8Array(Math.max(this.width, this.height));
    const fillWays = new Float64Array(Math.max(this.width, this.height));
    // Fewest-unknown lines first (cheap scan, no DP).
    let minUnknown = Infinity;
    const lineUnknown = new Int32Array(this.height + this.width);
    for (let r = 0; r < this.height; r++) {
      let u = 0;
      for (let c = 0; c < this.width; c++) if (this.grid[r * this.width + c] === UNKNOWN) u++;
      lineUnknown[r] = u;
      if (u > 0 && u < minUnknown) minUnknown = u;
    }
    for (let c = 0; c < this.width; c++) {
      let u = 0;
      for (let r = 0; r < this.height; r++) if (this.grid[r * this.width + c] === UNKNOWN) u++;
      lineUnknown[this.height + c] = u;
      if (u > 0 && u < minUnknown) minUnknown = u;
    }
    if (minUnknown === Infinity) return null;
    let bestLine = -1;
    let bestCount = Infinity;
    let bestIsRow = true;
    for (let id = 0; id < this.height + this.width; id++) {
      if (lineUnknown[id] !== minUnknown) continue;
      const isRow = id < this.height;
      const idx = isRow ? id : id - this.height;
      const n = this.readLine(isRow, idx, buf);
      const total = this.countLine(buf, n, isRow ? this.rows[idx]! : this.cols[idx]!, fillWays);
      if (total > 1 && total < bestCount) { bestCount = total; bestLine = idx; bestIsRow = isRow; }
    }
    if (bestLine < 0) {
      // Every most-constrained line has a single placement: fall back to the
      // first unknown cell of the first such line.
      for (let id = 0; id < this.height + this.width; id++) {
        if (lineUnknown[id] !== minUnknown) continue;
        const isRow = id < this.height;
        const idx = isRow ? id : id - this.height;
        const n = this.readLine(isRow, idx, buf);
        for (let p = 0; p < n; p++) {
          if (buf[p]! === UNKNOWN) return isRow ? [idx, p, FILLED] : [p, idx, FILLED];
        }
      }
      return null;
    }
    const n = this.readLine(bestIsRow, bestLine, buf);
    this.countLine(buf, n, bestIsRow ? this.rows[bestLine]! : this.cols[bestLine]!, fillWays);
    let bestCell = -1;
    let bestBalance = Infinity;
    let bestValue = FILLED;
    for (let p = 0; p < n; p++) {
      if (buf[p]! !== UNKNOWN) continue;
      const share = fillWays[p]! / bestCount;
      const balance = Math.abs(share - 0.5);
      if (balance < bestBalance) {
        bestBalance = balance;
        bestCell = p;
        bestValue = share >= 0.5 ? FILLED : EMPTY;
      }
    }
    if (bestCell < 0) return null;
    return bestIsRow ? [bestLine, bestCell, bestValue] : [bestCell, bestLine, bestValue];
  }

  search(): boolean {
    this.nodes++;
    if (this.nodes > this.nodeBudget) { this.aborted = true; return false; }
    const mark = this.trail.length;
    if (!this.propagate()) { this.undoTo(mark); return false; }
    if (this.unknown === 0) return true;
    const branch = this.chooseBranch();
    if (!branch) { this.undoTo(mark); return false; }
    const [r, c, value] = branch;
    const other = value === FILLED ? EMPTY : FILLED;
    const m2 = this.trail.length;
    this.setCell(r, c, value);
    if (this.search()) return true;
    this.undoTo(m2);
    this.setCell(r, c, other);
    if (this.search()) return true;
    this.undoTo(mark);
    return false;
  }

  solve(): boolean {
    if (!this.propagate()) return false;
    if (this.unknown === 0) return true;
    // Probing passes: single-cell lookahead fixes cells plain propagation
    // cannot, and often cracks medium puzzles outright.
    for (let pass = 0; pass < 6; pass++) {
      const before = this.unknown;
      const p = this.probePass();
      if (p.solved) return true;
      if (p.fixed === 0) break;
      // A pass that barely shrinks a mostly-unknown puzzle is not going to
      // crack it: stop probing and save the time for the search.
      if (this.unknown > 500 && before - this.unknown < before / 100) break;
    }
    if (this.unknown === 0) return true;
    // Budget the search by how far probing got: a cracked-open puzzle earns
    // a generous budget, a stubborn one only a lottery ticket.
    this.nodeBudget = this.unknown * 2 <= this.width * this.height ? NODES_CRACKABLE : NODES_HARD;
    return this.search();
  }

  // Verify the finished grid against every clue.
  verify(): boolean {
    for (let r = 0; r < this.height; r++) {
      if (!lineMatches(this.grid, r * this.width, 1, this.width, this.rows[r]!)) return false;
    }
    for (let c = 0; c < this.width; c++) {
      if (!lineMatches(this.grid, c, this.width, this.height, this.cols[c]!)) return false;
    }
    return true;
  }

  gridText(): string {
    const out: string[] = [];
    for (let r = 0; r < this.height; r++) {
      let line = '';
      for (let c = 0; c < this.width; c++) line += this.grid[r * this.width + c] === FILLED ? '#' : '.';
      out.push(line);
    }
    return out.join('\n') + '\n';
  }
}

function lineMatches(grid: Int8Array, start: number, step: number, n: number, clue: number[]): boolean {
  const blocks: number[] = [];
  let run = 0;
  for (let i = 0; i < n; i++) {
    if (grid[start + i * step] === FILLED) run++;
    else if (run > 0) { blocks.push(run); run = 0; }
  }
  if (run > 0) blocks.push(run);
  return blocks.length === clue.length && blocks.every((v, i) => v === clue[i]);
}

for (const id of readdirSync(INPUT).sort()) {
  const puzzle = readPuzzle(readFileSync(join(INPUT, id, 'puzzle.txt'), 'utf8'));
  const solver = new Solver(puzzle);
  const solved = solver.solve();
  if (!solved || !solver.verify()) {
    // Fallback: a format-valid grid (unknowns empty) so the instance stays
    // answered even when the search budget ran out.
    for (let i = 0; i < solver.grid.length; i++) if (solver.grid[i] === UNKNOWN) solver.grid[i] = EMPTY;
  }
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'solution.txt'), solver.gridText());
}
