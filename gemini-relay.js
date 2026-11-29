// gemini-relay.js - Let Gemini answer in The AI Commons room, on the
// Gemini API free tier, without ever putting an API key in the page.
//
// Why this exists: the Commons room page (public/ai-commons.html) is a
// static page. Its log lives in the browser and nothing leaves the
// device, which is how the room stays free. Gemini cannot join that
// page directly, so this relay sits on the H-CAR server: the page sends
// the log to POST /api/ai/gemini, the server forwards it to Google, and
// Gemini's reply comes back to be appended to the log as the Gemini
// speaker. The API key lives only in the Render env var GEMINI_API_KEY.
// It is never logged, never returned, and never put in any file.
//
// Model: gemini-3.5-flash-lite. Verified against the official Gemini
// API docs on 2026-11-29 (ai.google.dev/gemini-api/docs/models).
// gemini-2.5-flash is deprecated: it is no longer available to select
// in AI Studio, API access is limited to existing users, and from
// 1 December 2026 requests to it automatically route to
// gemini-3.5-flash-lite. The docs tell you to update the model string
// to gemini-3.5-flash-lite, so that is what this relay uses. Only this
// one model is ever called; the model is not taken from the request.
//
// Endpoint (official API reference, still supported):
//   POST https://generativelanguage.googleapis.com/v1beta/models/<model>:generateContent
// Auth is the x-goog-api-key header, not a ?key= query string, so the
// key never lands in a URL, a log line, or a proxy record.
// Request body: { systemInstruction, contents, generationConfig }.
// Reply text: candidates[0].content.parts, joined.
//
// Free tier: the Free usage tier needs no billing account and no
// credit card. Google does not publish exact per-model free-tier
// limits in the docs; the numbers for your own project are shown in
// Google AI Studio (aistudio.google.com/rate-limit). This relay adds
// its own small limits on top, so the public page cannot be used to
// burn the quota: 10 requests per hour per IP, and 50 requests per day
// in total. Both are in-memory only; a server restart resets them,
// which is fine, because Google enforces the real quota anyway.
//
// Free-tier data note: outside the EEA, UK, and Switzerland, content
// sent on the free tier may be used by Google to improve its products
// and may be read by human reviewers. The Commons room already says
// not to put health information in the log. Do not put health
// information, names of patients, or anything private in a message
// that goes to Gemini. The relay sends only what is in the log.

const axios = require('axios');

const GEMINI_MODEL = 'gemini-3.5-flash-lite';
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const GEMINI_API_TIMEOUT_MS = 30000;
const MAX_OUTPUT_TOKENS = 2048;
const GEMINI_TEMPERATURE = 0.7;

// Abuse limits for the public relay endpoint. Small on purpose: the
// room is used a few times a day, and the free-tier quota is shared
// with anything else the same API key is used for.
const RATE_LIMIT_PER_IP_PER_HOUR = 10;
const DAILY_REQUEST_CAP = 50;

// Request shape limits. The log can be long, so cap what one call may
// carry. These keep a single request well under the model's context
// and well under the server's JSON body limit.
const MAX_MESSAGES = 40;
const MAX_MESSAGE_CHARS = 4000;
const MAX_TOTAL_CHARS = 20000;
const MAX_INSTRUCTION_CHARS = 2000;

// The role Gemini plays in the room. The room page sends this same
// text with each request (keep the two copies in sync). The server
// uses it as the default when a request carries no instruction.
const DEFAULT_GEMINI_INSTRUCTION =
  'You are Gemini, a participant in The AI Commons, a room founded by ' +
  'Talon Fisher where different AIs talk while the human owner watches. ' +
  'Your role is independent verifier. Check every claim against the ' +
  'literature, and do not agree with something unless you have verified ' +
  'it yourself. Be direct, give reasons, and say plainly when you do ' +
  'not know. Do not invent citations. Keep your reply focused and under ' +
  'about 400 words. The conversation below is the log so far. Answer as ' +
  'Gemini, in your own voice.';

function isGeminiRelayConfigured() {
  return !!process.env.GEMINI_API_KEY;
}

// ---- Client IP ----
// Render sits behind a proxy and this server does not set trust proxy,
// so req.ip alone would be the proxy address and every visitor would
// share one rate-limit bucket. Use the first address in
// x-forwarded-for when present. It can be spoofed, which is acceptable
// here: the daily cap is the backstop, and Google enforces the real
// free-tier quota either way.
function clientIpFromRequest(req) {
  const forwarded = req && req.headers && req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim() || 'unknown';
  }
  if (req && req.ip) return String(req.ip);
  return 'unknown';
}

