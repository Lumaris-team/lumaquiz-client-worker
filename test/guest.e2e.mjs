// Exécute les trois workers et le vrai WebSocket de la salle en local.
// Seuls la leçon et le modèle IA nécessaires à la création sont simulés.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions, Response as WorkerResponse } from 'miniflare';
import { chromium } from 'playwright';

const workspace = new URL('../../', import.meta.url);
const accountEntry = `
  import main from './main-client-worker/src/index.ts';
  import { QuizFunction } from './main-client-worker/src/backend/quiz/index.ts';
  export { QuizStore } from './main-client-worker/src/index.ts';

  export default {
    async fetch(req, env, ctx) {
      if (new URL(req.url).pathname !== '/fixture') return main.fetch(req, env, ctx);
      const questions = [
        { type: 'truefalse', prompt: 'La Terre est plate ?', correct: false, time: 40 },
        { type: 'choice', prompt: 'Capitale de la France ?', options: ['Paris','Vienne'], correct: 0, time: 40 }
      ];
      env.AI_CLIENT = { fetch: async () => Response.json({ ok: true, response: JSON.stringify({ questions }) }) };
      env.subjects_data = { prepare: () => ({ bind: () => ({
        first: () => ({ lesson_name: 'Géographie', body: 'Planète' })
      }) }) };
      return QuizFunction(env, 'create', 'POST', { scope: 'chapter', chapter_id: 1 }, 'createur');
    }
  };
`;

async function bundle(contents) {
  const built = await build({
    stdin: { contents, resolveDir: fileURLToPath(workspace), loader: 'ts' },
    platform: 'node', external: ['cloudflare:workers'], format: 'esm', write: false, bundle: true
  });
  return built.outputFiles[0].text;
}

function assets(repo) {
  const root = new URL(repo + '/src/frontend/', workspace);
  const types = { html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', png: 'image/png' };
  return async request => {
    let path = new URL(request.url).pathname;
    if (path.endsWith('/')) path += 'index.html';
    if (path === '/pages/host') path += '.html';
    const file = new URL('.' + path, root);
    const type = types[path.split('.').pop()];
    if (!type || !file.href.startsWith(root.href)) return new WorkerResponse('', { status: 404 });
    try {
      return new WorkerResponse(await readFile(file), { headers: { 'content-type': type } });
    } catch {
      return new WorkerResponse('', { status: 404 });
    }
  };
}

async function startWorkers() {
  const common = { modules: true, compatibilityDate: '2026-07-19', compatibilityFlags: ['nodejs_compat'] };
  // Aucune clé partagée : le site rappelle le compte pour vérifier le code.
  const bindings = { LUMAQUIZ_SITE: 'https://site.test' };
  return new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1', port: 0, workers: [
      {
        ...common, name: 'creator-room',
        script: await bundle('export { default, QuizRoom } from "./lumaquiz-client-worker/src/index.ts"'),
        serviceBindings: { MAIN_CLIENT: 'account', ASSETS: assets('lumaquiz-client-worker') },
        durableObjects: { QUIZ_ROOM: { className: 'QuizRoom', useSQLite: true } }
      },
      {
        ...common, name: 'account', script: await bundle(accountEntry), bindings,
        outboundService: 'site', durableObjects: { QUIZ_STORE: { className: 'QuizStore', useSQLite: true } }
      },
      {
        ...common, name: 'site', outboundService: 'account',
        script: await bundle('export { default, QuizDirectory } from "./main-website/src/index.ts"'),
        serviceBindings: { ASSETS: assets('main-website') },
        durableObjects: { QUIZ_DIRECTORY: { className: 'QuizDirectory', useSQLite: true } }
      }
    ]
  }));
}

test('un invité sans compte rejoint le worker du créateur et retrouve sa place jusqu’au podium', async t => {
  const mf = await startWorkers();
  let browser;
  t.after(async () => {
    try { await browser?.close(); } finally { await mf.dispose(); }
  });
  const origin = (await mf.ready).origin;
  const site = await mf.getWorker('site');
  const account = await mf.getWorker('account');
  const result = await account.fetch('https://main-client-worker/fixture');
  const game = await result.json();
  assert.equal(result.status, 200, game.error);
  const { code, fetch_key } = game;
  const lookup = await site.fetch('https://site.test/api/lumaquiz/lookup?code=' + code);
  assert.deepEqual(await lookup.json(), { found: true, username: 'createur' });

  // Premier joueur arrivé avant l’hôte, puis retiré.
  const guest = await fetch(origin + '/api/games/join', {
    method: 'POST', body: JSON.stringify({ code, pseudo: 'Invité' })
  });
  assert.equal(guest.status, 200);
  const { player_token } = await guest.json();
  assert.ok(player_token);
  const state = role => fetch(origin + '/api/games/state?code=' + code + '&role=' + role, {
    headers: { Authorization: 'Bearer ' + player_token }
  });
  assert.equal((await state('host')).status, 401);
  const snapshot = await (await state('player')).text();
  assert.ok(snapshot.includes('Invité'));
  assert.ok(!snapshot.includes(fetch_key) && !snapshot.includes(player_token));

  browser = await chromium.launch();
  const host = await browser.newPage();
  const player = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = [];
  for (const page of [host, player]) {
    page.setDefaultTimeout(10000);
    page.on('pageerror', e => errors.push(e.message));
    page.on('websocket', socket => {
      if (socket.url().includes('token=')) errors.push('token in URL');
      socket.on('socketerror', () => errors.push('socket error'));
    });
  }
  await host.route('**/*', route =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const destination = 'https://lumaquiz-client-worker.createur-cloudflare-account.workers.dev';
  const seen = new Set();
  await player.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    seen.add(url.origin);
    if (url.origin === destination) {
      return route.fulfill({ status: 302, headers: { Location: origin + url.pathname + url.search } });
    }
    if (url.origin !== 'https://site.test') return route.abort();
    const res = await site.fetch(url.href);
    return route.fulfill({
      status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer())
    });
  });

  await host.goto(origin + '/host?code=' + code + '#key=' + fetch_key);
  await host.waitForSelector('#lobbyScreen');
  await host.click('[data-kick]');
  await host.waitForFunction(() => document.querySelector('#playerCount').textContent === '0');
  assert.equal((await state('player')).status, 401);

  // Deuxième joueur depuis la page publique, dans un autre contexte Chromium.
  await player.goto('https://site.test/lumaquiz?code=' + code);
  await player.fill('#pseudo', 'Léa');
  await player.click('#joinBtn');
  await player.waitForSelector('#lobbyScreen');
  assert.deepEqual([...seen], ['https://site.test', destination]);
  assert.ok(!host.url().includes('key='));
  await host.click('#startBtn');
  await player.waitForSelector('.tf');
  await player.reload();
  await player.waitForSelector('.tf');
  await player.click('.tf:nth-child(2)');
  await player.waitForSelector('#reviewScreen');
  assert.equal(await player.textContent('#rLabel'), 'Correct');
  await host.reload();
  await host.click('#nextBtn');
  await player.click('#qBody .opt:first-child');
  await player.waitForSelector('#reviewScreen');
  assert.equal(await player.textContent('#rLabel'), 'Correct');
  await host.click('#nextBtn');
  await player.waitForSelector('#podiumScreen');
  assert.match(await player.innerText('#podium'), /Léa/);
  assert.deepEqual(errors, []);
});
