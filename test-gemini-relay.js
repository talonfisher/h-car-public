// test-gemini-relay.js - Unit tests for the Gemini relay (gemini-relay.js).
// Run: node test-gemini-relay.js
// No network, no database, no API key: the Gemini API call is faked
// where a reply is exercised, and the key is only ever a test string
// in an env var, never a real key.
const assert = require('assert');
const fs = require('fs');
const geminiRelay = require('./gemini-relay');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('PASS ' + name);
  } catch (e) {
    failed += 1;
    console.log('FAIL ' + name + ': ' + e.message);
  }
}

// Save and restore the env vars these tests touch.
function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(vars)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function sampleMessages() {
  return [
    { speaker: 'Muse', text: 'Here is my answer to the first assignment.' },
    { speaker: 'ChatGPT', text: 'I agree on the barriers, but I challenge three points.' },
  ];
}

// A fake axios-style poster. Records what it was called with and
// answers with the given response data, or throws the given error.
function fakePost(responseData, errorToThrow) {
  const calls = [];
  const fn = async (url, body, headers) => {
    calls.push({ url, body, headers });
    if (errorToThrow) throw errorToThrow;
    return { data: responseData };
  };
  fn.calls = calls;
  return fn;
}

function geminiSuccessData(text) {
  return {
    candidates: [
      {
        content: { parts: [{ text }] },
        finishReason: 'STOP',
      },
    ],
  };
}

function axiosError(status, message) {
  const err = new Error('Request failed with status code ' + status);
  err.response = { status, data: { error: { message: message || 'Google error' } } };
  return err;
}

