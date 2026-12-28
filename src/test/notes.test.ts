import assert from 'node:assert/strict';
import { test } from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { describeNotesError, NoApiKeyError } from '../main/meetings/notes';

const apiError = (status: number, message: string) =>
  Anthropic.APIError.generate(status, { type: 'error', error: { type: 'x', message } }, message, new Headers());

test('meeting notes default to Claude Haiku 5.5', () => {
  assert.equal(DEFAULT_SETTINGS.meetingNotesModel, 'claude-haiku-5-5');
});

test('notes errors say what went wrong and what to do', () => {
  const model = 'claude-haiku-5-5';
  const cases: [unknown, RegExp][] = [
    [new NoApiKeyError(), /No Anthropic API key is saved\. Add it in Settings > Writing/],
    [apiError(401, 'invalid x-api-key'), /didn't accept the API key/],
    [apiError(403, 'forbidden'), /isn't allowed to use claude-haiku-5-5/],
    [apiError(404, 'model: nope'), /doesn't recognize the model "claude-haiku-5-5"/],
    [apiError(429, 'rate limited'), /limiting requests/],
    [apiError(400, 'Your credit balance is too low to access the Anthropic API.'), /out of credit/],
    [apiError(400, 'bad schema'), /couldn't process the request: .*bad schema/],
    [apiError(529, 'Overloaded'), /service had a problem \(error 529\)/],
    [new Anthropic.APIConnectionError({ message: 'offline' }), /Couldn't reach Anthropic/],
  ];
  for (const [err, expected] of cases) assert.match(describeNotesError(err, model), expected);
});
