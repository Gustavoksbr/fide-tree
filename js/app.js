import { Chess } from "./vendor/chess.js";
import { Board } from "./board.js";
import { splitPgn, parseHeaders, movetext, sanTokens, normDate, resultScore, normName, nameScore } from "./pgn.js";
import { buildTree, ensurePath, fenKey, performance } from "./tree.js";
import * as API from "./api.js";

/* =================================================================== state */
const S = {
  fideId: null,
  player: null, // dados FIDE (lichess)
  aliases: new Set(),
  nameOverride: "",
  tournaments: new Map(), // tnr -> {...}
  games: [],
  gameKeys: new Map(),
  filters: {
    color: "w",
    tc: { standard: true, rapid: true, blitz: true, unknown: true },
    from: "",
    to: "",
    oppMin: "",
    oppMax: "",
    onlyFide: false,
    maxPly: 30,
    tnrs: null, // Set de torneios selecionados (null = todos)
  },
  line: [],
  ply: 0,
  tree: new Map(),
  filtered: [],
  tab: "user",
  gameMode: null, // id da partida carregada
  busy: false,
  abort: null,
  openings: {},
  sort: { key: "n", dir: -1 },
};
let nextId = 1;
const CACHE_VERSION = 5; // aumente quando a forma de buscar/interpretar mudar

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const pct = (x, n) => (n ? Math.round((100 * x) / n) : 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ================================================================= chess */
const chess = new Chess();
function positionAt(ply) {
  chess.reset();
  let last = null;
  for (let i = 0; i < ply; i++) {
    const m = chess.move(S.line[i]);
    last = m;
  }
  return last;
}

const board = new Board($("#board"), {
  onOrientation: (o) => {
    const ranks = o === "w" ? "87654321" : "12345678";
    const files = o === "w" ? "ABCDEFGH" : "HGFEDCBA";
    $("#ranks").innerHTML = [...ranks].map((r) => `<span>${r}</span>`).join("");
    $("#files").innerHTML = [...files].map((f) => `<span>${f}</span>`).join("");
  },
  turn: () => chess.turn(),
  legalMoves: (sq) => chess.moves({ square: sq, verbose: true }).map((m) => m.to),
  onMove: (from, to) => {
    const piece = chess.get(from);
    const promo = piece && piece.type === "p" && (to[1] === "8" || to[1] === "1") ? "q" : undefined;
    let mv;
    try {
      mv = chess.move({ from, to, promotion: promo });
    } catch {
      return false;
    }
    if (!mv) return false;
    chess.undo();
    playSan(mv.san);
    return true;
  },
});

function playSan(san) {
  if (S.line[S.ply] === san) S.ply++;
  else {
    S.line = S.line.slice(0, S.ply);
    S.line.push(san);
    S.ply++;
    S.gameMode = null;
  }
  update();
}
function goto(ply) {
  S.ply = Math.max(0, Math.min(S.line.length, ply));
  update();
}

/* ============================================================ status/log */
function status(msg, kind = "") {
  const el = $("#status");
  el.className = "status " + kind;
  el.innerHTML = msg;
  if (S.busy) {
    const tmp = document.createElement("div");
    tmp.innerHTML = msg;
    tmp.querySelectorAll("button").forEach((b) => b.remove());
    updateLoading(tmp.textContent.trim() + (S.games.length ? ` · ${S.games.length} partida(s)` : ""));
  }
}
function progress(done, total) {
  const bar = $("#progress");
  if (!total) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  bar.firstElementChild.style.width = `${(100 * done) / total}%`;
}

/* ======================================================= game ingestion */
function classifyTc(g, t) {
  if (t && t.tcOverride) return t.tcOverride;
  if (t && t.kind) return t.kind;
  const ev = `${g.event} ${t ? t.name : ""}`.toLowerCase();
  if (/blitz|rel[aâ]mpago|lampo|bullet|blic|блиц/.test(ev)) return "blitz";
  if (/rapid|r[aá]pid|schnell|activo|active|semirr[aá]pid|быстр/.test(ev)) return "rapid";
  const tc = g.h.TimeControl;
  if (tc && /^\d+/.test(tc)) {
    const base = parseInt(tc, 10);
    const inc = parseInt((tc.split("+")[1] || "0"), 10);
    const total = base + 40 * inc; // segundos
    if (total < 600) return "blitz";
    if (total < 3600) return "rapid";
    return "standard";
  }
  if (t && t.kindGuess) return t.kindGuess;
  return "unknown";
}

function detectColor(g) {
  const h = g.h;
  const id = String(S.fideId || "");
  const wid = h.WhiteFideId || h.WhiteFIDEId || h.WhiteFideID || "";
  const bid = h.BlackFideId || h.BlackFIDEId || h.BlackFideID || "";
  if (id && wid === id) return "w";
  if (id && bid === id) return "b";
  const aliases = [...S.aliases];
  if (S.nameOverride) aliases.unshift(S.nameOverride);
  const sw = nameScore(g.white, aliases);
  const sb = nameScore(g.black, aliases);
  if (sw === sb) return null;
  if (Math.max(sw, sb) < 2) return null;
  return sw > sb ? "w" : "b";
}

function finalizeGame(g) {
  const o = g.override || {};
  g.color = o.color || detectColor(g);
  g.result = o.result || g.h.Result || "*";
  g.score = g.color ? resultScore(g.result, g.color) : null;
  g.oppName = g.color === "w" ? g.black : g.color === "b" ? g.white : "";
  g.oppElo = g.color === "w" ? g.blackElo : g.color === "b" ? g.whiteElo : null;
  g.myElo = g.color === "w" ? g.whiteElo : g.color === "b" ? g.blackElo : null;
  const t = g.tnr ? S.tournaments.get(g.tnr) : null;
  g.tc = classifyTc(g, t);
}

function tokenSet(s) {
  return new Set(normName(s).replace(/,/g, " ").split(" ").filter((x) => x.length > 1));
}
function matchTournament(event, date) {
  if (!event) return null;
  const ev = tokenSet(event);
  let best = null;
  let bestScore = 0;
  for (const t of S.tournaments.values()) {
    if (t.src === "lichess") continue;
    const tn = tokenSet(t.name);
    if (!tn.size) continue;
    let inter = 0;
    for (const x of ev) if (tn.has(x)) inter++;
    let score = inter / Math.max(1, new Set([...ev, ...tn]).size);
    if (normName(t.name) === normName(event)) score += 1;
    if (date && t.date) {
      const dd = Math.abs(new Date(date.length === 4 ? date + "-06-30" : date) - new Date(t.date)) / 864e5;
      if (dd < 20) score += 0.3;
      else if (dd > 400) score -= 0.4;
    }
    if (score > bestScore) {
      bestScore = score;
      best = t;
    }
  }
  return bestScore >= 0.45 ? best : null;
}

function surname(n) {
  const x = normName(n);
  return (x.includes(",") ? x.split(",")[0] : x.split(" ").slice(-1)[0] || "").trim();
}

/** Adiciona partidas de um texto PGN. Retorna quantas eram novas. */
function ingestPgn(text, { tnr = null, source = "chess-results", override = null, crId = null } = {}) {
  let added = 0;
  S.lastDup = 0;
  for (const chunk of splitPgn(text)) {
    const h = parseHeaders(chunk);
    const moves = sanTokens(movetext(chunk));
    if (!moves.length) continue;
    if ((h.Variant && !/^(standard|chess)$/i.test(h.Variant)) || h.SetUp === "1" || h.FEN) continue; // 960/Freestyle etc.
    const g = {
      id: nextId++,
      h,
      raw: chunk,
      moves,
      white: h.White || "?",
      black: h.Black || "?",
      result: h.Result || "*",
      date: normDate(h.Date) || normDate(h.EventDate),
      event: h.Event || "",
      round: h.Round || "",
      whiteElo: parseInt(h.WhiteElo, 10) || null,
      blackElo: parseInt(h.BlackElo, 10) || null,
      eco: h.ECO || "",
      source,
      tnr: tnr || null,
      override: override || null,
      crId: crId || null,
    };
    if (!g.tnr) {
      const t = matchTournament(g.event, g.date);
      if (t) g.tnr = t.tnr;
    }
    if (!g.date && g.tnr) g.date = S.tournaments.get(g.tnr)?.date || "";
    // chave entre fontes (chess-results x Lichess): sobrenomes + 30 primeiros lances. A data só entra
    // em partidas curtas, porque a página de partida do chess-results não traz a data da rodada.
    const key = [moves.length >= 16 ? "" : g.date.slice(0, 4), `${surname(g.white)}~${surname(g.black)}`, moves.slice(0, 30).join("")].join("|");
    const dup = S.gameKeys.get(key);
    if (dup) {
      if (tnr && !dup.tnr) dup.tnr = tnr;
      S.lastDup++;
      continue;
    }
    S.gameKeys.set(key, g);
    g.key = key;
    finalizeGame(g);
    S.games.push(g);
    added++;
  }
  return added;
}

function refreshDerived() {
  for (const g of S.games) finalizeGame(g);
  // contagem por torneio
  const counts = new Map();
  for (const g of S.games) if (g.tnr) counts.set(g.tnr, (counts.get(g.tnr) || 0) + 1);
  for (const t of S.tournaments.values()) {
    const c = counts.get(t.tnr) || 0;
    t.count = c;
    if (c > 0) t.status = "ok";
  }
}

/* ================================================================ filters */
function applyFilters() {
  const f = S.filters;
  S.filtered = S.games.filter((g) => {
    if (g.color !== f.color) return false;
    if (!f.tc[g.tc]) return false;
    if (f.from && g.date && g.date < f.from) return false;
    if (f.to && g.date && g.date.slice(0, f.to.length) > f.to) return false;
    if (f.oppMin && (!g.oppElo || g.oppElo < +f.oppMin)) return false;
    if (f.oppMax && g.oppElo && g.oppElo > +f.oppMax) return false;
    if (f.onlyFide && g.tnr) {
      const t = S.tournaments.get(g.tnr);
      if (t && t.fideRated === false) return false;
    }
    if (f.tnrs && !f.tnrs.has(g.tnr || "-")) return false;
    return true;
  });
  S.tree = buildTree(S.filtered, f.maxPly);
}

/* ================================================================= render */
function currentKey() {
  return fenKey(chess.fen());
}

function openingName() {
  const c = new Chess();
  let name = null;
  for (let i = 0; i < S.ply; i++) {
    c.move(S.line[i]);
    const o = S.openings[fenKey(c.fen())];
    if (o) name = o;
  }
  return name;
}

function update({ rebuild = false } = {}) {
  if (rebuild) applyFilters();
  schedulePreviews();
  if (S.games.length && S.tab === "user" && !S.userTabPinned) S.tab = "moves";
  updateLoading(null);
  const last = positionAt(S.ply);
  board.setPosition(chess.fen(), last ? { from: last.from, to: last.to } : null);
  const node = S.tree.get(currentKey());
  // setas dos lances mais jogados
  if (node && $("#opt-arrows").checked) {
    const list = [...node.moves.values()].sort((a, b) => b.n - a.n);
    const max = list[0]?.n || 1;
    board.setArrows(
      list.slice(0, 5).map((m) => {
        const sc = m.n ? (m.w + m.d / 2) / m.n : 0.5;
        const color = sc >= 0.6 ? "rgba(46,160,67,.85)" : sc <= 0.4 ? "rgba(218,54,51,.8)" : "rgba(96,140,220,.85)";
        return { from: m.from, to: m.to, weight: 6 + (16 * m.n) / max, color, opacity: 0.35 + (0.5 * m.n) / max };
      })
    );
  } else board.setArrows([]);
  renderHistory();
  renderOpening();
  renderSummary();
  renderTab();
}

function renderOpening() {
  const o = openingName();
  $("#opening").innerHTML = o ? `<b>${esc(o[0])}</b> ${esc(o[1])}` : S.ply ? "&nbsp;" : "Posição inicial";
}

function renderHistory() {
  const el = $("#history");
  let html = "";
  for (let i = 0; i < S.line.length; i++) {
    if (i % 2 === 0) html += `<span class="mn">${i / 2 + 1}.</span>`;
    html += `<span class="mv${i + 1 === S.ply ? " cur" : ""}${i >= S.ply ? " future" : ""}" data-ply="${i + 1}">${esc(S.line[i])}</span>`;
  }
  el.innerHTML = html || `<span class="muted">Clique num lance da tabela ou mova as peças.</span>`;
  const cur = el.querySelector(".cur");
  if (cur) cur.scrollIntoView({ block: "nearest", inline: "nearest" });
  const g = S.gameMode ? S.games.find((x) => x.id === S.gameMode) : null;
  $("#game-banner").hidden = !g;
  if (g) {
    $("#game-banner").innerHTML = `<span>📄 ${esc(g.white)} – ${esc(g.black)} <b>${esc(g.result)}</b>${g.corrected ? ` <small class="fixnote">(corrigido pela ficha; PGN dizia ${esc(g.override.pgnResult)})</small>` : ""} · ${esc(g.event)} ${g.round ? "R" + esc(g.round) : ""}</span>
      <span>${(() => {
        const l = gameLink(g);
        return l ? `<a href="${esc(l.href)}" target="_blank" rel="noopener" title="${esc(l.title)}">Ver no ${esc(l.label)} ↗</a> · ` : "";
      })()}<a href="${lichessUrl(g)}" target="_blank" rel="noopener">Analisar no Lichess ↗</a> · <button class="link" id="close-game">fechar</button></span>`;
    $("#close-game").onclick = () => {
      S.gameMode = null;
      S.line = S.line.slice(0, S.ply);
      update();
    };
  }
}

function lichessUrl(g) {
  const pgn = `[White "${g.white}"]\n[Black "${g.black}"]\n[Result "${g.result}"]\n\n${g.moves.map((m, i) => (i % 2 ? "" : i / 2 + 1 + ". ") + m).join(" ")} ${g.result}`;
  return `https://lichess.org/analysis/pgn/${encodeURIComponent(pgn)}`;
}

function scoreBar(w, d, l, n) {
  if (!n) return `<div class="bar empty"></div>`;
  const pw = (100 * w) / n, pd = (100 * d) / n, pl = (100 * l) / n;
  const lab = (p) => (p >= 14 ? Math.round(p) + "%" : "");
  return `<div class="bar" title="Seus resultados: ${w} vitória(s), ${d} empate(s), ${l} derrota(s)"><span class="w" style="width:${pw}%">${lab(pw)}</span><span class="d" style="width:${pd}%">${lab(pd)}</span><span class="l" style="width:${pl}%">${lab(pl)}</span></div>`;
}

/** Barra no padrão do OpeningTree: branco = brancas vencem, cinza = empate, preto = pretas vencem. */
function boardBar(w, d, l, n, color) {
  if (!n) return `<div class="bar empty"></div>`;
  const ww = color === "w" ? w : l, bw = color === "w" ? l : w;
  const pw = (100 * ww) / n, pd = (100 * d) / n, pb = (100 * bw) / n;
  const lab = (p) => (p >= 14 ? Math.round(p) + "%" : "");
  return `<div class="bar board" title="Brancas venceram ${ww} · empates ${d} · pretas venceram ${bw}"><span class="bw" style="width:${pw}%">${lab(pw)}</span><span class="bd" style="width:${pd}%">${lab(pd)}</span><span class="bb" style="width:${pb}%">${lab(pb)}</span></div>`;
}

function renderSummary() {
  const n = S.filtered.length;
  const all = S.games.length;
  const unknown = S.games.filter((g) => !g.color).length;
  $("#count-chip").textContent = `${n} de ${all} partidas no filtro`;
  $("#unknown-chip").hidden = !unknown;
  $("#unknown-chip").textContent = `${unknown} sem cor identificada`;
}

function renderTab() {
  $$(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === S.tab));
  $$(".pane").forEach((p) => (p.hidden = p.id !== "pane-" + S.tab));
  ({ user: () => {}, moves: renderMoves, games: renderGames, report: renderReport, tournaments: renderTournaments, data: () => {} })[S.tab]();
}

