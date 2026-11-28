// test-retrospective.js - Tests for silent retrospective (research) scoring.
// Run: node test-retrospective.js
// No database needed: pure helpers plus the alert engine against an
// in-memory mock DB (same mock pattern as test-alerts.js).
//
// What is proven here:
//   (a) A backfilled Act episode in retrospective mode creates no alert,
//       no email, no SMS, and no escalation record, even after the
//       escalation sweep runs past every time window.
//   (b) A live Act still alerts exactly as before (primary, then
//       secondary, then unacknowledged).
//   (c) Retrospective episodes are flagged: the helpers that decide
//       what gets stored mark every episode of a retrospective run,
//       and keep the flag on already-retrospective trigger dates when
//       a later live run re-scores the same history.
//
// The server.js wiring (the INSERT statements, maybeSendActAlerts, the
// admin endpoints) cannot be unit tested without a live database:
// server.js starts the server and connects to Postgres on require, and
// no test database is available locally. That wiring was verified by
// review plus `node --check server.js`. The rules it applies are the
// helpers tested here, and the alert creation it calls is tested here.
const assert = require('assert');
const engine = require('./alert-engine');
const retro = require('./retrospective');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      return out.then(() => { passed += 1; console.log('PASS ' + name); })
        .catch((e) => { failed += 1; console.log('FAIL ' + name + ': ' + e.message); });
    }
    passed += 1;
    console.log('PASS ' + name);
  } catch (e) {
    failed += 1;
    console.log('FAIL ' + name + ': ' + e.message);
  }
  return Promise.resolve();
}

// ---- In-memory mock DB implementing { get, all, run } for the engine ----
function makeMockDb() {
  const tables = { alerts: [], alert_escalations: [], daily_summaries: [], baselines: [], users: [] };
  let nextId = 1;
  const db = {
    tables,
    async get(sql, params) {
      if (sql.includes('FROM alerts WHERE id')) {
        return tables.alerts.find((a) => a.id === params[0]) || null;
      }
      if (sql.includes('FROM alerts WHERE ack_token')) {
        return tables.alerts.find((a) => a.ack_token === params[0] && ['alerting', 'escalated', 'unacknowledged'].includes(a.status)) || null;
      }
      if (sql.includes('FROM alerts WHERE user_id') && sql.includes('status IN')) {
        const act = tables.alerts.filter((a) => a.user_id === params[0] && ['awaiting_user', 'alerting', 'escalated', 'unacknowledged'].includes(a.status));
        act.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
        return act[0] || null;
      }
      if (sql.includes('FROM daily_summaries')) {
        const rows = tables.daily_summaries.filter((r) => r.user_id === params[0]);
        rows.sort((a, b) => (a.date < b.date ? 1 : -1));
        return rows[0] || null;
      }
      return null;
    },
    async all(sql, params) {
      if (sql.includes('FROM baselines')) return tables.baselines.filter((r) => r.user_id === params[0]);
      if (sql.includes('FROM alert_escalations')) return tables.alert_escalations.filter((r) => r.alert_id === params[0]);
      if (sql.includes('FROM alerts a JOIN users')) {
        return tables.alerts
          .filter((a) => ['awaiting_user', 'alerting', 'escalated'].includes(a.status))
          .map((a) => ({ ...a, ...(tables.users.find((u) => u.id === a.user_id) || {}) }));
      }
      if (sql.includes('FROM alerts WHERE user_id')) {
        return tables.alerts.filter((a) => a.user_id === params[0]).sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
      }
      return [];
    },
    async run(sql, params) {
      if (sql.includes('INSERT INTO alerts')) {
        const existing = tables.alerts.find((a) => a.user_id === params[0] && a.trigger_date === params[1]);
        if (existing) return { lastID: undefined, changes: 0 };
        const row = {
          id: nextId++, user_id: params[0], trigger_date: params[1],
          episode_start: params[2], episode_end: params[3], episode_days: params[4],
          top_signals: params[5], vitals_summary: params[6], status: 'awaiting_user',
          ack_token: params[7], is_test: params[8],
          created_at: new Date().toISOString(),
          user_response: null, user_responded_at: null, primary_alerted_at: null,
          secondary_alerted_at: null, acknowledged_at: null, acknowledged_by: null,
          escalated_at: null, resolved_at: null,
        };
        tables.alerts.push(row);
        return { lastID: row.id, changes: 1 };
      }
      if (sql.includes('INSERT INTO alert_escalations')) {
        tables.alert_escalations.push({ id: nextId++, alert_id: params[0], level: params[1], channel: params[2], recipient: params[3], result: params[4], sent_at: new Date().toISOString() });
        return { changes: 1 };
      }
      if (sql.startsWith("UPDATE alerts SET status = 'alerting'")) {
        const a = tables.alerts.find((x) => x.id === params[0]);
        if (a) { a.status = 'alerting'; a.primary_alerted_at = new Date().toISOString(); }
        return { changes: 1 };
      }
      if (sql.startsWith("UPDATE alerts SET status = 'escalated'")) {
        const a = tables.alerts.find((x) => x.id === params[0]);
        if (a) { a.status = 'escalated'; a.secondary_alerted_at = new Date().toISOString(); a.escalated_at = new Date().toISOString(); }
        return { changes: 1 };
      }
      if (sql.startsWith("UPDATE alerts SET status = 'unacknowledged'")) {
        const a = tables.alerts.find((x) => x.id === params[0]);
        if (a) a.status = 'unacknowledged';
        return { changes: 1 };
      }
      if (sql.includes("status = 'cancelled_by_user'")) {
        const a = tables.alerts.find((x) => x.id === params[0]);
        if (a) { a.status = 'cancelled_by_user'; a.user_response = 'fine'; a.user_responded_at = new Date().toISOString(); a.resolved_at = new Date().toISOString(); }
        return { changes: 1 };
      }
      if (sql.includes("user_response = 'need_help'")) {
        const a = tables.alerts.find((x) => x.id === params[0]);
        if (a) { a.user_response = 'need_help'; a.user_responded_at = new Date().toISOString(); }
        return { changes: 1 };
      }
      if (sql.includes("status = 'acknowledged'")) {
        const a = tables.alerts.find((x) => x.id === params[0]);
        if (a) { a.status = 'acknowledged'; a.acknowledged_by = params[1]; a.acknowledged_at = new Date().toISOString(); a.resolved_at = new Date().toISOString(); }
        return { changes: 1 };
      }
      return { changes: 0 };
    },
  };
  return db;
}

