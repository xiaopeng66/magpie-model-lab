import test from 'node:test';
import assert from 'node:assert/strict';
import { Gateway, buildGenerationRequest } from '../lib/gateway.mjs';
import { sampleFingerprint } from '../lib/fingerprint-sample.mjs';
import { fingerprintGateway, numberReply } from './fingerprint-helpers.mjs';
import { temporary } from './helpers.mjs';

const completed = output => ({ type: 'response.completed', response: { status: 'completed', output } });
const message = text => ({ type: 'message', content: [{ type: 'output_text', text }] });

async function setup(t, frames) {
  const upstream = await fingerprintGateway(t, { handler: ({ res, chunk }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const frame of frames) chunk(frame);
    res.end();
  } });
  const gateway = new Gateway({ url: upstream.url, configDir: await temporary(t) });
  const payload = buildGenerationRequest(upstream.url + '/v1', { id: 'fixture/responses', efforts: [] }, { prompt: 'synthetic response', api: 'responses', maxTokens: 4096 });
  return { gateway, payload };
}

async function consume(t, frames, mode) {
  const { gateway, payload } = await setup(t, frames);
  if (mode === 'fingerprint') {
    const result = await sampleFingerprint(gateway, { model: 'fixture/responses', api: 'responses', maxTokens: 4096, strict: true }, { prompt: 'synthetic numbers', expected_count: 300 });
    if (result.state === 'failed') throw new Error(result.error);
    return result;
  }
  let content = '', reasoning = '';
  const result = await gateway.generate(payload, { onChunk: chunk => {
    content = chunk.replace?.content ?? content + (chunk.content || '');
    reasoning = chunk.replace?.reasoning ?? reasoning + (chunk.reasoning || '');
  } });
  return { ...result, content, reasoning };
}

async function fingerprint(t, frames, strict = true) {
  const { gateway } = await setup(t, frames);
  return sampleFingerprint(gateway, { model: 'fixture/responses', api: 'responses', maxTokens: 4096, strict }, { prompt: 'synthetic numbers', expected_count: 300 });
}

for (const done of [false, true]) test(`an earlier text part is extended in place${done ? ' at done' : ' at completion'}`, async t => {
  const item = { item_id: 'answer', output_index: 0 };
  const value = await consume(t, [
    { ...item, type: 'response.output_text.delta', content_index: 0, delta: '最终答' },
    { ...item, type: 'response.output_text.delta', content_index: 1, delta: '21' },
    ...(done ? [{ ...item, type: 'response.output_text.done', content_index: 0, text: '最终答案：' }] : []),
    completed([{ id: 'answer', type: 'message', content: ['最终答案：', '21'].map(text => ({ type: 'output_text', text })) }]),
  ], 'generation');
  assert.equal(value.content, '最终答案：21');
});

test('a complete terminal answer resolves reordered stable IDs without adding text twice', async t => {
  const value = await consume(t, [
    { type: 'response.output_text.delta', item_id: 'post', output_index: 3, delta: '21' },
    { type: 'response.output_text.delta', item_id: 'prefix', output_index: 4, delta: '最终答案：' },
    completed([{ ...message('最终答案：'), id: 'prefix' }, { ...message('21'), id: 'post' }]),
  ], 'generation');
  assert.equal(value.content, '最终答案：21');
});

for (const family of ['output', 'reasoning', 'reasoning_summary']) {
  for (const count of [2, 3]) test(`renumbered no-ID ${family} items preserve ${count} equal logical parts once`, async t => {
    const text = 'same', frames = Array.from({ length: count }, (_, index) => ({ type: `response.${family}_text.delta`, output_index: index + 4, content_index: 0, summary_index: 0, delta: text }));
    const item = family === 'output' ? message(text) : { type: 'reasoning', [family === 'reasoning' ? 'content' : 'summary']: [{ type: family === 'reasoning' ? 'reasoning_text' : 'summary_text', text }] };
    const value = await consume(t, [...frames, completed(Array.from({ length: count }, () => item))], 'generation');
    assert.equal(value.content, family === 'output' ? text.repeat(count) : '');
    assert.equal(value.reasoning, family === 'output' ? '' : text.repeat(count));
  });
  test(`renumbered no-ID ${family} matching leaves a new equal terminal item distinct`, async t => {
    const text = 'same', item = family === 'output' ? message(text) : { type: 'reasoning', [family === 'reasoning' ? 'content' : 'summary']: [{ type: family === 'reasoning' ? 'reasoning_text' : 'summary_text', text }] };
    const value = await consume(t, [
      { type: `response.${family}_text.delta`, output_index: 4, content_index: 0, summary_index: 0, delta: text },
      { type: `response.${family}_text.delta`, output_index: 5, content_index: 0, summary_index: 0, delta: text },
      completed([item, item, item]),
    ], 'generation');
    assert.equal(family === 'output' ? value.content : value.reasoning, text.repeat(3));
  });
}