function renderMoves() {
  const el = $("#pane-moves");
  if (!S.games.length) {
    el.innerHTML = emptyState();
    return;
  }
  const node = S.tree.get(currentKey());
  if (!node || !node.moves.size) {
    el.innerHTML = `<div class="empty">${node ? "Nenhuma partida continua a partir daqui (ou limite de profundidade)." : "Nenhuma partida chegou nesta posição com os filtros atuais."}</div>`;
    return;
  }
  const { key, dir } = S.sort;
  const rows = [...node.moves.values()].map((m) => ({
    ...m,
    sc: m.n ? (m.w + m.d / 2) / m.n : 0,
    avg: m.oppN ? Math.round(m.oppSum / m.oppN) : null,
  }));
  rows.sort((a, b) => {
    const va = a[key] ?? -1, vb = b[key] ?? -1;
    return va < vb ? -dir : va > vb ? dir : b.n - a.n;
  });
  const total = node.stats;
  const mover = chess.turn() === S.filters.color ? "Seus lances" : "Respostas dos adversários";
  const th = (k, label, cls = "") => `<th class="sortable ${cls}${S.sort.key === k ? " sorted" : ""}" data-sort="${k}">${label}${S.sort.key === k ? (dir < 0 ? " ▾" : " ▴") : ""}</th>`;
  el.innerHTML = `
    <div class="pane-head"><span>${mover}</span><span class="muted">${total.n} partida(s) nesta posição</span></div>
    <table class="moves">
      <thead><tr>${th("san", "Lance")}${th("n", "Jogos", "num")}<th title="Padrão do OpeningTree: brancas vencem / empate / pretas vencem">Brancas · Empate · Pretas</th>${th("sc", "Seus pts", "num")}${th("avg", "Adv.", "num")}${th("last", "Último", "num")}</tr></thead>
      <tbody>${rows
        .map(
          (m) => `<tr data-san="${esc(m.san)}" data-from="${m.from}" data-to="${m.to}">
          <td class="san">${esc(m.san)}</td>
          <td class="num">${m.n} <small class="muted">${pct(m.n, total.n)}%</small></td>
          <td>${boardBar(m.w, m.d, m.l, m.n, S.filters.color)}</td>
          <td class="num">${Math.round(m.sc * 100)}%</td>
          <td class="num">${m.avg ?? "–"}</td>
          <td class="num muted nowrap" title="${esc(m.last || "")}">${esc((m.last || "–").slice(0, 7))}</td></tr>`
        )
        .join("")}</tbody>
      <tfoot><tr><td>Σ</td><td class="num">${total.n}</td><td>${boardBar(total.w, total.d, total.l, total.n, S.filters.color)}</td>
        <td class="num">${pct(total.w + total.d / 2, total.n)}%</td>
        <td class="num">${total.oppN ? Math.round(total.oppSum / total.oppN) : "–"}</td>
        <td class="num">${perfBadge(total)}</td></tr></tfoot>
    </table>`;
  $$("tbody tr", el).forEach((tr) => {
    tr.onclick = () => playSan(tr.dataset.san);
    tr.onmouseenter = () => board.setHoverArrow({ from: tr.dataset.from, to: tr.dataset.to, color: "rgba(250,180,40,.9)" });
    tr.onmouseleave = () => board.setHoverArrow(null);
  });
  $$("th.sortable", el).forEach(
    (th) =>
      (th.onclick = () => {
        const k = th.dataset.sort;
        S.sort = { key: k, dir: S.sort.key === k ? -S.sort.dir : k === "san" ? 1 : -1 };
        renderMoves();
      })
  );
}

function perfBadge(st) {
  const p = performance(st.oppN ? st.oppSum / st.oppN : 0, st.w + st.d / 2, st.n);
  return p ? `<span title="Performance aproximada">perf ${p}</span>` : "";
}

function gameRow(g, nextSan) {
  const res = g.score === 1 ? "win" : g.score === 0 ? "loss" : g.score === 0.5 ? "draw" : "unk";
  const resTxt = { win: "V", loss: "D", draw: "E", unk: "?" }[res];
  const t = g.tnr ? S.tournaments.get(g.tnr) : null;
  return `<tr data-id="${g.id}">
    <td><span class="res ${res}">${resTxt}</span>${g.corrected ? `<span class="fix" title="Resultado corrigido pela ficha oficial do chess-results (o PGN dizia ${esc(g.override.pgnResult)})">✎</span>` : ""}</td>
    <td class="muted nowrap">${esc(g.date || "")}</td>
    <td><span class="dot-color ${g.color || "x"}"></span>${esc(g.oppName || `${g.white} – ${g.black}`)} ${g.oppElo ? `<small class="muted">(${g.oppElo})</small>` : ""}</td>
    <td class="ev">${esc(t ? t.name : g.event)} ${g.round ? `<small class="muted">R${esc(g.round)}</small>` : ""}</td>
    <td><span class="tc-badge ${g.tc}">${tcLabel(g.tc)}</span></td>
    <td class="san">${nextSan ? esc(nextSan) : ""}</td>
    <td class="nowrap">${(() => {
      const l = gameLink(g);
      return l ? `<a class="glink" href="${esc(l.href)}" target="_blank" rel="noopener" title="${esc(l.title)}">${esc(l.label)} ↗</a>` : "";
    })()}</td>
  </tr>`;
}

