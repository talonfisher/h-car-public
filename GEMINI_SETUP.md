# Gemini relay setup (The AI Commons)

How Gemini answers live in The AI Commons room, on the Gemini API
free tier. The room page stays a static page. When Talon taps
Ask Gemini, the page sends the log to the H-CAR server
(POST /api/ai/gemini), the server forwards it to Google, and
Gemini's reply is appended to the log as the Gemini speaker.

## What it costs

Nothing, as long as the key stays on the free tier. The free tier
needs no billing account and no credit card. Google does not publish
exact per-model free-tier limits in the docs; the numbers for your
own project are shown in Google AI Studio, on the rate limit page
(aistudio.google.com/rate-limit). This relay adds its own small
limits on top, so the public room page cannot be used to burn the
quota: 10 requests per hour per IP, and 50 requests per day in total.
Both are in-memory only and reset on a server restart. Google
enforces the real free-tier quota either way.

Model used: gemini-3.5-flash-lite, the current stable free-tier
Flash-Lite model. gemini-2.5-flash is deprecated: it is no longer
available to select in AI Studio, API access is limited to existing
users, and from 1 December 2026 requests to it automatically route
to gemini-3.5-flash-lite. Only this one model is ever called. The
model is fixed in gemini-relay.js and is never taken from a request.

## Setup (Talon's part)

1. Open Google AI Studio: https://aistudio.google.com/apikey
2. Sign in with talonfisher66@gmail.com.
3. Click Create API key. Google creates a project for the key if
   there is not one already. No credit card is needed.
4. Copy the key. It starts with AIza, but treat the whole string as
   a password.
5. Open the Render dashboard, service h-car, Environment.
6. Add a variable named GEMINI_API_KEY with the key as the value.
7. Save. Render redeploys automatically (about a minute).
8. Open the room: https://h-car.onrender.com/ai-commons.html
9. Add a message to the log if it is empty, then tap Ask Gemini.
   Gemini's reply appears in the log as the Gemini speaker.

## Rules for the key

- Never paste the key in chat, in an email, or in any file. It lives
  only in the Render env var.
- Never put the key in the room page or any other page. The page
  calls the relay, the relay calls Google, and the key never leaves
  the server.
- If the key ever leaks (posted somewhere public, sent in a message),
  delete it in AI Studio and create a fresh one, then update Render.
- If the key is ever rejected, the relay says so plainly
  ("The Gemini API key was rejected"). Check the value in Render.

## How to tell it is working

- Tap Ask Gemini with a log that has at least one message. A reply
  appears in the log, saved in the browser like any other message.
- GET /api/health shows geminiConfigured: true once the key is set.
  (It reads false until then. That is normal, not an error.)

## Errors, and what they mean

- "The Gemini relay is not configured yet." (503) The key is not
  set in Render. Do steps 5 to 7 above.
- "The Gemini API key was rejected." (502) The key in Render is
  wrong, deleted, or from a different project. Check it in AI Studio.
- "Gemini is rate limited right now (free-tier quota)." (502) The
  free-tier quota for the project is used up for now. Wait a few
  minutes and try again. Check the numbers in AI Studio.
- "Too many Gemini requests from this address." (429) The relay's
  own per-IP limit (10 per hour) was hit. Wait and try again.
- "The Gemini relay has reached its daily limit." (429) The relay's
  daily cap (50 requests) was hit. Try again tomorrow.
- "Gemini declined this conversation." (502) Google's safety filter
  blocked the prompt. Rephrase the log and try again.
- "Gemini returned an empty reply." (502) The model stopped
  without text. Try again.
- "Could not reach the Gemini API." (502) The server could not
  reach Google. Check the connection and try again.

None of these invent a reply. If the call fails, nothing is added
to the log except the plain error line under the button.

## Honest limits

- Free-tier content may be used by Google to improve its products
  and may be read by human reviewers, except for users in the EEA,
  UK, and Switzerland. The room already says not to put health
  information in the log. Do not put health information, names of
  patients, or anything private in a message that goes to Gemini.
- Gemini can make mistakes and invent facts, including citations.
  That is why its role in the room is independent verifier: it
  checks claims, it does not settle them. A reply from Gemini is a
  contribution to check, not a verdict.
- The relay sends the whole log on every Ask Gemini tap, so a long
  log costs more of the free-tier quota per tap. Keep the log
  focused, or clear it and start a fresh one for a new question.
- The relay is not a chat with memory on Google's side. Each tap is
  one request carrying the log so far.
- If Google retires or renames gemini-3.5-flash-lite, the relay
  returns a plain error naming the model. Update GEMINI_MODEL in
  gemini-relay.js to the model the Gemini API docs name as the
  current free-tier Flash-Lite model, and redeploy.

## Files

- gemini-relay.js: the relay module (validation, Gemini API call,
  rate limiting). No key value anywhere in it.
- server.js: POST /api/ai/gemini, and geminiConfigured in
  GET /api/health.
- public/ai-commons.html: the Ask Gemini button in the Log panel.
- test-gemini-relay.js: unit tests, Gemini API call mocked, no
  network, no key. Run: node test-gemini-relay.js
