import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { loadAccountConfig } from './account-config.mjs';
import { buildDailyReport, previousShanghaiDate, renderDailyReport } from './daily-report.mjs';

const route = (effort, reason) => ({ effort, reason });
const localIso = ms => new Date(ms + 8 * 3600000).toISOString();
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

export function dailyRoute(report, health, newValidationEvidence = false) {
  if (health === 'auth_required') return route(null, health);
  if (report.leads.customers > report.inbound.customers || report.openings.customers > report.inbound.customers) {
    return route('high', 'cohort_counts_conflict');
  }
  if (health !== 'healthy' || report.replies.failed || report.replies.uncertain || newValidationEvidence ||
      report.data_availability.status === 'unavailable') return route('medium', 'daily_evidence_needs_review');
  return route(null, 'routine_daily_report');
}

const stages = ['firstNativeObservation', 'platformSent', 'strictReceipt'];
const timely = value => Number.isFinite(value) && value >= 0 && value <= 2000;
const reversed = (first, second) => Number.isFinite(first) && Number.isFinite(second) && first > second;

function overlapPassed(row) {
  const { firstNativeObservation, platformSent, strictReceipt } = row.deltasMs;
  return row.state === 'sent' && row.previousReceiptPendingAtOpening &&
    row.submittedBeforePreviousReceiptSettled && stages.every(stage => timely(row.deltasMs[stage])) &&
    firstNativeObservation <= platformSent && platformSent <= strictReceipt;
}
export function openingRoute(samples, previous = []) {
  const seen = new Map();
  for (const row of previous) {
    const key = JSON.stringify(row);
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const changed = samples.filter(row => {
    const key = JSON.stringify(row);
    const remaining = seen.get(key) ?? 0;
    if (remaining) seen.set(key, remaining - 1);
    return !remaining;
  });
  if (changed.some(row => (row.state === 'sent' && (reversed(row.deltasMs.platformSent, row.deltasMs.strictReceipt) ||
      reversed(row.deltasMs.firstNativeObservation, row.deltasMs.platformSent))) ||
      (row.previousReceiptPendingAtOpening && !row.submittedBeforePreviousReceiptSettled))) {
    return { ...route('high', 'receipt_order_or_overlap_conflict'), changed };
  }
  if (changed.some(row => row.previousReceiptPendingAtOpening || row.state !== 'sent' ||
      stages.some(stage => !timely(row.deltasMs[stage])))) {
    return { ...route('medium', 'new_opening_requires_review'), changed };
  }
  return { ...route(null, changed.length ? 'new_on_target_openings' : 'no_new_openings'), changed };
}

function save(file, content) {
  const temporary = file + '.' + process.pid;
  fs.writeFileSync(temporary, content, { mode: 0o600, flag: 'wx' });
  fs.renameSync(temporary, file);
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 20000 });
  if (result.status !== 0) throw new Error(`scheduled_check_command_failed: ${args[0]}`);
  return result.stdout;
}

function checkSample(file, accountId) {
  try {
    const sample = read(file);
    if (sample.account_id !== accountId) return {};
    return sample;
  } catch {
    return {};
  }
}