/** Link para a partida na fonte: chess-results (página da partida ou da rodada) ou Lichess. */
function gameLink(g) {
  if (g.h.GameURL && /^https:\/\/lichess\.org\//.test(g.h.GameURL)) return { href: g.h.GameURL, label: "Lichess", title: "Abrir a partida na transmissão do Lichess" };
  if (g.crId) return { href: `https://chess-results.com/PartieSuche.aspx?lan=1&art=36&id=${encodeURIComponent(g.crId)}`, label: "chess-results", title: "Abrir a partida no chess-results" };
  const t = g.tnr ? S.tournaments.get(g.tnr) : null;
  const rd = parseInt(g.round, 10);
  if (t && t.src !== "lichess" && /^\d+$/.test(String(t.tnr))) {
    if (rd) return { href: `https://chess-results.com/tnr${t.tnr}.aspx?lan=1&art=2&rd=${rd}`, label: "chess-results", title: `Emparceiramentos da rodada ${rd} no chess-results` };
    return { href: `https://chess-results.com/tnr${t.tnr}.aspx?lan=1`, label: "chess-results", title: "Página do torneio no chess-results" };
  }
  return null;
}

function tcLabel(tc) {
  return { standard: "Clássico", rapid: "Rápido", blitz: "Blitz", unknown: "?" }[tc] || tc;
}

function renderGames() {
  const el = $("#pane-games");
  if (!S.games.length) {
    el.innerHTML = emptyState();
    return;
  }
  const node = S.tree.get(currentKey());
  const ids = node ? new Set(node.stats.games) : new Set();
  const list = S.filtered.filter((g) => ids.has(g.id)).sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  const ply = S.ply;
  el.innerHTML = `
    <div class="pane-head"><span>${list.length} partida(s) passam por esta posição</span>
      <button class="btn small" id="dl-pos">Baixar PGN destas</button></div>
    <table class="games"><thead><tr><th></th><th>Data</th><th>Adversário</th><th>Torneio</th><th>Ritmo</th><th>Lance</th><th>Link</th></tr></thead>
    <tbody>${list.slice(0, 400).map((g) => gameRow(g, g.path[ply]?.san)).join("")}</tbody></table>
    ${list.length > 400 ? `<div class="muted pad">Mostrando 400 de ${list.length}.</div>` : ""}`;
  $$("tbody tr", el).forEach((tr) => (tr.onclick = (e) => {
    if (e.target.closest("a")) return; // o link abre em outra aba, sem carregar a partida
    loadGame(+tr.dataset.id);
  }));
  $("#dl-pos").onclick = () => downloadPgn(list, `fide-${S.fideId || "jogos"}-posicao.pgn`);
}

function loadGame(id) {
  const g = S.games.find((x) => x.id === id);
  if (!g) return;
  const c = new Chess();
  const valid = [];
  for (const m of g.moves) {
    try {
      valid.push(c.move(m).san);
    } catch {
      break;
    }
  }
  S.line = valid;
  S.gameMode = id;
  S.ply = Math.min(S.ply, S.line.length);
  update();
}

function renderReport() {
  const el = $("#pane-report");
  const gs = S.games.filter((g) => g.color);
  if (!gs.length) {
    el.innerHTML = emptyState();
    return;
  }
  const filtered = S.games.filter((g) => {
    const f = S.filters;
    return g.color && f.tc[g.tc] && (!f.from || !g.date || g.date >= f.from) && (!f.to || !g.date || g.date.slice(0, f.to.length) <= f.to);
  });
  const agg = (arr) => {
    const o = { n: 0, w: 0, d: 0, l: 0, oppSum: 0, oppN: 0 };
    for (const g of arr) {
      o.n++;
      if (g.score === 1) o.w++;
      else if (g.score === 0.5) o.d++;
      else if (g.score === 0) o.l++;
      if (g.oppElo) {
        o.oppSum += g.oppElo;
        o.oppN++;
      }
    }
    return o;
  };
  const line = (label, o) =>
    `<tr><td>${label}</td><td class="num">${o.n}</td><td>${scoreBar(o.w, o.d, o.l, o.n)}</td><td class="num">${pct(o.w + o.d / 2, o.n)}%</td><td class="num">${o.oppN ? Math.round(o.oppSum / o.oppN) : "–"}</td><td class="num">${perfBadge(o).replace(/<[^>]+>/g, "").replace("perf ", "") || "–"}</td></tr>`;
  const head = `<thead><tr><th></th><th class="num">Jogos</th><th>V / E / D</th><th class="num">Pts%</th><th class="num">Média adv.</th><th class="num">Perf.</th></tr></thead>`;

  const byColor = ["w", "b"].map((c) => line(c === "w" ? "Brancas" : "Pretas", agg(filtered.filter((g) => g.color === c)))).join("");
  const byTc = ["standard", "rapid", "blitz", "unknown"]
    .map((t) => [t, filtered.filter((g) => g.tc === t)])
    .filter(([, a]) => a.length)
    .map(([t, a]) => line(tcLabel(t), agg(a)))
    .join("");
  const years = {};
  for (const g of filtered) {
    const y = (g.date || "????").slice(0, 4);
    (years[y] ||= []).push(g);
  }
  const byYear = Object.keys(years)
    .sort()
    .reverse()
    .map((y) => line(y, agg(years[y])))
    .join("");

  // aberturas mais jogadas por cor (nome mais profundo até o lance 12)
  const openingsFor = (color) => {
    const map = new Map();
    for (const g of filtered.filter((x) => x.color === color)) {
      const path = ensurePath(g);
      let name = null;
      for (let i = 1; i <= Math.min(24, path.length); i++) {
        const k = i < path.length ? path[i].key : g.endKey;
        const o = S.openings[k];
        if (o) name = o;
      }
      const label = name ? `${name[0]} · ${name[1].split(":")[0]}` : g.eco ? g.eco : "Desconhecida";
      (map.get(label) || map.set(label, []).get(label)).push(g);
    }
    return [...map.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 10).map(([k, a]) => line(esc(k), agg(a))).join("");
  };

  // evolução do próprio rating (Elo do jogador nas partidas)
  const pts = filtered.filter((g) => g.myElo && g.date).sort((a, b) => a.date.localeCompare(b.date));
  const chart = ratingChart(pts);

  // rivais frequentes
  const opp = new Map();
  for (const g of filtered) (opp.get(g.oppName) || opp.set(g.oppName, []).get(g.oppName)).push(g);
  const rivals = [...opp.entries()].filter(([, a]) => a.length > 1).sort((a, b) => b[1].length - a[1].length).slice(0, 8).map(([k, a]) => line(esc(k), agg(a))).join("");

  const tot = agg(filtered);
  el.innerHTML = `
    <div class="cards">
      <div class="card"><div class="big">${tot.n}</div><div class="muted">partidas (ritmo/período do filtro)</div></div>
      <div class="card"><div class="big">${pct(tot.w + tot.d / 2, tot.n)}%</div><div class="muted">pontuação · ${tot.w}V ${tot.d}E ${tot.l}D</div></div>
      <div class="card"><div class="big">${tot.oppN ? Math.round(tot.oppSum / tot.oppN) : "–"}</div><div class="muted">média dos adversários</div></div>
      <div class="card"><div class="big">${performance(tot.oppN ? tot.oppSum / tot.oppN : 0, tot.w + tot.d / 2, tot.n) ?? "–"}</div><div class="muted">performance aprox.</div></div>
    </div>
    ${chart}
    <h3>Por cor</h3><table class="rep">${head}<tbody>${byColor}</tbody></table>
    <h3>Por ritmo</h3><table class="rep">${head}<tbody>${byTc}</tbody></table>
    <h3>Aberturas mais jogadas de Brancas</h3><table class="rep">${head}<tbody>${openingsFor("w")}</tbody></table>
    <h3>Aberturas mais jogadas de Pretas</h3><table class="rep">${head}<tbody>${openingsFor("b")}</tbody></table>
    ${rivals ? `<h3>Adversários frequentes</h3><table class="rep">${head}<tbody>${rivals}</tbody></table>` : ""}
    <h3>Por ano</h3><table class="rep">${head}<tbody>${byYear}</tbody></table>`;
}

function ratingChart(pts) {
  if (pts.length < 3) return "";
  const W = 640, H = 170, P = 30;
  const xs = pts.map((g) => new Date(g.date.length === 4 ? g.date + "-06-30" : g.date.length === 7 ? g.date + "-15" : g.date).getTime());
  const ys = pts.map((g) => g.myElo);
  const x0 = Math.min(...xs), x1 = Math.max(...xs) || x0 + 1;
  const y0 = Math.min(...ys) - 20, y1 = Math.max(...ys) + 20;
  const X = (x) => P + ((x - x0) / (x1 - x0 || 1)) * (W - P - 10);
  const Y = (y) => H - 20 - ((y - y0) / (y1 - y0 || 1)) * (H - 35);
  const d = pts.map((g, i) => `${i ? "L" : "M"}${X(xs[i]).toFixed(1)},${Y(ys[i]).toFixed(1)}`).join(" ");
  const yl = [y0 + 20, Math.round((y0 + y1) / 2), y1 - 20];
  return `<h3>Rating nas partidas (Elo registrado no PGN)</h3>
  <svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
    ${yl.map((y) => `<line x1="${P}" x2="${W - 10}" y1="${Y(y)}" y2="${Y(y)}" class="grid"/><text x="2" y="${Y(y) + 4}" class="axis">${Math.round(y)}</text>`).join("")}
    <path d="${d}" class="line"/>
    <text x="${P}" y="${H - 4}" class="axis">${esc(pts[0].date)}</text>
    <text x="${W - 10}" y="${H - 4}" class="axis" text-anchor="end">${esc(pts[pts.length - 1].date)}</text>
  </svg>`;
}

function statusBadge(t) {
  const map = {
    ok: `<span class="st ok">✓ ${t.count}${t.rounds && t.rounds.length && t.count <= t.rounds.filter((r) => r.opp).length ? ` de ${t.rounds.filter((r) => r.opp).length}` : ""} partida(s)</span>`,
    none: `<span class="st none" title="${t.cardFound === false ? "Ficha do jogador não encontrada" : "Ficha encontrada, mas o torneio não publicou PGN"}">✗ sem PGN</span>`,
    unknown: `<span class="st unk">? não testado</span>`,
    trying: `<span class="st try">⏳ testando…</span>`,
    junk: `<span class="st none" title="Parece torneio de teste ou data inválida (${esc(t.junk || "")}). Clique em conferir para testar mesmo assim.">⊘ ${esc(t.junk || "provável teste")}</span>`,
    dup: `<span class="st ok" title="As partidas desta transmissão já vieram de outra fonte (ex.: chess-results)">= ${t.dups} já em outra fonte</span>`,
    skipped: `<span class="st none" title="Evento online ou Freestyle/960: pulado (desmarque “pular online” para incluir)">⤼ online, pulado</span>`,
    error: `<span class="st err" title="${esc(t.error || "")}">⚠ erro</span>`,
  };
  return map[t.status] || map.unknown;
}

function renderTournaments() {
  const el = $("#pane-tournaments");
  const list = [...S.tournaments.values()].sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  if (!list.length) {
    el.innerHTML = `<div class="empty">Nenhum torneio carregado ainda. Busque um FIDE ID.</div>`;
    return;
  }
  const c = { ok: 0, none: 0, unknown: 0 };
  for (const t of list) c[t.status === "ok" || t.status === "dup" ? "ok" : t.status === "none" || t.status === "skipped" || t.status === "junk" ? "none" : "unknown"]++;
  const sel = S.filters.tnrs;
  el.innerHTML = `
    <div class="pane-head wrap">
      <span><b>${list.length}</b> torneios · <span class="st ok">✓ ${c.ok}</span> <span class="st none">✗ ${c.none}</span> <span class="st unk">? ${c.unknown}</span></span>
      <span class="gap">
        <button class="btn small" id="try-all" ${S.busy ? "disabled" : ""}>Conferir os não verificados</button>
        <button class="btn small ghost" id="retry-none" ${S.busy ? "disabled" : ""}>Re-conferir todos</button>
        ${S.busy ? `<button class="btn small danger" id="stop">Parar</button>` : ""}
      </span>
    </div>
    <p class="muted small">Os torneios vêm da busca por FIDE ID e também pelo nome (muitos organizadores cadastram o jogador sem FIDE ID). Cada torneio é conferido pela sua ficha no chess-results: dela saem a cor e o resultado oficiais e o link de PGN de cada rodada. Se o PGN discordar da ficha, vale a ficha (marcado com ✎). Muitos torneios simplesmente não publicam PGN.</p>
    <table class="tours"><thead><tr><th><input type="checkbox" id="tsel-all" ${!sel ? "checked" : ""} title="Usar todos no filtro"></th><th>Data</th><th>Torneio</th><th class="num">Elo</th><th>Status</th><th>Ritmo</th><th></th></tr></thead>
    <tbody>${list
      .map(
        (t) => `<tr data-tnr="${t.tnr}">
        <td><input type="checkbox" class="tsel" ${!sel || sel.has(t.tnr) ? "checked" : ""}></td>
        <td class="nowrap muted">${esc(t.date || "")}</td>
        <td><span class="srcb ${t.src === "lichess" ? "li" : "cr"}" title="${t.src === "lichess" ? "Transmissão do Lichess" : "chess-results.com"}">${t.src === "lichess" ? "LI" : "CR"}</span><a href="${tourUrl(t)}" target="_blank" rel="noopener">${esc(t.name || t.tnr)}</a>${t.via === "nome" ? ' <span class="via" title="Encontrado pela busca por nome: o organizador cadastrou o jogador sem FIDE ID. Desmarque se não for você.">via nome</span>' : ""}${t.fideRated === false ? ' <small class="muted">(sem rating FIDE)</small>' : ""}</td>
        <td class="num">${t.elo || ""}</td>
        <td>${statusBadge(t)}</td>
        <td><select class="tc-sel">
          ${["", "standard", "rapid", "blitz"].map((k) => `<option value="${k}" ${(t.tcOverride || "") === k ? "selected" : ""}>${k ? tcLabel(k) : "auto" + (t.kind ? ` (${tcLabel(t.kind)})` : "")}</option>`).join("")}
        </select></td>
        <td><button class="btn tiny ghost try-one" ${S.busy ? "disabled" : ""}>conferir</button></td></tr>`
      )
      .join("")}</tbody></table>`;

  $("#try-all").onclick = () => verifyTournaments(list.filter((t) => (!t.verified && t.status !== "junk") || t.status === "error"));
  $("#retry-none").onclick = () => verifyTournaments(list.filter((t) => t.status !== "junk"), true);
  if ($("#stop")) $("#stop").onclick = () => S.abort && S.abort.abort();
  $$(".try-one", el).forEach((b) => (b.onclick = (e) => tryTournaments([S.tournaments.get(e.target.closest("tr").dataset.tnr)], true)));
  $$(".tc-sel", el).forEach(
    (s) =>
      (s.onchange = (e) => {
        const t = S.tournaments.get(e.target.closest("tr").dataset.tnr);
        t.tcOverride = e.target.value || null;
        saveCache();
        update({ rebuild: true });
      })
  );
  $("#tsel-all").onchange = (e) => {
    S.filters.tnrs = e.target.checked ? null : new Set();
    update({ rebuild: true });
  };
  $$(".tsel", el).forEach(
    (cb) =>
      (cb.onchange = (e) => {
        const tnr = e.target.closest("tr").dataset.tnr;
        if (!S.filters.tnrs) S.filters.tnrs = new Set([...S.tournaments.keys(), "-"]);
        e.target.checked ? S.filters.tnrs.add(tnr) : S.filters.tnrs.delete(tnr);
        update({ rebuild: true });
      })
  );
}

function tourUrl(t) {
  if (t.src === "lichess") return t.url || `https://lichess.org/broadcast/${t.tourSlug}/${t.roundSlug}/${t.roundId}`;
  return `https://chess-results.com/tnr${t.tnr}.aspx?lan=1${t.snr ? `&art=9&snr=${t.snr}` : ""}`;
}
const ONLINE_RE = /titled[- ]tuesday|online|esports|e-sports|chess[- .]?com|speed[- ]?chess|bullet|freestyle|chess[- ]?960|fischer[- ]random|bughouse|global[- ]chess[- ]league|champions[- ]chess[- ]tour|training[- ]match|\bcct\b|division[- ]\d|airthings|chessable[- ]masters|chesskid[- ]cup|meltwater|julius[- ]baer|aimchess|opera[- ]euro|magnus[- ]carlsen[- ]invitational|play-?in/i;
// Torneios de teste de árbitros/organizadores costumam usar FIDE IDs de jogadores famosos.
const JUNK_RE = /\b(test\w*|prueba\w*|teste\w*|seminar\w*|semin[aá]rio|demo|curso|course|exemplo|example|ejemplo|probe|workshop|ensayo|examen|exame|exam|practica|pr[aá]ctica|simulacro|ejercicio|exercise)\b|_test|test_/i;
function junkReason(t) {
  if (JUNK_RE.test(t.name || "")) return "nome de torneio de teste";
  const y = parseInt((t.date || "").slice(0, 4), 10);
  const today = new Date().toISOString().slice(0, 10);
  if (y && y < 1990) return "data impossível";
  if (t.date && t.date > today) return "ainda não aconteceu";
  return null;
}
const ONLINE_SITE_RE = /chess\.com|lichess\.org|chess24|internet|online|^-$/i;
const tcFromText = (x) => (/blitz/i.test(x || "") ? "blitz" : /rapid/i.test(x || "") ? "rapid" : /classical|standard/i.test(x || "") ? "standard" : null);

function emptyState() {
  return `<div class="empty">
    <h3>Digite um FIDE ID e clique em Buscar</h3>
    <p>O site procura no chess-results.com os torneios desse jogador e baixa os PGNs que estiverem publicados. Depois monta a árvore de aberturas, como no OpeningTree, só que com partidas de tabuleiro valendo rating FIDE.</p>
    <p class="muted">Também dá para importar um PGN manualmente na aba <b>Dados</b>.</p></div>`;
}

/* ============================================================== fetching */
/** Spinner no tabuleiro: cobre o tabuleiro enquanto não há partidas; depois vira um selo discreto no canto. */
function updateLoading(msg) {
  const el = $("#board-loading");
  if (!el) return;
  el.hidden = !S.busy;
  el.classList.toggle("mini", S.games.length > 0);
  if (msg != null) $("#board-loading-msg").textContent = msg;
}

function setBusy(b) {
  S.busy = b;
  updateLoading(b ? undefined : null);
  $("#search-btn").disabled = b;
  $("#search-btn").textContent = b ? "Buscando…" : "Buscar";
  if (S.tab === "tournaments") renderTournaments();
}

function cacheKey() {
  return `player:${S.fideId}`;
}
async function saveCache() {
  if (!S.fideId) return;
  await API.idbSet(cacheKey(), {
    v: CACHE_VERSION,
    t: Date.now(),
    player: S.player,
    aliases: [...S.aliases],
    nameOverride: S.nameOverride,
    tournaments: [...S.tournaments.values()].map((t) => ({ ...t, status: t.status === "trying" ? "unknown" : t.status })),
    games: S.games.map((g) => ({ raw: g.raw, tnr: g.tnr, source: g.source, override: g.override, crId: g.crId, corrected: g.corrected })),
  });
  OTHER.delete(S.fideId); // a prévia deste jogador será refeita a partir do que acabou de ser salvo
  savePlayerIndex();
}

/** Atualiza o índice (localStorage) com o resumo do jogador atual. */
function savePlayerIndex(extra = {}) {
  if (!S.fideId) return;
  const tours = [...S.tournaments.values()];
  API.setSavedPlayer(S.fideId, {
    id: S.fideId,
    name: S.player?.name || [...S.aliases][0] || (S.fideId === "import" ? "PGN importado" : `FIDE ${S.fideId}`),
    title: S.player?.title || "",
    fed: S.player?.federation || "",
    games: S.games.length,
    white: S.games.filter((g) => g.color === "w").length,
    black: S.games.filter((g) => g.color === "b").length,
    tournaments: tours.filter((t) => t.count > 0).length,
    pending: tours.filter((t) => !t.verified && t.status !== "junk" && t.status !== "ok").length,
    kb: Math.round(S.games.reduce((n, g) => n + g.raw.length, 0) / 1024) + 1,
    updated: Date.now(),
    color: S.filters.color,
    ...extra,
  });
  renderSaved();
}

function fmtAge(ms) {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return "agora";
  if (m < 60) return `há ${m} min`;
  const h = Math.round(m / 60);
  if (h < 24) return `há ${h} h`;
  return `há ${Math.round(h / 24)} d`;
}

/* ============================================= barra lateral de jogadores */
// Para cada jogador salvo, montamos (em segundo plano) a árvore a partir das partidas salvas,
// e a barra lateral mostra o que ele joga na posição atual do tabuleiro, na cor escolhida.
const OTHER = new Map(); // id -> { games:[{path,color,score,tc}], trees:{w,b}, loading }

function gameColorFor(h, cached, id) {
  const wid = h.WhiteFideId || h.WhiteFIDEId || "";
  const bid = h.BlackFideId || h.BlackFIDEId || "";
  if (id && wid === id) return "w";
  if (id && bid === id) return "b";
  const aliases = [...(cached.aliases || []), cached.nameOverride].filter(Boolean);
  const sw = nameScore(h.White, aliases), sb = nameScore(h.Black, aliases);
  if (sw === sb || Math.max(sw, sb) < 2) return null;
  return sw > sb ? "w" : "b";
}

async function loadOther(id) {
  let o = OTHER.get(id);
  if (o) return o;
  o = { games: [], trees: {}, loading: true };
  OTHER.set(id, o);
  const cached = await API.idbGet(`player:${id}`);
  if (cached && cached.games) {
    const tmap = new Map((cached.tournaments || []).map((t) => [t.tnr, t]));
    for (const cg of cached.games) {
      const h = parseHeaders(cg.raw);
      if ((h.Variant && !/^(standard|chess)$/i.test(h.Variant)) || h.SetUp === "1" || h.FEN) continue;
      const moves = sanTokens(movetext(cg.raw));
      if (!moves.length) continue;
      const color = cg.override?.color || gameColorFor(h, cached, id);
      if (!color) continue;
      const result = cg.override?.result || h.Result;
      const g = { id: "o" + o.games.length, h, moves, color, score: resultScore(result, color), date: normDate(h.Date), event: h.Event || "" };
      g.oppElo = parseInt(color === "w" ? h.BlackElo : h.WhiteElo, 10) || null;
      const t = cg.tnr ? tmap.get(cg.tnr) : null;
      g.tc = classifyTc(g, t);
      o.games.push(g);
    }
  }
  o.loading = false;
  return o;
}

function otherTree(o, color) {
  const f = S.filters;
  const key = color + "|" + Object.entries(f.tc).filter(([, v]) => v).map(([k]) => k).join(",") + "|" + f.maxPly;
  if (o.trees[key]) return o.trees[key];
  const games = o.games.filter((g) => g.color === color && f.tc[g.tc]);
  o.trees = { [key]: buildTree(games, f.maxPly) }; // guarda só a combinação atual
  return o.trees[key];
}

function previewHtml(node, total) {
  if (!total) return `<span class="muted">sem partidas nesta cor</span>`;
  if (!node || !node.moves.size) return `<span class="muted">não chegou nesta posição</span>`;
  const n = node.stats.n;
  const top = [...node.moves.values()].sort((a, b) => b.n - a.n).slice(0, 3);
  return top
    .map((m) => {
      const sc = Math.round((100 * (m.w + m.d / 2)) / m.n);
      return `<span class="pv-move" data-san="${esc(m.san)}" title="${m.n} de ${n} partidas · seus pontos ${sc}%"><b>${esc(m.san)}</b> ${Math.round((100 * m.n) / n)}%</span>`;
    })
    .join("") + `<span class="pv-n muted">${n}</span>`;
}

let previewTimer = null;
function schedulePreviews() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(renderPreviews, 60);
}
async function renderPreviews() {
  const key = currentKey();
  const color = S.filters.color;
  for (const li of $$("#sb-players li")) {
    const id = li.dataset.id;
    const el = li.querySelector(".sp-preview");
    if (!el) continue;
    if (id === S.fideId && S.games.length) {
      const total = S.filtered.length;
      el.innerHTML = previewHtml(S.tree.get(key), total);
      continue;
    }
    if (id === S.fideId && S.busy) {
      el.innerHTML = `<span class="muted">baixando…</span>`;
      continue;
    }
    let o = OTHER.get(id);
    if (!o) {
      el.innerHTML = `<span class="muted">carregando…</span>`;
      o = await loadOther(id);
    }
    if (o.loading) continue;
    const tree = otherTree(o, color);
    const total = o.games.filter((g) => g.color === color).length;
    el.innerHTML = previewHtml(tree.get(key), total);
  }
}