for (const mode of ['generation', 'fingerprint']) {
  test(`${mode} reserves explicit terminal IDs before matching anonymous equal parts`, async t => {
    const frames = Array.from({ length: 1024 }, (_, index) => ({ type: 'response.output_text.delta', output_index: 5000 + index, content_index: 0, ...(index === 0 ? { item_id: 'stable-item' } : {}), delta: '1, ' }));
    const output = [...Array.from({ length: 1023 }, () => message('1, ')), { ...message('2, '), id: 'stable-item' }];
    const value = await consume(t, [...frames, completed(output)], mode);
    if (mode === 'fingerprint') { assert.equal(value.count, 1024); assert.equal(value.raw_text, '1, '.repeat(1023) + '2, '); }
    else { assert.equal(value.finishReason, 'stop'); assert.equal(value.content, '1, '.repeat(1023) + '2, '); }
  });
  for (const count of [513, 1024]) test(`${mode} budgets ${count} no-ID text parts once across terminal renumbering`, async t => {
    const parts = Array.from({ length: count }, (_, index) => ({ type: 'output_text', text: `${index % 300 + 1}, ` }));
    const frames = parts.map((part, content_index) => ({ type: 'response.output_text.delta', output_index: 7, content_index, delta: part.text }));
    const value = await consume(t, [...frames, completed([{ type: 'message', content: parts }])], mode);
    const expected = parts.map(part => part.text).join('');
    assert.equal(mode === 'fingerprint' ? value.raw_text : value.content, expected);
    if (mode === 'fingerprint') assert.equal(value.count, count);
  });
  test(`${mode} keeps stable-ID terminal corrections in their existing budget after renumbering`, async t => {
    const parts = Array.from({ length: 1024 }, (_, index) => ({ type: 'output_text', text: `${(index + 1) % 300 + 1}, ` }));
    const streamed = parts.map((_part, content_index) => ({ type: 'response.output_text.delta', output_index: 7, item_id: 'stable-message', content_index, delta: `${content_index % 300 + 1}, ` }));
    const value = await consume(t, [...streamed, completed([{ id: 'stable-message', type: 'message', content: parts }])], mode);
    if (mode === 'fingerprint') { assert.equal(value.count, 1024); assert.equal(value.raw_text, parts.map(part => part.text).join('')); }
    else { assert.equal(value.finishReason, 'stop'); assert.equal(value.content, parts.map(part => part.text).join('')); }
  });
  for (const overflow of [false, true]) test(`${mode} reconciles no-ID raw and summary budget separately${overflow ? ' and rejects a real 1025th part' : ''}`, async t => {
    const text = numberReply(300), raw = Array.from({ length: 512 }, () => ({ type: 'reasoning_text', text: 'raw' })), summary = Array.from({ length: 511 }, () => ({ type: 'summary_text', text: 'summary' }));
    const frames = [
      { type: 'response.output_text.done', output_index: 7, content_index: 0, text },
      ...raw.flatMap((part, content_index) => [
        { type: 'response.reasoning_text.delta', output_index: 99, content_index, delta: 'r' },
        { type: 'response.reasoning_text.delta', output_index: 99, content_index, delta: 'aw' },
        { type: 'response.reasoning_text.done', output_index: 99, content_index, text: 'aw' },
      ]),
      ...summary.flatMap((part, summary_index) => [
        { type: 'response.reasoning_summary_text.delta', output_index: 99, summary_index, delta: 'sum' },
        { type: 'response.reasoning_summary_text.delta', output_index: 99, summary_index, delta: 'mary' },
        { type: 'response.reasoning_summary_text.done', output_index: 99, summary_index, text: 'mary' },
      ]),
      completed([message(text), { type: 'reasoning', content: raw, summary }, ...(overflow ? [message('1, ')] : [])]),
    ];
    if (overflow) await assert.rejects(consume(t, frames, mode), /部件.*1024/);
    else {
      const value = await consume(t, frames, mode);
      assert.equal(mode === 'fingerprint' ? value.raw_text : value.content, text);
      if (mode === 'generation') assert.equal(value.reasoning, 'raw'.repeat(512) + 'summary'.repeat(511));
    }
  });
}

