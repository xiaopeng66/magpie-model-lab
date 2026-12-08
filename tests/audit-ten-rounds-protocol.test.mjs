import test from 'node:test';
import assert from 'node:assert/strict';
import { Gateway, buildGenerationRequest } from '../lib/gateway.mjs';
import { sampleFingerprint } from '../lib/fingerprint-sample.mjs';
import { fingerprintGateway, numberReply } from './fingerprint-helpers.mjs';
import { FIXTURE_HTML, temporary } from './helpers.mjs';

const setup = async (t, frames, json = false) => {
  const upstream = await fingerprintGateway(t, { handler: ({ res, chunk }) => {
    if (json) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(frames)); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const frame of frames) chunk(frame);
    res.end();
  } });
  const gateway = new Gateway({ url: upstream.url, configDir: await temporary(t) });
  return { gateway, payload: buildGenerationRequest(upstream.url + '/v1', { id: 'fixture/responses', efforts: [] }, { prompt: 'synthetic animation', api: 'responses', maxTokens: 1000 }) };
};

for (const eventType of ['response.refusal.delta', 'response.refusal.done']) {
  test(`generation rejects explicit ${eventType} after content`, async t => {
    const { gateway, payload } = await setup(t, [
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: FIXTURE_HTML },
      { type: eventType, output_index: 0, content_index: 1, delta: 'Synthetic refusal', refusal: 'Synthetic refusal' },
      { type: 'response.completed', response: { status: 'completed', output: [] } },
    ]);
    await assert.rejects(gateway.generate(payload), /拒绝|refusal/);
  });
}

test('generation rejects refusal part in completed Responses output', async t => {
  const { gateway, payload } = await setup(t, [
    { type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', content: [
      { type: 'output_text', text: FIXTURE_HTML }, { type: 'refusal', refusal: 'Synthetic refusal' },
    ] }] } },
  ]);
  await assert.rejects(gateway.generate(payload), /拒绝|refusal/);
});

test('fingerprint Responses done fills missing delta suffix', async t => {
  const complete = numberReply(300), prefix = numberReply(20);
  const { gateway } = await setup(t, [
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: prefix },
    { type: 'response.output_text.done', output_index: 0, content_index: 0, text: complete },
    { type: 'response.completed', response: { status: 'completed', output: [] } },
  ]);
  const sample = await sampleFingerprint(gateway, { model: 'fixture/responses', api: 'responses', maxTokens: 4096, strict: true }, { prompt: 'synthetic numbers', expected_count: 300 });
  assert.equal(sample.state, 'complete');
  assert.equal(sample.count, 300);
  assert.equal(sample.raw_text, complete);
});

test('fingerprint rejects refusal part in completed Responses output', async t => {
  const complete = numberReply(300);
  const { gateway } = await setup(t, [
    { type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', content: [
      { type: 'output_text', text: complete }, { type: 'refusal', refusal: 'Synthetic refusal' },
    ] }] } },
  ]);
  const sample = await sampleFingerprint(gateway, { model: 'fixture/responses', api: 'responses', maxTokens: 4096, strict: true }, { prompt: 'synthetic numbers', expected_count: 300 });
  assert.equal(sample.state, 'failed');
  assert.match(sample.error, /拒绝|refusal/);
});

const refusal = { type: 'refusal', refusal: 'Synthetic refusal' };
const output = text => [{ id: 'msg-synthetic', type: 'message', content: [{ type: 'output_text', text }] }];
for (const [label, frame] of [
  ['refusal done', { type: 'response.refusal.done', refusal: 'Synthetic refusal' }],
  ['content part added', { type: 'response.content_part.added', part: refusal }],
  ['content part done', { type: 'response.content_part.done', part: refusal }],
  ['output item added', { type: 'response.output_item.added', item: { type: 'message', content: [refusal] } }],
  ['output item done', { type: 'response.output_item.done', item: { type: 'message', content: [refusal] } }],
]) {
  test(`generation rejects explicit Responses ${label}`, async t => {
    const { gateway, payload } = await setup(t, [
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: FIXTURE_HTML }, frame,
      { type: 'response.completed', response: { status: 'completed', output: [] } },
    ]);
    await assert.rejects(gateway.generate(payload), /拒绝|refusal/);
  });
  test(`nonstrict fingerprint rejects Responses ${label} after enough numeric prefix`, async t => {
    const { gateway } = await setup(t, [
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: numberReply(320) + ', ' }, frame,
      { type: 'response.completed', response: { status: 'completed', output: [] } },
    ]);
    const sample = await sampleFingerprint(gateway, { model: 'fixture/responses', api: 'responses', maxTokens: 4096, strict: false }, { prompt: 'synthetic numbers', expected_count: 300 });
    assert.equal(sample.state, 'failed');
    assert.match(sample.error, /拒绝|refusal/);
  });
}