/** Barra lateral fixa com os jogadores salvos. */
function renderSaved() {
  const el = $("#sb-players");
  if (!el) return;
  const list = Object.values(API.getSavedPlayers()).sort((a, b) => (b.updated || 0) - (a.updated || 0));
  const totalKb = list.reduce((n, p) => n + (p.kb || 0), 0);
  $("#sb-meta").textContent = list.length ? `${list.length} · ${totalKb >= 1024 ? (totalKb / 1024).toFixed(1) + " MB" : totalKb + " KB"}` : "";
  $("#sb-clear").hidden = list.length < 2;
  if (!list.length) {
    el.innerHTML = `<li class="sb-empty muted">Os jogadores que você buscar aparecem aqui. Clique num deles para trocar; a posição do tabuleiro é mantida, então dá para comparar o que cada um joga.</li>`;
    return;
  }
  el.innerHTML = list
    .map(
      (p) => `<li class="${p.id === S.fideId ? "cur" : ""}" data-id="${esc(p.id)}">
      <div class="sp-top">
        <div class="sp-main" title="Abrir ${esc(p.name)} (mantém a posição e a cor)">
          <div class="sp-name">${p.title ? `<span class="title">${esc(p.title)}</span>` : ""}<span class="nm">${esc(p.name)}</span></div>
          <div class="sp-meta muted">${p.id === "import" ? "importado" : esc(p.id)} · ${p.games} part. · ${p.kb || 0} KB${p.pending ? ` · <span class="st unk">${p.pending} a conferir</span>` : ""}</div>
        </div>
        <button class="sp-del" title="Excluir este jogador e as partidas salvas">🗑</button>
      </div>
      <div class="sp-colors">
        <button class="sp-color ${p.id === S.fideId && S.filters.color === "w" ? "on" : ""}" data-color="w" title="Abrir de brancas"><span class="dot-color w"></span>${p.white ?? 0}</button>
        <button class="sp-color ${p.id === S.fideId && S.filters.color === "b" ? "on" : ""}" data-color="b" title="Abrir de pretas"><span class="dot-color b"></span>${p.black ?? 0}</button>
      </div>
      <div class="sp-preview"></div>
    </li>`
    )
    .join("");
  $$("#sb-players li[data-id]").forEach((li) => {
    const id = li.dataset.id;
    li.querySelector(".sp-main").onclick = () => openSaved(id);
    li.querySelectorAll(".sp-color").forEach((b) => (b.onclick = () => openSaved(id, b.dataset.color)));
    li.querySelector(".sp-del").onclick = () => deleteSaved(id);
    li.querySelector(".sp-preview").onclick = (e) => {
      const m = e.target.closest(".pv-move");
      if (m) openSaved(id, null, m.dataset.san);
    };
  });
  schedulePreviews();
}

