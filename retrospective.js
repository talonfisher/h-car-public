// retrospective.js - Helpers for silent retrospective (research) scoring.
//
// A retrospective run scores old wearable history without creating any
// alert: no "Are you okay?" check-in, no email, no SMS, no push, no
// escalation. Research scoring is silent by the 2026-11-11 decision:
// no alerts reach anyone during a study.
//
// Safety rule: when in doubt, score silently. Any truthy retrospective
// flag, or a user in retrospective mode, makes the run retrospective.
// An episode once marked retrospective stays marked, even if a later
// live run re-scores the same history, so an old illness can never
// page an emergency contact after the study ends.
//
// These helpers are pure (no database, no network) so the rules can be
// unit tested without a live database. server.js applies them around
// runDetectorForUser and maybeSendActAlerts; alert-engine.js refuses
// to create an alert row for a retrospective episode.
'use strict';

// Is this scoring run retrospective? True when the caller says so, or
// when the user is in retrospective mode (users.retrospective_mode).
// opts is the per-call options object (may be missing); userMode is
// the stored users.retrospective_mode value (1, 0, true, false, null).
function isRetrospectiveRun(opts, userMode) {
  if (opts && opts.retrospective) return true;
  return userMode === 1 || userMode === true;
}

// Is this episode retrospective? True when the episode object carries
// the flag (set by annotateEpisodes during scoring).
function episodeIsRetrospective(episode) {
  return !!(episode && episode.retrospective);
}

// Mark each merged episode with whether it is retrospective: true when
// this run is retrospective, or when its trigger date was already
// marked retrospective by an earlier run (prevRetroTriggerDates is a
// Set of trigger_date strings). Returns the same array. Episodes with
// no trigger date are never retrospective on their own.
function annotateEpisodes(episodes, runRetrospective, prevRetroTriggerDates) {
  for (const ep of episodes || []) {
    ep.retrospective = !!runRetrospective ||
      !!(ep.trigger_date && prevRetroTriggerDates && prevRetroTriggerDates.has(ep.trigger_date));
  }
  return episodes;
}

// Expand episode start..end ranges (inclusive, YYYY-MM-DD) into a Set
// of dates. Used to keep day rows that belonged to a retrospective
// episode marked retrospective when a later live run re-scores them.
// Ranges longer than a year are cut off, so bad data cannot loop
// forever.
function datesCoveredByEpisodes(episodes) {
  const dates = new Set();
  for (const ep of episodes || []) {
    if (!ep || !ep.start_date || !ep.end_date) continue;
    let d = ep.start_date;
    let guard = 0;
    while (d <= ep.end_date && guard < 366) {
      dates.add(d);
      d = nextDateStr(d);
      guard += 1;
    }
  }
  return dates;
}

function nextDateStr(dateStr) {
  const parts = dateStr.split('-').map(Number);
  return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + 1)).toISOString().slice(0, 10);
}

module.exports = {
  isRetrospectiveRun,
  episodeIsRetrospective,
  annotateEpisodes,
  datesCoveredByEpisodes,
};
