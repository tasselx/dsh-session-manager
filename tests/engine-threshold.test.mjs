import test from "node:test";
import assert from "node:assert/strict";
import { setEngineThreshold } from "../lib/engine-threshold.js";

test("a frozen config is replaced instead of mutated", () => {
  const frozen = Object.freeze({ thresholdRatio: 0.8, retainRatio: 0.1 });
  const engine = { config: frozen };
  assert.equal(setEngineThreshold(engine, 0.6), true);
  assert.notEqual(engine.config, frozen, "the object itself is swapped");
  assert.equal(engine.config.thresholdRatio, 0.6);
  assert.equal(engine.config.retainRatio, 0.1, "other keys survive");
  assert.equal(frozen.thresholdRatio, 0.8, "the old object is untouched");
});

test("an unfrozen config is accepted in place when replacement is blocked", () => {
  const engine = { config: { thresholdRatio: 0.8 } };
  Object.defineProperty(engine, "config", { writable: false, value: engine.config });
  assert.equal(setEngineThreshold(engine, 0.5), true);
  assert.equal(engine.config.thresholdRatio, 0.5);
});

test("a fully locked config reports failure instead of throwing", () => {
  const engine = {};
  Object.defineProperty(engine, "config", {
    writable: false,
    value: Object.freeze({ thresholdRatio: 0.8 }),
  });
  assert.equal(setEngineThreshold(engine, 0.6), false);
});

test("missing or non-engine values are rejected quietly", () => {
  assert.equal(setEngineThreshold(undefined, 0.6), false);
  assert.equal(setEngineThreshold({}, 0.6), false);
  assert.equal(setEngineThreshold({ config: null }, 0.6), false);
});

test("an engine already at the requested ratio is a no-op success", () => {
  const config = Object.freeze({ thresholdRatio: 0.6 });
  const engine = { config };
  assert.equal(setEngineThreshold(engine, 0.6), true);
  assert.equal(engine.config, config, "no needless replacement");
});