async function runDaily(runtimeDir, accountId, now, dryRun) {
  const today = localIso(now).slice(0, 10);
  if (!dryRun) {
    const marker = path.join(runtimeDir, `reception-daily-run-${today}.started`);
    try {
      fs.writeFileSync(marker, new Date(now).toISOString() + '\n', { mode: 0o600, flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  const healthFile = path.join(runtimeDir, 'reception-v2-health.json');
  let first = checkSample(healthFile, accountId);
  let second = first;
  const fields = ['last_tick_at_utc', 'last_successful_sidebar_read_at'];
  const fresh = sample => sample.error === null && fields.every(key =>
    Math.abs(Date.now() - Date.parse(sample[key])) < 90000);
  const advancing = () => fresh(first) && fresh(second) &&
    fields.every(key => Date.parse(second[key]) > Date.parse(first[key]));
  for (let attempt = 0; attempt < 4 && second.error !== 'auth_required' && !advancing(); attempt++) {
    await wait(5500);
    second = checkSample(healthFile, accountId);
    if (!fresh(first)) first = second;
  }
  const healthy = first.error === null && second.error === null && advancing();
  const health = second.error === 'auth_required' ? 'auth_required' : healthy ? 'healthy' : 'unverified';
  const date = previousShanghaiDate(now);
  const db = new DatabaseSync(path.join(runtimeDir, 'reception-v2.sqlite3'), { readOnly: true });
  let report;
  try {
    report = buildDailyReport(db, { accountId, date, health: second });
  } finally {
    db.close();
  }
  const base = path.join(runtimeDir, `reception-v2-daily-report-${date}`);
  const files = [base + '.md', base + '.json'];
  const previous = fs.existsSync(files[1]) ? read(files[1]) : null;
  const available = report.data_availability.status;
  const evidenceId = createHash('sha256').update(JSON.stringify({
    health, available, inbound: report.inbound, openings: report.openings, leads: report.leads,
    replies: report.replies, cardClicks: report.card_clicks,
  })).digest('hex');
  const reviewed = previous?.automated_review?.reviewed_evidence_id ?? null;
  const statusFile = path.join(runtimeDir, 'reception-v2-auth-login-status.json');
  const pending = fs.existsSync(statusFile) ? read(statusFile).pending_iteration : null;
  const latestCheck = Date.parse(pending?.latest_daily_check?.at ?? '');
  const evidenceChanged = previous?.automated_review?.evidence_id !== evidenceId;
  const newValidationEvidence = Boolean(pending && report.openings.customers && (previous?.automated_review
    ? evidenceChanged
    : !Number.isFinite(latestCheck) || Date.parse(report.window_end_utc) > latestCheck));
  const decision = health !== 'auth_required' && reviewed === evidenceId ? route(null, 'daily_review_already_complete') :
    dailyRoute(report, health, newValidationEvidence || (!evidenceChanged && previous?.automated_review?.pending_validation === true));
  const lastRead = second.last_successful_sidebar_read_at ?? null;
  if (!dryRun) {
    const coverage = '覆盖说明：此处是本地台账统计，无法由此核实平台总量。';
    save(files[0], renderDailyReport(report) + '\n\n' + coverage + '\n');
    report.automated_review = {
      evidence_id: evidenceId, reviewed_evidence_id: reviewed,
      pending_validation: newValidationEvidence || (!evidenceChanged && previous?.automated_review?.pending_validation === true),
    };
    save(files[1], JSON.stringify(report, null, 2) + '\n');
  }
  return { ...decision, health, lastRead, report, files, evidenceId };
}

export function openingWindows(now) {
  const local = localIso(now);
  const midnight = Date.parse(local.slice(0, 10) + 'T00:00:00+08:00');
  const hour = 3600000;
  const minute = 60000;
  const offset = now - midnight;
  if (offset >= 8 * hour + 25 * minute && offset < 12 * hour) {
    return [[midnight - 6 * hour, midnight], [midnight + 7 * hour, midnight + 9 * hour]];
  }
  if (offset >= 18 * hour + 25 * minute) {
    return [[midnight + 7 * hour, midnight + 9 * hour], [midnight + 18 * hour, midnight + 24 * hour]];
  }
  return [];
}

function runOpenings(runtimeDir, now, evidenceTime = null) {
  const windows = openingWindows(evidenceTime ? Date.parse(evidenceTime) : now);
  if (!windows.length) return openingRoute([]);
  const folder = path.join(runtimeDir, 'opening-handoff-20261130');
  const result = evidenceTime ? read(path.join(folder, 'natural-openings.json')) :
    JSON.parse(run(process.execPath, [path.join(folder, 'check-natural-openings.mjs')]));
  if (evidenceTime && result.verifiedAtUtc !== evidenceTime) throw new Error('opening_evidence_changed_before_ack');
  const time = localIso(evidenceTime ? Date.parse(evidenceTime) : now);
  const date = time.slice(0, 10);
  const samples = result.samples.filter(row => {
    const opened = Date.parse(row.openedAtUtc);
    return windows.some(([start, end]) => opened >= start && opened < end);
  });
  const baseline = path.join(folder, 'last-reported-openings.json');
  let previous = [];
  try {
    previous = read(baseline).samples;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const tick = openingRoute(samples, previous);
  return { ...tick, samples, observedAt: result.verifiedAtUtc, date, windows, baseline,
    notify: tick.changed.length > 0 && (!previous.length || Boolean(tick.effort)),
    qualifiedOverlap: samples.some(overlapPassed),
    monitorExpired: date >= '2026-12-03' && Number(time.slice(11, 13)) < 12 };
}

function acknowledgeOpenings(result) {
  if (!result.baseline || !result.changed.length) return;
  let prior = [];
  if (fs.existsSync(result.baseline)) prior = read(result.baseline).samples;
  const changed = new Set(result.samples.map(row => row.openedAtUtc));
  const cutoff = Date.parse(result.date + 'T00:00:00+08:00') - 86400000;
  const retained = prior.filter(row => Date.parse(row.openedAtUtc) >= cutoff && !changed.has(row.openedAtUtc));
  save(result.baseline, JSON.stringify({ samples: [...retained, ...result.samples] }, null, 2) + '\n');
}

async function main() {
  const [kind, option, evidenceTime] = process.argv.slice(2);
  const dryRun = option === '--no-review';
  const { runtimeDir, accountId } = loadAccountConfig();
  const now = Date.now();
  if (!['daily', 'openings'].includes(kind)) throw new Error('expected daily or openings');
  if (kind === 'daily' && option === '--ack') {
    const file = path.join(runtimeDir, `reception-v2-daily-report-${previousShanghaiDate(now)}.json`);
    const report = read(file);
    if (!evidenceTime || report.automated_review?.evidence_id !== evidenceTime) throw new Error('daily_evidence_changed_before_ack');
    report.automated_review.reviewed_evidence_id = evidenceTime;
    save(file, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ acknowledged: true }));
    return;
  }
  if (option === '--ack' && !Number.isFinite(Date.parse(evidenceTime))) {
    throw new Error('expected openings --ack with an evidence timestamp');
  }
  const result = kind === 'daily' ? await runDaily(runtimeDir, accountId, now, dryRun) :
    runOpenings(runtimeDir, now, option === '--ack' ? evidenceTime : null);
  if (!dryRun && (!result.effort || option === '--ack') && kind === 'openings') acknowledgeOpenings(result);
  const { baseline, ...output } = result;
  console.log(JSON.stringify(output));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
