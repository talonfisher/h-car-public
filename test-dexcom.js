// Unit tests for the Dexcom "Coming soon" integration.
// Tests the dexcom.js module (configuration, OAuth URL building, and
// sandbox switching) and statically checks that server.js and
// public/index.html carry the Dexcom interest endpoints and the
// "Coming soon" card. No live database and no Dexcom credentials needed.

const fs = require('fs');
const path = require('path');
const dexcom = require('./dexcom');

let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (condition) {
    passed++;
    console.log('  PASS: ' + message);
  } else {
    failed++;
    console.log('  FAIL: ' + message);
  }
}

function assertEqual(actual, expected, message) {
  if (actual === expected) {
    passed++;
    console.log('  PASS: ' + message);
  } else {
    failed++;
    console.log('  FAIL: ' + message + ' (expected ' + expected + ', got ' + actual + ')');
  }
}

// Save the environment so the tests do not leak changes into it.
const savedEnv = {
  DEXCOM_CLIENT_ID: process.env.DEXCOM_CLIENT_ID,
  DEXCOM_CLIENT_SECRET: process.env.DEXCOM_CLIENT_SECRET,
  DEXCOM_USE_SANDBOX: process.env.DEXCOM_USE_SANDBOX,
  BASE_URL: process.env.BASE_URL,
};