for (const kind of ['generation', 'fingerprint']) for (const refused of [true, false]) {
  test(`JSON Responses ${kind} ${refused ? 'rejects refusal' : 'accepts positive control'}`, async t => {
    const content = kind === 'generation' ? FIXTURE_HTML : numberReply(300);
    const body = { status: 'completed', output: output(content) };
    if (refused) body.output[0].content.push(refusal);
    const { gateway, payload } = await setup(t, body, true);
    if (kind === 'generation') {
      if (refused) await assert.rejects(gateway.generate(payload), /拒绝|refusal/);
      else assert.equal((await gateway.generate(payload)).finishReason, 'stop');
    } else {
      const sample = await sampleFingerprint(gateway, { model: 'fixture/responses', api: 'responses', maxTokens: 4096, strict: true }, { prompt: 'synthetic numbers', expected_count: 300 });
      assert.equal(sample.state, refused ? 'failed' : 'complete');
    }
  });
}

for (const [label, frames, reply] of [
  ['delta and repeated done on same part', [
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg-synthetic', delta: numberReply(20) },
    { type: 'response.output_text.done', output_index: 0, content_index: 0, item_id: 'msg-synthetic', text: numberReply(300) },
    { type: 'response.output_text.done', output_index: 0, content_index: 0, item_id: 'msg-synthetic', text: numberReply(300) },
  ], numberReply(300)],
  ['two content parts with equal text', [
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg-synthetic', delta: numberReply(150) + ', ' },
    { type: 'response.output_text.done', output_index: 0, content_index: 0, item_id: 'msg-synthetic', text: numberReply(150) + ', ' },
    { type: 'response.output_text.delta', output_index: 0, content_index: 1, item_id: 'msg-synthetic', delta: numberReply(20) },
    { type: 'response.output_text.done', output_index: 0, content_index: 1, item_id: 'msg-synthetic', text: numberReply(150) },
  ], numberReply(150) + ', ' + numberReply(150)],
  ['two output items preserve their index namespace', [
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg-first', delta: numberReply(150) + ', ' },
    { type: 'response.output_text.delta', output_index: 1, content_index: 0, item_id: 'msg-second', delta: numberReply(20) },
    { type: 'response.output_text.done', output_index: 1, content_index: 0, item_id: 'msg-second', text: numberReply(150) },
  ], numberReply(150) + ', ' + numberReply(150)],
]) test(`fingerprint Responses ${label} keeps full numeric result`, async t => {
  const { gateway } = await setup(t, [...frames, { type: 'response.completed', response: { status: 'completed', output: [] } }]);
  const sample = await sampleFingerprint(gateway, { model: 'fixture/responses', api: 'responses', maxTokens: 4096, strict: true }, { prompt: 'synthetic numbers', expected_count: 300 });
  assert.equal(sample.state, 'complete');
  assert.equal(sample.count, 300);
  assert.equal(sample.raw_text, reply);
});

test('ordinary non-refusal content part and item events remain a positive control', async t => {
  const text = numberReply(300), parts = output(text);
  const { gateway } = await setup(t, [
    { type: 'response.content_part.added', part: { type: 'output_text', text: '' } },
    { type: 'response.output_text.delta', delta: text },
    { type: 'response.content_part.done', part: { type: 'output_text', text } },
    { type: 'response.output_item.done', item: parts[0] },
    { type: 'response.completed', response: { status: 'completed', output: parts } },
  ]);
  const sample = await sampleFingerprint(gateway, { model: 'fixture/responses', api: 'responses', maxTokens: 4096, strict: true }, { prompt: 'synthetic numbers', expected_count: 300 });
  assert.equal(sample.state, 'complete'); assert.equal(sample.count, 300); assert.equal(sample.raw_text, text);
});