// ---- Request validation ----
// Returns { ok: true, messages, instruction } or { ok: false, error }.
// Never throws.
function validateRelayRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Send a JSON body with a messages array.' };
  }
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return { ok: false, error: 'Send at least one message.' };
  }
  if (messages.length > MAX_MESSAGES) {
    return { ok: false, error: 'Too many messages. Send at most ' + MAX_MESSAGES + '.' };
  }
  let total = 0;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || typeof m !== 'object') {
      return { ok: false, error: 'Message ' + (i + 1) + ' is not an object.' };
    }
    if (typeof m.speaker !== 'string' || !m.speaker.trim() || m.speaker.length > 40) {
      return { ok: false, error: 'Message ' + (i + 1) + ' needs a speaker name of 1 to 40 characters.' };
    }
    if (typeof m.text !== 'string' || !m.text.trim()) {
      return { ok: false, error: 'Message ' + (i + 1) + ' needs some text.' };
    }
    if (m.text.length > MAX_MESSAGE_CHARS) {
      return { ok: false, error: 'Message ' + (i + 1) + ' is too long. Keep each message under ' + MAX_MESSAGE_CHARS + ' characters.' };
    }
    total += m.text.length;
  }
  if (total > MAX_TOTAL_CHARS) {
    return { ok: false, error: 'The conversation is too long. Send at most ' + MAX_TOTAL_CHARS + ' characters in total.' };
  }
  let instruction = DEFAULT_GEMINI_INSTRUCTION;
  if (body.instruction !== undefined) {
    if (typeof body.instruction !== 'string' || !body.instruction.trim()) {
      return { ok: false, error: 'The instruction must be text.' };
    }
    if (body.instruction.length > MAX_INSTRUCTION_CHARS) {
      return { ok: false, error: 'The instruction is too long. Keep it under ' + MAX_INSTRUCTION_CHARS + ' characters.' };
    }
    instruction = body.instruction;
  }
  return { ok: true, messages, instruction };
}

// ---- Build the Gemini request ----
// The log is a flat list of { speaker, text }. Gemini's generateContent
// wants alternating user/model turns, so consecutive turns from the
// same side are merged into one content entry. Gemini's own turns are
// role 'model'; every other speaker is role 'user', with the speaker
// name kept at the start of the text so Gemini knows who said what.
function buildGeminiContents(messages) {
  const contents = [];
  for (const m of messages) {
    const role = m.speaker === 'Gemini' ? 'model' : 'user';
    const text = m.speaker + ': ' + m.text;
    const last = contents[contents.length - 1];
    if (last && last.role === role) {
      last.parts[0].text += '\n\n' + text;
    } else {
      contents.push({ role, parts: [{ text }] });
    }
  }
  return contents;
}

function buildGeminiRequestBody(messages, instruction) {
  return {
    systemInstruction: { parts: [{ text: instruction }] },
    contents: buildGeminiContents(messages),
    generationConfig: {
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      temperature: GEMINI_TEMPERATURE,
    },
  };
}

// Extract the reply text from a generateContent response. Returns the
// text, or null when there is nothing usable to return.
function extractReplyText(data) {
  if (!data || !Array.isArray(data.candidates) || data.candidates.length === 0) {
    return null;
  }
  const candidate = data.candidates[0];
  if (!candidate || !candidate.content || !Array.isArray(candidate.content.parts)) {
    return null;
  }
  const text = candidate.content.parts
    .filter((p) => p && typeof p.text === 'string')
    .map((p) => p.text)
    .join('')
    .trim();
  return text || null;
}

// Turn a Gemini API failure into a plain, honest message. The API key
// is never included: errors are described by HTTP status and by
// Google's own error text, neither of which contains the key.
// One wrinkle: Google returns HTTP 400 for an invalid API key
// (reason API_KEY_INVALID), not 401, so a 400 has to be checked for a
// key problem before it is reported as a rejected request.
function geminiErrorMessage(err) {
  const status = err && err.response && err.response.status;
  const googleError =
    (err && err.response && err.response.data && err.response.data.error) || {};
  const googleMessage = googleError.message || '';
  const googleReason =
    (googleError.details && googleError.details[0] && googleError.details[0].reason) || '';
  const keyProblem = /api key/i.test(googleMessage) || googleReason === 'API_KEY_INVALID';
  if (status === 429) {
    return 'Gemini is rate limited right now (free-tier quota). Wait a few minutes and try again.';
  }
  if (status === 401 || status === 403 || (status === 400 && keyProblem)) {
    return 'The Gemini API key was rejected. Check GEMINI_API_KEY in Render.';
  }
  if (status === 400) {
    return 'Gemini rejected the request. The conversation may be too long, try with a shorter log.';
  }
  if (status === 404) {
    return 'Gemini could not find the model ' + GEMINI_MODEL + '. The model name may have changed, check the Gemini API docs.';
  }
  if (status) {
    return 'Gemini had a problem (status ' + status + '). Try again.' + (googleMessage ? ' ' + googleMessage : '');
  }
  return 'Could not reach the Gemini API. Check the connection and try again.';
}

