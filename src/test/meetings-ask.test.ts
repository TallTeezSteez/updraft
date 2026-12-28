import assert from 'node:assert/strict';
import { test } from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import { askAboutMeeting, askRequest, describeAskError, MAX_QUESTION } from '../main/meetings/ask';

// Step 10: Ask anything about a meeting.

const base = { transcript: '**You** (00:00:01): The coil comes Thursday.', notes: '## Summary\n\nCoil update.', history: [], question: 'When does the coil come?' };

test('the meeting is cached after the first question; history goes before the new question', () => {
  const r = askRequest({ ...base, model: 'claude-haiku-5-5', history: [{ question: 'Who spoke?', answer: 'You did.' }] });
  assert.equal(r.model, 'claude-haiku-5-5');
  assert.equal(r.system.length, 2);
  assert.match(r.system[1].text, /<transcript>[\s\S]*coil comes Thursday[\s\S]*<\/transcript>[\s\S]*<notes>/);
  assert.deepEqual(r.system[1].cache_control, { type: 'ephemeral' }, 'the transcript block is the cache breakpoint');
  assert.ok(!('cache_control' in r.system[0]));
  assert.deepEqual(r.messages.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.equal(r.messages[2].content, 'When does the coil come?');
  assert.ok(!('fallbacks' in r), 'Haiku 5.5 has no server-side fallback');
});

test('Opus and Sonnet ask with the default fallback; long questions and histories are trimmed', () => {
  for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5']) {
    const r = askRequest({ ...base, model }) as ReturnType<typeof askRequest> & { betas?: string[]; fallbacks?: string };
    assert.deepEqual(r.betas, ['server-side-fallback-2026-07-01']);
    assert.equal(r.fallbacks, 'default');
  }
  const long = askRequest({ ...base, model: 'claude-haiku-5-5', question: 'x'.repeat(MAX_QUESTION + 50), history: Array.from({ length: 25 }, (_, i) => ({ question: `q${i}`, answer: `a${i}` })) });
  assert.equal((long.messages.at(-1)!.content as string).length, MAX_QUESTION);
  assert.equal(long.messages.length, 21, 'the last 10 exchanges, then the question');
  assert.equal(long.messages[0].content, 'q15');
  const noNotes = askRequest({ ...base, model: 'claude-haiku-5-5', notes: null });
  assert.ok(!noNotes.system[1].text.includes('<notes>'));
});

test('without a key nothing is sent, and the reason says where to add one', async () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    await assert.rejects(askAboutMeeting({ ...base, apiKey: null, model: 'claude-haiku-5-5' }), (err) => {
      assert.match(describeAskError(err, 'claude-haiku-5-5'), /Add a Claude key in Settings > Writing/);
      return true;
    });
  } finally {
    if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
  }
});

test('API errors become plain reasons', () => {
  const connection = new Anthropic.APIConnectionError({ message: 'offline' });
  assert.match(describeAskError(connection, 'm'), /Couldn't reach Anthropic/);
  assert.match(describeAskError(new Error('odd'), 'm'), /odd/);
});
