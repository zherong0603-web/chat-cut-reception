import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_ACCOUNT_ID = '66879fef000000001c002839';
const LEGACY_ACCOUNT_NAME = '运去哪海外仓';
export const DEFAULT_CARD = Object.freeze({
  title: '企微_运去哪海外仓（企微）',
  visibleName: '运去哪海外仓（企微）',
  id: '2779776',
  csaAccountNo: '8694696952',
  corpName: '@运去哪物流科技集团',
});
export const DEFAULT_RUNTIME_DIR = '.runtime';
export const DEFAULT_BUSINESS_FACTS = 'reception_v2/config/business-facts.json';
export const LOCAL_ACCOUNT_CONFIG = 'reception_v2/config/account.local.json';

function requiredText(value, field) {
  const text = String(value ?? '').trim();
  if (!text) throw new Error(`invalid_${field}`);
  return text;
}

function validateAccountId(value) {
  const accountId = requiredText(value, 'account_id').toLowerCase();
  if (!/^[0-9a-f]{24}$/.test(accountId)) throw new Error('invalid_account_id');
  return accountId;
}

function normalizeCard(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_card_config');
  if (value.kind === 'lead' || value.kind === 'personal') {
    const title = requiredText(value.title, 'card_title');
    const id = requiredText(value.id, 'card_id');
    if (!/^\d+$/.test(id)) throw new Error('invalid_card_id');
    if (value.kind === 'lead') {
      const objectId = requiredText(value.objectId, 'card_object_id');
      if (!/^[a-f0-9]{24}$/.test(objectId)) throw new Error('invalid_card_object_id');
      return Object.freeze({kind:'lead', title, id, objectId});
    }
    return Object.freeze({kind:'personal', title, id,
      visibleName:requiredText(value.visibleName, 'card_name'),
      maskedNumber:requiredText(value.maskedNumber, 'card_number')});
  }
  if (value.kind && value.kind !== 'wecom') throw new Error('invalid_card_kind');
  return Object.freeze({
    title: requiredText(value.title ?? value.cardTitle, 'card_title'),
    visibleName: requiredText(value.visibleName ?? value.cardVisibleName, 'card_visible_name'),
    id: requiredText(value.id ?? value.cardId, 'card_id'),
    csaAccountNo: requiredText(value.csaAccountNo ?? value.cardCsaAccountNo, 'card_csa_account_no'),
    corpName: requiredText(value.corpName ?? value.cardCorpName, 'card_corp_name'),
  });
}

function resolveFrom(cwd, value) {
  return path.resolve(cwd, String(value));
}