test('nonstrict fingerprint rejects terminal refusal after an accepted numeric prefix', async t => {
  const content = numberReply(320) + ', ', parts = output(content);
  parts[0].content.push(refusal);
  const { gateway } = await setup(t, [
    { type: 'response.output_text.delta', delta: content },
    { type: 'response.completed', response: { status: 'completed', output: parts } },
  ]);
  const sample = await sampleFingerprint(gateway, { model: 'fixture/responses', api: 'responses', maxTokens: 4096, strict: false }, { prompt: 'synthetic numbers', expected_count: 300 });
  assert.equal(sample.state, 'failed'); assert.match(sample.error, /拒绝|refusal/);
});

for (const [field, value] of [['output_index', -1], ['content_index', '0'], ['item_id', {}]]) {
  test(`fingerprint rejects invalid ${field} identity before accepting a completed done result`, async t => {
    const { gateway } = await setup(t, [
      { type: 'response.output_text.done', output_index: 0, content_index: 0, text: numberReply(300), [field]: value },
      { type: 'response.completed', response: { status: 'completed', output: [] } },
    ]);
    const sample = await sampleFingerprint(gateway, { model: 'fixture/responses', api: 'responses', maxTokens: 4096, strict: true }, { prompt: 'synthetic numbers', expected_count: 300 });
    assert.equal(sample.state, 'failed'); assert.match(sample.error, /索引/);
  });
}

test('fingerprint rejects a done snapshot with a different item identity on the same indices', async t => {
  const { gateway } = await setup(t, [
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg-first', delta: numberReply(20) },
    { type: 'response.output_text.done', output_index: 0, content_index: 0, item_id: 'msg-different', text: numberReply(300) },
    { type: 'response.completed', response: { status: 'completed', output: [] } },
  ]);
  const sample = await sampleFingerprint(gateway, { model: 'fixture/responses', api: 'responses', maxTokens: 4096, strict: true }, { prompt: 'synthetic numbers', expected_count: 300 });
  assert.equal(sample.state, 'failed'); assert.match(sample.error, /标识不一致/);
});

test('fingerprint repeated done does not charge the same bytes twice, while aggregate parts stay bounded', async t => {
  const text = numberReply(300) + ' '.repeat(1536 * 1024);
  for (const oversized of [false, true]) {
    const frames = [
      { type: 'response.output_text.done', output_index: 0, content_index: 0, text },
      { type: 'response.output_text.done', output_index: 0, content_index: 0, text },
    ];
    if (oversized) frames.push({ type: 'response.output_text.done', output_index: 0, content_index: 1, text }, { type: 'response.output_text.done', output_index: 0, content_index: 2, text });
    frames.push({ type: 'response.completed', response: { status: 'completed', output: [] } });
    const { gateway } = await setup(t, frames);
    const sample = await sampleFingerprint(gateway, { model: 'fixture/responses', api: 'responses', maxTokens: 4096, strict: true }, { prompt: 'synthetic numbers', expected_count: 300 });
    assert.equal(sample.state, oversized ? 'failed' : 'complete');
    if (oversized) assert.match(sample.error, /4 MiB/);
    else { assert.equal(sample.count, 300); assert.equal(sample.raw_text, text); }
  }
});

async function consumeParts(t, frames, mode, json = false) {
  const { gateway, payload } = await setup(t, frames, json);
  if (mode === 'generation') return gateway.generate(payload);
  const sample = await sampleFingerprint(gateway, { model: 'fixture/responses', api: 'responses', maxTokens: 4096, strict: true }, { prompt: 'synthetic numbers', expected_count: 300 });
  if (sample.state === 'failed') throw new Error(sample.error);
  return sample;
}

