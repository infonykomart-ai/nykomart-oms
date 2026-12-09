import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_WEIGHTS,
  computeScorecard,
  isValidWeights,
  weightsFromJson,
  type ScoreInput,
} from "./scorecard";

function input(overrides: Partial<ScoreInput> = {}): ScoreInput {
  return {
    assignedTasks: 10,
    completedTasks: 8,
    onTimeTasks: 6,
    dueTasks: 8,
    overdueOpenTasks: 1,
    confirmedErrors: 1,
    verifiedRecords: 10,
    presentEquivDays: 20,
    applicableDays: 22,
    submittedReports: 18,
    expectedReports: 20,
    ...overrides,
  };
}

test("weights must sum to 100", () => {
  assert.equal(isValidWeights(DEFAULT_WEIGHTS), true);
  assert.equal(isValidWeights({ ...DEFAULT_WEIGHTS, output: 30 }), false);
  assert.throws(() => computeScorecard(input(), { ...DEFAULT_WEIGHTS, output: 30 }));
});

test("the hand-checked example matches", () => {
  const card = computeScorecard(input());
  // output 80, quality 90, timeliness 75, attendance 90.9, compliance 90
  assert.equal(card.components.find((c) => c.key === "output")?.value, 80);
  assert.equal(card.components.find((c) => c.key === "quality")?.value, 90);
  assert.equal(card.components.find((c) => c.key === "timeliness")?.value, 75);
  assert.equal(card.components.find((c) => c.key === "attendance")?.value, 90.9);
  assert.equal(card.components.find((c) => c.key === "compliance")?.value, 90);
  // 80*.25 + 90*.30 + 75*.20 + 90.9*.15 + 90*.10 = 84.635 -> 84.6
  assert.equal(card.score, 84.6);
  assert.equal(card.sufficient, true);
});

test("a small sample has no score, never a low score", () => {
  const card = computeScorecard(input({ completedTasks: 2, verifiedRecords: 2 }));
  assert.equal(card.sufficient, false);
  assert.equal(card.score, null);
  assert.equal(card.samples, 2);
});

test("a missing denominator is null and its weight is shared", () => {
  const card = computeScorecard(input({ assignedTasks: 0, completedTasks: 10, verifiedRecords: 10 }));
  const output = card.components.find((c) => c.key === "output");
  assert.equal(output?.value, null);
  assert.equal(card.sufficient, true);
  assert.ok(card.score !== null && card.score > 0);
});

test("zero verified records means quality cannot be claimed", () => {
  const card = computeScorecard(input({ verifiedRecords: 0, confirmedErrors: 0 }));
  assert.equal(card.components.find((c) => c.key === "quality")?.value, null);
  assert.equal(card.sufficient, false);
});

test("weightsFromJson falls back to defaults for missing keys", () => {
  assert.deepEqual(weightsFromJson({ output: 40, quality: 30, timeliness: 10, attendance: 10, compliance: 10 }), {
    output: 40,
    quality: 30,
    timeliness: 10,
    attendance: 10,
    compliance: 10,
  });
  assert.deepEqual(weightsFromJson(null), DEFAULT_WEIGHTS);
  assert.deepEqual(weightsFromJson({ output: "x" }), DEFAULT_WEIGHTS);
});
