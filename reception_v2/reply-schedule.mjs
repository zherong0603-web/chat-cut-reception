export const REPLY_TIME_ZONE='Asia/Shanghai';
export const REPLY_WINDOW_START='18:00:00';
export const REPLY_WINDOW_LAST_SEND='08:59:59';
export const REPLY_WINDOW_DESCRIPTION='每天18:00至次日09:00（北京时间，跨零点连续接待）';
const eveningStart = clockSeconds(REPLY_WINDOW_START);
const morningEnd = clockSeconds(REPLY_WINDOW_LAST_SEND) + 1;
const dayMs = 86_400_000;
const formatter=new Intl.DateTimeFormat('en-GB',{timeZone:REPLY_TIME_ZONE,hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'});

function shanghaiParts(nowMs=Date.now()){
  const values=Object.fromEntries(formatter.formatToParts(new Date(nowMs)).filter(part=>part.type!=='literal').map(part=>[part.type,part.value]));
  return {year:values.year,month:values.month,day:values.day,hour:Number(values.hour),minute:Number(values.minute),second:Number(values.second)};
}

export function replyWindowState(nowMs=Date.now(),{overrideDates=[]}={}){
  const p=shanghaiParts(nowMs),localDate=`${p.year}-${p.month}-${p.day}`;
  const pad=n=>String(n).padStart(2,'0');
  const localTime=`${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
  const seconds=p.hour*3600+p.minute*60+p.second;
  const override=overrideDates.includes(localDate);
  // Preserve the one-off full-day override's original cutoff.
  const allowed = override ? seconds < 24 * 3600 - 30 : inNightShift(seconds);
  return {allowed,timezone:REPLY_TIME_ZONE,localDate,localTime,reason:override?(allowed?'date_override':'cutoff'):allowed?'open':'closed',...(override?{allDay:true,overrideDate:localDate}:{})};
}

export function createReplySchedule({now=Date.now,overrideDates=[]}={}){
  return Object.freeze({isAllowed:()=>replyWindowState(now(),{overrideDates}).allowed,state:()=>replyWindowState(now(),{overrideDates})});
}

function inNightShift(seconds) {
  return seconds !== null && (seconds >= eveningStart || seconds < morningEnd);
}

function clockSeconds(value){
  const match=/^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(value||'').trim());
  if(!match)return null;
  const hour=Number(match[1]),minute=Number(match[2]),second=Number(match[3]||0);
  if(hour>23||minute>59||second>59)return null;
  return hour*3600+minute*60+second;
}

// A date-only label is a candidate for reading the native timestamp, never
// enough to authorize a takeover or submission on its own.
export function sidebarTimeInReplyWindow(value, currentLocalTime = null, { localDate, allDay } = {}) {
  const seconds = clockSeconds(value);
  if (currentLocalTime === null) return inNightShift(seconds);
  const current = clockSeconds(currentLocalTime);
  if (allDay) return seconds !== null && current !== null && seconds <= current;
  if (!inNightShift(current)) return false;
  if (seconds !== null) {
    return seconds >= eveningStart || (current < morningEnd && seconds < morningEnd);
  }
  if (current >= morningEnd || !localDate) return false;
  const label = String(value || '').trim();
  if (label === '昨天') return true;
  const date = /^(\d{1,2})\/(\d{1,2})$/.exec(label);
  if (!date) return false;
  const yesterday = new Date(Date.parse(localDate + 'T00:00:00Z') - dayMs);
  return Number(date[1]) === yesterday.getUTCMonth() + 1 && Number(date[2]) === yesterday.getUTCDate();
}

export function replyWindowStartMs(nowMs = Date.now(), options = {}) {
  if (!Number.isFinite(nowMs)) return null;
  const current = replyWindowState(nowMs, options);
  if (!current.allowed) return null;
  const midnight = Date.parse(current.localDate + 'T00:00:00+08:00');
  if (current.allDay) return midnight;
  const startToday = midnight + eveningStart * 1000;
  return nowMs < startToday ? startToday - dayMs : startToday;
}

export function platformTimeInReplyWindow(platformTimeMs,nowMs=Date.now(),options={}){
  if(!Number.isFinite(platformTimeMs)||!Number.isFinite(nowMs)||platformTimeMs>nowMs)return false;
  const startMs=replyWindowStartMs(nowMs,options);
  return startMs!==null&&platformTimeMs>=startMs;
}

export function assertReplySourceWindow(replySchedule,platformTimeMs,nowMs=Date.now()){
  if(!replySchedule)return;
  if(replySchedule.isAllowed()!==true){const error=new Error('outside_reply_hours');error.code='outside_reply_hours';throw error;}
  const window=replySchedule.state?.()||{};
  if(!platformTimeInReplyWindow(platformTimeMs,nowMs,{overrideDates:window.allDay===true?[window.overrideDate]:[]})){
    const error=new Error('outside_reply_hours: outside_inbound_reply_window');error.code='outside_reply_hours';throw error;
  }
}
