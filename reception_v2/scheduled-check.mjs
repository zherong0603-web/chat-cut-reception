import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { CARD_CLICK_ACK_TEXT } from './domain.mjs';
import { verifyNativeHistory } from './sender.mjs';
import { DEFAULT_ACCOUNT_ID, DEFAULT_RUNTIME_DIR, loadAccountConfig } from './account-config.mjs';
import { reportSlots } from './shift-check.mjs';
import { buildDailyReport, previousShanghaiDate, renderDailyReport, renderShiftTables, shanghaiDayRange } from './daily-report.mjs';

const route = (effort, reason) => ({ effort, reason });
const localIso = ms => new Date(ms + 8 * 3600000).toISOString();
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

export function dailyRoute(report, health, newValidationEvidence = false) {
  if (health === 'auth_required') return route(null, health);
  const cohorts = [report, report.overnight, report.morning, report.night_shift].filter(Boolean);
  if (cohorts.some(row => row.leads.customers > row.inbound.customers || row.openings.customers > row.inbound.customers)) {
    return route('high', 'cohort_counts_conflict');
  }
  if (health !== 'healthy' || newValidationEvidence || cohorts.some(row =>
    row.replies.failed || row.replies.uncertain || row.data_availability.status === 'unavailable')) {
    return route('medium', 'daily_evidence_needs_review');
  }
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

function checkSample(file, accountId) {
  try {
    const sample = read(file);
    if (sample.account_id !== accountId) return {};
    return sample;
  } catch {
    return {};
  }
}

async function runDaily({runtimeDir, accountId, accountName, card, businessFactsPath}, now, dryRun) {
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
  const fresh = sample => sample.running === true && sample.error === null && fields.every(key =>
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
    report = buildDailyReport(db, { accountId, accountName, card, date, health: second, facts:read(businessFactsPath), includePrivate:!dryRun });
  } finally {
    db.close();
  }
  const base = path.join(runtimeDir, `reception-v2-daily-report-${date}`);
  const files = [base + '.md', base + '.json'];
  const previous = fs.existsSync(files[1]) ? read(files[1]) : null;
  const cohorts = [report, report.overnight, report.morning, report.night_shift];
  const metrics = cohorts.map(({ data_availability, inbound, openings, leads, replies, card_clicks }) => ({
    available: data_availability.status, inbound, openings, leads, replies, card_clicks,
  }));
  const evidenceId = createHash('sha256').update(JSON.stringify({accountId, date, health, metrics, followUp: report.follow_up})).digest('hex');
  const reviewed = previous?.automated_review?.reviewed_evidence_id ?? null;
  const statusFile = path.join(runtimeDir, 'reception-v2-auth-login-status.json');
  const pending = fs.existsSync(statusFile) ? read(statusFile).pending_iteration : null;
  const latestCheck = Date.parse(pending?.latest_daily_check?.at ?? '');
  const evidenceChanged = previous?.automated_review?.evidence_id !== evidenceId;
  const newValidationEvidence = Boolean(pending && report.night_shift.openings.customers && (previous?.automated_review
    ? evidenceChanged
    : !Number.isFinite(latestCheck) || Date.parse(report.night_shift.window_end_utc) > latestCheck));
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
  const { private_follow_up, ...summary } = report;
  return { ...decision, health, lastRead, report:summary, files, evidenceId };
}

export function openingWindows(now) {
  const local = localIso(now);
  const midnight = Date.parse(local.slice(0, 10) + 'T00:00:00+08:00');
  const hour = 3600000;
  const minute = 60000;
  const offset = now - midnight;
  if (offset >= 8 * hour + 25 * minute && offset < 12 * hour) {
    return [[midnight - 6 * hour, midnight], [midnight, midnight + 7 * hour], [midnight + 7 * hour, midnight + 9 * hour]];
  }
  if (offset >= 18 * hour + 25 * minute) {
    return [[midnight + 7 * hour, midnight + 9 * hour], [midnight + 18 * hour, midnight + 24 * hour]];
  }
  return [];
}

export function readOpeningSamples(db, accountId, windows) {
  if (!windows.length) return [];
  const selected = windows.map(() => '(e.platform_time_ms >= ? AND e.platform_time_ms < ?)').join(' OR ');
  const rows = db.prepare(`
    SELECT e.platform_time_ms AS opened_at_ms, e.detected_at_ms, e.evidence_json AS opening_evidence,
           e.conversation_id, o.state, o.content, o.submitted_at_ms, o.evidence_json AS send_evidence,
           (SELECT MAX(json_extract(previous.evidence_json,'$.observedAtMs')) FROM outbox previous
            WHERE previous.account_id=e.account_id AND previous.conversation_id=e.conversation_id
              AND previous.turn_id<>t.turn_id AND previous.submitted_at_ms<e.platform_time_ms
              AND json_extract(previous.evidence_json,'$.observedAtMs')>e.platform_time_ms AND previous.state='sent'
              AND json_extract(previous.evidence_json,'$.verified')=1) AS prior_confirmation_ms
    FROM events e
    LEFT JOIN turns t ON t.account_id=e.account_id AND t.conversation_id=e.conversation_id
      AND EXISTS (SELECT 1 FROM turn_inbound_events i WHERE i.turn_id=t.turn_id AND i.event_id=e.event_id)
    LEFT JOIN outbox o ON o.intent_id=(
      SELECT candidate.intent_id FROM outbox candidate
      WHERE candidate.account_id=e.account_id AND candidate.conversation_id=e.conversation_id
        AND candidate.turn_id=t.turn_id AND candidate.kind='text' AND candidate.content<>?
        AND (candidate.submitted_at_ms IS NULL OR candidate.submitted_at_ms>=e.platform_time_ms)
      ORDER BY candidate.submitted_at_ms IS NULL,candidate.submitted_at_ms,candidate.intent_id LIMIT 1)
    WHERE e.account_id=? AND e.type='CUSTOMER_MESSAGE' AND (${selected})
    ORDER BY e.platform_time_ms, e.event_id`).all(CARD_CLICK_ACK_TEXT, accountId, ...windows.flat());
  return rows.map(row => {
    const opened = row.opened_at_ms;
    const observation = JSON.parse(row.opening_evidence || '{}');
    const first = observation.first_native_observation_at_ms;
    const observed = Number.isFinite(first) && first >= opened && first <= row.detected_at_ms &&
      ['busy_conversation','processing_scope'].includes(observation.first_native_observation_source);
    const receipt = JSON.parse(row.send_evidence || '{}');
    const verified = row.state === 'sent' && receipt.verified === true && Number.isFinite(row.submitted_at_ms) &&
      verifyNativeHistory({accountId, conversationId:row.conversation_id, kind:'text', content:row.content},
        receipt, opened, row.submitted_at_ms);
    const deltasMs = {
      firstNativeObservation: observed ? first - opened : null,
      persisted: row.detected_at_ms - opened,
      platformSent: verified ? receipt.platformTimeMs - opened : null,
      strictReceipt: verified ? receipt.observedAtMs - opened : null,
    };
    return {
      openedAtUtc: new Date(opened).toISOString(),
      observationSource: observed ? observation.first_native_observation_source : null,
      state: row.state,
      previousReceiptPendingAtOpening: row.prior_confirmation_ms !== null,
      submittedBeforePreviousReceiptSettled: row.prior_confirmation_ms !== null && row.submitted_at_ms !== null &&
        row.submitted_at_ms < row.prior_confirmation_ms,
      receiptSource: verified ? receipt.nativeHistorySource ?? null : null,
      deltasMs,
      underTwoSeconds: Object.fromEntries(Object.entries(deltasMs).map(([k, v]) => [k, v === null ? null : timely(v)])),
    };
  });
}

function baselineSamples(file, accountId) {
  if (!fs.existsSync(file)) return [];
  const baseline = read(file);
  if ((baseline.accountId ?? DEFAULT_ACCOUNT_ID) !== accountId) throw new Error('opening_baseline_account_mismatch');
  return baseline.samples;
}

function runOpenings(runtimeDir, accountId, now, evidenceTime, dryRun) {
  const windows = openingWindows(evidenceTime ? Date.parse(evidenceTime) : now);
  if (!windows.length) return openingRoute([]);
  const folder = path.join(runtimeDir, 'opening-handoff-20261130');
  const evidenceFile = path.join(folder, 'natural-openings.json');
  const baseline = path.join(folder, 'last-reported-openings.json');
  const previous = baselineSamples(baseline, accountId);
  let result;
  if (evidenceTime) {
    result = read(evidenceFile);
    // Earlier, only the original account could create this evidence.
    if (result.verifiedAtUtc !== evidenceTime || (result.accountId ?? DEFAULT_ACCOUNT_ID) !== accountId) {
      throw new Error('opening_evidence_changed_before_ack');
    }
  } else {
    const deploymentFile = path.join(folder, 'fast-reader-acceptance-restore.json');
    let deployedAt = null;
    if (fs.existsSync(deploymentFile)) {
      const deployment = read(deploymentFile);
      deployedAt = deployment.after_health_samples?.[0]?.started_at_utc;
      if (!deployment.ok || !Number.isFinite(Date.parse(deployedAt))) throw new Error('deployment_not_verified');
    }
    const db = new DatabaseSync(path.join(runtimeDir, 'reception-v2.sqlite3'), { readOnly:true });
    try {
      const samples = readOpeningSamples(db, accountId, windows).filter(row =>
        !deployedAt || Date.parse(row.openedAtUtc) >= Date.parse(deployedAt));
      result = {
        accountId, verifiedAtUtc: new Date(now).toISOString(), deployedAt, samples,
        overlapSamples: samples.filter(row => row.previousReceiptPendingAtOpening).length,
      };
    } finally {
      db.close();
    }
    if (!dryRun) {
      fs.mkdirSync(folder, { recursive:true, mode:0o700 });
      save(evidenceFile, JSON.stringify(result, null, 2) + '\n');
    }
  }
  const time = localIso(evidenceTime ? Date.parse(evidenceTime) : now);
  const date = time.slice(0, 10);
  const samples = result.samples.filter(row => {
    const opened = Date.parse(row.openedAtUtc);
    return windows.some(([start, end]) => opened >= start && opened < end);
  });
  const tick = openingRoute(samples, previous);
  return { ...tick, samples, observedAt: result.verifiedAtUtc, date, windows, baseline,
    notify: tick.changed.length > 0 && (!previous.length || Boolean(tick.effort)),
    qualifiedOverlap: samples.some(overlapPassed),
    monitorExpired: date >= '2026-12-03' && Number(time.slice(11, 13)) < 12 };
}

function acknowledgeOpenings(result, accountId) {
  if (!result.baseline || !result.changed.length) return;
  const prior = baselineSamples(result.baseline, accountId);
  const changed = new Set(result.samples.map(row => row.openedAtUtc));
  const cutoff = Date.parse(result.date + 'T00:00:00+08:00') - 86400000;
  const retained = prior.filter(row => Date.parse(row.openedAtUtc) >= cutoff && !changed.has(row.openedAtUtc));
  save(result.baseline, JSON.stringify({ accountId, samples: [...retained, ...result.samples] }, null, 2) + '\n');
}

export function shiftTables(cwd,date) {
  shanghaiDayRange(date);
  const inputs=reportSlots().map(([dir,name])=>{
    try {
      const file=path.join(cwd,dir,`reception-v2-daily-report-${date}.json`);
      return [name,read(file)];
    } catch { return [name,null]; }
  });
  return renderShiftTables(inputs,date);
}

async function main() {
  const [kind, option, evidenceTime] = process.argv.slice(2);
  if (kind === 'tables') {
    if (option && option!=='--no-review') throw new Error('invalid_tables_mode');
    const date=previousShanghaiDate();
    const result=shiftTables(process.cwd(),date);
    const file=path.resolve(DEFAULT_RUNTIME_DIR,`reception-v2-daily-report-${date}-customers.md`);
    const saveReport=!option && result.checks.every(check=>check.ok);
    if (saveReport) save(file,result.markdown);
    console.log(JSON.stringify({...result,file:saveReport?file:null}));
    return;
  }
  const dryRun = option === '--no-review';
  const account = loadAccountConfig();
  const { runtimeDir, accountId } = account;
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
  const result = kind === 'daily' ? await runDaily(account, now, dryRun) :
    runOpenings(runtimeDir, accountId, now, option === '--ack' ? evidenceTime : null, dryRun);
  if (!dryRun && (!result.effort || option === '--ack') && kind === 'openings') acknowledgeOpenings(result, accountId);
  const { baseline, ...output } = result;
  console.log(JSON.stringify(output));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