for (const mode of ['generation', 'fingerprint']) {
  for (const json of [false, true]) {
    test(`${mode} rejects 1025 distinct nonempty Responses text parts in ${json ? 'JSON' : 'SSE'}`, async t => {
      const parts = Array.from({ length: 1025 }, () => ({ type: 'output_text', text: '1, ' }));
      const frames = json ? { status: 'completed', output: [{ type: 'message', content: parts }] } : [
        ...parts.map((part, content_index) => ({ type: 'response.output_text.done', output_index: 0, content_index, text: part.text })),
        { type: 'response.completed', response: { status: 'completed', output: [] } },
      ];
      await assert.rejects(consumeParts(t, frames, mode, json), /部件.*(?:1024|过多|上限)/);
    });
  }
  test(`${mode} shares the 1024 part budget between text, raw reasoning and summary reasoning`, async t => {
    const frames = [
      { type: 'response.output_text.done', text: numberReply(300) },
      ...Array.from({ length: 512 }, (_unused, index) => ({ type: 'response.reasoning_text.delta', output_index: 1, content_index: index, delta: 'r' })),
      ...Array.from({ length: 512 }, (_unused, index) => ({ type: 'response.reasoning_summary_text.delta', output_index: 1, summary_index: index, delta: 's' })),
      { type: 'response.completed', response: { status: 'completed', output: [] } },
    ];
    await assert.rejects(consumeParts(t, frames, mode), /部件.*(?:1024|过多|上限)/);
  });
  test(`${mode} accepts exactly 1024 parts and repeated same-part snapshots without spending new slots`, async t => {
    const frames = [
      { type: 'response.output_text.done', output_index: Number.MAX_SAFE_INTEGER, content_index: Number.MAX_SAFE_INTEGER, text: numberReply(300) },
      ...Array.from({ length: 511 }, (_unused, index) => ({ type: 'response.reasoning_text.delta', output_index: 1, content_index: index, delta: 'r' })),
      ...Array.from({ length: 512 }, (_unused, index) => ({ type: 'response.reasoning_summary_text.delta', output_index: 1, summary_index: index, delta: 's' })),
      ...Array.from({ length: 10 }, () => ({ type: 'response.output_text.done', output_index: Number.MAX_SAFE_INTEGER, content_index: Number.MAX_SAFE_INTEGER, text: numberReply(300) })),
      { type: 'response.completed', response: { status: 'completed', output: [] } },
    ];
    const result = await consumeParts(t, frames, mode);
    assert.equal(mode === 'generation' ? result.finishReason : result.state, mode === 'generation' ? 'stop' : 'complete');
    if (mode === 'fingerprint') { assert.equal(result.count, 300); assert.equal(result.raw_text, numberReply(300)); }
  });
  test(`${mode} ignores empty Responses parts for the part budget`, async t => {
    const frames = [
      ...Array.from({ length: 1100 }, (_unused, index) => ({ type: 'response.output_text.delta', output_index: 0, content_index: index, delta: '' })),
      { type: 'response.output_text.done', text: numberReply(300) },
      { type: 'response.completed', response: { status: 'completed', output: [] } },
    ];
    const result = await consumeParts(t, frames, mode);
    assert.equal(mode === 'generation' ? result.finishReason : result.state, mode === 'generation' ? 'stop' : 'complete');
  });
}

test('nonstrict fingerprint part overflow stays a failure after enough prefix and preserves received text', async t => {
  const prefix = numberReply(320) + ', ';
  const { gateway } = await setup(t, [
    { type: 'response.output_text.delta', delta: prefix },
    ...Array.from({ length: 1024 }, (_unused, index) => ({ type: 'response.reasoning_text.delta', output_index: 1, content_index: index, delta: 'r' })),
    { type: 'response.completed', response: { status: 'completed', output: [] } },
  ]);
  const sample = await sampleFingerprint(gateway, { model: 'fixture/responses', api: 'responses', maxTokens: 4096, strict: false }, { prompt: 'synthetic numbers', expected_count: 300 });
  assert.equal(sample.state, 'failed'); assert.match(sample.error, /部件.*1024/); assert.equal(sample.raw_text, prefix);
});

test('generation part overflow keeps already delivered content and returns 502', async t => {
  const { gateway, payload } = await setup(t, [
    { type: 'response.output_text.delta', delta: FIXTURE_HTML },
    ...Array.from({ length: 1024 }, (_unused, index) => ({ type: 'response.reasoning_text.delta', output_index: 1, content_index: index, delta: 'r' })),
    { type: 'response.completed', response: { status: 'completed', output: [] } },
  ]);
  let content = '';
  await assert.rejects(gateway.generate(payload, { onChunk: value => { content += value.content || ''; } }), error => error.status === 502 && /部件.*1024/.test(error.message));
  assert.equal(content, FIXTURE_HTML);
});

