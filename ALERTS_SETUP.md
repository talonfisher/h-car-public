# H-CAR Emergency Alert System - Setup

The alert system works without any new credentials: email is the
fallback channel and every step degrades gracefully. These steps make
it faster and more reliable.

## 0. Email sending (Gmail API) - required for alerts to work

Email is the channel every Act alert and password reset uses. It goes
through the Gmail API over HTTPS, because the Render host cannot reach
`smtp.gmail.com:587` at all (connection timeout, verified 2026-11-27).
SMTP is kept only as a fallback. Sending uses Talon's account,
`talonfisher66@gmail.com`, with ONLY the `gmail.send` scope (send mail,
nothing else). No other account can be used: the setup flow refuses
any Google account but that one.

One-time setup, about 5 minutes:

1. **Register the callback URI.** In Google Cloud Console, open the
   project **H-CAR** (summer-artwork-515101-b9), go to **APIs &
   Services > Credentials**, open the **H-CAR Web Client** OAuth
   client, and under **Authorized redirect URIs** add exactly:
   `https://h-car.onrender.com/api/admin/gmail-auth-callback`
   Save, and wait a few minutes for it to take effect. Without this
   step Google answers `redirect_uri_mismatch`.
2. **Get the consent URL.** With the admin key:
   `GET https://h-car.onrender.com/api/admin/gmail-auth-url`
   Header: `x-admin-key: <ADMIN_SYNC_KEY>`
   It returns `authUrl` (good for 10 minutes), the scope, and the
   account it will send as.
3. **Consent.** Open `authUrl`, sign in as `talonfisher66@gmail.com`,
   and consent to sending mail only. Google may show an
   unverified-app warning because `gmail.send` is a new scope for
   this app: use Advanced to proceed, it is Talon's own app.
4. **Copy the refresh token.** The page Google lands on shows the
   refresh token once. Copy it and paste it into Render as the
   `GMAIL_REFRESH_TOKEN` env var on the `h-car` service, then
   redeploy. The token is never logged and never stored anywhere
   else. Anyone with it can send mail as the account, so keep it
   private.
5. **Verify.** `GET https://h-car.onrender.com/api/admin/smtp-status`
   (admin key): `sender` should read `gmail-api` and
   `gmailApi.verify.ok` should be true. Then tap "Send Test Email"
   in the app (Profile). It waits for the real result and shows the
   failure reason instead of claiming it was sent.

If the token is ever revoked, or the Google account password changes,
repeat the flow: it issues a fresh token. If email ever fails after
setup, the same status endpoint reports the exact error, and the
"Send Test Email" button shows it too.

## 1. SMS alerts (Twilio) - recommended

Without this, contacts are alerted by email only. With it, they also
get a text message, and they can acknowledge by replying YES.

1. Sign up at https://www.twilio.com/try-twilio (free trial, $15 credit).
2. Get a phone number (trial numbers work for verified numbers; a paid
   number, about $1/month, texts anyone).
3. In the Twilio console, find your Account SID and Auth Token.
4. In Render, set these environment variables on the h-car service:
   - `TWILIO_ACCOUNT_SID`
   - `TWILIO_AUTH_TOKEN`
   - `TWILIO_FROM_NUMBER` (your Twilio number, e.g. +12505550100)
5. In the Twilio console, set the number's messaging webhook to:
   `https://h-car.onrender.com/api/alerts/sms-reply`
   (POST). This lets a contact acknowledge by replying YES, OK, or ACK.
6. Redeploy (Render redeploys automatically when env vars change).
7. Verify: in the app, Profile, tap "Test Full Alert Flow", then tap
   "No, I need help". Your contact should get a TEST text and email.

## 2. Push alerts (VAPID keys) - recommended

Without this, the "Are you okay?" check-in only appears when the app
is open. With it, the phone wakes the user even when the app is closed.

1. On any machine with Node: `npx web-push generate-vapid-keys`
2. In Render, set on the h-car service:
   - `VAPID_PUBLIC_KEY`
   - `VAPID_PRIVATE_KEY`
3. Redeploy. In the app, Profile, tap "Enable Push Alerts on This
   Device" and allow notifications.

## 3. Escalation cron - recommended

The server sweeps for timed-out alerts every 60 seconds while awake,
but the free Render tier sleeps when idle, so the sweep stops with it.
An external cron keeps escalations on time:

- POST `https://h-car.onrender.com/api/admin/process-alerts`
- Header: `x-admin-key: <ADMIN_SYNC_KEY>`
- Every 5 minutes is plenty (the windows are 5, 15, and 30 minutes).

Any free cron service works (cron-job.org, UptimeRobot, or Render Cron).
Without it, escalations still happen: the sweep runs on server startup
and on every alert-status check (every 30 seconds while any user has
the app open), so the worst case is a delay while the server sleeps.

## 4. SMS password reset (Twilio) - same setup as section 1

The email reset link never arrives while email sending is broken, so
a locked-out user can reset by text instead. It uses the same three
Twilio env vars as section 1 (`TWILIO_ACCOUNT_SID`,
`TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`): no new account, no new
number, no new env vars. If Twilio is not configured, the reset
answers with an honest 503 saying texting is not set up yet, and
sends nothing.

How it works:

1. On the Sign In screen, tap "Reset password by text" and enter the
   account email.
2. Pick which phone to text: the user's own phone, or their primary
   emergency contact's phone. Only masked numbers are shown
   (`***-***-0852`), and only numbers already on file can be picked.
   Nothing is typed in at reset time.
3. A 6-digit code arrives by text. It expires in 15 minutes, dies
   after 5 wrong attempts, and can be used once. A new code replaces
   any older unused codes. At most 3 codes per hour per account.