/** Troca de jogador sem perder nada: interrompe a busca em andamento (o que já foi conferido fica salvo). */
async function openSaved(id, color, playMove) {
  if (S.busy) {
    S.abort && S.abort.abort();
    for (let i = 0; i < 40 && S.busy; i++) await sleep(100);
    S.busy = false;
  }
  if (id === "import") return status("O jogador “PGN importado” não tem FIDE ID; importe de novo na aba Dados.", "warn");
  if (id !== S.fideId || !S.games.length) {
    $("#fide-input").value = id;
    // mantém a posição do tabuleiro, a cor e a aba para comparar jogadores
    await loadPlayer(id, { color: color || S.filters.color, keepView: true });
  } else if (color && color !== S.filters.color) setColor(color, true);
  if (playMove) playSan(playMove);
}

async function deleteSaved(id) {
  const p = API.getSavedPlayers()[id];
  if (!confirm(`Excluir ${p ? p.name : id} e as ${p ? p.games : ""} partidas salvas deste jogador?`)) return;
  if (id === S.fideId) {
    if (S.busy && S.abort) S.abort.abort();
    for (let i = 0; i < 40 && S.busy; i++) await sleep(100);
    S.busy = false;
    resetPlayer(null);
    S.fideId = null;
    history.replaceState(null, "", location.pathname);
    $("#fide-input").value = "";
    renderPlayer();
    update({ rebuild: true });
  }
  await API.idbDelete(`player:${id}`);
  API.setSavedPlayer(id, null);
  renderSaved();
  status(`${p ? esc(p.name) : id} excluído.`);
}

async function deleteAllSaved() {
  if (!confirm("Excluir todos os jogadores salvos e as partidas baixadas?")) return;
  if (S.busy && S.abort) S.abort.abort();
  for (let i = 0; i < 40 && S.busy; i++) await sleep(100);
  S.busy = false;
  await API.idbClear();
  try {
    localStorage.removeItem("fidetree.players");
  } catch {}
  resetPlayer(null);
  S.fideId = null;
  history.replaceState(null, "", location.pathname);
  renderPlayer();
  update({ rebuild: true });
  renderSaved();
  status("Todos os jogadores salvos foram excluídos.");
}

function setColor(c, keepLine = false) {
  S.filters.color = c;
  if (!keepLine) {
    S.line = [];
    S.ply = 0;
  }
  S.gameMode = null;
  syncFilterUi();
  update({ rebuild: true });
  if (S.fideId && S.games.length) savePlayerIndex();
}

function resetPlayer(fideId) {
  S.fideId = fideId;
  S.player = null;
  S.aliases = new Set();
  S.nameOverride = "";
  S.tournaments = new Map();
  S.games = [];
  S.gameKeys = new Map();
  S.filters.tnrs = null;
  S.line = [];
  S.ply = 0;
  S.gameMode = null;
}

function renderPlayer() {
  const p = S.player;
  const el = $("#player");
  if (!S.fideId) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  const name = p?.name || [...S.aliases][0] || `FIDE ${S.fideId}`;
  el.innerHTML = `
    <div class="pname">${p?.title ? `<span class="title">${esc(p.title)}</span>` : ""}${esc(name)}
      ${p?.federation ? `<span class="fed">${esc(p.federation)}</span>` : ""}</div>
    <div class="ratings">
      <span title="Clássico">⏱ ${p?.standard ?? "–"}</span><span title="Rápido">⚡ ${p?.rapid ?? "–"}</span><span title="Blitz">🔥 ${p?.blitz ?? "–"}</span>
      <a href="https://ratings.fide.com/profile/${esc(S.fideId)}" target="_blank" rel="noopener">perfil FIDE ↗</a>
    </div>`;
}