function makeUser(overrides) {
  return Object.assign({
    id: 1, name: 'Ben Koh', email: 'benjamin.koh@ucdenver.edu',
    emergency_contact_name: 'Meagan Fisher',
    emergency_contact_email: 'meaganbourquin@gmail.com',
    emergency_contact_phone: '(250) 218-1784',
    emergency_contact_relationship: 'Wife',
    secondary_contact_name: 'Denise Bourquin',
    secondary_contact_email: 'denise@example.com',
    secondary_contact_phone: '(250) 555-0100',
    secondary_contact_relationship: 'Mother-in-law',
    location_sharing_enabled: false,
    last_location_lat: null, last_location_lng: null,
    last_location_address: null, last_location_updated: null,
  }, overrides || {});
}

function makeCtx(sent) {
  return {
    sendEmail: async (to, subject, text) => { sent.push({ channel: 'email', to, subject, text }); return { sent: true }; },
    sendSms: async (to, body) => { sent.push({ channel: 'sms', to, body }); return { sent: true }; },
    baseUrl: 'https://h-car.onrender.com',
    log: () => {},
  };
}

// A backfilled Act episode from three weeks ago, as the detector
// returns it after a retrospective sync.
function makeRetroActEpisode() {
  return {
    trigger_date: '2026-11-07', start: '2026-11-05', end: '2026-11-07', days: 3,
    is_act: true, top_signals: [['resting_hr', 3.4], ['rmssd', 2.9]],
    peak_composite: 2.1, merged_parts: 1, retrospective: true,
  };
}

