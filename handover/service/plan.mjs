// The existing operator rules accept the three original account names. Project
// only matching rows for a newly verified name. The alias never reaches the
// composer, browser, account identity, stored plan or outbox.
import {
  accounts, validatePlan as validateOriginal, scheduleFor as originalSchedule,
  slotsFor as originalSlots, answerFor as originalAnswer,
} from '../../reception_v2/operator-plan.mjs';

function validName(name) {
  return typeof name==='string' && name.length>0 && name.length<=80 && name===name.trim() &&
    !/[<>*\p{Cc}\p{Cf}]/u.test(name);
}

function project(plan, name) {
  const alias=accounts.includes(name) ? name : accounts[0];
  const select=rows=>rows.filter(row=>row.account==='*'||row.account===name)
    .map(row=>row.account===name && alias!==name ? {...row,account:alias} : row);
  return {alias,selected:{...plan,shifts:select(plan.shifts),entries:select(plan.entries)}};
}

export function validatePlan(plan, accountNames) {
  if (!Array.isArray(plan?.shifts) || !Array.isArray(plan?.entries) ||
      plan.shifts.length>100 || plan.entries.length>500) return validateOriginal(plan);
  const extra=new Set();
  for (const row of [...plan.shifts,...plan.entries]) {
    const name=row?.account;
    if (name==='*'||accounts.includes(name)) continue;
    if (!validName(name) || (accountNames!==undefined && !accountNames.includes(name)))
      throw new Error('请从列表中选一个账号。');
    extra.add(name);
  }
  if (!extra.size) return validateOriginal(plan);
  const known=rows=>rows.filter(row=>!extra.has(row.account));
  validateOriginal({...plan,shifts:known(plan.shifts),entries:known(plan.entries)});
  // Retain global rows in each validation so overlaps and duplicate answers
  // against the wildcard are still rejected by the same operator rules.
  for (const name of extra) validateOriginal(project(plan,name).selected);
  return plan;
}

export function publishable(plan, accountNames) {
  validatePlan(plan,accountNames);
  return {version:1, shifts:plan.shifts.filter(row=>row.enabled),
    entries:plan.entries.filter(row=>row.kind==='ready').map(({note,...row})=>row)};
}

export function slotsFor(plan, accountName, date) {
  if (!validName(accountName)) return [];
  const {alias,selected}=project(plan,accountName);
  return originalSlots(selected,alias,date)
    .map(row=>row.account==='*'||alias===accountName ? row : {...row,account:accountName});
}

export function scheduleFor(base, plan, accountName, now=Date.now) {
  if (!plan) return base;
  if (!validName(accountName)) throw new Error('invalid_account_name');
  validatePlan(plan);
  const {alias,selected}=project(plan,accountName);
  return originalSchedule(base,selected,alias,now);
}

export function answerFor(compose, input, plan, accountName, now=Date.now()) {
  if (!plan || !validName(accountName) || input.facts?.account_name!==accountName) return compose(input);
  const {alias,selected}=project(plan,accountName);
  if (alias===accountName) return originalAnswer(compose,input,selected,alias,now);
  const lookup={...input,facts:{...input.facts,account_name:alias}};
  return originalAnswer(()=>compose(input),lookup,selected,alias,now);
}
