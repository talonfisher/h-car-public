// Dexcom continuous glucose monitoring (CGM) for H-CAR.
//
// Status: COMING SOON. No live Dexcom connection exists yet. This module
// only reports whether Dexcom is configured and builds the OAuth URL for
// the later live integration. No glucose data is fetched, stored, or
// shown by H-CAR today. See DEXCOM_SETUP.md for the full setup path.
//
// What Dexcom is:
//   Dexcom makes continuous glucose monitors (G6, G7, and G7 15-day).
//   A small sensor worn on the body measures glucose every few minutes
//   and sends readings to the Dexcom cloud through the Dexcom phone app.
//
// How H-CAR will connect (Dexcom API v3, cloud REST API, OAuth 2.0):
//   Authorization: https://api.dexcom.com/v3/oauth2/login
//   Token: https://api.dexcom.com/v3/oauth2/token
//   API base: https://api.dexcom.com/v3/
//   Sandbox auth: https://sandbox-api.dexcom.com/v3/oauth2/login
//   Sandbox token: https://sandbox-api.dexcom.com/v3/oauth2/token
//   Scope: offline_access (the only scope Dexcom accepts; it grants
//   access to all of the user's Dexcom data, not glucose only).
//
// Access tiers (developer.dexcom.com):
//   Sandbox: free on signup. Simulated glucose data only, no real
//     readings. Used to build and test the integration.
//   Individual Access: an upgrade requested in the app profile. Grants
//     access to the developer's own real Dexcom data. This is the tier
//     for the first real test (one person, the founder).
//   Limited Access: up to 5 real users while Dexcom reviews the app.
//   Full Access: commercial partnership. Requires completing Dexcom's
//     Partnership Interest Questionnaire and signing a non-negotiable
//     Data Licensing Agreement. Required before shipping to users
//     at scale.
//
// Endpoints H-CAR will use when live:
//   GET /v3/users/self/egvs        -> estimated glucose values (readings
//     about every 5 minutes, mg/dL, with trend arrows)
//   GET /v3/users/self/devices     -> sensor and transmitter info
//     (generation, for example g6, g7, or g7 15-day)
//   GET /v3/users/self/dataRange   -> which dates the user has data for
//   GET /v3/users/self/events      -> calibrations, meals, exercise, and
//     other events the user logged
//
// Data delay (Dexcom cloud, not a live stream):
//   About 1 hour in the US, about 3 hours elsewhere. Dexcom's own
//   low and high glucose alerts on the phone and receiver stay the
//   safety alerts to rely on. H-CAR will never replace them.
//
// H-CAR mapping (planned, general wellness only):
//   egvs value (mg/dL)              -> daily glucose summaries: average,
//     time in the user's usual range, lowest and highest of the day
//   28-day glucose baseline         -> the user's own usual glucose
//     pattern, learned the same way as the heart rate baseline
//   Watch / Act style flags         -> sustained changes from the user's
//     own glucose baseline, in the same framing as the rest of H-CAR
//
// What H-CAR will NOT do with glucose data:
//   No insulin dosing advice. No diagnosis. No treatment decisions.
//   H-CAR is not a medical device and does not replace a healthcare
//   professional or Dexcom's own alerts. Glucose readings are general
//   wellness context only, shown next to the user's other signals so
//   a sustained change can be noticed early, the same as any other
//   signal H-CAR watches.
//
// Notes:
// - Dexcom ended G6 manufacturing on July 1, 2026, so new users will
//   mostly have G7 or G7 15-day sensors. The v3 API covers G6, G7,
//   G7 15-day, Dexcom ONE, and ONE+.
// - Access tokens are short lived (about 2 hours in v3). Refresh
//   tokens last up to one year and are single use, so each refresh
//   must be locked per user and the new refresh token stored before
//   the old one is used again.
// - Dexcom data retention is 90 days, and query windows are capped
//   at 30 days, so backfill must be pulled in 30-day windows.
// - Dexcom v3 requires TLS 1.3. Render provides this.

function baseUrl() {
  return (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
}

function redirectUri() {
  return baseUrl() + '/api/dexcom/callback';
}

// Dexcom OAuth 2.0 endpoints (v3). Sandbox variants are used while
// DEXCOM_USE_SANDBOX is set to 'true' during development and testing.
const DEXCOM_AUTH_URL = 'https://api.dexcom.com/v3/oauth2/login';
const DEXCOM_TOKEN_URL = 'https://api.dexcom.com/v3/oauth2/token';
const DEXCOM_API_BASE = 'https://api.dexcom.com/v3';
const DEXCOM_SANDBOX_AUTH_URL = 'https://sandbox-api.dexcom.com/v3/oauth2/login';
const DEXCOM_SANDBOX_TOKEN_URL = 'https://sandbox-api.dexcom.com/v3/oauth2/token';
const DEXCOM_SANDBOX_API_BASE = 'https://sandbox-api.dexcom.com/v3';

function authUrl() {
  return process.env.DEXCOM_USE_SANDBOX === 'true' ? DEXCOM_SANDBOX_AUTH_URL : DEXCOM_AUTH_URL;
}

function tokenUrl() {
  return process.env.DEXCOM_USE_SANDBOX === 'true' ? DEXCOM_SANDBOX_TOKEN_URL : DEXCOM_TOKEN_URL;
}

function apiBase() {
  return process.env.DEXCOM_USE_SANDBOX === 'true' ? DEXCOM_SANDBOX_API_BASE : DEXCOM_API_BASE;
}

// True only when the Dexcom app credentials are set in the environment.
// Until then H-CAR reports Dexcom as coming soon, and the interest
// endpoints are the only Dexcom endpoints that do anything.
function isConfigured() {
  return !!(process.env.DEXCOM_CLIENT_ID && process.env.DEXCOM_CLIENT_SECRET);
}

// Build the Dexcom authorization URL for the later live integration.
// Not called anywhere yet. The user signs in with Dexcom directly and
// grants access; H-CAR never sees Dexcom credentials.
function getAuthUrl(state) {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: process.env.DEXCOM_CLIENT_ID,
    redirect_uri: redirectUri(),
    scope: 'offline_access',
    state: state,
  });
  return authUrl() + '?' + params.toString();
}

module.exports = {
  DEXCOM_AUTH_URL,
  DEXCOM_TOKEN_URL,
  DEXCOM_API_BASE,
  DEXCOM_SANDBOX_AUTH_URL,
  DEXCOM_SANDBOX_TOKEN_URL,
  DEXCOM_SANDBOX_API_BASE,
  baseUrl,
  redirectUri,
  authUrl,
  tokenUrl,
  apiBase,
  isConfigured,
  getAuthUrl,
};
