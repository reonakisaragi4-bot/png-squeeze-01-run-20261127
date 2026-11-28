// Optimal-parsing DEFLATE encoder (zopfli-style, deterministic, no clock, no I/O).
// One public function: deflateOptimal(data) -> Uint8Array, a raw deflate stream.
// Method: fixed-size blocks; per block, hash-chain longest-match search at every
// position, a greedy lazy tokenization to gather symbol frequencies, then one
// shortest-path (optimal-parse) dynamic-programming pass over literal / match
// transitions with Huffman bit costs from those frequencies. Huffman lengths are
// length-limited to 15 bits (zlib-style overflow fix) and emitted as canonical
// dynamic-Huffman blocks.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function lenSymbol(len) {
  // Largest length symbol whose base is <= len (lengths are monotonic in symbol).
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distSymbol(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}
// Huffman lengths from frequencies, limited to maxBits (zlib gen_bitlen overflow fix).
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  // Heap of [freq, symbol] (ties: smaller symbol first for determinism).
  const heap = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) heap.push([freq[i], i]);
  if (heap.length === 0) return lengths;
  if (heap.length === 1) { lengths[heap[0][1]] = 1; return lengths; }
  heap.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  // Build tree with a simple array-based priority queue (n <= 288, fine).
  const nodes = heap.map(([f, s]) => ({ f, sym: s, left: null, right: null }));
  const pq = nodes.slice();
  const popMin = () => {
    let bi = 0;
    for (let i = 1; i < pq.length; i++) if (pq[i].f < pq[bi].f || (pq[i].f === pq[bi].f && (pq[i].sym ?? 1e9) < (pq[bi].sym ?? 1e9))) bi = i;
    return pq.splice(bi, 1)[0];
  };
  while (pq.length > 1) {
    const a = popMin(), b = popMin();
    pq.push({ f: a.f + b.f, sym: null, left: a, right: b });
  }
  const root = pq[0];
  const walk = (node, depth) => {
    if (node.sym !== null && node.sym !== undefined) { lengths[node.sym] = depth; return; }
    walk(node.left, depth + 1);
    walk(node.right, depth + 1);
  };
  walk(root, 0);
  // Length limiting.
  let overflow = 0;
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < n; i++) {
    if (lengths[i] === 0) continue;
    if (lengths[i] > maxBits) { lengths[i] = maxBits; overflow++; }
    blCount[lengths[i]]++;
  }
  if (overflow > 0) {
    // zlib's fix: move codes down from the longest lengths.
    do {
      let bits = maxBits - 1;
      while (blCount[bits] === 0) bits--;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      overflow -= 2;
    } while (overflow > 0);
    // Reassign lengths by frequency order (most frequent gets shortest).
    const order = [];
    for (let i = 0; i < n; i++) if (freq[i] > 0) order.push(i);
    order.sort((a, b) => freq[b] - freq[a] || a - b);
    let k = 0;
    for (let len = 1; len <= maxBits; len++) {
      for (let j = 0; j < blCount[len]; j++) lengths[order[k++]] = len;
    }
  }
  return lengths;
}
function canonicalCodes(lengths) {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) { code = (code + blCount[bits - 1]) << 1; nextCode[bits] = code; }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l > 0) codes[i] = nextCode[l]++;
  }
  return { codes, maxLen };
}
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  put(code, len) {
    this.acc |= (code & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  // Huffman code: codes are stored MSB-first, deflate writes them reversed.
  putHuff(codes, lengths, sym) { this.put(reverseBits(codes[sym], lengths[sym]), lengths[sym]); }
  finish() {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
    return Uint8Array.from(this.bytes);
  }
}

const BLOCK = 1048576;
const CHAIN_LIMIT = 64;

function longestMatchesClean(data, start, end) {
  const n = end - start;
  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const bestLen = new Uint16Array(n);
  const bestDist = new Int32Array(n);
  for (let pos = 0; pos < n; pos++) {
    const p = start + pos;
    const limit = Math.min(258, end - p);
    let bl = 0, bd = 0;
    if (limit >= 3) {
      const h = ((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) & 0xffff;
      const oldHead = head[h];
      let cand = oldHead;
      let chain = 0;
      while (cand !== -1) {
        const dist = pos - cand;
        if (dist > 32768) break;
        // Chain budget shrinks once a good match is already in hand.
        if (chain >= (bl >= 32 ? 32 : CHAIN_LIMIT)) break;
        const cpos = start + cand;
        // Quick reject on the three hashed bytes, then extend from there.
        if (data[cpos] === data[p] && data[cpos + 1] === data[p + 1] && data[cpos + 2] === data[p + 2]) {
          let len = 3;
          // A candidate that cannot beat the best length is skipped cheaply.
          if (bl <= 3 || data[cpos + bl] === data[p + bl]) {
            while (len < limit && data[cpos + len] === data[p + len]) len++;
            if (len > bl) { bl = len; bd = dist; if (len >= limit) break; }
          }
        }
        cand = prev[cand];
        chain++;
      }
      prev[pos] = oldHead;
      head[h] = pos;
    }
    bestLen[pos] = bl;
    bestDist[pos] = bd;
  }
  return { bestLen, bestDist };
}

// Optimal-parse DP for one block. litCost/distCost: Float64Array bit costs per
// symbol (literal 0..285, length symbols 257..285 share litCost slots; dist 0..29).
// Returns token list: {lit} or {len, dist}.
function optimalParse(data, start, end, bestLen, bestDist, litCost, distCost) {
  const n = end - start;
  const dp = new Float64Array(n + 1).fill(Infinity);
  const choice = new Int32Array(n + 1); // 0 = literal, else match length
  const choiceDist = new Int32Array(n + 1);
  dp[0] = 0;
  // Length-symbol boundary lengths to try (plus the longest itself).
  for (let i = 0; i < n; i++) {
    const base = dp[i];
    if (!Number.isFinite(base)) continue;
    // Literal.
    const lc = base + litCost[data[start + i]];
    if (lc < dp[i + 1]) { dp[i + 1] = lc; choice[i + 1] = 0; }
    // Match: one candidate per length symbol — the longest length in that
    // symbol's range (same bit cost, covers the most input) — capped by ml.
    const ml = bestLen[i];
    if (ml >= 3) {
      const dist = bestDist[i];
      const ds = distSymbol(dist);
      const dc = distCost[ds] + DIST_EXTRA[ds];
      for (let b = 0; b < 29; b++) {
        const top = b < 28 ? LEN_BASE[b + 1] - 1 : 258;
        const L = ml < top ? ml : top;
        if (L < LEN_BASE[b]) break;
        const c = base + litCost[257 + b] + LEN_EXTRA[b] + dc;
        if (c < dp[i + L]) { dp[i + L] = c; choice[i + L] = L; choiceDist[i + L] = dist; }
      }
    }
  }
  // Backtrack.
  const tokens = [];
  let i = n;
  while (i > 0) {
    const L = choice[i];
    if (L === 0) { tokens.push({ lit: data[start + i - 1] }); i -= 1; }
    else { tokens.push({ len: L, dist: choiceDist[i] }); i -= L; }
  }
  tokens.reverse();
  return tokens;
}

function blockCosts(tokens) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (const t of tokens) {
    if (t.lit !== undefined) litFreq[t.lit]++;
    else { litFreq[257 + lenSymbol(t.len)]++; distFreq[distSymbol(t.dist)]++; }
  }
  litFreq[256] = 1; // end of block
  return { litFreq, distFreq };
}

function emitBlock(bw, tokens, isFinal) {
  const { litFreq, distFreq } = blockCosts(tokens);
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  // A block with no matches still needs one distance code present.
  if (distFreq.every((f) => f === 0)) distLen[0] = 1;
  // Trim trailing zero lengths (at least 257 lit codes, 1 dist code).
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  // RLE the combined length sequence.
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  const cl = []; // [symbol, extraBits, extraValue]
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); cl.push([18, 7, take - 11]); r -= take; }
      if (r >= 3) { cl.push([17, 3, r - 3]); r = 0; }
      while (r > 0) { cl.push([0, 0, 0]); r--; }
    } else {
      cl.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); cl.push([16, 2, take - 3]); r -= take; }
      while (r > 0) { cl.push([v, 0, 0]); r--; }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of cl) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  const { codes: litCode } = canonicalCodes(litLen);
  const { codes: distCode } = canonicalCodes(distLen);
  const { codes: clCode } = canonicalCodes(clLen);
  bw.put(isFinal ? 1 : 0, 1);
  bw.put(2, 2); // dynamic Huffman block
  bw.put(hlit - 257, 5);
  bw.put(hdist - 1, 5);
  bw.put(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.put(clLen[CL_ORDER[k]], 3);
  for (const [s, eb, ev] of cl) {
    bw.putHuff(clCode, clLen, s);
    if (eb > 0) bw.put(ev, eb);
  }
  for (const t of tokens) {
    if (t.lit !== undefined) bw.putHuff(litCode, litLen, t.lit);
    else {
      const ls = lenSymbol(t.len);
      bw.putHuff(litCode, litLen, 257 + ls);
      if (LEN_EXTRA[ls] > 0) bw.put(t.len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSymbol(t.dist);
      bw.putHuff(distCode, distLen, ds);
      if (DIST_EXTRA[ds] > 0) bw.put(t.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.putHuff(litCode, litLen, 256); // end of block
}

// Greedy lazy tokenization: cheap first pass that only gathers symbol
// frequencies (a match is taken unless the next position matches longer).
function greedyTokenize(data, start, end, bestLen, bestDist) {
  const tokens = [];
  let i = 0;
  const n = end - start;
  while (i < n) {
    const ml = bestLen[i];
    if (ml >= 3 && (i + 1 >= n || bestLen[i + 1] <= ml)) {
      tokens.push({ len: ml > 258 ? 258 : ml, dist: bestDist[i] });
      i += tokens[tokens.length - 1].len;
    } else {
      tokens.push({ lit: data[start + i] });
      i += 1;
    }
  }
  return tokens;
}

export function deflateOptimal(data) {
  const bw = new BitWriter();
  let start = 0;
  while (start < data.length) {
    const end = Math.min(data.length, start + BLOCK);
    const isFinal = end === data.length;
    const { bestLen, bestDist } = longestMatchesClean(data, start, end);
    // One optimal-parse pass, with Huffman costs from a greedy tokenization.
    const greedy = greedyTokenize(data, start, end, bestLen, bestDist);
    const { litFreq, distFreq } = blockCosts(greedy);
    const litLen = huffmanLengths(litFreq, 15);
    const distLen = huffmanLengths(distFreq, 15);
    const litCost = new Float64Array(288);
    const distCost = new Float64Array(30);
    for (let s = 0; s < 288; s++) litCost[s] = litLen[s] > 0 ? litLen[s] : 12;
    for (let s = 0; s < 30; s++) distCost[s] = distLen[s] > 0 ? distLen[s] : 12;
    const tokens = optimalParse(data, start, end, bestLen, bestDist, litCost, distCost);
    emitBlock(bw, tokens, isFinal);
    start = end;
  }
  return bw.finish();
}