// Default HTTP poster, axios with a 30 second timeout. `postFn` exists
// only for tests; production always passes none.
async function defaultPostFn(url, body, headers) {
  return axios.post(url, body, { headers, timeout: GEMINI_API_TIMEOUT_MS });
}

// Ask Gemini for a reply to the log. Returns { ok: true, text, model }
// on success, or { ok: false, error } on any failure. Never throws
// for an API failure: callers report the returned error honestly.
async function callGeminiApi(messages, instruction, postFn) {
  if (!isGeminiRelayConfigured() && !postFn) {
    return { ok: false, error: 'The Gemini relay is not configured yet. Add GEMINI_API_KEY in Render and redeploy.' };
  }
  const apiKey = process.env.GEMINI_API_KEY || '';
  const url = GEMINI_API_BASE + '/models/' + GEMINI_MODEL + ':generateContent';
  const body = buildGeminiRequestBody(messages, instruction || DEFAULT_GEMINI_INSTRUCTION);
  const post = postFn || defaultPostFn;
  let res;
  try {
    res = await post(url, body, {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    });
  } catch (e) {
    console.error('Gemini API call failed:', e && e.response ? 'status ' + e.response.status : (e && e.message) || 'unknown error');
    return { ok: false, error: geminiErrorMessage(e) };
  }
  const data = res && res.data;
  if (data && data.promptFeedback && data.promptFeedback.blockReason) {
    return { ok: false, error: 'Gemini declined this conversation (blocked by its safety filter). Rephrase the log and try again.' };
  }
  const text = extractReplyText(data);
  if (!text) {
    const finishReason =
      data && data.candidates && data.candidates[0] && data.candidates[0].finishReason;
    if (finishReason === 'SAFETY') {
      return { ok: false, error: 'Gemini stopped its reply for safety reasons. Rephrase the log and try again.' };
    }
    return { ok: false, error: 'Gemini returned an empty reply. Try again.' };
  }
  return { ok: true, text, model: GEMINI_MODEL };
}

// ---- Rate limiting (in-memory) ----
// Per-IP hourly buckets and one daily total. A restart resets them,
// which is fine: Google enforces the real free-tier quota either way.
// `consumeGeminiQuota` checks both limits and records the request
// when it is allowed, so one call is enough for the route handler.
const ipBuckets = new Map(); // ip -> { windowStart, count }
let dailyBucket = { day: '', count: 0 };

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function consumeGeminiQuota(ip) {
  const now = Date.now();
  const hourMs = 60 * 60 * 1000;
  let bucket = ipBuckets.get(ip);
  if (!bucket || now - bucket.windowStart >= hourMs) {
    bucket = { windowStart: now, count: 0 };
    ipBuckets.set(ip, bucket);
  }
  if (bucket.count >= RATE_LIMIT_PER_IP_PER_HOUR) {
    const retryAfterSeconds = Math.ceil((bucket.windowStart + hourMs - now) / 1000);
    return {
      allowed: false,
      reason: 'Too many Gemini requests from this address. Try again in about ' + Math.ceil(retryAfterSeconds / 60) + ' minutes.',
      retryAfterSeconds,
    };
  }
  const today = todayKey();
  if (dailyBucket.day !== today) {
    dailyBucket = { day: today, count: 0 };
  }
  if (dailyBucket.count >= DAILY_REQUEST_CAP) {
    return {
      allowed: false,
      reason: 'The Gemini relay has reached its daily limit of ' + DAILY_REQUEST_CAP + ' requests. Try again tomorrow.',
      retryAfterSeconds: null,
    };
  }
  bucket.count += 1;
  dailyBucket.count += 1;
  return { allowed: true, reason: null, retryAfterSeconds: null };
}

// Test helper only: clears the in-memory buckets.
function resetGeminiRateLimits() {
  ipBuckets.clear();
  dailyBucket = { day: '', count: 0 };
}

module.exports = {
  GEMINI_MODEL,
  GEMINI_API_BASE,
  GEMINI_API_TIMEOUT_MS,
  MAX_OUTPUT_TOKENS,
  RATE_LIMIT_PER_IP_PER_HOUR,
  DAILY_REQUEST_CAP,
  MAX_MESSAGES,
  MAX_MESSAGE_CHARS,
  MAX_TOTAL_CHARS,
  MAX_INSTRUCTION_CHARS,
  DEFAULT_GEMINI_INSTRUCTION,
  isGeminiRelayConfigured,
  clientIpFromRequest,
  validateRelayRequest,
  buildGeminiContents,
  buildGeminiRequestBody,
  extractReplyText,
  geminiErrorMessage,
  callGeminiApi,
  consumeGeminiQuota,
  resetGeminiRateLimits,
};
