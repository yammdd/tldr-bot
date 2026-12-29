import { describe, expect, it } from "vitest";
import {
  estimateTokens,
  planContextBudget,
  type TranscriptTurn,
} from "../src/llm/token-budget";

describe("token budget & session-aware chunking", () => {
  it("estimates non-ASCII Vietnamese/CJK text more densely than ASCII", () => {
    const ascii = estimateTokens("hello world this is a simple english line");
    const vi = estimateTokens("Xin chào các bạn hôm nay chúng ta họp rất kỹ");
    expect(ascii).toBeGreaterThan(0);
    expect(vi).toBeGreaterThan(ascii);
  });

  it("uses single_pass below threshold and map_reduce above threshold", () => {
    const smallTurns: TranscriptTurn[] = Array.from({ length: 10 }, (_, i) => ({
      refId: i + 1,
      textLine: `[#${i + 1} 10:00] Alice: short message ${i}`,
      rawMsgCount: 1,
      isSessionBreak: false,
    }));

    const smallPlan = planContextBudget(smallTurns, {
      singlePassLimit: 5000,
      chunkTargetTokens: 2000,
      maxTotalInputTokens: 20000,
    });
    expect(smallPlan.mode).toBe("single_pass");
    expect(smallPlan.chunks.length).toBe(1);

    const bigTurns: TranscriptTurn[] = Array.from({ length: 120 }, (_, i) => ({
      refId: i === 60 ? 0 : i + 1,
      textLine:
        i === 60
          ? "=== [Gap 2h | 01-01 12:00] ==="
          : `[#${i + 1} 10:00] Alice: ${"discussion ".repeat(16)}`,
      rawMsgCount: i === 60 ? 0 : 1,
      isSessionBreak: i === 60,
    }));

    const bigPlan = planContextBudget(bigTurns, {
      singlePassLimit: 2000,
      chunkTargetTokens: 1600,
      maxTotalInputTokens: 30000,
      overlapTurns: 3,
      maxChunks: 6,
    });
    expect(bigPlan.mode).toBe("map_reduce");
    expect(bigPlan.chunks.length).toBeGreaterThan(1);
    expect(bigPlan.chunks.length).toBeLessThanOrEqual(6);
  });
});