function restoreEnv() {
  for (const key of Object.keys(savedEnv)) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

console.log('Testing Dexcom "Coming soon" integration...\n');

// Test 1: Configuration check, nothing set
console.log('1. Configuration check, no env vars');
delete process.env.DEXCOM_CLIENT_ID;
delete process.env.DEXCOM_CLIENT_SECRET;
assertEqual(dexcom.isConfigured(), false, 'isConfigured returns false when no env vars are set');

// Test 2: Configuration check, only one var set
console.log('\n2. Configuration check, only client ID set');
process.env.DEXCOM_CLIENT_ID = 'test-client-id';
delete process.env.DEXCOM_CLIENT_SECRET;
assertEqual(dexcom.isConfigured(), false, 'isConfigured returns false when only client ID is set');

process.env.DEXCOM_CLIENT_SECRET = 'test-client-secret';
assertEqual(dexcom.isConfigured(), true, 'isConfigured returns true when both env vars are set');

// Test 3: Redirect URI
console.log('\n3. Redirect URI');
delete process.env.BASE_URL;
assertEqual(dexcom.redirectUri(), 'http://localhost:3000/api/dexcom/callback', 'Default redirect URI uses localhost');
process.env.BASE_URL = 'https://h-car.onrender.com/';
assertEqual(dexcom.redirectUri(), 'https://h-car.onrender.com/api/dexcom/callback', 'Redirect URI uses BASE_URL without trailing slash');

// Test 4: Auth URL generation (production)
console.log('\n4. Auth URL generation');
delete process.env.DEXCOM_USE_SANDBOX;
process.env.DEXCOM_CLIENT_ID = 'test-client-id';
const authUrl = dexcom.getAuthUrl('test-state-123');
assert(authUrl.startsWith('https://api.dexcom.com/v3/oauth2/login?'), 'Auth URL uses Dexcom v3 login endpoint');
assert(authUrl.includes('client_id=test-client-id'), 'Auth URL includes client ID');
assert(authUrl.includes('state=test-state-123'), 'Auth URL includes state');
assert(authUrl.includes('scope=offline_access'), 'Auth URL requests offline_access scope');
assert(authUrl.includes('response_type=code'), 'Auth URL requests code response');
assert(authUrl.includes('redirect_uri=' + encodeURIComponent('https://h-car.onrender.com/api/dexcom/callback')), 'Auth URL includes redirect URI');

// Test 5: Sandbox switching
console.log('\n5. Sandbox switching');
process.env.DEXCOM_USE_SANDBOX = 'true';
assertEqual(dexcom.authUrl(), 'https://sandbox-api.dexcom.com/v3/oauth2/login', 'Sandbox auth URL used when DEXCOM_USE_SANDBOX is true');
assertEqual(dexcom.tokenUrl(), 'https://sandbox-api.dexcom.com/v3/oauth2/token', 'Sandbox token URL used when DEXCOM_USE_SANDBOX is true');
assertEqual(dexcom.apiBase(), 'https://sandbox-api.dexcom.com/v3', 'Sandbox API base used when DEXCOM_USE_SANDBOX is true');
const sandboxAuthUrl = dexcom.getAuthUrl('test-state-123');
assert(sandboxAuthUrl.startsWith('https://sandbox-api.dexcom.com/v3/oauth2/login?'), 'getAuthUrl uses sandbox endpoint when DEXCOM_USE_SANDBOX is true');
delete process.env.DEXCOM_USE_SANDBOX;
assertEqual(dexcom.authUrl(), 'https://api.dexcom.com/v3/oauth2/login', 'Production auth URL used when DEXCOM_USE_SANDBOX is not set');

// Test 6: Server endpoints and table exist in server.js
console.log('\n6. Server endpoints and table (static check)');
const serverSrc = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
assert(serverSrc.includes("require('./dexcom')"), 'server.js requires dexcom.js');
assert(serverSrc.includes('CREATE TABLE IF NOT EXISTS dexcom_interest'), 'server.js creates dexcom_interest table');
assert(serverSrc.includes("app.get('/api/dexcom/status'"), 'server.js has GET /api/dexcom/status');
assert(serverSrc.includes("app.post('/api/dexcom/interest'"), 'server.js has POST /api/dexcom/interest');
assert(serverSrc.includes('ON CONFLICT (user_id) DO NOTHING'), 'Interest insert is idempotent (ON CONFLICT DO NOTHING)');
assert(serverSrc.includes('dexcomConfigured: dexcom.isConfigured()'), 'GET /api/health reports dexcomConfigured');
assert(serverSrc.includes('comingSoon: true'), 'Dexcom status reports comingSoon true');

// Test 7: Frontend "Coming soon" card exists in index.html
console.log('\n7. Frontend card (static check)');
const indexSrc = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
assert(indexSrc.includes('id="dexcom-card"'), 'index.html has the Dexcom card');
assert(indexSrc.includes('Coming soon, not live yet'), 'Dexcom card is labelled coming soon, not live');
assert(indexSrc.includes('Dexcom G6, G7, and G7 15-day'), 'Dexcom card names G6, G7, and G7 15-day');
assert(indexSrc.includes('seventh signal'), 'Dexcom card presents glucose as the seventh signal');
assert(indexSrc.includes('28-day glucose baseline'), 'Dexcom card names the 28-day personal glucose baseline');
assert(indexSrc.includes('Notify me when Dexcom is ready'), 'Dexcom card has the notify button');
assert(indexSrc.includes("notifyDexcomInterest()"), 'Notify button calls notifyDexcomInterest');
assert(indexSrc.includes("apiCall('/dexcom/status', 'GET')"), 'Dashboard loads Dexcom status');
assert(indexSrc.includes("apiCall('/dexcom/interest', 'POST'"), 'Notify posts to /api/dexcom/interest');
assert(indexSrc.includes('no insulin dosing advice'), 'Dexcom card states no insulin dosing advice');
assert(indexSrc.includes('not a medical device'), 'Dexcom card states H-CAR is not a medical device');
assert(indexSrc.includes('Dexcom glucose support is coming soon'), 'Glucose row in the Learn table notes Dexcom is coming soon');

// Test 8: No em dashes in the new Dexcom user-facing text
console.log('\n8. No em dashes in new Dexcom text');
const dexcomCardStart = indexSrc.indexOf('id="dexcom-card"');
const dexcomCardEnd = indexSrc.indexOf('</div>', indexSrc.indexOf('dexcom-notify', dexcomCardStart));
const dexcomCard = indexSrc.slice(dexcomCardStart, dexcomCardEnd);
assert(!dexcomCard.includes('\u2014'), 'Dexcom card contains no em dashes');
const setupSrc = fs.readFileSync(path.join(__dirname, 'DEXCOM_SETUP.md'), 'utf8');
assert(!setupSrc.includes('\u2014'), 'DEXCOM_SETUP.md contains no em dashes');
const dexcomSrc = fs.readFileSync(path.join(__dirname, 'dexcom.js'), 'utf8');
assert(!dexcomSrc.includes('\u2014'), 'dexcom.js contains no em dashes');

restoreEnv();

// Summary
console.log('\n' + '='.repeat(50));
console.log('Tests passed: ' + passed);
console.log('Tests failed: ' + failed);
console.log('='.repeat(50));

if (failed > 0) {
  process.exit(1);
} else {
  console.log('\nALL TESTS PASSED');
  process.exit(0);
}
