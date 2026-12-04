# Dexcom Glucose Support for H-CAR (Coming Soon)

This guide explains how to enable Dexcom continuous glucose monitor (CGM)
support in H-CAR. Dexcom is **not live yet**. The app today shows a
"Coming soon" card and records interest only. This document is the plan
for the live integration, so the work can start without re-researching it.

## Overview

Dexcom makes continuous glucose monitors (G6, G7, and G7 15-day). A small
sensor worn on the body measures glucose every few minutes and sends
readings to the Dexcom cloud through the Dexcom phone app. H-CAR will
import those readings from the Dexcom cloud through the official Dexcom
API v3. There is no direct Bluetooth link between H-CAR and the sensor.

**What Dexcom will add to H-CAR:** glucose becomes the seventh signal,
after resting heart rate, HRV, blood oxygen, breathing rate, sleep, and
skin temperature. H-CAR will show glucose trends, build a personal
28-day glucose baseline the same way it learns the heart rate baseline,
and raise Watch and Act style flags for sustained changes from the
user's own usual, in the same general wellness framing as the rest of
H-CAR.

**What Dexcom will NOT add:** no insulin dosing advice, no diagnosis,
no treatment decisions. H-CAR is not a medical device and does not
replace a healthcare professional or Dexcom's own alerts. Glucose
readings are general wellness context only.

**Data delay:** Dexcom cloud data arrives about 1 hour late in the US
and about 3 hours late elsewhere. This is a trend view, not a live
stream. Dexcom's own low and high glucose alerts on the phone and
receiver stay the safety alerts to rely on.

## Current state

- Frontend: a "Coming soon" card in the Connected Devices area of
  `public/index.html`, with a "Notify me when Dexcom is ready" button.
- Backend: `GET /api/dexcom/status` and `POST /api/dexcom/interest`
  in `server.js`, backed by the `dexcom_interest` table (one row per
  user, idempotent). `GET /api/health` reports `dexcomConfigured`.
- Module: `dexcom.js` reports `isConfigured()` (false until the env
  vars below are set) and builds the OAuth URL for later use.
- No live Dexcom OAuth flow, no token storage, and no glucose sync
  exists yet. Do not present Dexcom as live to users or investors.

## Step 1: Create a Dexcom Developer account