async function loadPlayer(fideId, { fresh = false, color = null, keepView = false } = {}) {
  if (S.busy) {
    // trocar de jogador no meio de uma busca: interrompe a atual (o que já foi conferido fica salvo)
    S.abort && S.abort.abort();
    for (let i = 0; i < 40 && S.busy; i++) await sleep(100);
    S.busy = false;
  }
  fideId = String(fideId).replace(/\D/g, "");
  if (!fideId) return status("Digite um FIDE ID numérico.", "err");
  history.replaceState(null, "", `#${fideId}`);
  const view = keepView ? { line: S.line.slice(), ply: S.ply, tab: S.tab } : null;
  resetPlayer(fideId);
  if (view) {
    S.line = view.line;
    S.ply = view.ply;
  }
  S.busy = true;
  S.userTabPinned = false;
  updateLoading("Carregando jogador…");
  update({ rebuild: true });

  // 1) cache local
  let cached = !fresh && (await API.idbGet(`player:${fideId}`));
  if (cached && cached.v !== CACHE_VERSION) cached = null; // cache de versão antiga: refaz a busca
  if (cached) {
    S.player = cached.player;
    (cached.aliases || []).forEach((a) => S.aliases.add(a));
    S.nameOverride = cached.nameOverride || "";
    for (const t of cached.tournaments || []) S.tournaments.set(t.tnr, t);
    for (const g of cached.games || []) ingestPgn(g.raw, { tnr: g.tnr, source: g.source, override: g.override, crId: g.crId });
    for (const g of S.games) {
      if (g.override && g.override.pgnResult) g.corrected = g.override.result !== g.override.pgnResult;
    }
    refreshDerived();
    $("#name-override").value = S.nameOverride;
    S.filters.color = keepView && color ? color : color || API.getSavedPlayers()[fideId]?.color || guessBestColor();
    syncFilterUi();
    S.busy = false;
    updateLoading(null);
    if (view && view.tab !== "user") S.tab = view.tab;
    else if (S.games.length && !view) S.tab = "moves";
    renderPlayer();
    update({ rebuild: true });
    const age = Math.round((Date.now() - cached.t) / 36e5);
    const pend = [...S.tournaments.values()].filter((t) => !t.verified && t.status !== "junk" && t.status !== "ok");
    status(
      `${esc(S.player?.name || "Jogador")} carregado do que já estava salvo (${S.games.length} partidas, atualizado há ${age} h). ` +
        (pend.length ? `<button class="link" id="continue">Continuar a conferência (${pend.length} torneios)</button> · ` : "") +
        `<button class="link" id="refresh">Atualizar do chess-results</button>`
    );
    $("#refresh").onclick = () => loadPlayer(fideId, { fresh: true, color: S.filters.color });
    if ($("#continue")) $("#continue").onclick = () => verifyTournaments(pend);
    savePlayerIndex({ updated: API.getSavedPlayers()[fideId]?.updated || cached.t });
    return;
  }

  setBusy(true);
  S.abort = new AbortController();
  try {
    status("Buscando dados FIDE do jogador…");
    try {
      S.player = await API.getFidePlayer(fideId);
      if (S.player?.name) S.aliases.add(S.player.name);
    } catch {
      /* segue sem */
    }
    renderPlayer();

    if ($("#src-cr").checked) {
      status("Procurando torneios do jogador no chess-results (por FIDE ID)…");
      const tr = await API.getTournaments({ fideId }, { fresh, signal: S.abort.signal });
      for (const t of tr.tournaments || []) {
        if (!S.tournaments.has(t.tnr)) {
          const jr = junkReason(t);
          S.tournaments.set(t.tnr, { ...t, via: "fide", status: jr ? "junk" : "unknown", junk: jr, count: 0 });
        }
        if (t.playerName) S.aliases.add(t.playerName);
      }
      renderPlayer();

      // Muitos organizadores cadastram o jogador sem FIDE ID: procura também pelo nome.
      const np = nameParts();
      if (np.last) {
        status(`Procurando também pelo nome “${esc(np.full || np.last)}” (torneios cadastrados sem FIDE ID)…`);
        try {
          const byName = await API.getTournaments({ last: np.last }, { fresh, signal: S.abort.signal });
          let extra = 0;
          for (const t of byName.tournaments || []) {
            if (S.tournaments.has(t.tnr)) continue;
            const otherId = (t.ids || []).some((x) => x.length >= 7 && x !== String(fideId));
            if (otherId) continue;
            if (nameScore(t.playerName, [...S.aliases]) < 5.5) continue;
            const jr = junkReason(t);
          S.tournaments.set(t.tnr, { ...t, via: "nome", status: jr ? "junk" : "unknown", junk: jr, count: 0 });
            extra++;
          }
          if (extra) status(`${extra} torneio(s) a mais encontrados pelo nome.`);
        } catch (e) {
          if (e.name === "AbortError") throw e;
        }
      }
    }
    if ($("#src-li").checked) {
      status("Procurando torneios transmitidos no Lichess…");
      try {
        const slug = (S.player?.name || "").replace(/,/g, " ").trim().replace(/\s+/g, "_");
        const npl = nameParts();
        const queries = [npl.last, npl.first && npl.last ? `${npl.first} ${npl.last}` : ""].filter((x) => x && x.length >= 3);
        const lt = await API.getLichessTours({ fideId, slug, q: queries }, { fresh, signal: S.abort.signal });
        for (const x of lt.tours || []) {
          const key = "li:" + x.tourSlug;
          if (S.tournaments.has(key)) continue;
          const d = x.dates && x.dates.length ? new Date(x.dates[x.dates.length - 1]).toISOString().slice(0, 10) : "";
          S.tournaments.set(key, {
            tnr: key, src: "lichess", name: x.label || x.name || x.tourSlug, tourId: x.tourId, tourSlug: x.tourSlug,
            roundSlug: x.roundSlug, roundId: x.roundId, date: d, kind: x.fideTC || undefined, online: x.online,
            candidate: lt.method === "search", status: "unknown", count: 0,
          });
        }
        status(`Lichess: ${lt.tours.length} transmissão(ões) ${lt.method === "search" ? "candidatas (pela busca; o Lichess confirma uma a uma)" : "do jogador"}.`);
      } catch (e) {
        if (e.name === "AbortError") throw e;
        status(`Lichess indisponível agora (${esc(e.message)}). Seguindo com as outras fontes.`, "warn");
      }
    }
    let added = 0;
    if ($("#src-cr").checked) {
      status(`${S.tournaments.size} torneio(s) encontrados. Baixando partidas ligadas ao FIDE ID…`);
      const gr = await API.getGames({ fideId }, { fresh, signal: S.abort.signal });
      added = ingestPgn(gr.pgn || "");
    }
    refreshDerived();
    S.filters.color = color || guessBestColor();
    syncFilterUi();
    update({ rebuild: true });
    await saveCache();
    setBusy(false);
    const pending = [...S.tournaments.values()].filter((t) => !t.verified && t.status !== "junk");
    if (pending.length && $("#opt-auto").checked) {
      status(`${added} partida(s) pela busca por FIDE ID. Conferindo as fichas dos ${pending.length} torneios…`, added ? "ok" : "");
      await verifyTournaments(pending, fresh);
    } else if (pending.length) {
      status(`${added} partida(s) pela busca por FIDE ID. <button class="link" id="go-trial">Conferir os ${pending.length} torneios um por um</button>`, added ? "ok" : "");
      $("#go-trial").onclick = () => verifyTournaments([...S.tournaments.values()].filter((t) => !t.verified && t.status !== "junk"));
    }
    fetchTournamentInfos();
  } catch (e) {
    setBusy(false);
    if (e.name === "AbortError") return status("Busca interrompida.");
    const proxyHint = /Failed to fetch|NetworkError|inesperado/i.test(e.message)
      ? ` — o proxy não respondeu. Veja a aba <b>Dados</b> para configurar a URL do proxy.`
      : "";
    status(`Erro: ${esc(e.message)}${proxyHint}`, "err");
  }
}

function guessBestColor() {
  const w = S.games.filter((g) => g.color === "w").length;
  const b = S.games.filter((g) => g.color === "b").length;
  return b > w ? "b" : "w";
}

function nameParts() {
  const src = (S.nameOverride || S.player?.name || [...S.aliases][0] || "").trim();
  if (!src) return { last: "", first: "", full: "" };
  if (src.includes(",")) {
    const [last, first = ""] = src.split(",").map((s) => s.trim());
    return { last, first: first.split(/\s+/)[0] || "", full: `${first} ${last}`.trim() };
  }
  const parts = src.split(/\s+/);
  return { last: parts[parts.length - 1], first: parts.length > 1 ? parts[0] : "", full: src };
}

/* ===================================================== reconciliação */
function personTokens(s) {
  return normName(s).replace(/,/g, " ").split(" ").filter((x) => x.length > 1 && !/^(nm|cnm|mn|mf)$/.test(x));
}
function personSim(a, b) {
  const A = new Set(personTokens(a));
  const B = personTokens(b);
  if (!A.size || !B.length) return 0;
  let hit = 0;
  for (const t of B) if (A.has(t)) hit++;
  return hit / Math.max(A.size, B.length);
}
const officialResult = (score, color) =>
  score === 0.5 ? "1/2-1/2" : (score === 1) === (color === "w") ? "1-0" : "0-1";

/** Acha a rodada da ficha oficial que corresponde à partida — só quando é inequívoco. */
function roundFor(t, g) {
  if (!t.rounds || !t.rounds.length) return null;
  const rd = parseInt(g.round, 10);
  const oppSim = (r) => Math.max(personSim(r.opp, g.white), personSim(r.opp, g.black));
  const sameRound = t.rounds.filter((r) => r.rd === rd && r.opp);
  // várias partidas na mesma rodada (torneios por equipes, matches): só aceita casamento claro pelo nome
  let cands = (sameRound.length ? sameRound : t.rounds.filter((r) => r.opp)).filter((r) => oppSim(r) >= 0.6);
  if (cands.length !== 1) return null;
  return cands[0];
}

