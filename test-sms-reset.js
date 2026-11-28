// test-sms-reset.js - Unit tests for the SMS password reset (sms-reset.js).
// Run: node test-sms-reset.js
// No database, no network: the Twilio sender and the database callbacks
// are faked where a send is exercised, and the code hash is checked
// against the code that was actually "sent".
//
// What is proven here:
//   (a) The 6-digit code is generated, hashed, and verified with a
//       constant-time compare; a wrong code never matches.
//   (b) Phone numbers are masked (***-***-0852) and normalized to
//       E.164 for Twilio; only numbers actually on file are offered.
//   (c) Codes expire after 15 minutes, die after 5 wrong attempts,
//       and cannot be reused once used.
//   (d) At most 3 codes per hour per account.
//   (e) Twilio not configured returns an honest 503 and sends
//       nothing, and stores nothing.
//   (f) A failed send deletes the just-created code, so a failed
//       attempt does not burn one of the 3 hourly codes.
//   (g) The happy path sends one text to the right number with a code
//       that matches the stored hash.
//
// The server.js wiring (the SQL, the three endpoints, the settings
// phone field) cannot be unit tested without a live database:
// server.js starts the server and connects to Postgres on require, and
// no test database is available locally. That wiring was verified by
// review plus `node --check server.js`. The rules it applies are the
// helpers tested here.
const assert = require('assert');
const smsReset = require('./sms-reset');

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

// Fake database callbacks for sendResetCode: an in-memory row store.
function makeStore() {
  const rows = [];
  let nextId = 1;
  return {
    rows,
    async insertCode(row) {
      const id = nextId;
      nextId += 1;
      rows.push({ id, ...row });
      return id;
    },
    async deleteCode(id) {
      const i = rows.findIndex((r) => r.id === id);
      if (i >= 0) rows.splice(i, 1);
    },
  };
}

// Fake Twilio sender. Records every call; resolves sent or not.
function makeSender(sent) {
  const calls = [];
  return {
    calls,
    async sendSms(to, body) {
      calls.push({ to, body });
      if (sent) return { sent: true };
      return { sent: false, reason: 'SMS send failed: 401 Unauthorized' };
    },
  };
}

// Two stored numbers, as Talon confirmed them: his own phone and
// Meagan's phone as his primary emergency contact.
const TALON_USER = {
  id: 1,
  phone: '250-465-0852',
  emergency_contact_name: 'Meagan Fisher',
  emergency_contact_phone: '(250) 218-1784',
};

const NOW = Date.now();

