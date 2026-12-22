import test from 'node:test';
import assert from 'node:assert/strict';
import { QuizRoom } from '../src/quiz-room.ts';

const socket = (role, id) => ({deserializeAttachment: () => JSON.stringify({role,id})});
const send = (room, ws, t, extra = {}) => room.webSocketMessage(ws, JSON.stringify({t,...extra}));

async function fixture(questions) {
  let saved, ready, deadline, grades = 0;
  const ctx = {
    blockConcurrencyWhile(fn) { ready = fn(); },
    storage: {
      get: async () => structuredClone(saved),
      delete: async () => { saved = undefined; },
      put: async (_, data) => { saved = structuredClone(data); },
      setAlarm: async time => { deadline = time; }
    },
    getWebSockets: () => [],
    waitUntil() {}
  };
  const env = { MAIN_CLIENT: { fetch: async (url, opts) => {
    if (JSON.parse(opts.body).fetch_key !== 'example') return Response.json({}, {status:404});
    if (url.endsWith('grade')) {
      grades++;
      return Response.json({correct:true, score:90, feedback:'Bien'});
    }
    return Response.json({quiz:{questions,fetch_key:'example',title:'SVT'}});
  }}};
  const restore = async () => { const room = new QuizRoom(ctx,env); await ready; return room; };
  const room = await restore();
  assert.equal((await room.hostJoin('wrong','123456')).error,'invalid_key');
  const { host_token } = await room.hostJoin('example','123456');
  assert.ok(host_token);
  const a = await room.joinPlayer('Alice'), b = await room.joinPlayer('Basile');
  const host = socket('host',saved.hostId);
  await send(room,host,'start');
  return {
    room,host,restore,grades:()=>grades,deadline:()=>deadline,
    first:socket('player',a.player_id),second:socket('player',b.player_id),
    state: async r => (await r.httpState(host_token,'host')).snapshot
  };
}

test('false can win, stale answers are ignored and a timeout breaks streaks', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const f = await fixture([{id:0,type:'truefalse',time:10,correct:false},{id:1,type:'choice',time:10,options:['A','B'],correct:1}]);
  await send(f.room,f.first,'answer',{answer:false,index:0});
  await send(f.room,f.first,'answer',{answer:true,index:0});
  await send(f.room,f.second,'answer',{answer:true,index:0});
  const review = await f.state(f.room);
  assert.equal(review.review.correct_count,1);
  assert.deepEqual(review.players.map(p=>p.score),[1000,0]);
  await send(f.room,f.host,'next');
  await send(f.room,f.first,'answer',{answer:1,index:0});
  const restored = await f.restore();
  assert.equal((await f.state(restored)).answered_count,0);
  now = f.deadline();
  await restored.alarm();
  await restored.alarm();
  assert.equal((await f.state(restored)).players[0].streak,0);
  await send(restored,f.host,'next');
  assert.equal((await f.state(restored)).phase,'podium');
});

test('each player gets their own speed bonus even after hibernation', async t => {
  let now = 20000;
  t.mock.method(Date, 'now', () => now);
  const f = await fixture([{id:1,type:'multi',time:10,options:['A','B','C'],correct:[1,2]}]);
  await send(f.room,f.first,'answer',{answer:[9]});
  await send(f.room,f.first,'answer',{answer:[2,1]});
  now += 5000;
  const restored = await f.restore();
  await send(restored,f.second,'answer',{answer:[1,2]});
  assert.deepEqual((await f.state(restored)).players.map(p=>p.score), [1000,750]);
});

test('written answers are graded once per player using the restored quiz key', async () => {
  const f = await fixture([{id:2,type:'written',time:15,prompt:'La plante ?'}]);
  const restored = await f.restore();
  await send(restored,f.first,'answer',{answer:'Une réponse'});
  await send(restored,f.second,'answer',{answer:'Une autre'});
  assert.equal(f.grades(), 2);
  assert.deepEqual((await f.state(restored)).players.map(p=>p.score), [900,900]);
});

test('guest joins only on the creator account, can answer but cannot host, kick or advance', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  let ready, saved;
  const ctx = {
    blockConcurrencyWhile(fn) { ready = fn(); },
    storage: {
      get: async () => structuredClone(saved),
      put: async (_, data) => { saved = structuredClone(data); },
      delete: async () => { saved = undefined; }, setAlarm: async () => {}
    },
    getWebSockets: () => [], waitUntil() {}
  };
  const env = { MAIN_CLIENT: { fetch: async (url, opts) => {
    const {code,fetch_key} = JSON.parse(opts.body);
    if (code !== '123456') return Response.json({}, {status:404});
    if (url.endsWith('info')) return Response.json({expires_at: now + 21600000});
    if (fetch_key !== 'host-secret') return Response.json({}, {status:404});
    return Response.json({quiz:{created_at:now,fetch_key,questions:[{id:0,type:'truefalse',time:20,correct:false}]}});
  }}};
  const restore = async () => {const room = new QuizRoom(ctx,env); await ready; return room;};
  const missing = await restore();
  assert.equal((await missing.joinPlayer('Léa','123457')).error,'quiz_not_found');
  const room = await restore();
  const a = await room.joinPlayer('Léa','123456');
  assert.ok(a.player_token);
  const player = socket('player',a.player_id);
  const b = await room.joinPlayer('Basile');
  const { host_token } = await room.hostJoin('host-secret');
  const host = socket('host',saved.hostId);
  const view = async () => (await room.httpState(a.player_token,'player')).snapshot;
  assert.equal((await room.httpState(a.player_token,'host')).error,'unauthorized');
  assert.equal((await room.httpState(host_token,'player')).error,'unauthorized');
  assert.equal((await room.hostJoin(a.player_token)).error,'invalid_key');
  await send(room,player,'start');
  await send(room,player,'kick',{player_id:b.player_id});
  assert.equal((await view()).phase,'lobby');
  assert.equal((await view()).players.length,2);
  await send(room,host,'kick',{player_id:b.player_id});
  assert.equal((await room.httpState(b.player_token,'player')).error,'unauthorized');
  await send(room,host,'start');
  const question = await view();
  assert.equal(question.phase,'question');
  assert.ok(!('correct' in question.question));
  for (const secret of [a.player_token,host_token,'host-secret']) assert.ok(!JSON.stringify(question).includes(secret));
  await send(room,player,'answer',{answer:false,index:0});
  assert.equal((await view()).my_grade.correct,true);
  await send(room,player,'next');
  assert.equal((await view()).phase,'review');
  await room.hostJoin('host-secret');
  await send(room,host,'next');
  assert.equal((await view()).phase,'review');
  assert.equal((await room.httpState(host_token,'host')).error,'unauthorized');
  now += 21600000;
  await room.alarm();
  assert.equal(saved,undefined);
  assert.equal((await room.httpState(a.player_token,'player')).error,'unauthorized');
});