1. Go to [developer.dexcom.com](https://developer.dexcom.com) and
   create an account, or sign in.
2. In My Apps, register a new application for H-CAR.
3. Set the redirect URI to:
   `https://h-car.onrender.com/api/dexcom/callback`
4. Copy the Client ID and Client Secret. Never paste them in chat,
   and never commit them to the repo.

A new Dexcom Developer account starts with Sandbox access only
(simulated glucose data, no real readings).

## Step 2: Set the Render environment variables

In the Render dashboard, service `h-car`, add:

- `DEXCOM_CLIENT_ID` (from the Dexcom app registration)
- `DEXCOM_CLIENT_SECRET` (from the Dexcom app registration)
- `DEXCOM_USE_SANDBOX` set to `true` while testing with simulated
  data. Remove it, or set it to `false`, for production.

After saving, Render redeploys. `GET /api/health` should then report
`dexcomConfigured: true`.

## Step 3: Test with the Sandbox

1. With `DEXCOM_USE_SANDBOX=true`, start the Dexcom OAuth flow
   (endpoint to be built: `GET /api/dexcom/connect`).
2. The sandbox login page shows a drop-down of simulated users
   (G6, G7, D1, and G7 15-day) and asks for no password.
3. Swap the returned code for tokens within one minute
   (`POST /v3/oauth2/token`, grant type `authorization_code`).
   Store the refresh token at once.
4. Call `GET /v3/users/self/dataRange` to see which dates the
   simulated user has, then pull readings with
   `GET /v3/users/self/egvs` in windows of 30 days or less.

Sandbox data is simulated and may change or be removed, so do not use
it for formal testing, validation, or training any detector.

## Step 4: Individual Access (first real user)

To read real glucose data, apply for an Individual Access upgrade
inside the app profile on the Dexcom developer portal. Individual
Access grants access to the developer's own production Dexcom data.
Plan: the founder connects first, as the single real test user, and
H-CAR proves the sync end to end before anyone else is invited.

## Step 5: Limited Access, then Full Access

- **Limited Access:** up to 5 real users while Dexcom reviews the
  app. Use it for the first small trial group.
- **Full Access:** commercial partnership. Requires completing
  Dexcom's Partnership Interest Questionnaire and signing a
  non-negotiable Data Licensing Agreement. Required before shipping
  Dexcom support to users at scale.

## API reference (v3)

Base URL: `https://api.dexcom.com/v3` (sandbox:
`https://sandbox-api.dexcom.com/v3`).

Auth (OAuth 2.0, authorization code flow):

- Authorization: `/v3/oauth2/login`
- Token exchange: `/v3/oauth2/token`
- Scope: `offline_access` (the only scope Dexcom accepts. It grants
  access to all of the user's Dexcom data, not glucose only.)
- Access tokens last about 2 hours. Refresh tokens last up to one
  year and are single use, so each refresh must be locked per user
  and the new refresh token stored before the old one is used again.
- Each user completes a HIPAA authorization during Dexcom sign-in.
  Data access is opt-in and can be revoked at any time from the
  user's Dexcom account settings.

Endpoints H-CAR will use:

- `GET /v3/users/self/egvs?startDate=...&endDate=...`
  Estimated glucose values, about every 5 minutes. Fields include
  `value` (mg/dL, divide by 18 for mmol/L), `trend` (doubleUp,
  singleUp, fortyFiveUp, flat, fortyFiveDown, singleDown, doubleDown,
  notComputable, rateOutOfRange), and `transmitterGeneration`
  (g6, g7, g7 15-day, and others).
- `GET /v3/users/self/devices`
  Sensor and transmitter info, including the sensor generation.
- `GET /v3/users/self/dataRange`
  Which dates the user has data for.
- `GET /v3/users/self/events`
  Calibrations, meals, exercise, and other events the user logged.

Limits: query windows are capped at 30 days. Data retention is
90 days, so backfill must be pulled in 30-day windows. Dexcom v3
requires TLS 1.3 (Render provides this). The API is pull only,
there is no push or webhook for glucose.

## H-CAR data mapping (planned)

- `egvs` value (mg/dL) becomes daily glucose summaries: average,
  time in the user's usual range, and lowest and highest of the day.
- A 28-day glucose baseline is learned per user, the same way as
  the heart rate baseline.
- Watch and Act style flags fire on sustained changes from the
  user's own glucose baseline, not on fixed thresholds for everyone.
- Glucose tokens, when live, go in a `dexcom_tokens` table following
  the `fitbit_tokens` and `garmin_tokens` pattern, AES-256-GCM
  encrypted before storage (see `garmin-health.js`).

## Notes and limits

- Dexcom ended G6 manufacturing on July 1, 2026. New users will
  mostly have G7 or G7 15-day sensors. The v3 API covers G6, G7,
  G7 15-day, Dexcom ONE, and ONE+.
- Dexcom does not support granular scope selection. Requesting
  `offline_access` also grants access to calibrations and events.
- The Dexcom API is pull only. H-CAR must poll on a schedule (daily
  sync, like Fitbit) because there is no push for glucose.
- Apple Health is an alternative route on iPhone (G7 writes glucose
  to Apple Health with a 3-hour delay), and Health Connect is an
  alternative on Android for Stelo, but the Dexcom cloud API is the
  direct route and the one this guide covers.
- Glucose data is health data. It falls under the same zero-access
  encryption plan as the rest of H-CAR health data: encrypt on the
  device or server with a customer-only key, never store it readable
  server-side in the long term. See the zero-access security design
  document before storing real glucose readings.