test('JSON generation preserves equal text from distinct output items without treating it as a streamed duplicate', async t => {
  const body = { status: 'completed', output: [
    { type: 'message', content: [{ type: 'output_text', text: 'same' }] },
    { type: 'message', content: [{ type: 'output_text', text: 'same' }] },
  ] };
  const { gateway, payload } = await setup(t, body, true);
  let content = '';
  assert.equal((await gateway.generate(payload, { onChunk: value => { content += value.content || ''; } })).finishReason, 'stop');
  assert.equal(content, 'samesame');
});

for (const count of [2, 1024, 1025]) test(`terminal-only Responses SSE preserves and budgets ${count} same-text output items without IDs`, async t => {
  const { gateway, payload } = await setup(t, [{ type: 'response.completed', response: { status: 'completed', output: Array.from({ length: count }, () => ({ type: 'message', content: [{ type: 'output_text', text: 'same' }] })) } }]);
  let content = '';
  const generating = gateway.generate(payload, { onChunk: value => { content += value.content || ''; } });
  if (count > 1024) await assert.rejects(generating, error => error.status === 502 && /部件.*1024/.test(error.message));
  else { assert.equal((await generating).finishReason, 'stop'); assert.equal(content, 'same'.repeat(count)); }
});

test('one streamed part maps only once when a no-ID adapter renumbers two equal terminal items', async t => {
  const { gateway, payload } = await setup(t, [
    { type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'same' },
    { type: 'response.completed', response: { status: 'completed', output: [
      { type: 'message', content: [{ type: 'output_text', text: 'same' }] },
      { type: 'message', content: [{ type: 'output_text', text: 'same' }] },
    ] } },
  ]);
  let content = '';
  assert.equal((await gateway.generate(payload, { onChunk: value => { content += value.content || ''; } })).finishReason, 'stop');
  assert.equal(content, 'samesame');
});

test('terminal-only raw and summary reasoning preserve equal values from distinct output items', async t => {
  const { gateway, payload } = await setup(t, [{ type: 'response.completed', response: { status: 'completed', output: [
    { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'raw' }], summary: [{ type: 'summary_text', text: 'sum' }] },
    { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'raw' }], summary: [{ type: 'summary_text', text: 'sum' }] },
  ] } }]);
  let reasoning = '';
  assert.equal((await gateway.generate(payload, { onChunk: value => { reasoning += value.reasoning || ''; } })).finishReason, 'stop');
  assert.equal(reasoning, 'sumrawsumraw');
});

for (const mode of ['generation', 'fingerprint']) for (const overflow of [false, true]) {
  test(`${mode} maps known terminal item IDs to the existing shared budget after output-index renumbering${overflow ? ' and still rejects an extra real part' : ''}`, async t => {
    const text = numberReply(300), raw = Array.from({ length: 512 }, () => ({ type: 'reasoning_text', text: 'r' })), summaries = Array.from({ length: 511 }, () => ({ type: 'summary_text', text: 's' }));
    const frames = [
      { type: 'response.output_text.done', item_id: 'known-message', output_index: 7, content_index: 0, text },
      ...raw.map((value, content_index) => ({ type: 'response.reasoning_text.delta', item_id: 'known-reasoning', output_index: 99, content_index, delta: value.text })),
      ...summaries.map((value, summary_index) => ({ type: 'response.reasoning_summary_text.delta', item_id: 'known-reasoning', output_index: 99, summary_index, delta: value.text })),
      { type: 'response.completed', response: { status: 'completed', output: [
        { id: 'known-message', type: 'message', content: [{ type: 'output_text', text }] },
        { id: 'known-reasoning', type: 'reasoning', content: raw, summary: summaries },
        ...(overflow ? [{ id: 'extra-real-message', type: 'message', content: [{ type: 'output_text', text: 'extra' }] }] : []),
      ] } },
    ];
    if (overflow) await assert.rejects(consumeParts(t, frames, mode), /部件.*1024/);
    else {
      const value = await consumeParts(t, frames, mode);
      assert.equal(mode === 'generation' ? value.finishReason : value.state, mode === 'generation' ? 'stop' : 'complete');
      if (mode === 'fingerprint') { assert.equal(value.raw_text, text); assert.equal(value.count, 300); }
    }
  });
}

