// QuizRoom — Durable Object : une instance par code de quiz.
// Gère le lobby, la boucle questions/réponses, la notation et le podium.
// Le contenu du quiz est récupéré une fois depuis main-client-worker
// (service binding MAIN_CLIENT, endpoints internes /api/quiz/fetch|grade).
//
// Auth :
//   - host  : fetch_key du quiz (secret par quiz, détenu par le créateur)
//   - player: token aléatoire émis au join, scoped à cette room

import { logWarn, errMsg } from "./log.js";

export interface QuizQuestion {
  id: number;
  type: "choice" | "multi" | "truefalse" | "written";
  prompt: string;
  options?: string[];
  correct?: number | number[] | boolean;
  expected?: string;
  hint?: string;
  time: number;
}

interface Player {
  id: string;
  pseudo: string;
  token: string;
  score: number;
  streak: number;
  bestStreak: number;
  answered: number;
  lastCorrect: boolean | null;
  joinedAt: number;
}

interface RoomState {
  code: string;
  expiresAt: number;
  phase: "lobby" | "question" | "review" | "podium" | "finished";
  players: Record<string, Player>;
  hostToken: string | null;
  hostId?: string;
  verified?: boolean;
  quiz: any | null;
  questionIndex: number;
  questionStartedAt: number;
  answerTimes?: Record<string, number>;
  answers: Record<string, any>; // questionId -> playerId -> answer
  grades: Record<string, any>;  // questionId -> playerId -> {score, correct, feedback}
  leaderboard: { id: string; pseudo: string; score: number; streak: number }[];
  lumaComment?: { moment: "after_question" | "final_ranking"; text: string } | null;
}

