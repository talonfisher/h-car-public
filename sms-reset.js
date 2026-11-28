// sms-reset.js - SMS password reset helpers.
// Run: node test-sms-reset.js
// No database, no network: the server passes in its own sendSms and
// two small database callbacks, so every rule here is unit testable
// without a live database (same pattern as retrospective.js).
//
// How it works: the person enters their email, picks which stored
// phone to text (their own number, or their primary emergency
// contact's number), and gets a 6-digit code by text. The code is
// never stored: only its SHA-256 hash is kept, it expires after 15
// minutes, it dies after 5 wrong attempts, and a new code replaces
// any older unused codes. At most 3 codes per hour per account.
// The numbers are never typed in by the person resetting: the reset
// flow reads them from the stored account record only.
const crypto = require('crypto');

const CODE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const MAX_ATTEMPTS = 5; // wrong-code attempts per code, then it is dead
const MAX_CODES_PER_HOUR = 3; // codes requested per account per hour

// A 6-digit code, never starting with 0 (100000 to 999999).
function generateResetCode() {
  return String(crypto.randomInt(100000, 1000000));
}

// SHA-256 hex of the code. Only this hash is stored, never the code.
function hashResetCode(code) {
  return crypto.createHash('sha256').update(String(code), 'utf8').digest('hex');
}

