(() => {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  let code = params.get("code") || "", fetchKey = new URLSearchParams(location.hash.slice(1)).get("key") || "";
  if (location.hash || params.has("key")) {
    params.delete("key");
    history.replaceState(null,"",location.pathname+"?"+params);
  }
  let timerInt = null;

  if (code) $("hCode").value = code;
  if (fetchKey) $("hKey").value = fetchKey;

  const show = (id) => ["authScreen","lobbyScreen","qScreen","reviewScreen","podiumScreen"].forEach((s) => $(s).classList.toggle("hidden", s !== id));
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
  function renderLumaComment(id, message) {
    const box = $(id);
    const value = typeof message === "string" ? message.trim() : "";
    box.classList.toggle("hidden", !value);
    box.querySelector(".luma-comment-text").textContent = value;
  }

  $("hostBtn").onclick = async () => {
    code = $("hCode").value.trim(); fetchKey = $("hKey").value.trim();
    $("hostErr").textContent = "";
    if (!/^\d{6}$/.test(code) || !fetchKey) { $("hostErr").textContent = "Code et clé requis."; return; }
    $("hostBtn").disabled = true; $("hostBtn").textContent = "Connexion…";
    try {
      const res = await fetch("/api/games/host", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, fetch_key: fetchKey }),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        $("hostErr").textContent = data.error === "invalid_key" ? "Clé invalide pour ce code." : (data.error || "Connexion refusée.");
        $("hostBtn").disabled = false; $("hostBtn").textContent = "Ouvrir";
        return;
      }
      $("hKey").value = "";
      fetchKey = "";
      history.replaceState(null, "", location.pathname + "?code=" + code);
      $("quizTitle").textContent = data.title || "Quiz";
      room.connect({code, token: data.host_token, title: data.title});
    } catch {
      $("hostErr").textContent = "Serveur injoignable.";
      $("hostBtn").disabled = false; $("hostBtn").textContent = "Ouvrir";
    }
  };

  const room = roomConnection("host", onMsg, reason => {
    clearInterval(timerInt);
    show("authScreen");
    $("hostBtn").disabled = false;
    $("hostBtn").textContent = "Ouvrir";
    $("hostErr").textContent = reason === 4002 ? "La salle a été ouverte dans un autre onglet."
      : reason === 1006 ? "Connexion interrompue. Rechargez la page pour réessayer."
      : "La session a expiré. Rouvrez la salle depuis Lumaris.";
  });

  function onMsg(m) {
    if (m.t === "state") renderSnapshot(m);
    else if (m.t === "lobby") renderLobby(m);
    else if (m.t === "question_start") renderQuestion(m.question, m.players);
    else if (m.t === "progress") { $("ansPill").textContent = m.answered; $("totPill").textContent = m.total; }
    else if (m.t === "review") { /* snapshot suit */ }
    else if (m.t === "podium") renderPodium(m);
    else if (m.t === "finished") {}
    else if (m.t === "error") alert(m.error || "Erreur");
  }

  function renderLobby(m) {
    show("lobbyScreen");
    const activeCode = m.code || code;
    $("lobbyCode").textContent = activeCode;
    const joinSelf = $("hostJoinLink");
    joinSelf.href = `/?code=${encodeURIComponent(activeCode)}`;
    joinSelf.classList.remove("hidden");
    const players = m.players || [];
    $("playerCount").textContent = players.length;
    const reportEnabled = m.knowledge_report_enabled === true;
    $("reportTargetPanel").classList.toggle("hidden", !reportEnabled);
    $("reportAll").checked = m.report_targets_all !== false;
    $("playerList").innerHTML = players.map((p) =>
      `<div class="prow">${reportEnabled
        ? `<label class="report-target-item"><input type="checkbox" data-report-target="${esc(p.id)}" ${p.report_selected !== false ? "checked" : ""}><span>${esc(p.pseudo)}</span></label>`
        : `<span>${esc(p.pseudo)}</span>`}<button class="ghost" data-kick="${esc(p.id)}" aria-label="Retirer ${esc(p.pseudo)}">✕</button></div>`).join("") ||
      `<div class="prow"><span style="color:var(--muted)">En attente de joueurs…</span></div>`;
    document.querySelectorAll("[data-kick]").forEach((b) => b.onclick = () => send({ t: "kick", player_id: b.dataset.kick }));
    $("reportAll").onchange = () => {
      const all = $("reportAll").checked;
      if (!all) document.querySelectorAll("[data-report-target]").forEach((input) => { input.checked = false; });
      send(all
        ? { t: "report_targets", all: true }
        : { t: "report_targets", all: false, player_ids: [] });
    };
    document.querySelectorAll("[data-report-target]").forEach((input) => input.onchange = () => {
      const selected = [...document.querySelectorAll("[data-report-target]:checked")].map((item) => item.dataset.reportTarget);
      const all = players.length > 0 && selected.length === players.length;
      $("reportAll").checked = all;
      send({ t: "report_targets", all, player_ids: selected });
    });
    $("startBtn").disabled = !players.length;
  }

  $("startBtn").onclick = () => send({ t: "start" });
  $("nextBtn").onclick = () => send({ t: "next" });

  function renderSnapshot(s) {
    if (s.phase === "lobby") renderLobby(s);
    else if (s.phase === "question" && s.question) renderQuestion(s.question, s.players?.length || 0, s.answered_count);
    else if (s.phase === "review") renderReview(s);
    else if (s.phase === "podium" || s.phase === "finished") renderPodium({ podium: s.podium, leaderboard: s.leaderboard, luma_comment: s.luma_comment });
  }

  function renderQuestion(q, totalPlayers, answeredCount) {
    show("qScreen");
    $("qCounter").textContent = `Question ${q.index + 1}/${q.total}`;
    $("qPrompt").textContent = q.prompt;
    $("ansPill").textContent = answeredCount ?? 0;
    $("totPill").textContent = totalPlayers ?? "?";
    const body = $("qOpts"); body.innerHTML = "";
    if (q.type === "choice" || q.type === "multi") {
      (q.options || []).forEach((o, i) => {
        const d = document.createElement("div");
        d.className = "opt";
        d.innerHTML = `<span class="k">${String.fromCharCode(65 + i)}</span><span>${esc(o)}</span>`;
        body.appendChild(d);
      });
    } else if (q.type === "truefalse") {
      ["Vrai", "Faux"].forEach((t) => {
        const d = document.createElement("div");
        d.className = "opt"; d.innerHTML = `<span>${t}</span>`;
        body.appendChild(d);
      });
    } else {
      const d = document.createElement("div");
      d.className = "opt"; d.innerHTML = `<span>✍️ Réponse rédigée — corrigée par IA</span>`;
      body.appendChild(d);
    }
    const total = (q.time_left ?? q.time ?? 20) * 1000, t0 = Date.now();
    clearInterval(timerInt);
    timerInt = setInterval(() => {
      const left = Math.max(0, total - (Date.now() - t0));
      $("timerFill").style.width = (total ? left / total * 100 : 0) + "%";
      if (left <= 0) clearInterval(timerInt);
    }, 100);
  }

  function boardRows(board) {
    return (board || []).map((p, i) =>
      `<tr class="${i < 3 ? "top" : ""}"><td>${i + 1}</td><td>${esc(p.pseudo)}</td><td>${p.score}</td><td>${p.streak || 0}🔥</td></tr>`).join("");
  }
  function renderReview(s) {
    show("reviewScreen");
    renderLumaComment("reviewLuma", s.luma_comment);
    const players = s.players || [];
    const correct = players.filter((p) => p.last_correct === true).length;
    $("rBoard").innerHTML = `<tr><th>#</th><th>Joueur</th><th>Score</th><th>Série</th></tr>` +
      players.slice().sort((a, b) => b.score - a.score).map((p, i) =>
        `<tr class="${i < 3 ? "top" : ""}"><td>${i + 1}</td><td>${esc(p.pseudo)}${p.last_correct === true ? " ✅" : p.last_correct === false ? " ❌" : ""}</td><td>${p.score}</td><td>${p.streak || 0}🔥</td></tr>`).join("") +
      `<tr><td colspan="4" style="color:var(--muted);font-size:.85rem;padding-top:12px">${correct}/${players.length} bonne(s) réponse(s)</td></tr>`;
  }

  function renderPodium(m) {
    show("podiumScreen");
    renderLumaComment("podiumLuma", m.luma_comment);
    const medals = ["🥇","🥈","🥉"];
    $("podium").innerHTML = (m.podium || []).map((p) =>
      `<div class="p"><div class="medal">${medals[p.rank - 1] || "•"}</div><div class="pname">${esc(p.pseudo)}</div><div class="pscore">${p.score} pts</div></div>`).join("");
    $("finalBoard").innerHTML = `<tr><th>#</th><th>Joueur</th><th>Score</th><th>Record</th></tr>` + boardRows(m.leaderboard);
  }

  if (code && fetchKey) {
    history.replaceState(null, "", location.pathname + "?code=" + encodeURIComponent(code));
    $("hostBtn").click();
  } else if (code) {
    room.restore(code, entry => {
      $("quizTitle").textContent = entry.title || "Quiz";
      $("hostBtn").disabled = true;
      $("hostBtn").textContent = "Reconnexion…";
    });
  }

  function send(o) { room.send(o); }
})();
