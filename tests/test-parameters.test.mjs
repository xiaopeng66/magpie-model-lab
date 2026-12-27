import test from "node:test";
import assert from "node:assert/strict";
import { normalizeParameters, parameterDefaults, generationTimeout } from "../lib/test-parameters.mjs";
import * as timeoutHelpers from "../lib/test-parameters.mjs";

test("each mode preserves zero limits and independent defaults", () => {
  assert.deepEqual(normalizeParameters("candy", { maxTokens: 0, timeoutMs: 0, concurrency: 0 }), { maxTokens: 0, timeoutMs: 0, concurrency: 0, api: "auto" });
  assert.equal(parameterDefaults("pelican", "animate").concurrency, 2);
  assert.equal(parameterDefaults("fingerprint").concurrency, 3);
  assert.equal(parameterDefaults("candy").timeoutMs, 600000);
  assert.equal(generationTimeout(2147483647), 2147483647);
  for (const value of [null, -1, .5, "600000", NaN, Infinity, 2147483648]) assert.throws(() => generationTimeout(value), e => e.status === 400);
});
test("generation modes default to automatic interface selection and accept explicit overrides", () => {
  for (const kind of ["pelican", "candy"]) {
    assert.equal(parameterDefaults(kind).api, "auto");
    const base = kind === "pelican" ? { prompt: "animate" } : {};
    assert.equal(normalizeParameters(kind, base).api, "auto");
    for (const api of ["responses", "chat_completions", "messages", "gemini"]) assert.equal(normalizeParameters(kind, { ...base, api }).api, api);
    assert.throws(() => normalizeParameters(kind, { api: "unknown" }), error => error.status === 400);
  }
});
test("settings reject targets, incompatible fields and malformed parameter values", () => {
  for (const patch of [{ maxTokens: null }, { concurrency: "3" }, { account: "x" }, { models: [] }, { prompt: "fixed" }, { api: "bogus" }]) {
    assert.throws(() => normalizeParameters("candy", patch), e => e.status === 400);
  }
  assert.throws(() => normalizeParameters("pelican", { prompt: " " }, { defaultPrompt: "ok" }), e => e.status === 400);
  assert.throws(() => normalizeParameters("fingerprint", { strict: 1 }), e => e.status === 400);
  const source = { effortByModel: { "fixture/one": "high" } }, result = normalizeParameters("candy", source);
  source.effortByModel["fixture/one"] = "low"; assert.equal(result.effortByModel["fixture/one"], "high");
  const legacyMap = Object.fromEntries(Array.from({ length: 501 }, (_, index) => [`retired/model-${index}`, index === 0 ? "max" : ""]));
  const legacy = normalizeParameters("fingerprint", { effortByModel: legacyMap });
  assert.deepEqual(legacy.effortByModel, { "retired/model-0": "max" });
});

test('seconds input preserves millisecond precision, zero and the full timeout range', () => {
  assert.equal(typeof timeoutHelpers.generationTimeoutFromSeconds, 'function');
  for (const milliseconds of [0, 1, 1001, 2003, 999999, 600000, 2147483647]) {
    assert.equal(timeoutHelpers.generationTimeoutFromSeconds(String(milliseconds / 1000)), milliseconds);
  }
  for (const value of ['', ' ', null, undefined, 'bad', '-1', '0.0001', '1.0009', '2147483.648', 'Infinity']) {
    assert.throws(() => timeoutHelpers.generationTimeoutFromSeconds(value), error => error.status === 400);
  }
});

test('seconds reject nonzero decimal tails that would round or underflow', () => {
  for (const input of ['1e-324', '-1e-324', '1.0000000000000001', '2147483.6470000001', '1e-999999999', '1e999999999', '0x1']) {
    assert.throws(() => timeoutHelpers.generationTimeoutFromSeconds(input), error => error.status === 400, input);
  }
});

test('seconds accept exact decimal milliseconds including exponents and trailing zeros', () => {
  for (const [input, milliseconds] of [[1.001, 1001], ['001.00100', 1001], ['1e-3', 1], ['.001', 1], ['1.0000', 1000], ['000.01E+2', 1000], ['21474836470e-4', 2147483647], ['-0', 0], ['-0.0e2000', 0]]) {
    assert.equal(timeoutHelpers.generationTimeoutFromSeconds(input), milliseconds, String(input));
  }
});

test('integer controls parse exact nonnegative safe integers without rounding', () => {
  for (const [input, expected] of [[0, 0], [-0, 0], ['-0.0', 0], [' 001.0 ', 1], ['+1e3', 1000], ['.1e1', 1], ['9007199254740991', Number.MAX_SAFE_INTEGER], [`1${'0'.repeat(200)}e-200`, 1]]) {
    assert.equal(timeoutHelpers.nonnegativeInteger(input), expected, String(input));
  }
  for (const input of ['', ' ', '.', 'e1', '1e', '1e-324', '-1e-324', '1.0000000000000001', '9007199254740991.1', '9007199254740992', '1e999999999', '0x10', null, undefined, true, [], NaN, Infinity, -1, 0.5]) {
    assert.ok(Number.isNaN(timeoutHelpers.nonnegativeInteger(input)), String(input));
  }
});
