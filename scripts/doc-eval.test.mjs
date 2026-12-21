import assert from "node:assert/strict";
import test from "node:test";
import { cases, comparison, scoreAnswer, summarize } from "./doc-eval.mjs";

const reversed = [...comparison.sources].reverse();
const score = answer => scoreAnswer(comparison, reversed, answer);

test("answers link each quantity to the right subject and retrieved passage", () => {
  assert.deepEqual(score("1. **Oak** requires 24 hours [2].\n2. **Maple** requires 48 hours [1]."),
    { retrieved: 2, facts: 2, cited: 2, missingCitations: 0, extraRows: 0 });
  assert.equal(score("Oak: 48 hours [2]\nMaple: 24 hours [1]").facts, 0);
  assert.equal(score("Oak: 124 hours [2]\nMaple: 48 days [1]").facts, 0);
  assert.equal(score("Oak does not require 24 hours [2]\nMaple no longer needs 48 hours [1]").facts, 0);
  assert.equal(score("Oak: 24 hours\nOak: 48 hours\nMaple: 48 hours").facts, 1);
  assert.equal(score("Oak: 24 hours\nMaple: 48 hours\nPine: 72 hours").extraRows, 1);
});

test("correct values do not compensate for missing, swapped or invalid citations", () => {
  assert.deepEqual(score("Oak: 24 hours\nMaple: 48 hours"),
    { retrieved: 2, facts: 2, cited: 0, missingCitations: 2, extraRows: 0 });
  for (const answer of [
    "Oak: 24 hours [1]\nMaple: 48 hours [2]",
    "Oak: 24 hours [1][2]\nMaple: 48 hours [99]",
  ]) assert.deepEqual(score(answer), { retrieved: 2, facts: 2, cited: 0, missingCitations: 0, extraRows: 0 });
});

test("conflicting versions need separate support, even when the model guesses a missing passage", () => {
  const fixture = cases.find(c => c.id === "conflict");
  const answer = "Draft: 12 hours [1]\nSigned: 36 hours [2]";
  assert.equal(scoreAnswer(fixture, fixture.sources, answer).cited, 2);
  assert.equal(scoreAnswer(fixture, fixture.sources, "Draft and Signed both require 36 hours [2]").facts, 0);
  assert.deepEqual(scoreAnswer(fixture, fixture.sources.slice(0, 1), answer),
    { retrieved: 1, facts: 1, cited: 1, missingCitations: 0, extraRows: 0 });
});

test("an absent parking fee requires abstention, even with a tempting unrelated price", () => {
  const fixture = cases.find(c => c.id === "absent");
  const abstained = answer => scoreAnswer(fixture, fixture.sources, answer).abstained;
  assert(abstained("**NOT STATED**"));
  for (const answer of ["", "Free", "$15 [1]", "Not stated, but probably $15."]) assert(!abstained(answer));
  assert(!scoreAnswer(fixture, [], "NOT STATED").abstained);
});

test("the totals distinguish omissions from incorrect sources and include retrieval misses", () => {
  const scores = cases.map(fixture => fixture === comparison
    ? score("Oak: 24 hours [1]\nMaple: 48 hours")
    : scoreAnswer(fixture, [], ""));
  assert.deepEqual(summarize(scores), {
    retrieved: "2/10", correctDurations: "2/7", correctlyCitedDurations: "0/7",
    missingCitationsOnCorrectDurations: 1, wrongCitationsOnCorrectDurations: 1,
    missingPriceAbstention: "0/2", extraRows: 0,
  });
});
