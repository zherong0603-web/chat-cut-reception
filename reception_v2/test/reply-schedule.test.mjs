import test from 'node:test';
import assert from 'node:assert/strict';
import { platformTimeInReplyWindow, replyWindowStartMs, replyWindowState, sidebarTimeInReplyWindow } from '../reply-schedule.mjs';
const at=value=>Date.parse(value);

test('one Shanghai night shift runs continuously from 18:00 to 09:00 exclusive',()=>{
 for(const [time,allowed] of [
  ['06:59:59',true],['07:00:00',true],['08:59:59',true],['09:00:00',false],
  ['17:59:59',false],['18:00:00',true],['23:59:29',true],['23:59:30',true],['00:00:00',true],['08:59:59.999',true],
 ])assert.equal(replyWindowState(at(`2026-11-21T${time}+08:00`)).allowed,allowed,time);
 assert.equal(replyWindowState(at('2026-11-21T09:00:00Z')).allowed,false,'17:00 Shanghai is closed');
 assert.equal(replyWindowState(at('2026-11-20T23:00:00Z')).allowed,true,'07:00 Shanghai is open');
});

test('reply window state retains stable operational fields',()=>{
 assert.deepEqual(replyWindowState(at('2026-11-21T20:15:00+08:00')),{
  allowed:true,timezone:'Asia/Shanghai',localDate:'2026-11-21',localTime:'20:15:00',reason:'open',
 });
});

test('sidebar eligibility validates clocks and matches the currently active segment',()=>{
 for(const value of ['00:00','06:59:59','07:00','08:59:59','18:00:00','23:59:30'])assert.equal(sidebarTimeInReplyWindow(value),true,value);
 for(const value of ['09:00:00','17:59:59','24:01:00','18:99:00','18:00:60','10/30'])assert.equal(sidebarTimeInReplyWindow(value),false,value);
 assert.equal(sidebarTimeInReplyWindow('08:30:00','18:10:00'),false,'evening must not revive morning history');
 assert.equal(sidebarTimeInReplyWindow('18:01:00','18:10:00'),true);
 assert.equal(sidebarTimeInReplyWindow('07:01:00','07:10:00'),true);
 assert.equal(sidebarTimeInReplyWindow('23:00:00','07:10:00'),true,'same shift includes the previous evening');
});

test('historical all-day override remains bounded by its configured date and midnight guard',()=>{
 const options={overrideDates:['2026-11-02']};
 const extra=replyWindowState(at('2026-11-02T11:00:00+08:00'),options);
 assert.equal(extra.allowed,true);assert.equal(extra.reason,'date_override');assert.equal(extra.allDay,true);
 assert.equal(replyWindowState(at('2026-11-02T23:59:30+08:00'),options).allowed,false);
 assert.equal(replyWindowState(at('2026-11-03T00:00:00+08:00'),options).reason,'open');
 assert.equal(replyWindowState(at('2026-11-03T11:00:00+08:00'),options).allowed,false);
 assert.equal(replyWindowState(at('2026-11-03T07:30:00+08:00'),options).allowed,true);
 assert.equal(replyWindowState(at('2026-11-03T18:30:00+08:00'),options).allowed,true);
});

test('native source eligibility uses the complete Shanghai date and active segment, never the sidebar clock',()=>{
 for(const [source,now,want] of [
  ['2026-11-21T06:59:59+08:00','2026-11-21T07:00:00+08:00',true],
  ['2026-11-21T07:00:00+08:00','2026-11-21T07:00:00+08:00',true],
  ['2026-11-21T08:59:59+08:00','2026-11-21T09:00:00+08:00',false],
  ['2026-11-21T17:59:59+08:00','2026-11-21T18:00:00+08:00',false],
  ['2026-11-21T18:00:00+08:00','2026-11-21T18:00:00+08:00',true],
  ['2026-11-21T23:59:29+08:00','2026-11-21T23:59:29+08:00',true],
  ['2026-11-21T23:59:29+08:00','2026-11-21T23:59:30+08:00',true],
  ['2026-11-20T18:09:00+08:00','2026-11-21T18:10:00+08:00',false],
  ['2026-11-21T08:30:00+08:00','2026-11-21T18:10:00+08:00',false],
  ['2026-11-21T18:10:00.001+08:00','2026-11-21T18:10:00+08:00',false],
  ['2026-11-20T23:00:00Z','2026-11-21T00:00:00Z',true],
 ])assert.equal(platformTimeInReplyWindow(at(source),at(now)),want,`${source} at ${now}`);
 const options={overrideDates:['2026-11-02']};
 assert.equal(platformTimeInReplyWindow(at('2026-11-02T10:00:00+08:00'),at('2026-11-02T11:00:00+08:00'),options),true);
 assert.equal(platformTimeInReplyWindow(at('2026-11-01T11:00:00+08:00'),at('2026-11-02T11:00:00+08:00'),options),false);
 assert.equal(platformTimeInReplyWindow(at('2026-11-03T10:00:00+08:00'),at('2026-11-03T11:00:00+08:00'),options),false);
 assert.equal(platformTimeInReplyWindow(at('2026-11-02T23:59:29+08:00'),at('2026-11-02T23:59:30+08:00'),options),false);
 assert.equal(platformTimeInReplyWindow(null,at('2026-11-21T18:10:00+08:00')),false);
 assert.equal(replyWindowStartMs(at('2026-11-21T07:10:00+08:00')),at('2026-11-20T18:00:00+08:00'));
 assert.equal(replyWindowStartMs(at('2026-11-21T18:10:00+08:00')),at('2026-11-21T18:00:00+08:00'));
 assert.equal(replyWindowStartMs(at('2026-11-02T11:00:00+08:00'),options),at('2026-11-02T00:00:00+08:00'));
 assert.equal(replyWindowStartMs(at('2026-11-21T09:00:00+08:00')),null);
});

test('Shanghai midnight and year rollover preserve the exact prior 18:00 opening boundary', () => {
  const start = at('2026-12-31T18:00:00+08:00');
  for (const now of [at('2027-01-01T00:00:00+08:00'), at('2027-01-01T08:59:59.999+08:00')]) {
    assert.equal(replyWindowStartMs(now), start);
    assert.equal(platformTimeInReplyWindow(start, now), true);
    assert.equal(platformTimeInReplyWindow(start - 1, now), false);
    assert.equal(platformTimeInReplyWindow(now + 1, now), false);
  }
  assert.equal(platformTimeInReplyWindow(start, at('2027-01-01T09:00:00+08:00')), false);
});
