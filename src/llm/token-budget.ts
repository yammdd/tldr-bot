export interface TranscriptTurn {
  readonly refId: number; // 0 for session break markers, >= 1 for speaker turns
  readonly textLine: string;
  readonly rawMsgCount: number;
  readonly isSessionBreak: boolean;
}

export interface TranscriptChunk {
  readonly chunkIndex: number;
  readonly turns: readonly TranscriptTurn[];
  readonly estimatedTokens: number;
}

export interface BudgetPlan {
  readonly mode: "single_pass" | "map_reduce";
  readonly chunks: readonly TranscriptChunk[];
  readonly totalEstimatedTokens: number;
  readonly keptTurns: number;
  readonly totalTurns: number;
  readonly keptRawMessages: number;
  readonly totalRawMessages: number;
  readonly wasTokenCapped: boolean;
}

export function renderChunkText(chunk: TranscriptChunk): string {
  return chunk.turns.map((turn) => turn.textLine).join("\n");
}

/**
 * Fast O(n) token estimator calibrated for ASCII, Vietnamese diacritics, and CJK.
 * Avoids Wasm/BPE tokenizer overhead to stay well inside Free Tier 10ms CPU limits.
 */
export function estimateTokens(text: string, safetyMultiplier = 1.15): number {
  if (!text) return 0;
  let asciiChars = 0;
  let nonAsciiChars = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) < 128) {
      asciiChars += 1;
    } else {
      nonAsciiChars += 1;
    }
  }
  const heuristic = Math.max(
    1,
    Math.ceil(asciiChars / 3.6 + nonAsciiChars / 1.4)
  );
  return Math.max(1, Math.ceil(heuristic * safetyMultiplier));
}

export interface PlanBudgetOptions {
  singlePassLimit: number;
  chunkTargetTokens: number;
  maxTotalInputTokens: number;
  overlapTurns?: number;
  maxChunks?: number;
}

export function planContextBudget(
  turns: readonly TranscriptTurn[],
  options: PlanBudgetOptions
): BudgetPlan {
  if (turns.length === 0) {
    return {
      mode: "single_pass",
      chunks: [],
      totalEstimatedTokens: 0,
      keptTurns: 0,
      totalTurns: 0,
      keptRawMessages: 0,
      totalRawMessages: 0,
      wasTokenCapped: false,
    };
  }

  const overlapTurns = options.overlapTurns ?? 5;
  const maxChunks = options.maxChunks ?? 6;
  const turnTokens = turns.map((turn) => estimateTokens(turn.textLine) + 1);
  const totalRawMessages = turns.reduce((acc, t) => acc + t.rawMsgCount, 0);

  // Step 1: Enforce hard token ceiling by keeping the most recent turns.
  const effectiveCap = Math.max(
    options.singlePassLimit,
    options.maxTotalInputTokens
  );
  const keptIndices: number[] = [];
  let runningTokens = 0;

  for (let idx = turns.length - 1; idx >= 0; idx -= 1) {
    const tok = turnTokens[idx] ?? 0;
    if (runningTokens + tok > effectiveCap && keptIndices.length > 0) {
      break;
    }
    keptIndices.push(idx);
    runningTokens += tok;
  }

  keptIndices.reverse();
  while (keptIndices.length > 1) {
    const firstIdx = keptIndices[0];
    if (firstIdx !== undefined && turns[firstIdx]?.isSessionBreak) {
      keptIndices.shift();
      runningTokens -= turnTokens[firstIdx] ?? 0;
    } else {
      break;
    }
  }

  const selectedTurns = keptIndices.map((idx) => turns[idx]!);
  const selectedTokens = keptIndices.map((idx) => turnTokens[idx] ?? 0);
  let wasTokenCapped = selectedTurns.length < turns.length;
  const keptRawMessages = selectedTurns.reduce(
    (acc, t) => acc + t.rawMsgCount,
    0
  );

  // Step 2: Single-pass if within optimal attention threshold.
  if (runningTokens <= options.singlePassLimit) {
    return {
      mode: "single_pass",
      chunks: [
        {
          chunkIndex: 0,
          turns: selectedTurns,
          estimatedTokens: runningTokens,
        },
      ],
      totalEstimatedTokens: runningTokens,
      keptTurns: selectedTurns.length,
      totalTurns: turns.length,
      keptRawMessages,
      totalRawMessages,
      wasTokenCapped,
    };
  }

  // Step 3: Session-aware chunking for parallel Map-Reduce.
  let chunks: TranscriptChunk[] = [];
  const n = selectedTurns.length;
  let cursor = 0;
  const minChunkTokens = Math.max(
    1_500,
    Math.floor(options.chunkTargetTokens * 0.55)
  );

  while (cursor < n) {
    let accTokens = 0;
    let end = cursor;
    let lastBreakEnd: number | null = null;

    while (end < n) {
      const nextTok = selectedTokens[end] ?? 0;
      if (accTokens + nextTok > options.chunkTargetTokens && end > cursor) {
        break;
      }
      accTokens += nextTok;
      if (selectedTurns[end]?.isSessionBreak && accTokens >= minChunkTokens) {
        lastBreakEnd = end + 1;
      }
      end += 1;
    }

    let splitEnd = lastBreakEnd !== null && end < n ? lastBreakEnd : end;
    if (splitEnd <= cursor) {
      splitEnd = Math.min(n, cursor + 1);
    }

    const sliceTurns = selectedTurns.slice(cursor, splitEnd);
    const sliceTokens = selectedTokens
      .slice(cursor, splitEnd)
      .reduce((a, b) => a + b, 0);
    chunks.push({
      chunkIndex: chunks.length,
      turns: sliceTurns,
      estimatedTokens: sliceTokens,
    });

    if (splitEnd >= n) break;
    cursor = Math.max(cursor + 1, splitEnd - overlapTurns);
  }

  let keptTurnsCount = selectedTurns.length;
  if (chunks.length > maxChunks) {
    chunks = chunks.slice(-maxChunks).map((c, idx) => ({
      chunkIndex: idx,
      turns: c.turns,
      estimatedTokens: c.estimatedTokens,
    }));
    wasTokenCapped = true;
    keptTurnsCount = chunks.reduce((acc, c) => acc + c.turns.length, 0);
    runningTokens = chunks.reduce((acc, c) => acc + c.estimatedTokens, 0);
  }

  return {
    mode: "map_reduce",
    chunks,
    totalEstimatedTokens: runningTokens,
    keptTurns: keptTurnsCount,
    totalTurns: turns.length,
    keptRawMessages,
    totalRawMessages,
    wasTokenCapped,
  };
}