for (const family of ['output', 'reasoning', 'reasoning_summary']) {
  const part = { output_index: 1, content_index: 0, summary_index: 0 };
  test(`generation rejects a conflicting ${family} done identity even when its text is an existing suffix`, async t => {
    const { gateway, payload } = await setup(t, [
      { type: `response.${family}_text.delta`, ...part, item_id: 'original-item', delta: 'prefix same' },
      { type: `response.${family}_text.done`, ...part, item_id: 'conflicting-item', text: 'same' },
      { type: 'response.completed', response: { status: 'completed', output: [] } },
    ]);
    await assert.rejects(gateway.generate(payload), error => error.status === 502 && /标识不一致/.test(error.message));
  });
  test(`generation binds a ${family} identity first supplied by a suffix-only done`, async t => {
    const { gateway, payload } = await setup(t, [
      { type: `response.${family}_text.delta`, ...part, delta: 'prefix same' },
      { type: `response.${family}_text.done`, ...part, item_id: 'bound-item', text: 'same' },
      { type: `response.${family}_text.delta`, ...part, item_id: 'conflicting-item', delta: ' extra' },
      { type: 'response.completed', response: { status: 'completed', output: [] } },
    ]);
    await assert.rejects(gateway.generate(payload), error => error.status === 502 && /标识不一致/.test(error.message));
  });
  test(`generation preserves a legitimate ${family} suffix-only done without duplicate output`, async t => {
    const { gateway, payload } = await setup(t, [
      { type: `response.${family}_text.delta`, ...part, item_id: 'same-item', delta: 'prefix same' },
      { type: `response.${family}_text.done`, ...part, item_id: 'same-item', text: 'same' },
      { type: 'response.completed', response: { status: 'completed', output: [] } },
    ]);
    let content = '', reasoning = '';
    assert.equal((await gateway.generate(payload, { onChunk: value => { content += value.content || ''; reasoning += value.reasoning || ''; } })).finishReason, 'stop');
    assert.equal(content, family === 'output' ? 'prefix same' : '');
    assert.equal(reasoning, family === 'output' ? '' : 'prefix same');
  });
  for (const strict of [true, false]) test(`${strict ? 'strict' : 'nonstrict'} fingerprint rejects a conflicting ${family} suffix done after a complete numeric prefix`, async t => {
    const prefix = numberReply(320) + ', ';
    const { gateway } = await setup(t, [
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'numeric-item', delta: prefix },
      { type: `response.${family}_text.delta`, ...part, item_id: 'original-item', delta: 'prefix same' },
      { type: `response.${family}_text.done`, ...part, item_id: 'conflicting-item', text: 'same' },
      { type: 'response.completed', response: { status: 'completed', output: [] } },
    ]);
    const sample = await sampleFingerprint(gateway, { model: 'fixture/responses', api: 'responses', maxTokens: 4096, strict }, { prompt: 'synthetic numbers', expected_count: 300 });
    assert.equal(sample.state, 'failed');
    assert.match(sample.error, /标识不一致/);
    assert.equal(sample.raw_text, prefix + (family === 'output' ? 'prefix same' : ''));
  });
  for (const [field, value] of [['output_index', -1], [family === 'reasoning_summary' ? 'summary_index' : 'content_index', '0'], ['item_id', {}]]) {
    test(`nonstrict fingerprint rejects malformed ${family} ${field} identity after a complete numeric prefix`, async t => {
      const prefix = numberReply(320) + ', ';
      const { gateway } = await setup(t, [
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: prefix },
        { type: `response.${family}_text.done`, ...part, item_id: 'valid-item', text: 'same', [field]: value },
        { type: 'response.completed', response: { status: 'completed', output: [] } },
      ]);
      const sample = await sampleFingerprint(gateway, { model: 'fixture/responses', api: 'responses', maxTokens: 4096, strict: false }, { prompt: 'synthetic numbers', expected_count: 300 });
      assert.equal(sample.state, 'failed');
      assert.match(sample.error, /索引/);
      assert.equal(sample.raw_text, prefix);
    });
  }
}