4. Enter the code and the new password (at least 8 characters, same
   bcrypt hashing as the email reset). The code and every other
   outstanding code for the account are then burned.

Where the numbers come from:

- The user's own phone is stored on the account: Profile, About You,
  "Your phone number". It is used only for reset codes, never shown
  to anyone else, and never used for alerts. If it is not on file,
  the "My phone" choice simply does not appear.
- The emergency contact's phone is the primary emergency contact
  number already stored in Profile. If it is not on file, that choice
  does not appear either. If neither number is on file, the reset
  says so plainly and points at Profile or talonfisher66@gmail.com.

Twilio trial notes: a trial number only texts numbers verified in the
Twilio console, so verify both numbers there (or use a paid number,
about $1/month, which texts anyone). Twilio charges per text out of
the $15 trial credit. The reset text is one plain message with the
code and the 15 minute expiry, no links.

## 5. Retrospective (research) scoring - for the labelled history test

A volunteer's old Fitbit history can be scored without ever alerting
anyone. This is how the detector is tested against real past illness
without waiting out a prospective trial, and it follows the standing
rule that research is retrospective scoring: no alerts reach anyone
during a study.

How it works:

- `POST /api/admin/retrospective-sync` (admin key, body
  `{ userId, daysBack }`, daysBack defaults to 35, max 60 per sync)
  pulls the volunteer's history and re-runs the detector, but creates
  no alert, no "Are you okay?" check-in, no email, and no SMS. Every
  episode and result row it writes is marked `retrospective = 1` in
  the database.
- `POST /api/admin/retrospective-mode` (admin key, body
  `{ userId, enabled }`) marks or unmarks a user as a research
  participant. While marked, every sync for that user (their own Sync
  Now, the daily sync-all cron, Garmin webhooks) scores silently and
  never alerts. Unmarking resumes live alerting. Episodes already
  marked retrospective stay marked and never alert later, even after
  the user is unmarked.
- `GET /api/admin/users` (admin key) shows `retrospective_mode` per
  user, so the operator can see who is marked.
- Three guards, so a retrospective episode can never page a contact:
  the run skips the alert call entirely; `maybeSendActAlerts` refuses
  any episode flagged retrospective (checked against the stored
  episodes row too); and `createAlert` in alert-engine.js refuses to
  create an alert row for a retrospective episode. With no alert row,
  the escalation sweep and the process-alerts cron have nothing to
  pick up later.
- Live behavior is unchanged: a normal sync alerts exactly as before,
  and a new Act on a new trigger date after the study still alerts.

Operator flow for a volunteer (do this in order):

1. The volunteer connects their Fitbit or Garmin. Tell them NOT to
   press Sync Now yet.
2. Mark them retrospective right away:
   `POST /api/admin/retrospective-mode` with
   `{ userId, enabled: true }`. Do this promptly: the daily 07:00
   sync-all cron would otherwise live-score their history first.
3. Score their history:
   `POST /api/admin/retrospective-sync` with `{ userId }`.
4. Collect their unwell dates inside the pulled window (flu, cold,
   injury, surgery recovery) and match flags to those dates: real
   events flagged, lead time in days, flags with no matching illness.
5. When the study ends for them, unmark them with
   `{ userId, enabled: false }`. Old episodes stay retrospective and
   never alert; new live Acts alert normally.

## 6. Diagnosing email delivery

If test emails or password resets never arrive, do NOT guess: ask the
server what is wrong.

- GET `https://h-car.onrender.com/api/admin/smtp-status`
- Header: `x-admin-key: <ADMIN_SYNC_KEY>`

It sends no email. It reports which sender is active (`sender` is
`gmail-api` when the Gmail API is configured, otherwise `smtp`), and
checks both paths: `gmailApi.verify` runs a live Gmail API profile
check (token valid, account shown), and `verify` runs a live SMTP
check. Common results: `gmailApi.verify.ok` false with a 401 or
"invalid_grant" means the refresh token is revoked or wrong, repeat
the section 0 setup flow. "Connection timeout" on the SMTP check is
the known Render network block, not a password problem, and is why
the Gmail API is the primary sender. "Username and Password not
accepted" on the SMTP check means the Gmail app password in Render
is wrong or has spaces in it. The "Send Test Email" button in Profile
now waits for the real result and shows the failure reason instead of
claiming it was sent.

## How the flow works

1. An Act flag fires. The user gets 5 minutes to answer "Are you
   okay?" in the app (and a push notification if enabled).
2. "Yes, I'm fine" cancels the alert. Nobody is contacted.
3. "No, I need help", or 5 minutes of silence, alerts the primary
   emergency contact by SMS and email.
4. The contact confirms receipt by tapping the link in the message or
   replying YES to the text.
5. No confirmation in 15 minutes escalates to the secondary contact.
6. No confirmation in 30 minutes marks the alert unacknowledged: the
   app shows a red banner and the server logs a prominent warning that
   a human should call emergency services. H-CAR never calls 911
   automatically.

## Testing

- Unit tests (no database needed): `node test-alerts.js` (alert engine),
  `node test-gmail-send.js` (Gmail API sender: message building, auth
  states, honest failure reporting, no live calls),
  `node test-retrospective.js` (silent retrospective scoring: a
  backfilled Act creates no alert, email, SMS, or escalation record; a
  live Act still alerts; retrospective episodes stay flagged),
  `node test-sms-reset.js` (SMS password reset: code hashing and
  constant-time compare, masking, expiry, 5-attempt kill, single use,
  3-per-hour rate limit, honest 503 when Twilio is not configured,
  and the happy path with Twilio mocked).
- In the app: Profile, "Test Full Alert Flow" runs the whole system
  with TEST messages. "Send Test Email" only tests email delivery.
- Alert history in Profile shows every step of every alert.