async function main() {
  // ---- (c) The flag rules: what gets stored as retrospective ----
  await test('isRetrospectiveRun: caller flag makes the run retrospective', () => {
    assert.strictEqual(retro.isRetrospectiveRun({ retrospective: true }, 0), true);
    assert.strictEqual(retro.isRetrospectiveRun({ retrospective: true }, null), true);
  });

  await test('isRetrospectiveRun: user in retrospective mode makes the run retrospective', () => {
    assert.strictEqual(retro.isRetrospectiveRun({}, 1), true);
    assert.strictEqual(retro.isRetrospectiveRun(undefined, 1), true);
    assert.strictEqual(retro.isRetrospectiveRun(undefined, true), true);
  });

  await test('isRetrospectiveRun: live by default, never ambiguous', () => {
    assert.strictEqual(retro.isRetrospectiveRun(undefined, 0), false);
    assert.strictEqual(retro.isRetrospectiveRun(undefined, null), false);
    assert.strictEqual(retro.isRetrospectiveRun({}, 0), false);
    assert.strictEqual(retro.isRetrospectiveRun({ retrospective: false }, 0), false);
    assert.strictEqual(retro.isRetrospectiveRun(null, undefined), false);
  });

  await test('annotateEpisodes: a retrospective run flags every episode', () => {
    const eps = [
      { trigger_date: '2026-11-07', is_act: true },
      { trigger_date: '2026-11-12', is_act: false },
      { trigger_date: null, is_act: false },
    ];
    retro.annotateEpisodes(eps, true, new Set());
    assert.strictEqual(eps[0].retrospective, true, 'Act episode flagged');
    assert.strictEqual(eps[1].retrospective, true, 'Watch episode flagged');
    assert.strictEqual(eps[2].retrospective, true, 'dateless episode flagged on a retrospective run');
  });

  await test('annotateEpisodes: a later live run keeps old retrospective trigger dates flagged', () => {
    const prevRetro = new Set(['2026-11-07']);
    const eps = [
      { trigger_date: '2026-11-07', is_act: true },
      { trigger_date: '2026-11-20', is_act: true },
    ];
    retro.annotateEpisodes(eps, false, prevRetro);
    assert.strictEqual(eps[0].retrospective, true, 'old Act stays retrospective after the study');
    assert.strictEqual(eps[1].retrospective, false, 'new Act is live and may alert');
  });

  await test('annotateEpisodes: live run with no history flags nothing', () => {
    const eps = [{ trigger_date: '2026-11-20', is_act: true }];
    retro.annotateEpisodes(eps, false, new Set());
    assert.strictEqual(eps[0].retrospective, false);
    assert.strictEqual(retro.episodeIsRetrospective(eps[0]), false);
    assert.strictEqual(retro.episodeIsRetrospective(null), false);
    assert.strictEqual(retro.episodeIsRetrospective({}), false);
  });

  await test('datesCoveredByEpisodes: expands episode ranges inclusively', () => {
    const dates = retro.datesCoveredByEpisodes([
      { start_date: '2026-11-05', end_date: '2026-11-07' },
      { start_date: '2026-11-10', end_date: '2026-11-10' },
    ]);
    assert.strictEqual(dates.size, 4);
    assert.ok(dates.has('2026-11-05') && dates.has('2026-11-06') && dates.has('2026-11-07') && dates.has('2026-11-10'));
    assert.strictEqual(retro.datesCoveredByEpisodes([]).size, 0);
    assert.strictEqual(retro.datesCoveredByEpisodes([{ start_date: null, end_date: '2026-11-07' }]).size, 0);
  });

  await test('datesCoveredByEpisodes: a runaway range is cut off', () => {
    const dates = retro.datesCoveredByEpisodes([{ start_date: '2020-01-01', end_date: '2030-01-01' }]);
    assert.strictEqual(dates.size, 366, 'capped at one year of dates');
  });

  // ---- (a) A backfilled Act in retrospective mode: nothing happens ----
  await test('retrospective Act: createAlert refuses it, no alert row exists', async () => {
    const db = makeMockDb();
    db.tables.users.push(makeUser());
    const alert = await engine.createAlert(db, 1, makeRetroActEpisode(), { vitalsSummary: 'Resting HR 120 bpm (usual 75)' });
    assert.strictEqual(alert, null, 'no alert created for a retrospective episode');
    assert.strictEqual(db.tables.alerts.length, 0, 'alerts table stays empty');
  });

  await test('retrospective Act: escalation sweep finds nothing, sends nothing, records nothing', async () => {
    const db = makeMockDb();
    const sent = [];
    const ctx = makeCtx(sent);
    db.tables.users.push(makeUser());
    const alert = await engine.createAlert(db, 1, makeRetroActEpisode(), { vitalsSummary: 'Resting HR 120 bpm (usual 75)' });
    assert.strictEqual(alert, null);
    // Run the sweep as if hours passed: nothing can time out, because
    // no alert row exists at all.
    let summary = await engine.processEscalations(db, ctx);
    assert.strictEqual(summary.checked, 0, 'sweep checked 0 alerts');
    assert.strictEqual(summary.alertedPrimary, 0);
    assert.strictEqual(summary.escalatedSecondary, 0);
    assert.strictEqual(summary.markedUnacknowledged, 0);
    assert.strictEqual(sent.length, 0, 'no email and no SMS sent');
    assert.strictEqual(db.tables.alert_escalations.length, 0, 'no escalation record');
    summary = await engine.processEscalations(db, ctx);
    assert.strictEqual(summary.checked, 0, 'second sweep still finds nothing');
    assert.strictEqual(sent.length, 0);
  });

  await test('retrospective Act: refusing it does not block a later live alert', async () => {
    const db = makeMockDb();
    const sent = [];
    const ctx = makeCtx(sent);
    db.tables.users.push(makeUser());
    const retroAlert = await engine.createAlert(db, 1, makeRetroActEpisode(), {});
    assert.strictEqual(retroAlert, null);
    const liveAlert = await engine.createAlert(db, 1, { trigger_date: '2026-11-28', start: '2026-11-26', end: '2026-11-28', days: 3, top_signals: [] }, { vitalsSummary: 'Resting HR 120 bpm (usual 75)' });
    assert.ok(liveAlert, 'a live Act on a different date still creates an alert');
    assert.strictEqual(db.tables.alerts.length, 1);
    assert.strictEqual(db.tables.alerts[0].trigger_date, '2026-11-28');
  });

  // ---- (b) A live Act still alerts exactly as before ----
  await test('live Act: full flow still alerts primary, then secondary, then unacknowledged', async () => {
    const db = makeMockDb();
    const sent = [];
    const ctx = makeCtx(sent);
    const user = makeUser();
    db.tables.users.push(user);
    const alert = await engine.createAlert(db, 1, { trigger_date: '2026-11-28', start: '2026-11-26', end: '2026-11-28', days: 3, top_signals: [] }, { vitalsSummary: 'Resting HR 120 bpm (usual 75)' });
    assert.ok(alert, 'live alert created');
    assert.strictEqual(alert.status, 'awaiting_user');
    db.tables.alerts[0].created_at = new Date(Date.now() - 6 * 60 * 1000).toISOString();
    let summary = await engine.processEscalations(db, ctx);
    assert.strictEqual(summary.alertedPrimary, 1, 'primary alerted after 5 min silence');
    assert.strictEqual(db.tables.alerts[0].status, 'alerting');
    assert.strictEqual(sent.length, 2, 'primary got email + SMS');
    db.tables.alerts[0].primary_alerted_at = new Date(Date.now() - 16 * 60 * 1000).toISOString();
    summary = await engine.processEscalations(db, ctx);
    assert.strictEqual(summary.escalatedSecondary, 1, 'secondary alerted after 15 min no ack');
    assert.strictEqual(db.tables.alerts[0].status, 'escalated');
    assert.strictEqual(sent.length, 4, 'secondary got email + SMS');
    db.tables.alerts[0].primary_alerted_at = new Date(Date.now() - 31 * 60 * 1000).toISOString();
    summary = await engine.processEscalations(db, ctx);
    assert.strictEqual(summary.markedUnacknowledged, 1, 'marked unacknowledged after 30 min');
    assert.strictEqual(db.tables.alerts[0].status, 'unacknowledged');
    assert.strictEqual(sent.length, 4, 'no new messages at unacknowledged step');
  });

  await test('live Act: dedup by trigger date still holds', async () => {
    const db = makeMockDb();
    const a1 = await engine.createAlert(db, 1, { trigger_date: '2026-11-28' }, {});
    const a2 = await engine.createAlert(db, 1, { trigger_date: '2026-11-28' }, {});
    assert.ok(a1, 'first created');
    assert.strictEqual(a2, null, 'second deduped');
    assert.strictEqual(db.tables.alerts.length, 1);
  });

  await test('no em dashes anywhere in generated messages', () => {
    const m = engine.buildAlertMessages({
      userName: 'Ben Koh', contactName: 'Meagan Fisher',
      alert: { trigger_date: '2026-11-28', episode_start: '2026-11-26', episode_end: '2026-11-28', episode_days: 3 },
      location: null, vitalsSummary: 'Resting HR 120 bpm (usual 75)',
      ackUrl: 'https://x/?token=t', isTest: false, level: 'primary',
    });
    assert.ok(!m.subject.includes('—') && !m.text.includes('—') && !m.sms.includes('—'));
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed.');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('Test runner crashed:', e);
  process.exit(1);
});
