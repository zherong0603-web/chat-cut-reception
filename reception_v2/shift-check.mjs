#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { DEFAULT_ACCOUNT_ID, DEFAULT_RUNTIME_DIR, loadAccountConfig } from './account-config.mjs';
import { healthyReadOnlyPair, healthyReceptionPair } from './relogin-service.mjs';
import { readHealth, readLockOwner } from './runtime.mjs';

const accountNames = new Map([
  [DEFAULT_RUNTIME_DIR, '运去哪海外仓'],
  ['.runtime-yqn', '运去哪（YQN）海外仓'],
  ['.runtime-yunquna', '运去哪'],
]);
export function reportSlots() { return [...accountNames]; }
const freshnessMs = 15_000;

function resolveSlot(cwd, dir, index) {
  const runtime = path.resolve(cwd, dir);
  const expected = accountNames.get(path.relative(cwd, runtime));
  const slot = {runtime, name:expected ?? '账号' + (index + 1), accountId:null};
  try {
    slot.runtime = fs.realpathSync(runtime);
    if (runtime === path.resolve(cwd, DEFAULT_RUNTIME_DIR)) {
      // The original job uses the built-in account, never a sibling's local override.
      slot.accountId = DEFAULT_ACCOUNT_ID;
    } else {
      const file = path.join(runtime, 'account.local.json');
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (![raw.accountName, raw.accountId, raw.runtimeDir].every(v => typeof v === 'string' && v.trim())) return slot;
      if (!raw.card && !raw.cardTitle && raw.channel !== 'text') return slot;
      const config = loadAccountConfig({cwd, env:{XHS_ACCOUNT_CONFIG:file}});
      if (config.runtimeDir !== runtime || (expected && config.accountName !== expected)) return slot;
      slot.accountId = config.accountId;
    }
  } catch {
    // Never include config contents, paths or exception messages in the check result.
  }
  return slot;
}

function conflict(slot, slots) {
  if (slots.some(other => other !== slot && other.runtime === slot.runtime)) return 'duplicate_runtime';
  if (!slot.accountId) return 'unconfigured';
  if (slots.some(other => other !== slot && other.accountId === slot.accountId)) return 'duplicate_account';
  if (slot.accountId === DEFAULT_ACCOUNT_ID && slot.name !== accountNames.get(DEFAULT_RUNTIME_DIR)) return 'account_mismatch';
  return null;
}

function fresh(value, at) {
  if (typeof value !== 'string') return false;
  const age = at - Date.parse(value);
  return age >= 0 && age <= freshnessMs;
}

function checkPair(slot, previous, firstAt, secondAt) {
  const first = previous?.health, second = slot.health;
  const row = {name:slot.name, status:'unverified', login:'unverified', lastReadAt:null};
  if (slot.conflict) return {...row, status:slot.conflict};
  if ([first, second].some(sample => sample && sample.account_id !== slot.accountId)) {
    return {...row, status:'account_mismatch'};
  }
  const lastRead = second?.last_successful_sidebar_read_at;
  if (typeof lastRead === 'string' && Date.parse(lastRead) <= secondAt) row.lastReadAt = new Date(lastRead).toISOString();
  if (second?.error === 'auth_required' && fresh(second.last_tick_at_utc, secondAt)) {
    return {...row, login:'auth_required', status:'auth_required'};
  }
  if (!first || !second) return row;
  if (second.armed === false) row.status = 'not_armed';

  // A protected, read-only session can still prove access to this account's inbox.
  const owner = slot.owner;
  if (!owner?.nonce || owner.nonce !== previous.owner?.nonce || owner.pid !== previous.owner.pid ||
      owner.processIdentity !== previous.owner.processIdentity || owner.startedAt !== previous.owner.startedAt ||
      !fresh(first.last_tick_at_utc,firstAt) || !fresh(second.last_tick_at_utc,secondAt) ||
      !fresh(first.last_successful_sidebar_read_at,firstAt) || !fresh(lastRead,secondAt) ||
      Date.parse(second.last_tick_at_utc) <= firstAt || Date.parse(lastRead) <= firstAt ||
      typeof owner.startedAt !== 'string' || typeof first.started_at_utc !== 'string' ||
      !(Date.parse(owner.startedAt) <= Date.parse(first.started_at_utc))) return row;

  const since = Math.max(firstAt - freshnessMs, Date.parse(first.started_at_utc));
  const ready = healthyReceptionPair(first,second,slot.accountId,since);
  if (!ready && !healthyReadOnlyPair(first,second,slot.accountId,since)) return row;
  return {...row, status:ready ? 'ready' : 'not_armed', login:'verified',
    firstReadAt:new Date(first.last_successful_sidebar_read_at).toISOString(),
    firstTickAt:new Date(first.last_tick_at_utc).toISOString(), lastTickAt:new Date(second.last_tick_at_utc).toISOString()};
}

function observe(dirs, cwd) {
  const slots = dirs.map((dir, index) => resolveSlot(cwd, dir, index));
  for (const slot of slots) {
    slot.conflict = conflict(slot, slots);
    slot.owner = slot.conflict ? null : readLockOwner(slot.runtime);
    slot.health = slot.conflict ? null : readHealth(slot.runtime);
  }
  return slots;
}

export async function checkShift(dirs, {cwd = process.cwd(), now = Date.now, wait = sleep} = {}) {
  const root = fs.realpathSync(cwd);
  const first = observe(dirs, root);
  const firstAt = now();
  if (first.some(slot => !slot.conflict)) await wait(5200);
  const second = observe(dirs, root);
  const secondAt = now();
  const accounts = second.map((slot, i) => {
    const previous = first[i].runtime === slot.runtime ? first[i] : null;
    return checkPair(slot, previous, firstAt, secondAt);
  });
  return {
    checkedAt:new Date(secondAt).toISOString(),
    loggedIn:accounts.filter(row => row.login === 'verified').length,
    ready:accounts.filter(row => row.status === 'ready').length,
    total:accounts.length,
    accounts,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dirs = process.argv.slice(2);
  console.log(JSON.stringify(await checkShift(dirs.length ? dirs : [...accountNames.keys()])));
}