/** Usa a ficha do jogador (cor e resultado oficiais) para corrigir o PGN — só com evidência consistente. */
function reconcile(t) {
  const aliases = [...S.aliases, S.nameOverride].filter(Boolean);
  const perRound = new Map();
  for (const g of S.games) if (g.tnr === t.tnr) perRound.set(parseInt(g.round, 10), (perRound.get(parseInt(g.round, 10)) || 0) + 1);
  for (const g of S.games) {
    if (g.tnr !== t.tnr) continue;
    if (perRound.get(parseInt(g.round, 10)) > 1) continue; // ambíguo (equipes/match)
    const r = roundFor(t, g);
    if (!r) continue;
    if (r.pgnId && !g.crId) g.crId = r.pgnId; // link direto para a partida no chess-results
    // a cor tem de sair dos próprios nomes do PGN: adversário de um lado, jogador do outro
    const ow = personSim(r.opp, g.white), ob = personSim(r.opp, g.black);
    const mw = nameScore(g.white, aliases), mb = nameScore(g.black, aliases);
    let color = null;
    if (ob >= 0.6 && ob > ow && mw >= 2) color = "w";
    else if (ow >= 0.6 && ow > ob && mb >= 2) color = "b";
    if (!color) continue;
    if (r.color && r.color !== color) continue; // ficha e PGN discordam da cor: não mexe
    const pgnResult = (g.override && g.override.pgnResult) || g.h.Result || "*";
    const result = r.res != null && !r.forfeit ? officialResult(r.res, color) : pgnResult;
    g.override = { color, result, pgnResult, rd: r.rd };
    g.corrected = result !== pgnResult;
    if (g.corrected) g.raw = g.raw.replace(/\[Result\s+"[^"]*"\]/, `[Result "${result}"]`).replace(/(1-0|0-1|1\/2-1\/2|\*)\s*$/, result);
  }
}

function buildPgnFromPage(t, r, p) {
  const me = S.player?.name || nameParts().full || "?";
  let white = p.white, black = p.black, we = p.whiteElo, be = p.blackElo;
  if (!white || !black) {
    const myColor = r.color || "w";
    white = myColor === "w" ? me : r.opp;
    black = myColor === "w" ? r.opp : me;
  }
  let color = r.color;
  if (!color) color = personSim(r.opp, white) > personSim(r.opp, black) ? "b" : "w";
  const result = r.res != null ? officialResult(r.res, color) : p.result || "*";
  const date = p.date || (t.date ? t.date.replace(/-/g, ".") : "????.??.??");
  const tags = [
    ["Event", t.name || `tnr${t.tnr}`],
    ["Site", `chess-results.com tnr${t.tnr}`],
    ["Date", date],
    ["Round", r.board ? `${r.rd}.${r.board}` : String(r.rd)],
    ["White", white],
    ["Black", black],
    ["Result", result],
  ];
  if (we) tags.push(["WhiteElo", String(we)]);
  if (be) tags.push(["BlackElo", String(be)]);
  tags.push(["ChessResultsGame", p.id]);
  return tags.map(([k, v]) => `[${k} "${String(v).replace(/"/g, "'")}"]`).join("\n") + `\n\n${p.moves} ${result}\n`;
}

/**
 * Confere torneio a torneio pela ficha do jogador (tnrX.aspx?art=9&snr=N):
 * pega cor/resultado oficiais e o link de PGN de cada rodada.
 * Se a ficha não tiver links, cai na busca do banco de partidas (tentativa e erro).
 */
async function verifyTournaments(list, force = false) {
  if (S.busy || !list.length) return;
  setBusy(true);
  S.abort = new AbortController();
  const sig = { fresh: force, signal: S.abort.signal };
  const np = nameParts();
  let done = 0, found = 0, fixed = 0;
  const t0 = Date.now();
  list = [...list].sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  try {
    for (const t of list) {
      if (S.abort.signal.aborted) break;
      t.status = "trying";
      if (S.tab === "tournaments") renderTournaments();
      const el = (Date.now() - t0) / 1000;
      const eta = done > 3 ? Math.round(((el / done) * (list.length - done)) / 60) : null;
      status(`Conferindo ${done + 1}/${list.length}: ${esc(t.name)}…${eta != null ? ` (faltam ~${eta} min; pode parar e continuar depois)` : ""} <button class="link" id="stop-verify">parar</button>`);
      const sb = $("#stop-verify");
      if (sb) sb.onclick = () => S.abort && S.abort.abort();
      progress(done, list.length);
      try {
        let added = 0;
        if (t.src === "lichess") {
          const skip = $("#opt-skip-online").checked;
          if (skip && (t.online || ONLINE_RE.test(`${t.tourSlug} ${t.name}`))) {
            t.status = "skipped";
            t.online = true;
            t.verified = Date.now();
            done++;
            continue;
          }
          const r = await API.getLichessTourGames({ tourId: t.tourId, tourSlug: t.tourSlug, roundSlug: t.roundSlug, roundId: t.roundId, fideId: S.fideId }, sig);
          if (r.notPlaying) {
            S.tournaments.delete(t.tnr); // candidato da busca em que o jogador não jogou
            done++;
            continue;
          }
          t.truncated = !!r.truncated;
          const m = r.tour || {};
          t.name = m.name || t.name;
          t.candidate = false;
          t.url = m.url || t.url;
          if (m.dates && m.dates.length) t.date = new Date(m.dates[m.dates.length - 1]).toISOString().slice(0, 10);
          // o Lichess marca "standard" em toda partida quando o torneio não informa o ritmo: preferir o ritmo do torneio
          t.kind = m.fideTC || tcFromText(m.tc) || (r.games || []).find((g) => g.fideTC)?.fideTC || null;
          t.online = !!m.online;
          t.fideRated = t.online ? false : t.kind ? true : null;
          if (t.online && skip) {
            t.status = "skipped";
          } else {
            let pgn = r.pgn || "";
            if (skip) {
              const chunks = splitPgn(pgn);
              const kept = chunks.filter((c) => {
                const h = parseHeaders(c);
                return !(ONLINE_SITE_RE.test(h.Site || "") || /^CCT_/i.test(h.Event || ""));
              });
              if (chunks.length && !kept.length) t.online = true;
              pgn = kept.join("\n\n");
            }
            added += t.online && skip ? 0 : ingestPgn(pgn, { tnr: t.tnr, source: "lichess" });
            const dups = S.lastDup;
            found += added;
            refreshDerived();
            t.dups = dups;
            t.status = t.online && skip ? "skipped" : t.count > 0 ? "ok" : dups ? "dup" : "none";
          }
          t.verified = Date.now();
          done++;
          if (t.status === "ok") {
            update({ rebuild: true });
            await saveCache();
          }
          continue;
        }
        // 1) ficha do jogador
        let card = null;
        try {
          card = await API.getCard(t.snr ? { tnr: t.tnr, snr: t.snr } : { tnr: t.tnr, name: np.full || np.last }, sig);
        } catch (e) {
          if (e.name === "AbortError") throw e;
        }
        if (card && card.rounds && card.rounds.length) {
          t.snr = card.snr || t.snr;
          t.rounds = card.rounds;
          // 2) PGN de cada rodada que ainda não temos
          for (const r of card.rounds) {
            if (!r.pgnId || !r.opp || r.forfeit) continue;
            const have = S.games.some((g) => g.tnr === t.tnr && (g.crId === r.pgnId || roundFor(t, g) === r));
            if (have) continue;
            const p = await API.getGame(r.pgnId, sig);
            if (!p.moves) continue;
            added += ingestPgn(buildPgnFromPage(t, r, p), { tnr: t.tnr, crId: r.pgnId });
          }
        }
        // 3) sem links na ficha: banco de partidas (tentativa e erro)
        const hasLinks = !!(card && card.rounds && card.rounds.some((r) => r.pgnId));
        if (!hasLinks && !S.games.some((g) => g.tnr === t.tnr)) {
          let r = await API.getGames({ tnr: t.tnr, fideId: S.fideId }, sig);
          added += ingestPgn(r.pgn || "", { tnr: t.tnr });
          if (!r.count && np.last) {
            r = await API.getGames({ tnr: t.tnr, last: np.last, first: np.first }, sig);
            added += ingestPgn(r.pgn || "", { tnr: t.tnr });
            if (!r.count && np.first) {
              r = await API.getGames({ tnr: t.tnr, last: np.last }, sig);
              added += ingestPgn(r.pgn || "", { tnr: t.tnr });
            }
          }
        }
        found += added;
        refreshDerived();
        const before = S.games.filter((g) => g.corrected).length;
        reconcile(t);
        refreshDerived();
        fixed += S.games.filter((g) => g.corrected).length - before;
        t.status = t.count > 0 ? "ok" : "none";
        t.cardFound = !!(card && card.rounds && card.rounds.length);
        t.verified = Date.now();
      } catch (e) {
        if (e.name === "AbortError") {
          t.status = t.count > 0 ? "ok" : "unknown";
          break;
        }
        t.status = "error";
        t.error = e.message;
      }
      done++;
      if (done % 3 === 0 || t.status === "ok") {
        update({ rebuild: true });
        await saveCache();
      }
    }
  } finally {
    progress(0, 0);
    refreshDerived();
    update({ rebuild: true });
    await saveCache();
    setBusy(false);
    status(
      `Conferência concluída: ${done} torneio(s), ${found} partida(s) novas${fixed ? `, ${fixed} resultado(s) corrigido(s) pela ficha oficial` : ""}. Total: ${S.games.length}.`,
      found || fixed ? "ok" : ""
    );
    fetchTournamentInfos();
  }
}
const tryTournaments = verifyTournaments;

/** Busca (em segundo plano) ritmo e rating FIDE dos torneios que têm partidas. */
let infoRunning = false;
let infoAgain = false;
async function fetchTournamentInfos() {
  if (infoRunning) {
    infoAgain = true;
    return;
  }
  infoRunning = true;
  try {
    do {
      infoAgain = false;
      const list = [...S.tournaments.values()].filter((t) => t.src !== "lichess" && t.status === "ok" && t.kind === undefined);
      for (const t of list) {
        try {
          const info = await API.getTournamentInfo(t.tnr);
          t.kind = info.kind || null;
          t.fideRated = info.fideRated;
          t.timeControl = info.timeControl;
        } catch {
          t.kind = null;
        }
      }
      if (list.length) {
        refreshDerived();
        update({ rebuild: true });
        saveCache();
      }
    } while (infoAgain);
  } finally {
    infoRunning = false;
  }
}

/* ================================================================ export */
function downloadPgn(games, name) {
  const text = games.map((g) => g.raw).join("\n\n") + "\n";
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "application/x-chess-pgn" }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/* ============================================ tabuleiro redimensionável */
// Arraste qualquer canto do tabuleiro; o tamanho fica salvo. Se não couber ao lado, o painel desce.
const LS_BOARD = "fidetree.boardW";

function setBoardWidth(w) {
  if (w) document.documentElement.style.setProperty("--board-w", `${w}px`);
  else document.documentElement.style.removeProperty("--board-w");
  checkStacked();
}

function checkStacked() {
  const layout = $(".layout"), col = $(".board-col"), panel = $(".panel");
  if (!layout || !col || !panel) return;
  layout.classList.remove("stacked");
  // o painel caiu para a linha de baixo?
  if (panel.getBoundingClientRect().top > col.getBoundingClientRect().top + 40) layout.classList.add("stacked");
}

function initBoardResize() {
  try {
    const saved = +localStorage.getItem(LS_BOARD);
    if (saved) setBoardWidth(Math.min(saved, window.innerWidth - 24));
  } catch {}
  const col = $(".board-col");
  const frame = $(".board-frame");
  for (const h of $$(".rs-handle")) {
    h.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      h.setPointerCapture(e.pointerId);
      const sx = +h.dataset.sx, sy = +h.dataset.sy;
      const startW = col.getBoundingClientRect().width;
      const x0 = e.clientX, y0 = e.clientY;
      document.body.classList.add("resizing");
      const badge = document.createElement("div");
      badge.className = "size-badge";
      frame.appendChild(badge);
      let w = startW;
      const move = (ev) => {
        const dx = (ev.clientX - x0) * sx, dy = (ev.clientY - y0) * sy;
        // o tabuleiro fica centralizado, então cresce para os dois lados: dobra o deslocamento horizontal
        const d = Math.abs(dx) >= Math.abs(dy) ? dx * 2 : dy;
        w = Math.round(Math.max(260, Math.min(startW + d, window.innerWidth - 24)));
        document.documentElement.style.setProperty("--board-w", `${w}px`);
        badge.textContent = `${w}px`;
      };
      const up = () => {
        h.removeEventListener("pointermove", move);
        document.body.classList.remove("resizing");
        badge.remove();
        try {
          localStorage.setItem(LS_BOARD, String(w));
        } catch {}
        checkStacked();
      };
      h.addEventListener("pointermove", move);
      h.addEventListener("pointerup", up, { once: true });
      h.addEventListener("pointercancel", up, { once: true });
    });
    h.addEventListener("dblclick", () => {
      try {
        localStorage.removeItem(LS_BOARD);
      } catch {}
      setBoardWidth(null);
      status("Tabuleiro de volta ao tamanho automático.");
    });
  }
  window.addEventListener("resize", () => {
    const sw = getComputedStyle(document.documentElement).getPropertyValue("--board-w");
    if (sw && parseInt(sw, 10) > window.innerWidth - 24) document.documentElement.style.setProperty("--board-w", `${window.innerWidth - 24}px`);
    checkStacked();
  });
  let raf = 0;
  if (window.ResizeObserver)
    new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(checkStacked);
    }).observe($(".board-col"));
  checkStacked();
}

/* ======================================== busca por nome (autocompletar) */
// Nome → lista FIDE (API do Lichess); número → FIDE ID exato. Jogadores já salvos aparecem primeiro.
const SUG = { items: [], active: -1, seq: 0, timer: null, ctrl: null };

function sugItemHtml(p, i) {
  const saved = API.getSavedPlayers()[String(p.id)];
  const ratings = [
    p.standard ? `<span title="Clássico">⏱ ${p.standard}</span>` : "",
    p.rapid ? `<span title="Rápido">⚡ ${p.rapid}</span>` : "",
    p.blitz ? `<span title="Blitz">🔥 ${p.blitz}</span>` : "",
  ].join("");
  return `<li role="option" data-i="${i}" class="${i === SUG.active ? "active" : ""}">
    <div class="sg-name">${p.title ? `<span class="title">${esc(p.title)}</span>` : ""}${esc(p.name)}
      ${p.federation ? `<span class="fed">${esc(p.federation)}</span>` : ""}${saved ? `<span class="sg-saved" title="Já está nos seus jogadores salvos">salvo · ${saved.games} part.</span>` : ""}</div>
    <div class="sg-meta muted">FIDE ${p.id}${p.year ? ` · ${p.year}` : ""}${p.inactive ? " · inativo" : ""} <span class="sg-r">${ratings}</span></div>
  </li>`;
}

function renderSuggest(msg) {
  const ul = $("#fide-suggest");
  const inp = $("#fide-input");
  if (!SUG.items.length && !msg) {
    ul.hidden = true;
    inp.setAttribute("aria-expanded", "false");
    return;
  }
  ul.innerHTML = SUG.items.map(sugItemHtml).join("") + (msg ? `<li class="sg-msg muted">${msg}</li>` : "");
  ul.hidden = false;
  inp.setAttribute("aria-expanded", "true");
  $$("li[data-i]", ul).forEach((li) => {
    li.onmousedown = (e) => {
      e.preventDefault(); // não perde o foco antes do clique
      pickSuggest(+li.dataset.i);
    };
  });
}

function closeSuggest() {
  SUG.items = [];
  SUG.active = -1;
  renderSuggest();
}

function pickSuggest(i) {
  const p = SUG.items[i];
  if (!p) return;
  $("#fide-input").value = String(p.id);
  closeSuggest();
  loadPlayer(String(p.id));
}

