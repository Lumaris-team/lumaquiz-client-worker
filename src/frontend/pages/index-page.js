(() => {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const handoff = new URLSearchParams(location.hash.slice(1));
  let playerId = null;
  let currentQ = null, timerInt = null, qStartTs = 0;
  const nativeFeedback = { quizCompleted: false, reviewedQuestions: new Set() };

  if (params.get("code")) $("code").value = params.get("code");
  $("pseudo").value = handoff.get("pseudo") || params.get("pseudo") || "";

  const show = (id) => ["joinScreen","lobbyScreen","gameScreen","reviewScreen","podiumScreen"].forEach((s) => $(s).classList.toggle("hidden", s !== id));

  const room = roomConnection("player", onMsg, reason => {
    clearInterval(timerInt);
    show("joinScreen");
    $("joinErr").textContent = reason === 4000 ? "L’hôte vous a retiré de la partie."
      : reason === 1006 ? "Connexion interrompue. Rechargez la page pour reprendre la partie."
      : "Votre place a expiré. Vérifiez le code avec l’hôte.";
    $("joinBtn").disabled = false;
    $("joinBtn").textContent = "Rejoindre";
  });

  $("joinBtn").onclick = async () => {
    const pseudo = $("pseudo").value.trim(), code = $("code").value.trim();
    $("joinErr").textContent = "";
    if (!pseudo || !/^\d{6}$/.test(code)) { $("joinErr").textContent = "Pseudo et code à 6 chiffres requis."; return; }
    $("joinBtn").disabled = true; $("joinBtn").textContent = "Connexion…";
    try {
      const res = await fetch("/api/games/join", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, pseudo }),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        const msgs = { quiz_not_found:"Partie introuvable ou expirée.", unavailable:"La partie est momentanément indisponible.", pseudo_invalid:"Pseudo invalide (1-20 caractères).", pseudo_taken:"Ce pseudo est déjà pris.", game_started:"La partie a déjà commencé.", room_full:"Salle pleine (50 joueurs max).", code_invalid:"Code invalide." };
        $("joinErr").textContent = msgs[data.error] || data.error || "Rejoindre impossible.";
        $("joinBtn").disabled = false; $("joinBtn").textContent = "Rejoindre";
        return;
      }
      playerId = data.player_id;
      history.replaceState(null, "", location.pathname + "?code=" + code);
      room.connect({ code, pseudo, id: playerId, token: data.player_token });
    } catch (e) {
      $("joinErr").textContent = "Serveur injoignable.";
      $("joinBtn").disabled = false; $("joinBtn").textContent = "Rejoindre";
    }
  };

  for (const id of ["pseudo", "code"]) {
    $(id).addEventListener("keydown", event => { if (event.key === "Enter") $("joinBtn").click(); });
  }
  const autoJoin = handoff.get("join") === "1" && $("pseudo").value && $("code").value;
  if (autoJoin) history.replaceState(null, "", location.pathname + location.search);
  const resumed = room.restore($("code").value, entry => {
    $("pseudo").value = entry.pseudo;
    playerId = entry.id;
    $("joinBtn").disabled = true;
    $("joinBtn").textContent = "Reconnexion…";
  });
  if (!resumed && autoJoin) $("joinBtn").click();

  function onMsg(m) {
    if (m.t === "lobby") renderLobby(m);
    else if (m.t === "state") renderSnapshot(m);
    else if (m.t === "question_start") renderQuestion(m.question);
    else if (m.t === "review") { /* snapshot suit */ }
    else if (m.t === "podium") renderPodium(m);
    else if (m.t === "knowledge_report") renderKnowledgeReport(m.knowledge_report);
    else if (m.t === "finished") { /* podium déjà affiché */ }
    else if (m.t === "error") { $("joinErr").textContent = m.error; }
  }

  function renderLobby(m) {
    show("lobbyScreen");
    $("lobbyCode").textContent = m.code || $("code").value;
    $("lobbyList").innerHTML = (m.players || []).map((p) =>
      `<div class="lobby-row"><span class="dot"></span>${esc(p.pseudo)}</div>`).join("") ||
      `<div class="waiting">Sois le premier à rejoindre !</div>`;
  }

  function renderSnapshot(s) {
    if (s.phase === "lobby") renderLobby({ code: s.code, players: s.players });
    else if (s.phase === "question" && s.question) {
      renderQuestion(s.question);
      answered = !!s.answered;
      if (answered) $("qCount").textContent = "Réponse envoyée ✓";
    }
    else if (s.phase === "review") renderReview(s);
    else if (s.phase === "podium" || s.phase === "finished") renderPodium({ podium: s.podium, leaderboard: s.leaderboard, luma_comment: s.luma_comment, knowledge_report: s.knowledge_report });
  }

  function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c])); }
  function renderLumaComment(id, message) {
    const box = $(id);
    const value = typeof message === "string" ? message.trim() : "";
    box.classList.toggle("hidden", !value);
    box.querySelector(".luma-comment-text").textContent = value;
  }
  function renderKnowledgeReport(report) {
    const box = $("knowledgeReport");
    const state = box.querySelector(".report-status");
    const status = report?.status;
    box.classList.toggle("hidden", !report || !["queued", "running", "ready", "failed"].includes(status));
    if (status === "ready" && typeof report.report === "string" && report.report.trim()) {
      state.textContent = report.report.trim();
    } else if (status === "failed") {
      state.textContent = "Le bilan n’a pas pu être préparé. Tu peux reprendre les questions à revoir depuis les corrections de la partie.";
    } else {
      state.textContent = "Luma prépare ton bilan à partir de tes réponses…";
    }
  }

  // ---------- Question ----------
  let answered = false;
  function renderQuestion(q) {
    currentQ = q; answered = false;
    $("qCount").textContent = "";
    show("gameScreen");
    $("qCounter").textContent = `Question ${q.index + 1}/${q.total}`;
    $("qScore").textContent = "";
    $("qPrompt").textContent = q.prompt;
    const body = $("qBody"); body.innerHTML = "";
    qStartTs = Date.now();
    startTimer(q.time_left ?? q.time ?? 20);

    if (q.type === "choice" || q.type === "multi") {
      (q.options || []).forEach((opt, i) => {
        const b = document.createElement("button");
        b.className = "opt";
        b.innerHTML = `<span class="k">${String.fromCharCode(65 + i)}</span><span>${esc(opt)}</span>`;
        b.onclick = () => {
          if (answered) return;
          if (q.type === "choice") { answered = true; document.querySelectorAll(".opt").forEach((x) => x.classList.remove("sel")); b.classList.add("sel"); sendAnswer(i); }
          else { b.classList.toggle("sel"); }
        };
        body.appendChild(b);
      });
      if (q.type === "multi") {
        const go = document.createElement("button");
        go.textContent = "Valider ma sélection";
        go.onclick = () => {
          if (answered) return;
          const sel = [...body.querySelectorAll(".opt.sel")].map((x) => [...body.children].indexOf(x));
          if (!sel.length) return;
          answered = true; sendAnswer(sel);
        };
        body.appendChild(go);
      }
    } else if (q.type === "truefalse") {
      const row = document.createElement("div"); row.className = "tf-row";
      [["Vrai", true], ["Faux", false]].forEach(([label, val]) => {
        const b = document.createElement("button");
        b.className = "opt tf"; b.innerHTML = `<span>${label}</span>`;
        b.onclick = () => { if (answered) return; answered = true; document.querySelectorAll(".tf").forEach((x) => x.classList.remove("sel")); b.classList.add("sel"); sendAnswer(val); };
        row.appendChild(b);
      });
      body.appendChild(row);
    } else {
      const ta = document.createElement("textarea");
      ta.id = "writtenAnswer"; ta.maxLength = 4000; ta.placeholder = "Ta réponse…";
      body.appendChild(ta);
      const go = document.createElement("button");
      go.textContent = "Envoyer";
      go.onclick = () => {
        if (answered) return;
        const v = ta.value.trim(); if (!v) return;
        answered = true; sendAnswer(v);
      };
      body.appendChild(go);
    }
  }

  function sendAnswer(a) {
    if (!room.send({ t: "answer", answer: a, index: currentQ.index })) {
      answered = false;
      $("qCount").textContent = "Reconnexion en cours… Réessayez.";
      return;
    }
    $("qCount").textContent = "Réponse envoyée ✓";
  }

  function startTimer(seconds) {
    clearInterval(timerInt);
    const total = seconds * 1000;
    const tick = () => {
      const left = Math.max(0, total - (Date.now() - qStartTs));
      $("timerFill").style.width = (total ? left / total * 100 : 0) + "%";
      if (left <= 0) clearInterval(timerInt);
    };
    timerInt = setInterval(tick, 100); tick();
  }

  // ---------- Review / podium ----------
  function boardRows(board, meId) {
    return (board || []).map((p, i) =>
      `<tr class="${p.id === meId ? "me" : ""}"><td>${i + 1}</td><td>${esc(p.pseudo)}</td><td>${p.score}</td></tr>`).join("");
  }
  function renderReview(s) {
    show("reviewScreen");
    renderLumaComment("reviewLuma", s.luma_comment);
    const g = s.my_grade;
    if (typeof g?.correct === "boolean" && !nativeFeedback.reviewedQuestions.has(s.question_index)) {
      nativeFeedback.reviewedQuestions.add(s.question_index);
      window.webkit?.messageHandlers?.lumarisHaptics?.postMessage(g.correct ? "answerCorrect" : "answerIncorrect");
    }
    if (g) {
      $("rScore").textContent = g.correct ? "✓" : "✗";
      $("rScore").style.color = g.correct ? "var(--ok)" : "var(--bad)";
      $("rLabel").textContent = g.correct ? "Correct" : "À revoir";
      $("rFeedback").textContent = g.feedback || "";
    } else {
      $("rScore").textContent = "–"; $("rScore").style.color = "";
      $("rLabel").textContent = "Pas de réponse";
      $("rFeedback").textContent = "";
    }
    $("rBoard").innerHTML = `<tr><th>#</th><th>Joueur</th><th>Score</th></tr>` + boardRows(s.leaderboard, playerId);
  }
  function renderPodium(m) {
    show("podiumScreen");
    renderLumaComment("podiumLuma", m.luma_comment);
    renderKnowledgeReport(m.knowledge_report);
    if (!nativeFeedback.quizCompleted) {
      nativeFeedback.quizCompleted = true;
      window.webkit?.messageHandlers?.lumarisHaptics?.postMessage("quizCompleted");
    }
    const medals = ["🥇","🥈","🥉"];
    $("podium").innerHTML = (m.podium || []).map((p) =>
      `<div class="p"><div class="medal">${medals[p.rank - 1] || "•"}</div><div class="pname">${esc(p.pseudo)}</div><div class="pscore">${p.score} pts</div></div>`).join("");
    $("finalBoard").innerHTML = `<tr><th>#</th><th>Joueur</th><th>Score</th></tr>` + boardRows(m.leaderboard, playerId);
  }
})();