// Constant-time compare, so a wrong code takes the same time as a
// right one. Bad input never throws: it just does not match.
function verifyResetCode(code, codeHash) {
  if (typeof code !== 'string' || typeof codeHash !== 'string') return false;
  const a = crypto.createHash('sha256').update(code, 'utf8').digest();
  let b;
  try {
    b = Buffer.from(codeHash, 'hex');
  } catch (e) {
    return false;
  }
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Digits only, for masking and dialing.
function digitsOnly(phone) {
  if (!phone) return '';
  return String(phone).replace(/\D/g, '');
}

// Mask a phone number for display: ***-***-0852. Returns null when
// there is nothing usable to show.
function maskPhone(phone) {
  const digits = digitsOnly(phone);
  if (digits.length < 10) return null;
  return '***-***-' + digits.slice(-4);
}

// Normalize to E.164 for Twilio: 10 North American digits get +1,
// 11 digits starting with 1 get +, anything longer keeps its digits
// with a + in front. Returns null when the number is too short to dial.
function toE164(phone) {
  const digits = digitsOnly(phone);
  if (digits.length < 10 || digits.length > 15) return null;
  if (digits.length === 10) return '+1' + digits;
  return '+' + digits;
}

// The phones the reset flow can text, from the stored account record
// only. The user's own phone comes from users.phone; the other choice
// is the primary emergency contact's stored phone. A choice is listed
// only when a usable number is actually on file for it.
function pickResetPhones(user) {
  const choices = [];
  if (user && maskPhone(user.phone) && toE164(user.phone)) {
    choices.push({
      choice: 'mine',
      label: 'My phone',
      masked: maskPhone(user.phone),
      phone: toE164(user.phone),
    });
  }
  if (user && maskPhone(user.emergency_contact_phone) && toE164(user.emergency_contact_phone)) {
    const name = (user.emergency_contact_name || '').trim() || 'Emergency contact';
    choices.push({
      choice: 'emergency',
      label: 'Emergency contact (' + name + ')',
      masked: maskPhone(user.emergency_contact_phone),
      phone: toE164(user.emergency_contact_phone),
    });
  }
  return choices;
}

// The text message itself. Plain words, no links, no em dashes.
function buildResetSms(code) {
  return 'Your H-CAR password reset code is ' + code + '. It expires in 15 minutes. If you did not ask for this, ignore it.';
}

// True when the code's expiry time has passed.
function isCodeExpired(expiresAt, now) {
  return new Date(expiresAt).getTime() <= (now || Date.now());
}

// True when an account may request another code (fewer than 3 codes
// requested in the last hour).
function canRequestCode(recentCount) {
  return (recentCount || 0) < MAX_CODES_PER_HOUR;
}

// Decide what happens when a code is entered. Pure: it reads the
// stored row and returns what the server should do, so the server
// stays a thin wrapper around the database.
// Returns { ok: true, attempts } or
// { ok: false, error, dead, attempts }, where attempts is the new
// attempt count to store and dead means the code must be marked used.
function checkResetCode(code, row, now) {
  const at = now || Date.now();
  if (!row) {
    return { ok: false, error: 'That code is not valid. Request a new one.', dead: false, attempts: 0 };
  }
  if (row.used) {
    return { ok: false, error: 'That code has already been used. Request a new one.', dead: false, attempts: row.attempts || 0 };
  }
  if (isCodeExpired(row.expires_at, at)) {
    return { ok: false, error: 'That code has expired. Request a new one.', dead: true, attempts: row.attempts || 0 };
  }
  const attempts = row.attempts || 0;
  if (attempts >= MAX_ATTEMPTS) {
    return { ok: false, error: 'Too many wrong attempts. Request a new code.', dead: true, attempts };
  }
  if (!verifyResetCode(code, row.code_hash)) {
    const next = attempts + 1;
    if (next >= MAX_ATTEMPTS) {
      return { ok: false, error: 'Too many wrong attempts. Request a new code.', dead: true, attempts: next };
    }
    return { ok: false, error: 'That code is not right. Try again.', dead: false, attempts: next };
  }
  return { ok: true, attempts };
}

// Send one reset code by text. The caller passes the resolved user,
// the chosen phone ('mine' or 'emergency'), how many codes this
// account has requested in the last hour, whether Twilio is set up,
// the sender, and two tiny database callbacks (insertCode stores the
// new row and returns its id; deleteCode removes a row).
// Returns { ok: true, masked } or { ok: false, status, error }.
// Twilio not configured is a 503: nothing is sent and nothing is
// stored, and the error says so plainly instead of claiming a text
// went out. A failed send deletes the just-created code, so a failed
// attempt does not burn one of the 3 hourly codes.
async function sendResetCode(opts) {
  const { user, phoneChoice, recentCount, isSmsConfigured, sendSms, insertCode, deleteCode, now } = opts;
  const at = now || Date.now();
  if (phoneChoice !== 'mine' && phoneChoice !== 'emergency') {
    return { ok: false, status: 400, error: 'Choose which phone to text.' };
  }
  const choices = pickResetPhones(user);
  const picked = choices.find((c) => c.choice === phoneChoice);
  if (!picked) {
    return { ok: false, status: 400, error: 'No phone number is on file for that choice. Add a phone number in Profile, under About You, or add an emergency contact phone number.' };
  }
  if (!canRequestCode(recentCount)) {
    return { ok: false, status: 429, error: 'Too many codes requested. Wait an hour and try again.' };
  }
  if (!isSmsConfigured()) {
    return { ok: false, status: 503, error: 'Texting is not set up yet. Ask the H-CAR operator to set up Twilio, or reset your password by email instead.' };
  }
  const code = generateResetCode();
  const codeHash = hashResetCode(code);
  const expiresAt = new Date(at + CODE_TTL_MS);
  const codeId = await insertCode({
    userId: user.id,
    codeHash,
    phoneChoice,
    phoneMasked: picked.masked,
    expiresAt,
  });
  const result = await sendSms(picked.phone, buildResetSms(code));
  if (!result.sent) {
    if (deleteCode) await deleteCode(codeId);
    return { ok: false, status: 502, error: 'The text could not be sent: ' + (result.reason || 'unknown error') };
  }
  return { ok: true, masked: picked.masked };
}

module.exports = {
  CODE_TTL_MS,
  MAX_ATTEMPTS,
  MAX_CODES_PER_HOUR,
  generateResetCode,
  hashResetCode,
  verifyResetCode,
  maskPhone,
  toE164,
  pickResetPhones,
  buildResetSms,
  isCodeExpired,
  canRequestCode,
  checkResetCode,
  sendResetCode,
};