for (const family of ['reasoning', 'reasoning_summary']) {
  test(`fingerprint ${family} done-only snapshots enforce the shared 4 MiB byte budget`, async t => {
    const frames = Array.from({ length: 6 }, (_, index) => ({ type: `response.${family}_text.done`, output_index: 90, content_index: index, summary_index: index, text: 'r'.repeat(768 * 1024) }));
    await assert.rejects(consume(t, [...frames, completed([message(numberReply(300))])], 'fingerprint'), /4 MiB/);
  });
  test(`fingerprint ${family} repeated done and renumbered terminal snapshot preserve logical reasoning count`, async t => {
    const text = 'reasoning'.repeat(1024), type = family === 'reasoning' ? 'reasoning_text' : 'summary_text';
    const value = await consume(t, [
      { type: `response.${family}_text.delta`, output_index: 90, content_index: 0, summary_index: 0, delta: text.slice(0, 10) },
      { type: `response.${family}_text.done`, output_index: 90, content_index: 0, summary_index: 0, text },
      { type: `response.${family}_text.done`, output_index: 90, content_index: 0, summary_index: 0, text },
      completed([{ type: 'reasoning', [family === 'reasoning' ? 'content' : 'summary']: [{ type, text }] }, message(numberReply(300))]),
    ], 'fingerprint');
    assert.equal(value.reasoningChars, text.length);
    assert.equal(value.raw_text, numberReply(300));
  });
  for (const surface of ['done', 'terminal']) test(`nonstrict fingerprint ${family} ${surface} overflow remains failed after enough numeric prefix`, async t => {
    const prefix = numberReply(320) + ', ', part = 'r'.repeat(768 * 1024), type = family === 'reasoning' ? 'reasoning_text' : 'summary_text';
    const frames = [{ type: 'response.output_text.delta', delta: prefix },
      ...Array.from({ length: surface === 'done' ? 6 : 4 }, (_, index) => ({ type: `response.${family}_text.done`, output_index: 90, content_index: index + 10, summary_index: index + 10, text: part })),
      completed(surface === 'terminal' ? [{ type: 'reasoning', [family === 'reasoning' ? 'content' : 'summary']: Array.from({ length: 2 }, () => ({ type, text: 's'.repeat(768 * 1024) })) }, message(prefix)] : [message(prefix)]),
    ];
    const value = await fingerprint(t, frames, false);
    assert.equal(value.state, 'failed');
    assert.match(value.error, /4 MiB/);
    assert.equal(value.raw_text, prefix);
  });
  test(`fingerprint ${family} done correction replaces the old byte and character count`, async t => {
    const value = await fingerprint(t, [
      { type: `response.${family}_text.done`, output_index: 90, content_index: 0, summary_index: 0, text: 'long original reasoning' },
      { type: `response.${family}_text.done`, output_index: 90, content_index: 0, summary_index: 0, text: 'new' },
      { type: `response.${family}_text.done`, output_index: 90, content_index: 0, summary_index: 0, text: 'ew' },
      completed([message(numberReply(300))]),
    ]);
    assert.equal(value.state, 'complete'); assert.equal(value.reasoningChars, 3);
  });
}

test('nonstrict fingerprint rejects a single oversized SSE frame after enough numeric prefix', async t => {
  const prefix = numberReply(320) + ', ';
  const value = await fingerprint(t, [
    { type: 'response.output_text.delta', delta: prefix },
    { type: 'response.reasoning_text.done', output_index: 90, content_index: 0, text: 'r'.repeat(4 * 1024 * 1024) },
    completed([]),
  ], false);
  assert.equal(value.state, 'failed'); assert.match(value.error, /过大/); assert.equal(value.raw_text, prefix);
});

test('fingerprint sums text, raw and summary UTF-8 bytes within one output budget', async t => {
  const prefix = numberReply(300) + ', ', half = '中'.repeat(512 * 1024);
  const value = await fingerprint(t, [
    { type: 'response.output_text.delta', delta: prefix },
    { type: 'response.reasoning_text.done', output_index: 1, content_index: 0, text: half },
    { type: 'response.reasoning_summary_text.done', output_index: 1, summary_index: 0, text: half },
    { type: 'response.output_text.done', output_index: 0, content_index: 1, text: ' '.repeat(1024 * 1024) },
    completed([]),
  ]);
  assert.equal(value.state, 'failed'); assert.match(value.error, /4 MiB/); assert.equal(value.reasoningChars, half.length * 2);
});