const PSEUDO_RE = /^[\p{L}\p{N} _.'-]{1,20}$/u;
const DEFAULT_QUESTION_TIME = 20;
const ANSWER_GRACE_MS = 1500; // latence réseau tolérée à la fermeture du timer

function safeCommentary(quiz: any) {
  const raw = quiz?.commentary && typeof quiz.commentary === "object" ? quiz.commentary : {};
  const screens = raw.screens && typeof raw.screens === "object" ? raw.screens : {};
  const moments = raw.moments && typeof raw.moments === "object" ? raw.moments : {};
  return {
    enabled: raw.enabled === true,
    style: ["normal", "funny", "teasing"].includes(raw.style) ? raw.style as "normal" | "funny" | "teasing" : "normal",
    screens: { players: screens.players === true, host: screens.host === true },
    moments: { after_question: moments.after_question === true, final_ranking: moments.final_ranking === true },
  };
}

function publicQuestion(q: QuizQuestion, index: number, total: number, timeLeft: number) {
  return {
    t: "question",
    index,
    total,
    type: q.type,
    prompt: q.prompt,
    options: q.options || null,
    time: q.time,
    time_left: Math.max(0, Math.ceil(timeLeft / 1000)),
  };
}

export class QuizRoom {
  private ctx: DurableObjectState;
  private env: any;
  private state: RoomState;
  private closing = false;
  private gradesInFlight = new Map<string, Promise<void>>();
  private sockets = new Map<WebSocket, { role: string; id: string }>();

  constructor(ctx: DurableObjectState, env: any) {
    this.ctx = ctx;
    this.env = env;
    this.state = this.emptyState();
    ctx.blockConcurrencyWhile(async () => {
      const saved = await ctx.storage.get<RoomState>("state");
      if (!saved?.code) return;
      this.state = saved;
      if (!saved.expiresAt) {
        this.state.expiresAt = (saved.quiz?.created_at || Date.now()) + 6 * 3600000;
        await this.persist();
      }
      await this.expireIfDue();
    });
  }

  private emptyState(): RoomState {
    return {
      code: "",
      expiresAt: Date.now() + 6 * 3600000,
      phase: "lobby",
      players: {},
      hostToken: null,
      quiz: null,
      questionIndex: -1,
      questionStartedAt: 0,
      answers: {},
      grades: {},
      leaderboard: [],
      lumaComment: null,
    };
  }

  private async expireIfDue() {
    if (Date.now() < this.state.expiresAt) return;
    this.eachSocket(ws => { try { ws.close(4001, "expired"); } catch {} });
    this.sockets.clear();
    this.state = this.emptyState();
    await this.ctx.storage.delete("state");
  }

  private async persist() {
    const q = this.currentQuestion();
    const deadline = this.state.phase === "question" && q
      ? this.state.questionStartedAt + (q.time || DEFAULT_QUESTION_TIME) * 1000 + ANSWER_GRACE_MS
      : this.state.expiresAt;
    await Promise.all([
      this.ctx.storage.put("state", this.state),
      this.ctx.storage.setAlarm(Math.min(this.state.expiresAt, deadline)),
    ]);
  }

  // ---------- Helpers ----------

  private leaderboard() {
    return Object.values(this.state.players)
      .map((p) => ({ id: p.id, pseudo: p.pseudo, score: p.score, streak: p.streak }))
      .sort((a, b) => b.score - a.score || b.streak - a.streak)
      .slice(0, 10);
  }

  private send(ws: WebSocket, msg: any) {
    try { ws.send(JSON.stringify(msg)); } catch { /* socket fermé */ }
  }

  // Itère tous les sockets vivants — y compris ceux restaurés après
  // hibernation (getWebSockets) dont la map `sockets` serait vide.
  private eachSocket(fn: (ws: WebSocket, meta: { role: string; id: string } | null) => void) {
    for (const ws of this.ctx.getWebSockets()) {
      fn(ws, this.socketMeta(ws));
    }
  }

  private broadcast(msg: any, role?: string) {
    this.eachSocket((ws, meta) => {
      if (!meta) return;
      if (!role || meta.role === role) this.send(ws, msg);
    });
  }

  private lobbyPayload() {
    return {
      t: "lobby",
      code: this.state.code,
      phase: this.state.phase,
      players: Object.values(this.state.players).map((p) => ({
        id: p.id, pseudo: p.pseudo, score: p.score, streak: p.streak,
      })),
      can_start: Object.keys(this.state.players).length > 0,
    };
  }

  private snapshotFor(role: "host" | "player", playerId?: string) {
    const q = this.currentQuestion();
    const snap: any = {
      t: "state",
      phase: this.state.phase,
      code: this.state.code,
      players: Object.values(this.state.players).map((p) => ({
        id: p.id, pseudo: p.pseudo, score: p.score, streak: p.streak,
        last_correct: p.lastCorrect,
      })),
      leaderboard: this.leaderboard(),
      question_index: this.state.questionIndex,
      question_total: this.state.quiz?.questions?.length || 0,
    };
    if (this.state.phase === "question" && q) {
      const elapsed = Date.now() - this.state.questionStartedAt;
      snap.question = publicQuestion(q, this.state.questionIndex, snap.question_total,
        Math.max(0, (q.time || DEFAULT_QUESTION_TIME) * 1000 - elapsed));
      snap.answered = !!playerId && this.state.answers[q.id]?.[playerId] !== undefined;
      snap.answered_count = Object.keys(this.state.answers[q.id] || {}).length;
      snap.player_count = Object.keys(this.state.players).length;
    }
    if (this.state.phase === "review" && q) {
      snap.review = {
        index: this.state.questionIndex,
        total: snap.question_total,
        correct_count: this.state.quiz?.questions?.length
          ? Object.values(this.state.players).filter((p) => p.lastCorrect).length
          : 0,
        player_count: Object.keys(this.state.players).length,
      };
      if (playerId && this.state.grades[q.id]?.[playerId]) {
        snap.my_grade = this.state.grades[q.id][playerId];
      } else if (playerId) {
        // Formats notés localement (choice/multi/truefalse) : la note du
        // joueur est déjà sur lastCorrect — synthétise my_grade pour que le
        // client affiche Correct/À revoir sans feedback IA.
        const p = this.state.players[playerId];
        if (p && p.lastCorrect !== null && this.state.answers[q.id]?.[playerId] !== undefined) {
          snap.my_grade = { score: null, correct: p.lastCorrect, feedback: "" };
        }
      }
    }
    if (this.state.phase === "podium" || this.state.phase === "finished") {
      snap.podium = this.podium();
    }
    const lumaComment = this.lumaCommentForRole(role);
    if (lumaComment) snap.luma_comment = lumaComment;
    return snap;
  }

  private lumaCommentForRole(role: string) {
    const config = safeCommentary(this.state.quiz);
    const audience = role === "host" ? config.screens.host : role === "player" ? config.screens.players : false;
    const moment = this.state.phase === "review" ? "after_question"
      : this.state.phase === "podium" || this.state.phase === "finished" ? "final_ranking" : null;
    if (!config.enabled || !audience || !moment || !config.moments[moment]
      || this.state.lumaComment?.moment !== moment) return null;
    return this.state.lumaComment.text;
  }

  private makeLumaComment(moment: "after_question" | "final_ranking") {
    const config = safeCommentary(this.state.quiz);
    if (!config.enabled || !config.moments[moment]) return null;
    const ranked = Object.values(this.state.players)
      .sort((a, b) => b.score - a.score || b.bestStreak - a.bestStreak);
    if (!ranked.length) return null;
    const leader = ranked[0];
    const last = ranked[ranked.length - 1];
    let text: string;
    if (moment === "after_question") {
      const correct = Object.values(this.state.players).filter((player) => player.lastCorrect === true).length;
      if (config.style === "normal") {
        text = `${correct} bonne${correct > 1 ? "s" : ""} réponse${correct > 1 ? "s" : ""}. ${leader.pseudo} mène avec ${leader.score} points.`;
      } else if (config.style === "funny") {
        text = `Les neurones ont chauffé : ${correct} bonne${correct > 1 ? "s" : ""} réponse${correct > 1 ? "s" : ""} ! Le classement peut encore bouger.`;
      } else if (last.id !== leader.id) {
        text = `${leader.pseudo} prend la tête. ${last.pseudo}, la prochaine question est ta chance de revanche 😄`;
      } else {
        text = `${leader.pseudo} garde la tête — la salle entière attend la remontée 😄`;
      }
    } else if (config.style === "normal") {
      text = `Bravo ${leader.pseudo}, tu termines en tête avec ${leader.score} points. Merci à toutes et à tous !`;
    } else if (config.style === "funny") {
      text = `${leader.pseudo} repart avec la couronne et ${leader.score} points. Les autres ont déjà droit au match retour !`;
    } else if (last.id !== leader.id) {
      text = `${leader.pseudo} décroche la première place. ${last.pseudo}, Luma compte sur toi pour la revanche 😄`;
    } else {
      text = `${leader.pseudo}, première place et salle complète à toi tout seul : joli score 😄`;
    }
    return { moment, text: text.slice(0, 320) };
  }

  private podium() {
    const ranked = Object.values(this.state.players)
      .sort((a, b) => b.score - a.score || b.bestStreak - a.bestStreak);
    return ranked.slice(0, 3).map((p, i) => ({
      rank: i + 1, pseudo: p.pseudo, score: p.score, streak: p.bestStreak,
    }));
  }

  private currentQuestion(): QuizQuestion | null {
    const qs = this.state.quiz?.questions;
    if (!Array.isArray(qs)) return null;
    return qs[this.state.questionIndex] || null;
  }

  // ---------- Quiz fetch / grade via main-client-worker ----------

  private async fetchQuiz(key = "") {
    if (this.state.quiz?.questions?.length) return this.state.quiz;
    const res = await this.env.MAIN_CLIENT.fetch("https://main-client-worker/api/quiz/fetch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: this.state.code, fetch_key: key }),
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok || !data?.quiz?.questions?.length) {
      throw new Error(data?.error || "Quiz introuvable côté compte.");
    }
    this.state.quiz = data.quiz;
    if (data.quiz.created_at) this.state.expiresAt = data.quiz.created_at + 6 * 3600000;

    await this.persist();
    return this.state.quiz;
  }

  private gradeOnce(q: QuizQuestion, playerId: string, answer: string) {
    const key = q.id + ":" + playerId;
    let pending = this.gradesInFlight.get(key);
    if (!pending) {
      pending = this.gradeWritten(q, playerId, answer).finally(() => this.gradesInFlight.delete(key));
      this.gradesInFlight.set(key, pending);
    }
    return pending;
  }

  private async gradeWritten(q: QuizQuestion, playerId: string, answer: string) {
    try {
      const res = await this.env.MAIN_CLIENT.fetch("https://main-client-worker/api/quiz/grade", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: this.state.code,
          fetch_key: this.state.quiz.fetch_key,
          question: {
            prompt: q.prompt, expected: q.expected, hint: q.hint,
          },
          answer,
        }),
      });
      const data: any = await res.json().catch(() => ({}));
      if (res.ok && typeof data?.score === "number" && this.state.phase === "question" && this.currentQuestion()?.id === q.id) {
        this.state.grades[q.id] = this.state.grades[q.id] || {};
        this.state.grades[q.id][playerId] = {
          score: data.score,
          correct: !!data.correct,
          feedback: String(data.feedback || "").slice(0, 400),
        };
      }
    } catch (e) { logWarn("quiz.grade.failed", { question: q.id, error: errMsg(e) }); }
    await this.persist();
  }

  // ---------- Notation ----------

  private scoreAnswer(q: QuizQuestion, answer: any, elapsedMs: number): { score: number; correct: boolean } {
    const time = (q.time || DEFAULT_QUESTION_TIME) * 1000;
    const speedBonus = Math.max(0, Math.round(500 * (1 - Math.min(elapsedMs, time) / time)));
    const base = 500 + speedBonus;

    if (q.type === "truefalse") {
      const ok = answer === q.correct;
      return { score: ok ? base : 0, correct: ok };
    }
    if (q.type === "choice") {
      const ok = Number(answer) === Number(q.correct);
      return { score: ok ? base : 0, correct: ok };
    }
    if (q.type === "multi") {
      const want = new Set((Array.isArray(q.correct) ? q.correct : [q.correct]).map(Number));
      const got = new Set((Array.isArray(answer) ? answer : [answer]).map(Number));
      const tp = [...got].filter((i) => want.has(i)).length;
      const fp = got.size - tp;
      const frac = want.size ? Math.max(0, (tp - fp) / want.size) : 0;
      const score = Math.round(base * frac);
      return { score, correct: frac >= 0.99 };
    }
    // written : noté par l'IA (grades), pas ici.
    return { score: 0, correct: false };
  }

  private async closeQuestion() {
    if (this.state.phase !== "question" || this.closing) return;
    this.closing = true;
    try {
      await this.finishScoring();
    } finally {
      this.closing = false;
    }
  }

  private async finishScoring() {
    const q = this.currentQuestion();
    if (!q) return;
    // Attend les corrections IA des réponses rédigées (court délai max).
    const pending = Object.entries(this.state.answers[q.id] || {})
      .filter(([pid, a]) => q.type === "written" && typeof a === "string" && !(this.state.grades[q.id]?.[pid]));
    if (pending.length) {
      let timer: ReturnType<typeof setTimeout>;
      try {
        await Promise.race([
          Promise.all(pending.map(([pid, a]) => this.gradeOnce(q, pid, String(a)))),
          new Promise((resolve) => { timer = setTimeout(resolve, 12000); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    // Attribution des points.
    const elapsed = Date.now() - this.state.questionStartedAt;
    for (const [pid, p] of Object.entries(this.state.players)) {
      const answered = this.state.answers[q.id]?.[pid];
      if (answered === undefined) { p.lastCorrect = false; p.streak = 0; continue; }
      let res: { score: number; correct: boolean };
      if (q.type === "written") {
        const g = this.state.grades[q.id]?.[pid];
        res = { score: Math.round(((g?.score ?? 0) / 100) * 1000), correct: !!g?.correct };
      } else {
        res = this.scoreAnswer(q, answered, this.state.answerTimes?.[pid] ?? elapsed);
      }
      p.score += res.score;
      p.streak = res.correct ? p.streak + 1 : 0;
      p.bestStreak = Math.max(p.bestStreak, p.streak);
      p.answered += 1;
      p.lastCorrect = res.correct;
    }
    this.state.leaderboard = this.leaderboard();
    this.state.phase = "review";
    this.state.lumaComment = this.makeLumaComment("after_question");
    await this.persist();
    // Chaque socket reçoit SON snapshot (les joueurs voient leur note).
    this.eachSocket((ws, meta) => {
      this.send(ws, { t: "review" });
      if (meta?.role === "host" || meta?.role === "player") {
        this.send(ws, this.snapshotFor(meta.role, meta.role === "player" ? meta.id : undefined));
      }
    });
  }

  private async nextQuestion() {
    const qs = this.state.quiz?.questions || [];
    this.state.questionIndex += 1;
    if (this.state.questionIndex >= qs.length) {
      this.state.phase = "podium";
      this.state.lumaComment = this.makeLumaComment("final_ranking");
      await this.persist();
      this.eachSocket((ws, meta) => {
        if (!meta || (meta.role !== "host" && meta.role !== "player")) return;
        this.send(ws, {
          t: "podium",
          podium: this.podium(),
          leaderboard: this.leaderboard(),
          luma_comment: this.lumaCommentForRole(meta.role),
        });
      });
      this.broadcast({ t: "finished" }, "player");
      // La salle reste ouverte au podium ; le DO s'éteint quand plus personne
      // n'est connecté (hibernation) et l'état persisté expire avec le quiz.
      return;
    }
    const q = qs[this.state.questionIndex];
    this.state.answers[q.id] = {};
    this.state.answerTimes = {};
    this.state.phase = "question";
    this.state.lumaComment = null;
    this.state.questionStartedAt = Date.now();
    await this.persist();
    const timeMs = (q.time || DEFAULT_QUESTION_TIME) * 1000 + ANSWER_GRACE_MS;
    this.broadcast({
      t: "question_start",
      question: publicQuestion(q, this.state.questionIndex, qs.length, timeMs - ANSWER_GRACE_MS),
      players: Object.keys(this.state.players).length,
    });
  }

  // Survives eviction and hibernation. A stale alarm after an early review
  // cannot close the next question before its own deadline.
  async alarm() {
    if (Date.now() >= this.state.expiresAt) return this.expireIfDue();
    const q = this.currentQuestion();
    if (this.state.phase !== "question" || !q) return this.ctx.storage.setAlarm(this.state.expiresAt);
    const deadline = this.state.questionStartedAt + (q.time || DEFAULT_QUESTION_TIME) * 1000 + ANSWER_GRACE_MS;
    if (Date.now() < deadline) return this.ctx.storage.setAlarm(Math.min(deadline, this.state.expiresAt));
    await this.closeQuestion();
  }

  // ---------- API HTTP (via index.ts) ----------

  private ensureCode(code: string) {
    if (!this.state.code && code) this.state.code = code;
  }

  async joinPlayer(pseudo: string, code = ""): Promise<any> {
    this.ensureCode(code);
    pseudo = String(pseudo || "").trim();
    if (!PSEUDO_RE.test(pseudo)) return { error: "pseudo_invalid" };
    // A guest may arrive before the host opens the lobby. Only create a
    // seat for a code issued by this account, without asking for a user JWT.
    if (!this.state.quiz && !this.state.verified) {
      const result = await this.env.MAIN_CLIENT.fetch("https://main-client-worker/api/quiz/info", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: this.state.code }),
      });
      if (result.status === 404) return { error: "quiz_not_found" };
      if (!result.ok) return { error: "unavailable" };
      const info: any = await result.json();
      if (!Number.isFinite(info.expires_at) || info.expires_at <= Date.now()) return { error: "quiz_not_found" };
      this.state.expiresAt = info.expires_at;
      this.state.verified = true;
    }
    if (this.state.phase !== "lobby") {
      // Parties lancées : spectateur refusé (le code n'est plus en lobby).
      return { error: "game_started" };
    }
    // Un pseudo déjà présent → même joueur reconnecté ? On refuse les doublons.
    if (Object.values(this.state.players).some((p) => p.pseudo.toLowerCase() === pseudo.toLowerCase())) {
      return { error: "pseudo_taken" };
    }
    if (Object.keys(this.state.players).length >= 50) return { error: "room_full" };
    const id = crypto.randomUUID();
    const token = `${crypto.randomUUID()}${crypto.randomUUID()}`;
    this.state.players[id] = {
      id, pseudo, token, score: 0, streak: 0, bestStreak: 0,
      answered: 0, lastCorrect: null, joinedAt: Date.now(),
    };
    await this.persist();
    this.broadcast(this.lobbyPayload());
    return { player_id: id, player_token: token };
  }

  async hostJoin(fetchKey: string, code = ""): Promise<any> {
    this.ensureCode(code);
    // Le quiz est chargé pour vérifier le fetch_key — main-client-worker
    // est la source de vérité (le code seul ne suffit pas).
    if (!fetchKey) return { error: "invalid_key" };
    await this.fetchQuiz(fetchKey).catch((e) => { logWarn("quiz.fetch.failed", { code: this.state.code, error: errMsg(e) }); return null; });
    if (!this.state.quiz || this.state.quiz.fetch_key !== fetchKey) {
      return { error: "invalid_key" };
    }
    const token = `${crypto.randomUUID()}${crypto.randomUUID()}`;
    // A new host login invalidates the previous host socket as well as its ticket.
    this.eachSocket((ws, meta) => {
      if (meta?.role === "host") { try { ws.close(4002, "replaced"); } catch {} }
    });
    this.state.hostId = crypto.randomUUID();
    this.state.hostToken = token;
    await this.persist();
    return { host_token: token, title: this.state.quiz.title, questions_count: this.state.quiz.questions.length };
  }

  private identity(token: string, role: string) {
    if (!token || Date.now() >= this.state.expiresAt) return null;
    if (role === "host" && token === this.state.hostToken) return { role, id: this.state.hostId || "host" };
    if (role !== "player") return null;
    const player = Object.values(this.state.players).find(p => p.token === token);
    return player ? { role, id: player.id } : null;
  }

  async httpState(token: string, role: string): Promise<any> {
    const meta = this.identity(token, role);
    return meta ? { snapshot: this.snapshotFor(meta.role === "player" ? "player" : "host", meta.role === "player" ? meta.id : undefined) }
      : { error: "unauthorized" };
  }

  // ---------- WebSocket ----------

  async fetch(request: Request): Promise<Response> {
    await this.expireIfDue();
    const url = new URL(request.url);
    if (request.method === "POST") {
      const body: any = await request.json();
      if (url.pathname === "/join") return Response.json(await this.joinPlayer(body.pseudo, body.code));
      if (url.pathname === "/host") return Response.json(await this.hostJoin(body.key, body.code));
      if (url.pathname === "/state") return Response.json(await this.httpState(body.token, body.role));
    }
    if (url.pathname === "/ws") {
      const token = request.headers.get("Authorization")?.match(/^Bearer (.+)$/)?.[1] || "";
      const meta = this.identity(token, url.searchParams.get("role") || "");
      if (!meta) return new Response("unauthorized", { status: 401 });
      const { role, id } = meta;
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      // Hibernation API : l'attachement survit à la mise en veille du DO,
      // la map `sockets` non — on sérialise le rôle/id sur le socket.
      try { server.serializeAttachment(JSON.stringify(meta)); } catch { /* noop */ }
      this.sockets.set(server, meta);
      // Snapshot immédiat à la connexion.
      this.send(server, role === "player" ? this.snapshotFor("player", id) : this.snapshotFor("host"));

      const headers = new Headers();
      if (request.headers.get("Sec-WebSocket-Protocol") === "lumaris") headers.set("Sec-WebSocket-Protocol", "lumaris");
      return new Response(null, { status: 101, webSocket: client, headers });
    }
    return new Response("not found", { status: 404 });
  }

  private socketMeta(ws: WebSocket): { role: string; id: string } | null {
    const cached = this.sockets.get(ws);
    if (cached) return cached;
    try {
      const raw = ws.deserializeAttachment();
      if (raw) {
        const meta = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
        if (meta?.role && meta?.id) {
          this.sockets.set(ws, meta);
          return meta;
        }
      }
    } catch { /* attachment absent */ }
    return null;
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    let msg: any;
    try { msg = JSON.parse(typeof message === "string" ? message : ""); } catch { return; }
    const meta = this.socketMeta(ws);
    if (!meta || !msg || typeof msg !== "object") return;
    if (Date.now() >= this.state.expiresAt) return this.expireIfDue();
    if (meta.role === "host") {
      if (!this.state.hostToken || meta.id !== (this.state.hostId || "host")) return;
      if (msg.t === "start" && this.state.phase === "lobby") {
        try {
          if (!this.state.quiz || !Object.keys(this.state.players).length) return;
          this.state.questionIndex = -1;
          await this.nextQuestion();
        } catch (e: any) {
          this.send(ws, { t: "error", error: e?.message || "Quiz indisponible." });
        }
      } else if (msg.t === "next" && this.state.phase === "review") {
        await this.nextQuestion();
      } else if (msg.t === "kick" && this.state.phase === "lobby" && typeof msg.player_id === "string") {
        const p = this.state.players[msg.player_id];
        if (p) {
          delete this.state.players[msg.player_id];
          await this.persist();
          this.broadcast(this.lobbyPayload());
          // Déconnecte le joueur s'il est connecté.
          this.eachSocket((s, m) => {
            if (m?.id === msg.player_id) { try { s.close(4000, "kick"); } catch {} }
          });
        }
      }
      return;
    }

    // Joueur
    if (meta.role === "player" && msg.t === "answer" && this.state.phase === "question") {
      const q = this.currentQuestion();
      const player = this.state.players[meta.id];
      if (!q || !player || this.closing) return;
      if (msg.index !== undefined && msg.index !== this.state.questionIndex) return;
      const elapsed = Math.max(0, Date.now() - this.state.questionStartedAt);
      if (elapsed > (q.time || DEFAULT_QUESTION_TIME) * 1000 + ANSWER_GRACE_MS) {
        await this.closeQuestion();
        return;
      }
      const qid = String(q.id);
      this.state.answers[qid] = this.state.answers[qid] || {};
      if (this.state.answers[qid][meta.id] !== undefined) return; // une seule réponse
      // Validation par type.
      const isOption = (i: number) => Number.isInteger(i) && i >= 0 && i < (q.options?.length || 0);
      let ok = false;
      if (q.type === "choice") ok = isOption(msg.answer);
      else if (q.type === "multi") ok = Array.isArray(msg.answer) && msg.answer.length > 0 && msg.answer.every(isOption);
      else if (q.type === "truefalse") ok = msg.answer === true || msg.answer === false || msg.answer === "true" || msg.answer === "false" || msg.answer === "vrai" || msg.answer === "faux";
      else if (q.type === "written") ok = typeof msg.answer === "string" && msg.answer.trim().length > 0 && msg.answer.length <= 4000;
      if (!ok) return;
      (this.state.answerTimes ??= {})[meta.id] = elapsed;
      this.state.answers[qid][meta.id] = q.type === "truefalse"
        ? (msg.answer === "vrai" || msg.answer === "true" ? true : msg.answer === "faux" || msg.answer === "false" ? false : !!msg.answer)
        : msg.answer;
      // Réponses rédigées → correction IA en arrière-plan.
      if (q.type === "written") {
        const pid = meta.id;
        this.ctx.waitUntil(this.gradeOnce(q, pid, String(msg.answer)));
      }
      // Tous ont répondu → clôture anticipée.
      const total = Object.keys(this.state.players).length;
      const done = Object.keys(this.state.answers[qid]).length;
      if (total > 0 && done >= total) {
        if (q.type === "written") await this.persist();
        await this.closeQuestion();
        return;
      } else {
        this.broadcast({ t: "progress", answered: done, total }, "host");
      }
      await this.persist();
    }
  }

  async webSocketClose(ws: WebSocket) {
    this.sockets.delete(ws);
    try { ws.close(); } catch { /* déjà fermé */ }
  }

  async webSocketError(ws: WebSocket) {
    this.sockets.delete(ws);
  }
}