export function loadAccountConfig({ cwd = process.cwd(), env = process.env } = {}) {
  const root = path.resolve(cwd);
  const defaultConfigPath = path.join(root, LOCAL_ACCOUNT_CONFIG);
  const explicitConfigPath = String(env.XHS_ACCOUNT_CONFIG || '').trim();
  const configPath = explicitConfigPath ? resolveFrom(root, explicitConfigPath) : defaultConfigPath;
  const found = fs.existsSync(configPath);
  if (explicitConfigPath && !found) throw new Error('account_config_not_found');
  let fileConfig = {};
  if (found) {
    try { fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8')); }
    catch (error) { throw new Error(`invalid_account_config_json:${error?.message || 'parse_error'}`); }
    if (!fileConfig || typeof fileConfig !== 'object' || Array.isArray(fileConfig)) throw new Error('invalid_account_config');
  }

  const fileAccountId = fileConfig.accountId == null ? null : validateAccountId(fileConfig.accountId);
  const requestedAccountId = env.XHS_ACCOUNT_ID == null ? (fileAccountId || DEFAULT_ACCOUNT_ID) : validateAccountId(env.XHS_ACCOUNT_ID);
  if (fileAccountId && requestedAccountId !== fileAccountId) throw new Error('account_id_override_conflicts_with_card');
  if (!fileAccountId && requestedAccountId !== DEFAULT_ACCOUNT_ID) throw new Error('card_config_required');

  const accountName = requiredText(env.XHS_ACCOUNT_NAME ?? fileConfig.accountName ?? LEGACY_ACCOUNT_NAME, 'account_name');
  const runtimeDir = resolveFrom(root, env.XHS_RUNTIME_DIR ?? fileConfig.runtimeDir ?? DEFAULT_RUNTIME_DIR);
  const cardValue = fileConfig.card ?? (fileConfig.cardTitle ? {
    title: fileConfig.cardTitle,
    visibleName: fileConfig.cardVisibleName,
    id: fileConfig.cardId,
    csaAccountNo: fileConfig.cardCsaAccountNo,
    corpName: fileConfig.cardCorpName,
  } : null);
  const textOnly = fileConfig.channel === 'text';
  if (textOnly && (cardValue || fileConfig.personalCard)) throw new Error('unexpected_card_config');
  if (!textOnly && cardValue == null && requestedAccountId !== DEFAULT_ACCOUNT_ID) throw new Error('card_config_required');
  if (requestedAccountId !== DEFAULT_ACCOUNT_ID) {
    const primary = path.join(root, DEFAULT_RUNTIME_DIR);
    if (runtimeDir === root || runtimeDir === primary || runtimeDir.startsWith(primary + path.sep) ||
        (fs.existsSync(runtimeDir) && fs.realpathSync(runtimeDir) !== runtimeDir)) {
      throw new Error('isolated_runtime_required');
    }
  }
  const card = textOnly ? null : cardValue == null ? DEFAULT_CARD : normalizeCard(cardValue);
  const personalCard = fileConfig.personalCard ? normalizeCard(fileConfig.personalCard) : null;
  if (requestedAccountId !== DEFAULT_ACCOUNT_ID && (accountName === LEGACY_ACCOUNT_NAME ||
    [card, personalCard].some(value => value && (value.id.replace(/^0+/, '') === DEFAULT_CARD.id ||
      value.title === DEFAULT_CARD.title || value.csaAccountNo === DEFAULT_CARD.csaAccountNo)))) {
    throw new Error('primary_identity_conflict');
  }
  if (personalCard && (card?.kind !== 'lead' || personalCard.kind !== 'personal' || personalCard.id === card.id ||
      personalCard.title === card.title)) throw new Error('invalid_personal_card_pair');
  const businessFactsPath = resolveFrom(root, env.XHS_BUSINESS_FACTS ?? fileConfig.businessFacts ?? DEFAULT_BUSINESS_FACTS);

  return Object.freeze({
    accountId: requestedAccountId,
    accountName,
    runtimeDir,
    card, personalCard,
    businessFactsPath,
    configPath: found ? configPath : null,
    source: found ? 'file' : 'default',
  });
}

const slots = [
  {dir:DEFAULT_RUNTIME_DIR, name:LEGACY_ACCOUNT_NAME, label:'com.chatcut.reception-v2'},
  {dir:'.runtime-yqn', name:'运去哪（YQN）海外仓', label:'com.chatcut.reception-v2.yqn'},
  {dir:'.runtime-yunquna', name:'运去哪', label:'com.chatcut.reception-v2.yunquna'},
];

function requirePrivatePath(filename, kind) {
  const stat = fs.lstatSync(filename, {throwIfNoEntry:false});
  if (!stat) return;
  const correctType = kind === 'file' ? stat.isFile() && stat.nlink === 1 : stat.isDirectory();
  if (!correctType || fs.realpathSync(filename) !== filename) throw new Error('isolated_' + kind + '_required');
}

// Secondary slots need an independent, account-local record from the native card list
// and account popover. A title alone is insufficient to switch channels.
function assertEnterpriseIdentity(slot, account) {
  const {runtimeDir, accountId, accountName, card} = account;
  const file = path.join(runtimeDir,'wecom-identity.json');
  let proof;
  try {
    requirePrivatePath(file,'file');
    proof = JSON.parse(fs.readFileSync(file,'utf8'));
  } catch { throw new Error('wecom_identity_required'); }
  const name = slot === slots[1] ? '运去哪YQN海外仓' : slot.name;
  if (!proof || proof.accountId !== accountId || proof.verifiedOwner !== accountId ||
      proof.accountName !== accountName || proof.buttonVerified !== true ||
      proof.cardType !== 'ad_wecom_consultation' || !Number.isSafeInteger(proof.id) || proof.id <= 0 ||
      String(proof.id) !== card.id || proof.csaAccountNo !== card.csaAccountNo || !/^[1-9]\d*$/.test(card.csaAccountNo) ||
      proof.title !== card.title || proof.nativeTitle !== card.title || card.title !== '企微_' + name ||
      proof.name !== card.visibleName || card.visibleName !== name ||
      proof.corpName !== card.corpName || card.corpName !== DEFAULT_CARD.corpName) {
    throw new Error('wecom_identity_mismatch');
  }
}

// Check before acquiring a lock, opening the database or starting/reconnecting a browser.
// Unrelated installations can still use their own names and directories.
export function assertAccountIsolation(account, {cwd = process.cwd(), serviceName = process.env.XPC_SERVICE_NAME} = {}) {
  const {accountId, accountName, runtimeDir, configPath, card, personalCard} = account;
  const root = path.resolve(cwd);
  const slot = slots.find(item => runtimeDir === path.join(root, item.dir));
  for (const item of slots) {
    const dir = path.join(root, item.dir);
    if (item !== slot && (accountName === item.name || serviceName === item.label ||
        runtimeDir.startsWith(dir + path.sep) || configPath === path.join(dir, 'account.local.json'))) {
      throw new Error('account_slot_mismatch');
    }
  }
  const enterprise = Boolean(slot && slot !== slots[0] && card && !card.kind && !personalCard);
  if ((slot === slots[0]) !== (accountId === DEFAULT_ACCOUNT_ID) ||
      (slot && slot.name !== accountName) ||
      (slot === slots[0] && (personalCard || Object.entries(DEFAULT_CARD).some(([key,value]) => card?.[key] !== value))) ||
      (slot === slots[1] && !enterprise && (card?.kind !== 'lead' || personalCard?.kind !== 'personal')) ||
      (slot === slots[2] && !enterprise && (card || personalCard)) ||
      (slot && slot !== slots[0] && configPath !== path.join(runtimeDir, 'account.local.json'))) {
    throw new Error('account_slot_mismatch');
  }
  requirePrivatePath(runtimeDir, 'runtime');
  if (enterprise) assertEnterpriseIdentity(slot, account);
  const profile = path.join(runtimeDir, 'isolated-browser-profile');
  requirePrivatePath(profile, 'profile');
  requirePrivatePath(path.join(profile, 'Default'), 'profile');
  if (configPath) {
    requirePrivatePath(configPath, 'file');
    if (slot) {
      const saved = loadAccountConfig({cwd, env:{XHS_ACCOUNT_CONFIG:configPath}});
      if (saved.accountId !== accountId || saved.accountName !== accountName || saved.runtimeDir !== runtimeDir ||
          JSON.stringify([saved.card,saved.personalCard]) !== JSON.stringify([card,personalCard])) {
        throw new Error('account_slot_mismatch');
      }
    }
  }
  for (const name of ['reception-v2.sqlite3', 'reception-v2.sqlite3-wal', 'reception-v2.sqlite3-shm',
    'reception-v2-health.json', 'reception-v2.lock', 'reception-v2-notifier.pid']) {
    requirePrivatePath(path.join(runtimeDir, name), 'file');
  }
  const health = path.join(runtimeDir, 'reception-v2-health.json');
  if (fs.existsSync(health)) {
    let previous;
    try { previous = JSON.parse(fs.readFileSync(health, 'utf8')); }
    catch { throw new Error('account_slot_health_unreadable'); }
    if (previous?.account_id && previous.account_id !== accountId) throw new Error('account_slot_mismatch');
  }
  if (slot === slots[0]) return;
  for (const other of slots.slice(1)) {
    if (other === slot) continue;
    const sibling = path.join(root, other.dir, 'account.local.json');
    let siblingId, siblingConfig;
    try {
      requirePrivatePath(sibling, 'file');
      siblingConfig = JSON.parse(fs.readFileSync(sibling, 'utf8'));
      siblingId = validateAccountId(siblingConfig.accountId);
    } catch { continue; } // An unconfigured or broken sibling cannot disable this account.
    if (siblingId === accountId) throw new Error('duplicate_account');
    const otherPrimary = siblingConfig.card ?? (siblingConfig.cardTitle ? siblingConfig : null);
    if (enterprise && [otherPrimary, siblingConfig.personalCard].some(otherCard => otherCard &&
        (String(otherCard.id ?? otherCard.cardId).trim().replace(/^0+/,'') === card.id ||
         String(otherCard.csaAccountNo ?? otherCard.cardCsaAccountNo).trim().replace(/^0+/,'') === card.csaAccountNo))) {
      throw new Error('duplicate_wecom_identity');
    }
  }
}
