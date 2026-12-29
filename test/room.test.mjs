import test from 'node:test';
import assert from 'node:assert/strict';
import './resolve.mjs';
const { QuizRoom } = await import('../src/quiz-room.ts');

const socket = (role, id) => ({
  received: [],
  deserializeAttachment: () => JSON.stringify({role,id}),
  send(message) { this.received.push(JSON.parse(message)); },
});
const send = (room, ws, t, extra = {}) => room.webSocketMessage(ws, JSON.stringify({t,...extra}));

async function fixture(questions, knowledgeReportEnabled = false, startImmediately = true) {
  let saved, ready, deadline, grades = 0;
  const reportCalls = [], webSockets = [];
  const ctx = {
    blockConcurrencyWhile(fn) { ready = fn(); },
    storage: {
      get: async () => structuredClone(saved),
      delete: async () => { saved = undefined; },
      put: async (_, data) => { saved = structuredClone(data); },
      setAlarm: async time => { deadline = time; }
    },
    getWebSockets: () => webSockets,
    waitUntil() {}
  };
  const env = { MAIN_CLIENT: { fetch: async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (url.endsWith('info')) return Response.json({expires_at: Date.now() + 21600000});
    if (body.fetch_key !== 'example') return Response.json({}, {status:404});
    if (url.endsWith('grade')) {
      grades++;
      return Response.json({correct:true, score:90, feedback:'Bien'});
    }
    if (url.endsWith('report')) {
      reportCalls.push(body);
      return Response.json({report:`Bilan de ${body.pseudo}`});
    }
    return Response.json({quiz:{questions,fetch_key:'example',title:'SVT',knowledge_report:{enabled:knowledgeReportEnabled}}});
  }}};
  const restore = async () => { const room = new QuizRoom(ctx,env); await ready; return room; };
  const room = await restore();
  assert.equal((await room.hostJoin('wrong','123456')).error,'invalid_key');
  const { host_token } = await room.hostJoin('example','123456');
  assert.ok(host_token);
  const a = await room.joinPlayer('Alice'), b = await room.joinPlayer('Basile');
  const host = socket('host',saved.hostId);
  const first = socket('player',a.player_id), second = socket('player',b.player_id);
  webSockets.push(host,first,second);
  if (startImmediately) await send(room,host,'start');
  return {
    room,host,restore,grades:()=>grades,reports:()=>reportCalls,deadline:()=>deadline,
    first,second,firstToken:a.player_token,secondToken:b.player_token,hostToken:host_token,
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

test('final knowledge report is generated once for each selected player and delivered only to that player', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const f = await fixture([{id:0,type:'truefalse',time:10,prompt:'La chlorophylle absorbe la lumière ?',correct:true}], true, false);
  const hostLobby = await f.state(f.room);
  assert.equal(hostLobby.knowledge_report_enabled, true);
  await send(f.room, f.host, 'report_targets', {all:false, player_ids:[JSON.parse(f.second.deserializeAttachment()).id]});
  assert.equal((await f.state(f.room)).report_targets_all, false);
  await send(f.room, f.host, 'start');

  await send(f.room, f.first, 'answer', {answer:true,index:0});
  await send(f.room, f.second, 'answer', {answer:false,index:0});
  await send(f.room, f.host, 'next');
  const finalHostState = await f.room.httpState(f.hostToken, 'host');
  assert.ok(finalHostState.snapshot, JSON.stringify(finalHostState));
  assert.equal(finalHostState.snapshot.phase, 'podium');
  assert.equal(f.reports().length, 0);

  const firstPodium = f.first.received.find(message => message.t === 'podium');
  const secondPodium = f.second.received.find(message => message.t === 'podium');
  const hostPodium = f.host.received.find(message => message.t === 'podium');
  assert.equal(firstPodium.knowledge_report, undefined);
  assert.equal(hostPodium.knowledge_report, undefined);
  assert.equal(secondPodium.knowledge_report.status, 'queued');

  await f.room.alarm();
  assert.equal(f.reports().length, 1);
  assert.equal(f.reports()[0].pseudo, 'Basile');
  assert.deepEqual(f.reports()[0].responses.map(response => response.answer), [false]);
  assert.ok(!JSON.stringify(f.first.received).includes('Bilan de Basile'));
  assert.ok(!JSON.stringify(f.host.received).includes('Bilan de Basile'));
  assert.ok(JSON.stringify(f.second.received).includes('Bilan de Basile'));
  const playerState = await f.room.httpState(f.secondToken, 'player');
  assert.equal(playerState.snapshot.knowledge_report.status, 'ready');
  assert.equal(playerState.snapshot.knowledge_report.report, 'Bilan de Basile');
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
