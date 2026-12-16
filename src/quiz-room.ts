// QuizRoom — Durable Object : une instance par code de quiz.
// Gère le lobby, la boucle questions/réponses, la notation et le podium.
// Le contenu du quiz est récupéré une fois depuis main-client-worker
// (service binding MAIN_CLIENT, endpoints internes /api/quiz/fetch|grade).
//
// Auth :
//   - host  : fetch_key du quiz (secret par quiz, détenu par le créateur)
//   - player: token aléatoire émis au join, scoped à cette room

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
  phase: "lobby" | "question" | "review" | "podium" | "finished";
  players: Record<string, Player>;
  hostToken: string | null;
  quiz: any | null;
  questionIndex: number;
  questionStartedAt: number;
  answers: Record<string, any>; // questionId -> playerId -> answer
  grades: Record<string, any>;  // questionId -> playerId -> {score, correct, feedback}
  leaderboard: { id: string; pseudo: string; score: number; streak: number }[];
}

const PSEUDO_RE = /^[\p{L}\p{N} _.'-]{1,20}$/u;
const DEFAULT_QUESTION_TIME = 20;
const ANSWER_GRACE_MS = 1500; // latence réseau tolérée à la fermeture du timer

function publicQuestion(q: QuizQuestion, index: number, total: number, timeLeft: number) {
  return {
    t: "question",
    index,
    total,
    type: q.type,
    prompt: q.prompt,
    options: q.options || null,
    time: q.time,
    time_left: Math.max(0, Math.round(timeLeft / 1000)),
  };
}

export class QuizRoom {
  private ctx: DurableObjectState;
  private env: any;
  private state: RoomState;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sockets = new Map<WebSocket, { role: string; id: string }>();

  constructor(ctx: DurableObjectState, env: any) {
    this.ctx = ctx;
    this.env = env;
    this.state = {
      code: "",
      phase: "lobby",
      players: {},
      hostToken: null,
      quiz: null,
      questionIndex: -1,
      questionStartedAt: 0,
      answers: {},
      grades: {},
      leaderboard: [],
    };
    ctx.blockConcurrencyWhile(async () => {
      const saved = await ctx.storage.get<RoomState>("state");
      if (saved?.code) this.state = saved;
      // Le code est injecté par le premier appel RPC (joinPlayer/hostJoin) —
      // idFromName ne permet pas de relire le nom depuis l'id.
    });
  }

  // ---------- Persistance ----------

  private async persist() {
    await this.ctx.storage.put("state", this.state);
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

  private snapshotFor(playerId?: string) {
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
        Math.max(0, (q.time || DEFAULT_QUESTION_TIME) * 1000 + ANSWER_GRACE_MS - elapsed));
      snap.answered_count = Object.keys(this.state.answers[q.id] || {}).length;
      snap.player_count = Object.keys(this.state.players).length;
    }
    if (this.state.phase === "review" && q) {
      snap.review = {
        index: this.state.questionIndex,
        total: snap.question_total,
        correct_count: this.state.quiz?.questions?.length
          ? Object.values(this.state.players).filter((p) => this.state.grades[q.id]?.[p.id]?.correct).length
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
        if (p && p.lastCorrect !== null) {
          snap.my_grade = { score: null, correct: p.lastCorrect, feedback: "" };
        }
      }
    }
    if (this.state.phase === "podium" || this.state.phase === "finished") {
      snap.podium = this.podium();
    }
    return snap;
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

  private async fetchQuiz() {
    if (this.state.quiz?.questions?.length) return this.state.quiz;
    const res = await this.env.MAIN_CLIENT.fetch("https://main-client-worker/api/quiz/fetch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: this.state.code, fetch_key: this.quizFetchKey }),
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok || !data?.quiz?.questions?.length) {
      throw new Error(data?.error || "Quiz introuvable côté compte.");
    }
    this.state.quiz = data.quiz;
    this.quizFetchKey = data.quiz.fetch_key;
    await this.persist();
    return this.state.quiz;
  }

  private quizFetchKey = "";

  private async gradeWritten(q: QuizQuestion, playerId: string, answer: string) {
    try {
      const res = await this.env.MAIN_CLIENT.fetch("https://main-client-worker/api/quiz/grade", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: this.state.code,
          fetch_key: this.quizFetchKey,
          question: {
            prompt: q.prompt, expected: q.expected, hint: q.hint,
          },
          answer,
        }),
      });
      const data: any = await res.json().catch(() => ({}));
      if (res.ok && typeof data?.score === "number") {
        this.state.grades[q.id] = this.state.grades[q.id] || {};
        this.state.grades[q.id][playerId] = {
          score: data.score,
          correct: !!data.correct,
          feedback: String(data.feedback || "").slice(0, 400),
        };
      }
    } catch { /* notation IA indisponible → 0 à la clôture */ }
    await this.persist();
  }

  // ---------- Notation ----------

  private scoreAnswer(q: QuizQuestion, answer: any, elapsedMs: number): { score: number; correct: boolean } {
    const time = (q.time || DEFAULT_QUESTION_TIME) * 1000;
    const speedBonus = Math.max(0, Math.round(500 * (1 - Math.min(elapsedMs, time) / time)));
    const base = 500 + speedBonus;
    const norm = (v: any) => String(v ?? "").trim().toLowerCase();

    if (q.type === "truefalse") {
      const ok = answer === true || answer === "true" || answer === "vrai";
      return { score: ok ? base : 0, correct: ok === !!q.correct };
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
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const q = this.currentQuestion();
    if (!q) return;
    // Attend les corrections IA des réponses rédigées (court délai max).
    const pending = Object.entries(this.state.answers[q.id] || {})
      .filter(([pid, a]) => q.type === "written" && typeof a === "string" && !(this.state.grades[q.id]?.[pid]));
    if (pending.length) {
      await Promise.race([
        Promise.all(pending.map(([pid, a]) => this.gradeWritten(q, pid, String(a)))),
        new Promise((r) => setTimeout(r, 12000)),
      ]);
    }
    // Attribution des points.
    const elapsed = Date.now() - this.state.questionStartedAt;
    for (const [pid, p] of Object.entries(this.state.players)) {
      const answered = this.state.answers[q.id]?.[pid];
      if (answered === undefined) { p.lastCorrect = false; continue; }
      let res: { score: number; correct: boolean };
      if (q.type === "written") {
        const g = this.state.grades[q.id]?.[pid];
        res = { score: Math.round(((g?.score ?? 0) / 100) * 1000), correct: !!g?.correct };
      } else {
        res = this.scoreAnswer(q, answered, elapsed);
      }
      p.score += res.score;
      p.streak = res.correct ? p.streak + 1 : 0;
      p.bestStreak = Math.max(p.bestStreak, p.streak);
      p.answered += 1;
      p.lastCorrect = res.correct;
    }
    this.state.leaderboard = this.leaderboard();
    this.state.phase = "review";
    await this.persist();
    // Chaque socket reçoit SON snapshot (les joueurs voient leur note).
    this.eachSocket((ws, meta) => {
      this.send(ws, { t: "review" });
      this.send(ws, this.snapshotFor(meta?.role === "player" ? meta.id : undefined));
    });
  }

  private async nextQuestion() {
    const qs = this.state.quiz?.questions || [];
    this.state.questionIndex += 1;
    if (this.state.questionIndex >= qs.length) {
      this.state.phase = "podium";
      await this.persist();
      this.broadcast({ t: "podium", podium: this.podium(), leaderboard: this.leaderboard() });
      this.broadcast({ t: "finished" }, "player");
      // La salle reste ouverte au podium ; le DO s'éteint quand plus personne
      // n'est connecté (hibernation) et l'état persisté expire avec le quiz.
      return;
    }
    const q = qs[this.state.questionIndex];
    this.state.answers[q.id] = {};
    this.state.phase = "question";
    this.state.questionStartedAt = Date.now();
    await this.persist();
    const timeMs = (q.time || DEFAULT_QUESTION_TIME) * 1000 + ANSWER_GRACE_MS;
    this.broadcast({
      t: "question_start",
      question: publicQuestion(q, this.state.questionIndex, qs.length, timeMs),
      players: Object.keys(this.state.players).length,
    });
    this.timer = setTimeout(() => { this.closeQuestion().catch(() => {}); }, timeMs);
  }

  // ---------- API HTTP (via index.ts) ----------

  private ensureCode(code: string) {
    if (!this.state.code && code) this.state.code = code;
  }

  async joinPlayer(pseudo: string, code = ""): Promise<any> {
    this.ensureCode(code);
    pseudo = String(pseudo || "").trim();
    if (!PSEUDO_RE.test(pseudo)) return { error: "pseudo_invalid" };
    if (this.state.phase !== "lobby" && this.state.phase !== "finished") {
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
    await this.fetchQuiz().catch(() => null);
    if (!this.state.quiz || this.state.quiz.fetch_key !== fetchKey) {
      return { error: "invalid_key" };
    }
    // fetchQuiz() envoie ce secret à main-client-worker pour charger le quiz.
    this.quizFetchKey = fetchKey;
    const token = `${crypto.randomUUID()}${crypto.randomUUID()}`;
    this.state.hostToken = token;
    await this.persist();
    return { host_token: token, title: this.state.quiz.title, questions_count: this.state.quiz.questions.length };
  }

  async httpState(token: string, role: string): Promise<any> {
    if (role === "host") {
      if (!this.state.hostToken || this.state.hostToken !== token) return { error: "unauthorized" };
      return { snapshot: this.snapshotFor() };
    }
    const player = Object.values(this.state.players).find((p) => p.token === token);
    if (!player) return { error: "unauthorized" };
    return { snapshot: this.snapshotFor(player.id) };
  }

  // ---------- WebSocket ----------

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/ws") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      const token = url.searchParams.get("token") || "";
      const role = url.searchParams.get("role") || "";
      let id = "";
      if (role === "host") {
        if (!this.state.hostToken || this.state.hostToken !== token) {
          return new Response("unauthorized", { status: 401 });
        }
        id = "host";
      } else {
        const player = Object.values(this.state.players).find((p) => p.token === token);
        if (!player) return new Response("unauthorized", { status: 401 });
        id = player.id;
      }
      this.ctx.acceptWebSocket(server);
      const meta = { role, id };
      // Hibernation API : l'attachement survit à la mise en veille du DO,
      // la map `sockets` non — on sérialise le rôle/id sur le socket.
      try { server.serializeAttachment(JSON.stringify(meta)); } catch { /* noop */ }
      this.sockets.set(server, meta);
      // Snapshot immédiat à la connexion.
      this.send(server, role === "host" ? this.snapshotFor() : this.snapshotFor(id));
      if (role !== "host") this.send(server, this.lobbyPayload());
      return new Response(null, { status: 101, webSocket: client });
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
    if (!meta) return;

    if (meta.role === "host") {
      if (msg.t === "start" && this.state.phase === "lobby") {
        try {
          await this.fetchQuiz();
          this.state.questionIndex = -1;
          this.nextQuestion().catch(() => {});
        } catch (e: any) {
          this.send(ws, { t: "error", error: e?.message || "Quiz indisponible." });
        }
      } else if (msg.t === "next" && this.state.phase === "review") {
        this.nextQuestion().catch(() => {});
      } else if (msg.t === "kick" && typeof msg.player_id === "string") {
        const p = this.state.players[msg.player_id];
        if (p) {
          delete this.state.players[msg.player_id];
          this.persist();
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
    if (msg.t === "answer" && this.state.phase === "question") {
      const q = this.currentQuestion();
      const player = this.state.players[meta.id];
      if (!q || !player) return;
      const qid = String(q.id);
      this.state.answers[qid] = this.state.answers[qid] || {};
      if (this.state.answers[qid][meta.id] !== undefined) return; // une seule réponse
      // Validation par type.
      let ok = true;
      if (q.type === "choice") ok = Number.isInteger(Number(msg.answer)) && msg.answer >= 0 && msg.answer < (q.options?.length || 0);
      else if (q.type === "multi") ok = Array.isArray(msg.answer) && msg.answer.every((i) => Number.isInteger(Number(i)));
      else if (q.type === "truefalse") ok = msg.answer === true || msg.answer === false || msg.answer === "true" || msg.answer === "false" || msg.answer === "vrai" || msg.answer === "faux";
      else if (q.type === "written") ok = typeof msg.answer === "string" && msg.answer.trim().length > 0 && msg.answer.length <= 4000;
      if (!ok) return;
      this.state.answers[qid][meta.id] = q.type === "truefalse"
        ? (msg.answer === "vrai" || msg.answer === "true" ? true : msg.answer === "faux" || msg.answer === "false" ? false : !!msg.answer)
        : msg.answer;
      // Réponses rédigées → correction IA en arrière-plan.
      if (q.type === "written") {
        const pid = meta.id;
        this.gradeWritten(q, pid, String(msg.answer)).catch(() => {});
      }
      // Tous ont répondu → clôture anticipée.
      const total = Object.keys(this.state.players).length;
      const done = Object.keys(this.state.answers[qid]).length;
      if (total > 0 && done >= total) {
        this.closeQuestion().catch(() => {});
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