async function main() {
  await test('generateResetCode: 6 digits, never starts with 0, varies', () => {
    const seen = new Set();
    for (let i = 0; i < 10; i += 1) {
      const code = smsReset.generateResetCode();
      assert.ok(/^\d{6}$/.test(code), '6 digits: ' + code);
      assert.ok(code[0] !== '0', 'no leading zero: ' + code);
      seen.add(code);
    }
    assert.ok(seen.size > 1, 'codes vary across calls');
  });

  await test('hash and verify: right code matches, wrong code does not', () => {
    const hash = smsReset.hashResetCode('482917');
    assert.strictEqual(smsReset.verifyResetCode('482917', hash), true, 'right code verifies');
    assert.strictEqual(smsReset.verifyResetCode('482918', hash), false, 'wrong code fails');
    assert.strictEqual(smsReset.verifyResetCode('48291', hash), false, 'short code fails');
    assert.strictEqual(smsReset.verifyResetCode('', hash), false, 'empty code fails');
  });

  await test('verifyResetCode never throws on garbage input', () => {
    assert.strictEqual(smsReset.verifyResetCode('482917', 'not-a-hash'), false);
    assert.strictEqual(smsReset.verifyResetCode('482917', null), false);
    assert.strictEqual(smsReset.verifyResetCode(null, 'abc'), false);
    assert.strictEqual(smsReset.verifyResetCode(482917, smsReset.hashResetCode('482917')), false, 'non-string code fails');
  });

  await test('maskPhone: ***-***-0852 and ***-***-1784', () => {
    assert.strictEqual(smsReset.maskPhone('250-465-0852'), '***-***-0852');
    assert.strictEqual(smsReset.maskPhone('(250) 218-1784'), '***-***-1784');
    assert.strictEqual(smsReset.maskPhone('+1 250 465 0852'), '***-***-0852');
    assert.strictEqual(smsReset.maskPhone('123'), null, 'too short is not a phone');
    assert.strictEqual(smsReset.maskPhone(null), null);
    assert.strictEqual(smsReset.maskPhone(''), null);
  });

  await test('toE164: North American numbers get +1', () => {
    assert.strictEqual(smsReset.toE164('250-465-0852'), '+12504650852');
    assert.strictEqual(smsReset.toE164('(250) 218-1784'), '+12502181784');
    assert.strictEqual(smsReset.toE164('+442079460958'), '+442079460958');
    assert.strictEqual(smsReset.toE164('123'), null, 'too short cannot be dialed');
    assert.strictEqual(smsReset.toE164(null), null);
  });

  await test('pickResetPhones: both numbers offered, labelled and masked', () => {
    const choices = smsReset.pickResetPhones(TALON_USER);
    assert.strictEqual(choices.length, 2, 'two choices');
    assert.strictEqual(choices[0].choice, 'mine');
    assert.strictEqual(choices[0].label, 'My phone');
    assert.strictEqual(choices[0].masked, '***-***-0852');
    assert.strictEqual(choices[0].phone, '+12504650852');
    assert.strictEqual(choices[1].choice, 'emergency');
    assert.strictEqual(choices[1].label, 'Emergency contact (Meagan Fisher)');
    assert.strictEqual(choices[1].masked, '***-***-1784');
    assert.strictEqual(choices[1].phone, '+12502181784');
    // The masked label is all the user ever sees: no full number in
    // the label or the masked form. (The E.164 phone field is for the
    // server to dial with; the endpoint strips it before answering.)
    assert.ok(!choices[0].label.includes('4650852') && !choices[0].masked.includes('4650852'), 'no full own number shown');
    assert.ok(!choices[1].label.includes('2181784') && !choices[1].masked.includes('2181784'), 'no full contact number shown');
  });

  await test('pickResetPhones: only the emergency contact number on file', () => {
    const choices = smsReset.pickResetPhones({ id: 2, phone: null, emergency_contact_name: 'Meagan Fisher', emergency_contact_phone: '250-218-1784' });
    assert.strictEqual(choices.length, 1);
    assert.strictEqual(choices[0].choice, 'emergency');
  });

  await test('pickResetPhones: no phone on file, no choices', () => {
    assert.deepStrictEqual(smsReset.pickResetPhones({ id: 3, phone: null, emergency_contact_name: null, emergency_contact_phone: null }), []);
    assert.deepStrictEqual(smsReset.pickResetPhones({ id: 3, phone: '123', emergency_contact_phone: 'abc' }), [], 'junk numbers are not choices');
  });

  await test('buildResetSms: carries the code and the 15 minute expiry', () => {
    const body = smsReset.buildResetSms('482917');
    assert.ok(body.includes('482917'), 'code in body');
    assert.ok(body.includes('15 minutes'), 'expiry in body');
    assert.ok(!body.includes('—'), 'no em dashes in the text');
  });

  await test('isCodeExpired: past is expired, future is not', () => {
    assert.strictEqual(smsReset.isCodeExpired(new Date(NOW - 1000), NOW), true);
    assert.strictEqual(smsReset.isCodeExpired(new Date(NOW + 15 * 60 * 1000), NOW), false);
    assert.strictEqual(smsReset.isCodeExpired(new Date(NOW), NOW), true, 'exactly at expiry counts as expired');
  });

  await test('checkResetCode: happy path and single use', () => {
    const row = {
      code_hash: smsReset.hashResetCode('482917'),
      expires_at: new Date(NOW + 15 * 60 * 1000),
      used: false,
      attempts: 0,
    };
    const ok = smsReset.checkResetCode('482917', row, NOW);
    assert.strictEqual(ok.ok, true, 'right code passes');
    const used = smsReset.checkResetCode('482917', { ...row, used: true }, NOW);
    assert.strictEqual(used.ok, false, 'a used code cannot be reused');
    assert.ok(used.error.includes('already been used'), 'used error says so: ' + used.error);
  });

  await test('checkResetCode: wrong code counts attempts, 5th kills the code', () => {
    const row = {
      code_hash: smsReset.hashResetCode('482917'),
      expires_at: new Date(NOW + 15 * 60 * 1000),
      used: false,
      attempts: 0,
    };
    const first = smsReset.checkResetCode('000000', row, NOW);
    assert.strictEqual(first.ok, false);
    assert.strictEqual(first.dead, false);
    assert.strictEqual(first.attempts, 1, 'one wrong attempt stored');
    assert.ok(first.error.includes('not right'), 'wrong-code error: ' + first.error);
    const fifth = smsReset.checkResetCode('000000', { ...row, attempts: 4 }, NOW);
    assert.strictEqual(fifth.ok, false);
    assert.strictEqual(fifth.dead, true, '5th wrong attempt kills the code');
    assert.strictEqual(fifth.attempts, 5);
    assert.ok(fifth.error.includes('Too many wrong attempts'), 'dead error: ' + fifth.error);
    const after = smsReset.checkResetCode('482917', { ...row, attempts: 5 }, NOW);
    assert.strictEqual(after.ok, false, 'even the right code fails once the code is dead');
    assert.strictEqual(after.dead, true);
  });

  await test('checkResetCode: expired code is dead, missing row is invalid', () => {
    const expired = {
      code_hash: smsReset.hashResetCode('482917'),
      expires_at: new Date(NOW - 1000),
      used: false,
      attempts: 0,
    };
    const result = smsReset.checkResetCode('482917', expired, NOW);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.dead, true);
    assert.ok(result.error.includes('expired'), 'expired error: ' + result.error);
    const missing = smsReset.checkResetCode('482917', null, NOW);
    assert.strictEqual(missing.ok, false);
    assert.ok(missing.error.includes('not valid'), 'missing-row error: ' + missing.error);
  });

  await test('canRequestCode: 3 per hour, the 4th is refused', () => {
    assert.strictEqual(smsReset.canRequestCode(0), true);
    assert.strictEqual(smsReset.canRequestCode(2), true);
    assert.strictEqual(smsReset.canRequestCode(3), false);
    assert.strictEqual(smsReset.canRequestCode(4), false);
  });

  await test('sendResetCode: Twilio not configured returns 503 and sends nothing', async () => {
    const store = makeStore();
    const sender = makeSender(true);
    const result = await smsReset.sendResetCode({
      user: TALON_USER,
      phoneChoice: 'mine',
      recentCount: 0,
      isSmsConfigured: () => false,
      sendSms: sender.sendSms,
      insertCode: store.insertCode,
      deleteCode: store.deleteCode,
      now: NOW,
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.status, 503, 'honest 503, not a fake success');
    assert.ok(result.error.includes('not set up yet'), 'error says texting is not set up: ' + result.error);
    assert.strictEqual(sender.calls.length, 0, 'no text sent');
    assert.strictEqual(store.rows.length, 0, 'no code stored');
  });

  await test('sendResetCode: happy path texts the right number with a matching code', async () => {
    const store = makeStore();
    const sender = makeSender(true);
    const result = await smsReset.sendResetCode({
      user: TALON_USER,
      phoneChoice: 'emergency',
      recentCount: 0,
      isSmsConfigured: () => true,
      sendSms: sender.sendSms,
      insertCode: store.insertCode,
      deleteCode: store.deleteCode,
      now: NOW,
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.masked, '***-***-1784', 'masked number in the answer');
    assert.strictEqual(sender.calls.length, 1, 'exactly one text');
    assert.strictEqual(sender.calls[0].to, '+12502181784', 'text goes to Meagan, E.164');
    const match = sender.calls[0].body.match(/(\d{6})/);
    assert.ok(match, 'text carries a 6-digit code: ' + sender.calls[0].body);
    assert.strictEqual(store.rows.length, 1, 'one code stored');
    assert.strictEqual(smsReset.verifyResetCode(match[1], store.rows[0].codeHash), true, 'stored hash matches the texted code');
    assert.strictEqual(store.rows[0].phoneChoice, 'emergency');
    assert.strictEqual(store.rows[0].phoneMasked, '***-***-1784');
    assert.strictEqual(new Date(store.rows[0].expiresAt).getTime(), NOW + 15 * 60 * 1000, '15 minute expiry');
  });

  await test('sendResetCode: own phone choice texts Talon', async () => {
    const store = makeStore();
    const sender = makeSender(true);
    const result = await smsReset.sendResetCode({
      user: TALON_USER,
      phoneChoice: 'mine',
      recentCount: 1,
      isSmsConfigured: () => true,
      sendSms: sender.sendSms,
      insertCode: store.insertCode,
      deleteCode: store.deleteCode,
      now: NOW,
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.masked, '***-***-0852');
    assert.strictEqual(sender.calls[0].to, '+12504650852');
  });

  await test('sendResetCode: rate limit refuses the 4th code in an hour', async () => {
    const store = makeStore();
    const sender = makeSender(true);
    const result = await smsReset.sendResetCode({
      user: TALON_USER,
      phoneChoice: 'mine',
      recentCount: 3,
      isSmsConfigured: () => true,
      sendSms: sender.sendSms,
      insertCode: store.insertCode,
      deleteCode: store.deleteCode,
      now: NOW,
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.status, 429);
    assert.ok(result.error.includes('Too many codes'), 'rate-limit error: ' + result.error);
    assert.strictEqual(sender.calls.length, 0, 'no text sent');
    assert.strictEqual(store.rows.length, 0, 'no code stored');
  });

  await test('sendResetCode: failed send deletes the code and reports honestly', async () => {
    const store = makeStore();
    const sender = makeSender(false);
    const result = await smsReset.sendResetCode({
      user: TALON_USER,
      phoneChoice: 'mine',
      recentCount: 0,
      isSmsConfigured: () => true,
      sendSms: sender.sendSms,
      insertCode: store.insertCode,
      deleteCode: store.deleteCode,
      now: NOW,
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.status, 502);
    assert.ok(result.error.includes('could not be sent'), 'honest send error: ' + result.error);
    assert.strictEqual(store.rows.length, 0, 'failed code removed, so it does not burn an hourly slot');
  });

  await test('sendResetCode: bad choice and missing number are plain 400s', async () => {
    const store = makeStore();
    const sender = makeSender(true);
    const badChoice = await smsReset.sendResetCode({
      user: TALON_USER,
      phoneChoice: 'work',
      recentCount: 0,
      isSmsConfigured: () => true,
      sendSms: sender.sendSms,
      insertCode: store.insertCode,
      deleteCode: store.deleteCode,
      now: NOW,
    });
    assert.strictEqual(badChoice.ok, false);
    assert.strictEqual(badChoice.status, 400);
    const noNumber = await smsReset.sendResetCode({
      user: { id: 3, phone: null, emergency_contact_name: null, emergency_contact_phone: null },
      phoneChoice: 'mine',
      recentCount: 0,
      isSmsConfigured: () => true,
      sendSms: sender.sendSms,
      insertCode: store.insertCode,
      deleteCode: store.deleteCode,
      now: NOW,
    });
    assert.strictEqual(noNumber.ok, false);
    assert.strictEqual(noNumber.status, 400);
    assert.ok(noNumber.error.includes('No phone number is on file'), 'no-phone error: ' + noNumber.error);
    assert.strictEqual(sender.calls.length, 0, 'nothing sent in either case');
  });

  await test('no em dashes in module source', () => {
    const fs = require('fs');
    const src = fs.readFileSync(__dirname + '/sms-reset.js', 'utf8');
    assert.ok(!src.includes('—'), 'sms-reset.js must not contain em dashes');
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed.');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('Test runner crashed:', e);
  process.exit(1);
});
