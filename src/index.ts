// LumaQuiz — worker par compte.
//   Pages statiques (assets) : / (lobby + jeu joueur), /host (affichage hôte)
//   API :
//     POST /api/games/join        {code, pseudo}            → {player_id, player_token}
//     POST /api/games/host        {code, fetch_key}         → {host_token, title, questions_count}
//     GET  /api/games/state       ?code&role          → snapshot (reconnexion)
//     GET  /api/games/ws          ?code&role          → WebSocket (hibernation API)
// Toutes les routes /api/* sont sans état côté worker : la Durable Object
// « QuizRoom » (une par code) détient lobby, questions, scores et podium.

import { QuizRoom } from "./quiz-room.js";
import { logInfo, logError, errMsg } from "./log.js";

export { QuizRoom };

const corsHeaders = {
  "Content-Type": "application/json",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Cache-Control": "no-store",
};

const json = (body: any, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: corsHeaders });

// Use the Durable Object fetch interface for both HTTP and WebSocket
// requests. QuizRoom is a handler, not a Workers RPC entrypoint.
function room(env: any, code: string) {
  return env.QUIZ_ROOM.get(env.QUIZ_ROOM.idFromName(code));
}
async function callRoom(env: any, code: string, operation: string, args: object) {
  const response = await room(env, code).fetch("https://room.internal/" + operation, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...args, code }),
  });
  return await response.json();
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
    const res = await callRoom(env, code, "join", { pseudo: body?.pseudo });
    const status = { game_started: 409, quiz_not_found: 404, unavailable: 503 }[res?.error];
    return json(res, res?.error ? status || 400 : 200);
  }

  if (path === "/api/games/host" && request.method === "POST") {
    const body: any = await request.json().catch(() => ({}));
    const code = validCode(body?.code);
    if (!code) return json({ error: "code_invalid" }, 400);
    const res = await callRoom(env, code, "host", { key: body?.fetch_key });
    return json(res, res?.error ? 403 : 200);
  }

  const stateMatch = path.match(/^\/api\/games\/state$/);
  if (stateMatch && request.method === "GET") {
    const code = validCode(url.searchParams.get("code"));
    const token = request.headers.get("Authorization")?.match(/^Bearer (.+)$/i)?.[1] || "";
    const role = url.searchParams.get("role") || "player";
    if (!code || !token) return json({ error: "bad_request" }, 400);
    const res = await callRoom(env, code, "state", { token, role });
    return json(res, res?.error ? 401 : 200);
  }

  const wsMatch = path.match(/^\/api\/games\/ws$/);
  if (wsMatch && request.method === "GET") {
    const code = validCode(url.searchParams.get("code"));
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return json({error: "upgrade_required"}, 426);
    // Keep room tickets out of new WebSocket URLs. Old clients may reconnect
    // to existing games with the previous query parameter until expiry.
    const protocols = (request.headers.get("Sec-WebSocket-Protocol") || "").split(",").map(s => s.trim());
    const token = protocols.find(s => s.startsWith("ticket."))?.slice(7) || "";
    const role = url.searchParams.get("role") || "player";
    if (!code || !token) return new Response("bad request", { status: 400 });
    // Le WS est terminé par la Durable Object (fetch /ws interne).
    // On reconstruit la Request avec les headers d'origine (Upgrade…).
    const stub = room(env, code);
    const wsUrl = new URL(`https://room.internal/ws`);
    const headers = new Headers(request.headers);
    headers.set("Authorization", "Bearer " + token);
    if (protocols.includes("lumaris")) headers.set("Sec-WebSocket-Protocol", "lumaris");
    else headers.delete("Sec-WebSocket-Protocol");
    wsUrl.searchParams.set("role", role);
    return stub.fetch(new Request(wsUrl.toString(), {
      method: "GET",
      headers,
    }));
  }

  return json({ error: "not_found" }, 404);
}

const worker = {
  async fetch(request: Request, env: any): Promise<Response> {
    const url = new URL(request.url);

    const origin = request.headers.get("Origin");
    const local = ["127.0.0.1","localhost","[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !local) return new Response(null,{status:403});
    if (url.pathname.startsWith("/api/") && ((origin && origin !== url.origin) || url.searchParams.has("token"))) {
      return json({error:"forbidden"},403);
    }
    if (Number(request.headers.get("Content-Length")) > 8192) return json({error:"too_large"},413);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (url.pathname.startsWith("/api/")) {
      const t0 = Date.now();
      try {
        const res = await handleApi(request, env, url);
        logInfo("http.request", { method: request.method, path: url.pathname, status: res.status, ms: Date.now() - t0 });
        return res;
      } catch (e: any) {
        logError("api.request.error", { path: url.pathname, error: errMsg(e), ms: Date.now() - t0 });
        return json({ error: e?.message || "internal_error" }, 500);
      }
    }

    // Pages : / et /host servent les HTML dédiés, le reste passe aux assets.
    if (url.pathname === "/" || url.pathname === "/index.html") {
      const assetUrl = new URL(request.url);
      assetUrl.pathname = "/pages/";
      return env.ASSETS.fetch(new Request(assetUrl, request));
    }
    if (url.pathname === "/host" || url.pathname === "/host.html") {
      const assetUrl = new URL(request.url);
      assetUrl.pathname = "/pages/host";
      return env.ASSETS.fetch(new Request(assetUrl, request));
    }
    return env.ASSETS.fetch(request);
  },
};

export default {
  async fetch(request:Request,env:any) {
    const response = await worker.fetch(request,env);
    if (response.status === 101 || !response.headers.get("content-type")?.includes("text/html")) return response;
    const headers = new Headers(response.headers);
    headers.set("Cache-Control","no-store");
    headers.set("X-Content-Type-Options","nosniff");
    headers.set("Referrer-Policy","no-referrer");
    headers.set("Strict-Transport-Security","max-age=31536000");
    const url = new URL(request.url);
    const socket = (url.protocol === "https:" ? "wss://" : "ws://")+url.host;
    headers.set("Content-Security-Policy",`default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'self'; connect-src 'self' ${socket}; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://shared-assets.lumaris.fr.eu.org`);
    return new Response(response.body,{status:response.status,headers});
  }
};
