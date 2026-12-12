// engine.js imports @forge/kvs, so tests cannot import MIN_CONFIDENCE from it
// directly. Keep this value in sync with MIN_CONFIDENCE in src/lib/engine.js
// (overrides.test.mjs asserts that it is).
export const MIN_CONFIDENCE_FOR_TESTS = 0.34;
