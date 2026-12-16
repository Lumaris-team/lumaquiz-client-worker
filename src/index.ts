// LumaQuiz — worker par compte.
//   Pages statiques (assets) : / (lobby + jeu joueur), /host (affichage hôte)
//   API :
//     POST /api/games/join        {code, pseudo}            → {player_id, player_token}
//     POST /api/games/host        {code, fetch_key}         → {host_token, title, questions_count}
//     GET  /api/games/state       ?code&token&role          → snapshot (reconnexion)
//     GET  /api/games/ws          ?code&token&role          → WebSocket (hibernation API)
// Toutes les routes /api/* sont sans état côté worker : la Durable Object
// « QuizRoom » (une par code) détient lobby, questions, scores et podium.

import { QuizRoom } from "./quiz-room.js";

export { QuizRoom };

const corsHeaders = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const json = (body: any, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: corsHeaders });

function room(env: any, code: string) {
  const id = env.QUIZ_ROOM.idFromName(code);
  return env.QUIZ_ROOM.get(id);
}

function validCode(raw: any): string | null {
  const code = String(raw || "").replace(/\D/g, "");
  return /^\d{6}$/.test(code) ? code : null;
}

async function handleApi(request: Request, env: any, url: URL): Promise<Response> {
  const path = url.pathname;

  if (path === "/api/games/join" && request.method === "POST") {
    const body: any = await request.json().catch(() => ({}));
    const code = validCode(body?.code);
    if (!code) return json({ error: "code_invalid" }, 400);
    const res = await room(env, code).joinPlayer(String(body?.pseudo || ""), code);
    return json(res, res?.error ? (res.error === "game_started" ? 409 : 400) : 200);
  }

  if (path === "/api/games/host" && request.method === "POST") {
    const body: any = await request.json().catch(() => ({}));
    const code = validCode(body?.code);
    if (!code) return json({ error: "code_invalid" }, 400);
    const res = await room(env, code).hostJoin(String(body?.fetch_key || ""), code);
    return json(res, res?.error ? 403 : 200);
  }

  const stateMatch = path.match(/^\/api\/games\/state$/);
  if (stateMatch && request.method === "GET") {
    const code = validCode(url.searchParams.get("code"));
    const token = String(url.searchParams.get("token") || "");
    const role = url.searchParams.get("role") === "host" ? "host" : "player";
    if (!code || !token) return json({ error: "bad_request" }, 400);
    const res = await room(env, code).httpState(token, role);
    return json(res, res?.error ? 401 : 200);
  }

  const wsMatch = path.match(/^\/api\/games\/ws$/);
  if (wsMatch && request.method === "GET") {
    const code = validCode(url.searchParams.get("code"));
    const token = String(url.searchParams.get("token") || "");
    const role = url.searchParams.get("role") === "host" ? "host" : "player";
    if (!code || !token) return new Response("bad request", { status: 400 });
    // Le WS est terminé par la Durable Object (fetch /ws interne).
    // On reconstruit la Request avec les headers d'origine (Upgrade…).
    const stub = room(env, code);
    const wsUrl = new URL(`https://room.internal/ws`);
    wsUrl.searchParams.set("token", token);
    wsUrl.searchParams.set("role", role);
    return stub.fetch(new Request(wsUrl.toString(), {
      method: "GET",
      headers: request.headers,
    }));
  }

  return json({ error: "not_found" }, 404);
}

export default {
  async fetch(request: Request, env: any): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(request, env, url);
      } catch (e: any) {
        console.error("LumaQuiz API error:", e?.stack || e);
        return json({ error: e?.message || "internal_error" }, 500);
      }
    }

    // Pages : / et /host servent les HTML dédiés, le reste passe aux assets.
    if (url.pathname === "/" || url.pathname === "/index.html") {
      const assetUrl = new URL(request.url);
      assetUrl.pathname = "/pages/index.html";
      return env.ASSETS.fetch(new Request(assetUrl, request));
    }
    if (url.pathname === "/host" || url.pathname === "/host.html") {
      const assetUrl = new URL(request.url);
      assetUrl.pathname = "/pages/host.html";
      return env.ASSETS.fetch(new Request(assetUrl, request));
    }
    return env.ASSETS.fetch(request);
  },
};