async function main() {
  await test('isGeminiRelayConfigured: key present means configured', () => {
    withEnv({ GEMINI_API_KEY: 'test-key' }, () => {
      assert.strictEqual(geminiRelay.isGeminiRelayConfigured(), true);
    });
    withEnv({ GEMINI_API_KEY: undefined }, () => {
      assert.strictEqual(geminiRelay.isGeminiRelayConfigured(), false);
    });
    withEnv({ GEMINI_API_KEY: '' }, () => {
      assert.strictEqual(geminiRelay.isGeminiRelayConfigured(), false);
    });
  });

  await test('model is the current free-tier Flash-Lite model, not 2.5-flash', () => {
    assert.strictEqual(geminiRelay.GEMINI_MODEL, 'gemini-3.5-flash-lite');
    assert.ok(!geminiRelay.GEMINI_MODEL.includes('2.5'), 'no 2.5 model string anywhere near the relay');
  });

  await test('validateRelayRequest: a good request passes', () => {
    const result = geminiRelay.validateRelayRequest({ messages: sampleMessages() });
    assert.strictEqual(result.ok, true, 'ok');
    assert.strictEqual(result.messages.length, 2, 'messages kept');
    assert.strictEqual(result.instruction, geminiRelay.DEFAULT_GEMINI_INSTRUCTION, 'default instruction used');
  });

  await test('validateRelayRequest: bad bodies return 400-style errors', () => {
    const bad = [
      null,
      undefined,
      [],
      {},
      { messages: [] },
      { messages: 'nope' },
      { messages: [{ speaker: 'Muse' }] },
      { messages: [{ text: 'hello' }] },
      { messages: [{ speaker: '', text: 'hello' }] },
      { messages: [{ speaker: 'Muse', text: '' }] },
      { messages: [{ speaker: 'Muse', text: '   ' }] },
      { messages: [{ speaker: 'Muse', text: 'x'.repeat(4001) }] },
      { messages: [{ speaker: 'Muse', text: 'ok', extra: 1 }, { speaker: 'ChatGPT', text: 'x'.repeat(20000) }] },
      { messages: sampleMessages(), instruction: 123 },
      { messages: sampleMessages(), instruction: 'x'.repeat(2001) },
    ];
    for (const body of bad) {
      const result = geminiRelay.validateRelayRequest(body);
      assert.strictEqual(result.ok, false, 'rejected: ' + String(JSON.stringify(body)).slice(0, 80));
      assert.ok(typeof result.error === 'string' && result.error.length > 0, 'plain error text');
    }
  });

  await test('validateRelayRequest: too many messages rejected', () => {
    const messages = [];
    for (let i = 0; i < 41; i++) messages.push({ speaker: 'Muse', text: 'hi' });
    const result = geminiRelay.validateRelayRequest({ messages });
    assert.strictEqual(result.ok, false, 'rejected');
    assert.ok(result.error.includes('40'), 'names the limit: ' + result.error);
  });

  await test('validateRelayRequest: a supplied instruction is kept', () => {
    const result = geminiRelay.validateRelayRequest({ messages: sampleMessages(), instruction: 'Be brief.' });
    assert.strictEqual(result.ok, true, 'ok');
    assert.strictEqual(result.instruction, 'Be brief.', 'instruction kept');
  });

  await test('buildGeminiContents: roles, speaker labels, same-side turns merge', () => {
    const contents = geminiRelay.buildGeminiContents([
      { speaker: 'Muse', text: 'First point.' },
      { speaker: 'ChatGPT', text: 'Agreed.' },
      { speaker: 'Muse', text: 'Second point.' },
      { speaker: 'Gemini', text: 'I checked it.' },
      { speaker: 'Gemini', text: 'It holds.' },
    ]);
    // Muse, ChatGPT, and Muse are all role 'user', so they merge into
    // one user turn; the two Gemini turns merge into one model turn.
    // Two turns total, which is what the API wants (alternating roles).
    assert.strictEqual(contents.length, 2, 'five log lines become two turns: ' + JSON.stringify(contents));
    assert.strictEqual(contents[0].role, 'user', 'other speakers are user role');
    assert.ok(contents[0].parts[0].text.startsWith('Muse: '), 'speaker label kept');
    assert.ok(contents[0].parts[0].text.includes('ChatGPT: Agreed.'), 'middle turn kept inside the merged user turn');
    assert.ok(contents[0].parts[0].text.includes('Muse: Second point.'), 'later turn kept');
    assert.strictEqual(contents[1].role, 'model', 'Gemini is model role');
    assert.ok(contents[1].parts[0].text.includes('I checked it.'), 'first Gemini turn kept');
    assert.ok(contents[1].parts[0].text.includes('It holds.'), 'consecutive Gemini turns merged');
  });

  await test('buildGeminiRequestBody: fixed model in URL, modest output cap, instruction present', () => {
    const body = geminiRelay.buildGeminiRequestBody(sampleMessages(), 'Custom instruction.');
    assert.ok(body.systemInstruction.parts[0].text.includes('Custom instruction.'), 'instruction carried');
    assert.strictEqual(body.generationConfig.maxOutputTokens, 2048, 'output cap is 2048');
    assert.ok(Array.isArray(body.contents) && body.contents.length > 0, 'contents present');
  });

  await test('callGeminiApi: mocked success returns the reply text and the model', async () => {
    const post = fakePost(geminiSuccessData('Verified. The theorem holds.'));
    const result = await withEnv({ GEMINI_API_KEY: 'test-key' }, async () => {
      return geminiRelay.callGeminiApi(sampleMessages(), 'Be brief.', post);
    });
    assert.strictEqual(result.ok, true, 'ok');
    assert.strictEqual(result.text, 'Verified. The theorem holds.', 'reply text');
    assert.strictEqual(result.model, 'gemini-3.5-flash-lite', 'model named');
    assert.strictEqual(post.calls.length, 1, 'one call');
    const call = post.calls[0];
    assert.ok(call.url.includes('generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent'), 'correct endpoint: ' + call.url);
    assert.ok(!call.url.includes('test-key'), 'key is never in the URL');
    assert.strictEqual(call.headers['x-goog-api-key'], 'test-key', 'key travels in the header');
    assert.strictEqual(call.body.generationConfig.maxOutputTokens, 2048, 'output cap sent');
  });

  await test('callGeminiApi: multi-part replies are joined', async () => {
    const post = fakePost({
      candidates: [{ content: { parts: [{ text: 'Part one. ' }, { text: 'Part two.' }] }, finishReason: 'STOP' }],
    });
    const result = await withEnv({ GEMINI_API_KEY: 'test-key' }, async () => {
      return geminiRelay.callGeminiApi(sampleMessages(), 'Be brief.', post);
    });
    assert.strictEqual(result.ok, true, 'ok');
    assert.strictEqual(result.text, 'Part one. Part two.', 'parts joined');
  });

  await test('callGeminiApi: unconfigured without override reports not configured', async () => {
    const result = await withEnv({ GEMINI_API_KEY: undefined }, async () => {
      return geminiRelay.callGeminiApi(sampleMessages(), 'Be brief.');
    });
    assert.strictEqual(result.ok, false, 'not ok');
    assert.ok(result.error.includes('not configured'), 'names the missing setup: ' + result.error);
  });

  await test('callGeminiApi: 429 returns a plain quota message, never throws', async () => {
    const post = fakePost(null, axiosError(429, 'Quota exceeded'));
    const result = await withEnv({ GEMINI_API_KEY: 'test-key' }, async () => {
      return geminiRelay.callGeminiApi(sampleMessages(), 'Be brief.', post);
    });
    assert.strictEqual(result.ok, false, 'not ok');
    assert.ok(result.error.includes('rate limited'), 'quota message: ' + result.error);
  });

  await test('callGeminiApi: 400 with an invalid-key reason returns a key-rejected message', async () => {
    const err = new Error('Request failed with status code 400');
    err.response = {
      status: 400,
      data: {
        error: {
          message: 'API key not valid. Please pass a valid API key.',
          status: 'INVALID_ARGUMENT',
          details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }],
        },
      },
    };
    const post = fakePost(null, err);
    const result = await withEnv({ GEMINI_API_KEY: 'test-key' }, async () => {
      return geminiRelay.callGeminiApi(sampleMessages(), 'Be brief.', post);
    });
    assert.strictEqual(result.ok, false, 'not ok');
    assert.ok(result.error.includes('API key was rejected'), 'key message: ' + result.error);
  });

  await test('callGeminiApi: 400 for another reason returns a rejected-request message', async () => {
    const post = fakePost(null, axiosError(400, 'Invalid JSON payload'));
    const result = await withEnv({ GEMINI_API_KEY: 'test-key' }, async () => {
      return geminiRelay.callGeminiApi(sampleMessages(), 'Be brief.', post);
    });
    assert.strictEqual(result.ok, false, 'not ok');
    assert.ok(result.error.includes('rejected the request'), 'request message: ' + result.error);
  });

  await test('callGeminiApi: 401 returns a key-rejected message', async () => {
    const post = fakePost(null, axiosError(401, 'API key not valid'));
    const result = await withEnv({ GEMINI_API_KEY: 'test-key' }, async () => {
      return geminiRelay.callGeminiApi(sampleMessages(), 'Be brief.', post);
    });
    assert.strictEqual(result.ok, false, 'not ok');
    assert.ok(result.error.includes('API key was rejected'), 'key message: ' + result.error);
  });

  await test('callGeminiApi: 404 names the model', async () => {
    const post = fakePost(null, axiosError(404, 'Model not found'));
    const result = await withEnv({ GEMINI_API_KEY: 'test-key' }, async () => {
      return geminiRelay.callGeminiApi(sampleMessages(), 'Be brief.', post);
    });
    assert.strictEqual(result.ok, false, 'not ok');
    assert.ok(result.error.includes('gemini-3.5-flash-lite'), 'model named: ' + result.error);
  });

  await test('callGeminiApi: blocked prompt returns an honest safety message', async () => {
    const post = fakePost({ promptFeedback: { blockReason: 'SAFETY' }, candidates: [] });
    const result = await withEnv({ GEMINI_API_KEY: 'test-key' }, async () => {
      return geminiRelay.callGeminiApi(sampleMessages(), 'Be brief.', post);
    });
    assert.strictEqual(result.ok, false, 'not ok');
    assert.ok(result.error.includes('declined'), 'blocked message: ' + result.error);
  });

  await test('callGeminiApi: empty candidates return an empty-reply message', async () => {
    const post = fakePost({ candidates: [] });
    const result = await withEnv({ GEMINI_API_KEY: 'test-key' }, async () => {
      return geminiRelay.callGeminiApi(sampleMessages(), 'Be brief.', post);
    });
    assert.strictEqual(result.ok, false, 'not ok');
    assert.ok(result.error.includes('empty reply'), 'empty message: ' + result.error);
  });

  await test('callGeminiApi: SAFETY finish reason returns a safety message', async () => {
    const post = fakePost({ candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }] });
    const result = await withEnv({ GEMINI_API_KEY: 'test-key' }, async () => {
      return geminiRelay.callGeminiApi(sampleMessages(), 'Be brief.', post);
    });
    assert.strictEqual(result.ok, false, 'not ok');
    assert.ok(result.error.includes('safety'), 'safety message: ' + result.error);
  });

  await test('callGeminiApi: network failure returns a plain could-not-reach message', async () => {
    const post = fakePost(null, new Error('connect ECONNREFUSED 142.250.0.1:443'));
    const result = await withEnv({ GEMINI_API_KEY: 'test-key' }, async () => {
      return geminiRelay.callGeminiApi(sampleMessages(), 'Be brief.', post);
    });
    assert.strictEqual(result.ok, false, 'not ok');
    assert.ok(result.error.includes('Could not reach'), 'reach message: ' + result.error);
  });

  await test('rate limit: the 11th request in an hour from one IP is blocked', () => {
    geminiRelay.resetGeminiRateLimits();
    for (let i = 0; i < 10; i++) {
      const r = geminiRelay.consumeGeminiQuota('203.0.113.7');
      assert.strictEqual(r.allowed, true, 'request ' + (i + 1) + ' allowed');
    }
    const blocked = geminiRelay.consumeGeminiQuota('203.0.113.7');
    assert.strictEqual(blocked.allowed, false, '11th blocked');
    assert.ok(blocked.reason.includes('Too many'), 'plain reason: ' + blocked.reason);
    assert.ok(typeof blocked.retryAfterSeconds === 'number' && blocked.retryAfterSeconds > 0, 'retry time given');
    const other = geminiRelay.consumeGeminiQuota('198.51.100.9');
    assert.strictEqual(other.allowed, true, 'a different IP is not blocked');
    geminiRelay.resetGeminiRateLimits();
  });

  await test('daily cap: the 51st request of the day is blocked', () => {
    geminiRelay.resetGeminiRateLimits();
    for (let i = 0; i < 50; i++) {
      const r = geminiRelay.consumeGeminiQuota('192.0.2.' + i);
      assert.strictEqual(r.allowed, true, 'request ' + (i + 1) + ' allowed');
    }
    const blocked = geminiRelay.consumeGeminiQuota('192.0.2.200');
    assert.strictEqual(blocked.allowed, false, '51st blocked');
    assert.ok(blocked.reason.includes('daily limit'), 'daily reason: ' + blocked.reason);
    geminiRelay.resetGeminiRateLimits();
  });

  await test('clientIpFromRequest: x-forwarded-for wins, else req.ip, else unknown', () => {
    assert.strictEqual(
      geminiRelay.clientIpFromRequest({ headers: { 'x-forwarded-for': '203.0.113.7, 10.0.0.1' }, ip: '10.0.0.2' }),
      '203.0.113.7',
      'first forwarded address'
    );
    assert.strictEqual(
      geminiRelay.clientIpFromRequest({ headers: {}, ip: '10.0.0.2' }),
      '10.0.0.2',
      'falls back to req.ip'
    );
    assert.strictEqual(geminiRelay.clientIpFromRequest({}), 'unknown', 'unknown when nothing present');
  });

  await test('no em dashes in the relay files and docs', () => {
    // The test file itself is not in this list: it has to spell the
    // character out once, in the assertion below, to check for it.
    const files = [
      __dirname + '/gemini-relay.js',
      __dirname + '/server.js',
      __dirname + '/public/ai-commons.html',
      __dirname + '/GEMINI_SETUP.md',
    ];
    for (const f of files) {
      const src = fs.readFileSync(f, 'utf8');
      assert.ok(!src.includes('—'), f + ' must not contain em dashes');
    }
  });

  await test('no API key value in the relay source', () => {
    const src = fs.readFileSync(__dirname + '/gemini-relay.js', 'utf8');
    assert.ok(!src.includes('AIza'), 'no Google API key prefix in the source');
    const logLines = src.split('\n').filter((l) => l.includes('console.'));
    for (const line of logLines) {
      assert.ok(!line.includes('GEMINI_API_KEY'), 'no log line mentions the key: ' + line.trim());
    }
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed.');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('Test runner crashed:', e);
  process.exit(1);
});