/** Pontua um nome pela consulta: cada palavra digitada deve ser o começo de alguma parte do nome. */
function matchScore(name, qTokens) {
  const parts = normName(name).replace(/,/g, " ").split(" ").filter(Boolean);
  let hit = 0, exact = 0;
  for (const t of qTokens) {
    if (parts.some((p) => p === t)) exact++;
    if (parts.some((p) => p.startsWith(t))) hit++;
  }
  return { all: hit === qTokens.length, score: hit * 2 + exact };
}

async function runSuggest(q) {
  const seq = ++SUG.seq;
  if (SUG.ctrl) SUG.ctrl.abort();
  SUG.ctrl = new AbortController();
  const qt = q.trim();
  const isNum = /^\d+$/.test(qt);
  const qTokens = isNum ? [] : normName(qt).replace(/,/g, " ").split(" ").filter((t) => t.length > 0);
  const saved = Object.values(API.getSavedPlayers()).filter((p) => p.id !== "import");
  const localHits = (isNum ? saved.filter((p) => String(p.id).startsWith(qt)) : qTokens.length ? saved.filter((p) => matchScore(p.name, qTokens).all) : [])
    .map((p) => ({ id: p.id, name: p.name, title: p.title, federation: p.fed, _saved: true }));
  let remote = [];
  let msg = "";
  try {
    if (isNum && qt.length >= 5) {
      try {
        remote = [await API.getFidePlayer(qt)];
      } catch {
        msg = qt.length >= 7 ? "Nenhum jogador com esse FIDE ID — tecle Enter para buscar mesmo assim." : "Continue digitando o FIDE ID…";
      }
    } else if (!isNum && qt.length >= 3) {
      // a busca do Lichess não completa palavras parciais ("gus" ≠ "gustavo"): consulta também
      // só pela palavra mais longa e reordena aqui
      const longest = [...qTokens].sort((a, b) => b.length - a.length)[0] || qt;
      const queries = [...new Set([qt, longest.length >= 3 ? longest : null].filter(Boolean))];
      const lists = await Promise.all(queries.map((x) => API.searchFidePlayers(x, SUG.ctrl.signal).catch((e) => (e.name === "AbortError" ? Promise.reject(e) : []))));
      const byId = new Map();
      for (const l of lists) for (const p of l) byId.set(String(p.id), p);
      remote = [...byId.values()]
        .map((p) => ({ p, m: matchScore(p.name, qTokens) }))
        .sort((a, b) => b.m.all - a.m.all || b.m.score - a.m.score || !!a.p.inactive - !!b.p.inactive || (b.p.standard || 0) - (a.p.standard || 0))
        .map((x) => x.p);
      if (qTokens.length > 1 && remote.some((p) => matchScore(p.name, qTokens).all)) remote = remote.filter((p) => matchScore(p.name, qTokens).all);
      if (!remote.length && !localHits.length) msg = "Nenhum jogador encontrado na lista FIDE.";
    } else if (!localHits.length) msg = isNum ? "Continue digitando o FIDE ID…" : "Digite pelo menos 3 letras do nome ou o FIDE ID.";
  } catch (e) {
    if (e.name === "AbortError") return;
    msg = "Não consegui consultar a lista FIDE agora; digite o FIDE ID.";
  }
  if (seq !== SUG.seq) return; // resposta atrasada de uma busca antiga
  const seen = new Set(localHits.map((p) => String(p.id)));
  SUG.items = [...localHits, ...remote.filter((p) => !seen.has(String(p.id)))].slice(0, 12);
  SUG.active = SUG.items.length ? 0 : -1;
  renderSuggest(msg);
}

function wireSuggest() {
  const inp = $("#fide-input");
  inp.addEventListener("input", () => {
    clearTimeout(SUG.timer);
    const q = inp.value;
    if (!q.trim()) return closeSuggest();
    SUG.timer = setTimeout(() => runSuggest(q), 250);
  });
  inp.addEventListener("keydown", (e) => {
    const ul = $("#fide-suggest");
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!SUG.items.length) return;
      e.preventDefault();
      SUG.active = (SUG.active + (e.key === "ArrowDown" ? 1 : -1) + SUG.items.length) % SUG.items.length;
      renderSuggest();
      ul.querySelector("li.active")?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Escape") closeSuggest();
  });
  inp.addEventListener("focus", () => {
    if (inp.value.trim() && !/^\d+$/.test(inp.value.trim())) runSuggest(inp.value);
  });
  inp.addEventListener("blur", () => setTimeout(closeSuggest, 150));
  $("#search-form").onsubmit = async (e) => {
    e.preventDefault();
    const q = inp.value.trim();
    if (!q) return;
    if (!$("#fide-suggest").hidden && SUG.items.length && SUG.active >= 0) return pickSuggest(SUG.active);
    if (/^\d+$/.test(q)) {
      closeSuggest();
      return loadPlayer(q);
    }
    // nome sem lista aberta: busca e escolhe se houver um só resultado
    await runSuggest(q);
    if (SUG.items.length === 1) pickSuggest(0);
  };
}

/* ============================================================== UI wiring */
function syncFilterUi() {
  const f = S.filters;
  $$("#color-seg button").forEach((b) => b.classList.toggle("on", b.dataset.color === f.color));
  $$("#tc-chips input").forEach((i) => (i.checked = f.tc[i.value]));
  $("#f-from").value = f.from;
  $("#f-to").value = f.to;
  $("#f-oppmin").value = f.oppMin;
  $("#f-oppmax").value = f.oppMax;
  $("#f-depth").value = f.maxPly;
  $("#f-onlyfide").checked = f.onlyFide;
  board.setOrientation(f.color);
}

function wire() {
  wireSuggest();
  $$("#color-seg button").forEach(
    (b) =>
      (b.onclick = () => {
        setColor(b.dataset.color);
      })
  );
  $$("#tc-chips input").forEach(
    (i) =>
      (i.onchange = () => {
        S.filters.tc[i.value] = i.checked;
        update({ rebuild: true });
      })
  );
  const bindVal = (sel, key, fn = (v) => v) =>
    ($(sel).onchange = (e) => {
      S.filters[key] = fn(e.target.value);
      update({ rebuild: true });
    });
  bindVal("#f-from", "from");
  bindVal("#f-to", "to");
  bindVal("#f-oppmin", "oppMin");
  bindVal("#f-oppmax", "oppMax");
  bindVal("#f-depth", "maxPly", (v) => Math.max(2, Math.min(80, +v || 30)));
  $("#f-onlyfide").onchange = (e) => {
    S.filters.onlyFide = e.target.checked;
    update({ rebuild: true });
  };
  $("#opt-arrows").onchange = () => update();

  $("#sb-new").onclick = () => {
    S.tab = "user";
    S.userTabPinned = true;
    renderTab();
    const d = $("#fide-input").closest("details");
    if (d) d.open = true;
    $("#fide-input").value = "";
    $("#fide-input").focus();
  };
  $("#sb-clear").onclick = () => deleteAllSaved();
  $("#nav-help").onclick = (e) => {
    e.preventDefault();
    $("#help-dlg").showModal();
  };
  $$(".tab").forEach(
    (t) =>
      (t.onclick = () => {
        S.tab = t.dataset.tab;
        S.userTabPinned = S.tab === "user";
        renderTab();
      })
  );
  $("#history").onclick = (e) => {
    const p = e.target.dataset.ply;
    if (p) goto(+p);
  };
  $("#nav-start").onclick = () => goto(0);
  $("#nav-prev").onclick = () => goto(S.ply - 1);
  $("#nav-next").onclick = () => goto(S.ply + 1);
  $("#nav-end").onclick = () => goto(S.line.length);
  $("#nav-flip").onclick = () => board.flip();
  $("#nav-reset").onclick = () => {
    S.line = [];
    S.ply = 0;
    S.gameMode = null;
    update();
  };
  document.addEventListener("keydown", (e) => {
    if (/INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName)) return;
    if (e.key === "ArrowLeft") goto(S.ply - 1);
    else if (e.key === "ArrowRight") goto(S.ply + 1);
    else if (e.key === "ArrowUp") goto(0);
    else if (e.key === "ArrowDown") goto(S.line.length);
    else if (e.key === "f") board.flip();
    else return;
    e.preventDefault();
  });

  // aba Dados
  $("#proxy-url").value = API.getProxyBase();
  $("#proxy-save").onclick = async () => {
    API.setProxyBase($("#proxy-url").value.trim());
    await checkProxy();
  };
  $("#name-override").onchange = (e) => {
    S.nameOverride = e.target.value.trim();
    refreshDerived();
    update({ rebuild: true });
    saveCache();
  };
  $("#pgn-file").onchange = async (e) => {
    let n = 0;
    for (const f of e.target.files) n += ingestPgn(await f.text(), { source: "import" });
    afterImport(n);
    e.target.value = "";
  };
  $("#pgn-paste-btn").onclick = () => {
    const n = ingestPgn($("#pgn-paste").value, { source: "import" });
    $("#pgn-paste").value = "";
    afterImport(n);
  };
  $("#pgn-url-btn").onclick = async () => {
    const url = $("#pgn-url").value.trim();
    if (!url) return;
    status("Baixando PGN da URL…");
    try {
      const r = await API.fetchPgnUrl(url);
      $("#pgn-url").value = "";
      afterImport(ingestPgn(r.pgn, { source: "url" }));
    } catch (e) {
      status(`Erro ao baixar o PGN: ${esc(e.message)}`, "err");
    }
  };
  $("#export-filtered").onclick = () => downloadPgn(S.filtered, `fide-${S.fideId || "jogos"}-${S.filters.color === "w" ? "brancas" : "pretas"}.pgn`);
  $("#export-all").onclick = () => downloadPgn(S.games, `fide-${S.fideId || "jogos"}-todas.pgn`);
  $("#clear-cache").onclick = () => deleteAllSaved();
}

function afterImport(n) {
  if (!S.fideId) S.fideId = "import";
  refreshDerived();
  if (!S.filtered.length) S.filters.color = guessBestColor();
  syncFilterUi();
  update({ rebuild: true });
  saveCache();
  status(`${n} partida(s) importadas.${S.games.some((g) => !g.color) ? " Algumas partidas não tiveram a cor identificada — preencha “Seu nome no PGN”." : ""}`, n ? "ok" : "");
}

async function checkProxy() {
  const el = $("#proxy-state");
  el.textContent = "testando…";
  try {
    const r = await API.ping();
    el.innerHTML = `<span class="st ok">✓ proxy ok</span> <small class="muted">${esc(r.base)}</small>`;
    return true;
  } catch (e) {
    el.innerHTML = `<span class="st err">✗ proxy indisponível</span>`;
    return false;
  }
}

/* ================================================================== boot */
async function boot() {
  wire();
  initBoardResize();
  renderSaved();
  syncFilterUi();
  update({ rebuild: true });
  try {
    S.openings = await (await fetch("assets/openings.json")).json();
    renderOpening();
  } catch {}
  const ok = await checkProxy();
  if (!ok) {
    status(`Proxy do chess-results não encontrado. Rode <code>node proxy/server.mjs</code> ou configure a URL do seu Worker na aba <b>Dados</b>.`, "warn");
  }
  const h = location.hash.replace("#", "");
  if (/^\d+$/.test(h)) {
    $("#fide-input").value = h;
    loadPlayer(h);
  }
}
boot();
