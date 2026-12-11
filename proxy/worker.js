/**
 * FIDE Tree – proxy para o chess-results.com
 * ------------------------------------------------------------
 * O navegador não consegue falar direto com o chess-results (não há CORS e
 * os formulários são ASP.NET com __VIEWSTATE + cookies). Este arquivo faz o
 * trabalho sujo e devolve JSON/PGN com CORS liberado.
 *
 * Roda em dois lugares sem mudar nada:
 *   1) Cloudflare Workers  (cole este arquivo no editor do Worker)
 *   2) Node 18+            (via proxy/server.mjs, que importa este módulo)
 *
 * Endpoints:
 *   GET /api/ping
 *   GET /api/tournaments?fideId=123       -> torneios do jogador (SpielerSuche)
 *   GET /api/games?fideId=123             -> PGN de todas as partidas ligadas ao FIDE ID
 *   GET /api/games?tnr=999&fideId=123     -> PGN só daquele torneio
 *   GET /api/games?tnr=999&last=Silva&first=Joao -> idem, buscando por nome
 *   GET /api/tournaments?last=Silva&first=Joao -> torneios achados pelo NOME
 *   GET /api/card?tnr=999&snr=25          -> ficha do jogador: rodadas, cor, resultado oficial, id do PGN
 *   GET /api/card?tnr=999&name=Joao+Silva -> idem, achando o nº inicial pelo nome
 *   GET /api/game?id=6727006              -> PGN de uma partida (PartieSuche.aspx?art=36)
 *   GET /api/tinfo?tnr=999                -> detalhes do torneio (ritmo, rating...)
 *   GET /api/lichess/tours?fideId=123&slug=Sobrenome_Nome -> torneios transmitidos no Lichess
 *   GET /api/lichess/tourgames?tourSlug=..&roundSlug=..&roundId=..&fideId=123 -> PGN do jogador
 *   GET /api/fetchpgn?url=https://...pgn  -> baixa um PGN de qualquer site (organizador, TWIC .pgn...)
 *
 * Fluxo descoberto estudando chess-fetch (Rust) e KulAndy/chess-scrappers (Python):
 *   GET PartieSuche.aspx -> pega __VIEWSTATE/__EVENTVALIDATION
 *   POST com ctl00$P1$cb_SuchenPartie   (busca)
 *   POST com ctl00$P1$cb_DownLoadPGN    (download do PGN)
 */

const DEFAULT_BASE = "https://chess-results.com";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const CACHE_SECONDS = 60 * 60 * 6; // 6 h

/* ----------------------------------------------------------------- utils */

const CP1252 = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020,
  0x87: 0x2021, 0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152,
  0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022,
  0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a,
  0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};

function decodeBytes(buf) {
  const bytes = new Uint8Array(buf);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^﻿/, "");
  } catch {
    let out = "";
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      out += String.fromCharCode(CP1252[b] || b);
    }
    return out;
  }
}

function decodeEntities(s) {
  return String(s || "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&frac12;/g, "½")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)));
}

function stripTags(html) {
  return decodeEntities(String(html).replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function attr(tag, name) {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  if (!m) return null;
  return decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
}

/** Cookie jar mínimo + redirects manuais (o chess-results redireciona p/ s1/s2/s3). */
class Session {
  constructor() {
    this.cookies = new Map();
  }
  header() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  store(res) {
    let list = [];
    if (typeof res.headers.getSetCookie === "function") list = res.headers.getSetCookie();
    if (!list.length) {
      const raw = res.headers.get("set-cookie");
      if (raw) list = raw.split(/,(?=\s*[A-Za-z0-9_.\-]+=)/);
    }
    for (const c of list) {
      const kv = c.split(";")[0];
      const i = kv.indexOf("=");
      if (i > 0) this.cookies.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim());
    }
  }
  async fetch(url, opts = {}, hops = 0) {
    const headers = {
      "User-Agent": UA,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.8",
      ...(opts.headers || {}),
    };
    if (this.cookies.size) headers.Cookie = this.header();
    const { noFollow, ...fopts } = opts;
    const res = await fetch(url, { ...fopts, headers, redirect: "manual" });
    this.store(res);
    if (opts.noFollow && [301, 302, 303, 307, 308].includes(res.status)) {
      return { status: res.status, url, location: new URL(res.headers.get("location") || url, url).href, text: "" };
    }
    if ([301, 302, 303, 307, 308].includes(res.status) && hops < 8) {
      const loc = res.headers.get("location");
      if (loc) {
        const next = new URL(loc, url).href;
        const keep = res.status === 307 || res.status === 308;
        return this.fetch(next, keep ? opts : { method: "GET" }, hops + 1);
      }
    }
    const buf = await res.arrayBuffer();
    return {
      status: res.status,
      url,
      contentType: res.headers.get("content-type") || "",
      disposition: res.headers.get("content-disposition") || "",
      text: decodeBytes(buf),
    };
  }
}

/** Lê um <form> ASP.NET: hidden, text, selects (com opção selecionada) e action. */
function parseForm(html, pageUrl) {
  const formTag = (html.match(/<form\b[^>]*>/i) || [""])[0];
  const action = attr(formTag, "action");
  const fields = {};
  const inputs = html.match(/<input\b[^>]*>/gi) || [];
  const names = [];
  for (const tag of inputs) {
    const name = attr(tag, "name");
    if (!name) continue;
    names.push(name);
    const type = (attr(tag, "type") || "text").toLowerCase();
    if (type === "submit" || type === "button" || type === "image") continue;
    if (type === "checkbox" || type === "radio") {
      if (/\bchecked\b/i.test(tag)) fields[name] = attr(tag, "value") || "on";
      continue;
    }
    fields[name] = attr(tag, "value") || "";
  }
  const selects = {};
  const selRe = /<select\b([^>]*)>([\s\S]*?)<\/select>/gi;
  let m;
  while ((m = selRe.exec(html))) {
    const name = attr(`<x ${m[1]}>`, "name");
    if (!name) continue;
    names.push(name);
    const opts = [];
    const optRe = /<option\b([^>]*)>([\s\S]*?)<\/option>/gi;
    let o;
    while ((o = optRe.exec(m[2]))) {
      opts.push({
        value: attr(`<x ${o[1]}>`, "value") ?? stripTags(o[2]),
        label: stripTags(o[2]),
        selected: /\bselected\b/i.test(o[1]),
      });
    }
    selects[name] = opts;
    const sel = opts.find((x) => x.selected) || opts[0];
    if (sel) fields[name] = sel.value;
  }
  return {
    action: action ? new URL(action, pageUrl).href : pageUrl,
    fields,
    selects,
    names,
  };
}

const findName = (names, re) => names.find((n) => re.test(n));

/** Escolhe a opção “máximo de linhas” com o maior número (250/500/1000/2000). */
function maxRowsValue(form) {
  const key = findName(Object.keys(form.selects), /anzahl_zeilen/i);
  if (!key) return null;
  let best = null;
  for (const o of form.selects[key]) {
    const n = parseInt(String(o.label).replace(/\D/g, ""), 10);
    if (!isNaN(n) && (!best || n > best.n)) best = { n, value: o.value };
  }
  return best ? [key, best.value] : null;
}

function toBody(fields) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) p.append(k, v ?? "");
  return p.toString();
}

async function postForm(session, form, fields, referer) {
  const origin = new URL(form.action).origin;
  const r = await session.fetch(form.action, {
    method: "POST",
    noFollow: true,
    body: toBody(fields),
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: origin,
      Referer: referer,
    },
  });
  if (r.location) {
    // O balanceador do chess-results mandou para outro servidor (S1/S2/S3): o POST se perdeu.
    const e = new Error("redirect");
    e.redirectTo = r.location;
    throw e;
  }
  return r;
}

/** Executa um fluxo GET-form → POST(s); se o chess-results redirecionar o POST para outro nó, recomeça lá. */
async function withNodeRetry(startUrl, fn) {
  let url = startUrl;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await fn(url);
    } catch (e) {
      if (!e.redirectTo) throw e;
      url = e.redirectTo;
    }
  }
  throw new Error("chess-results ficou redirecionando entre servidores; tente de novo.");
}

function looksLikeHtml(t) {
  return /^\s*</.test(t) || /<html[\s>]/i.test(t.slice(0, 2000));
}

function detectBlock(html) {
  if (/too many requests|access denied|captcha|cloudflare/i.test(html.slice(0, 5000))) return true;
  return false;
}

/* --------------------------------------------------- tournaments (player) */

function parsePlayerRows(html) {
  const out = [];
  const seen = new Set();
  for (const rows of parseTables(html)) {
    const hIdx = rows.findIndex((r) => r.cells.some((c) => /^name$/i.test(c)) && r.cells.some((c) => /^(tournament|turnier|torneio)$/i.test(c)));
    if (hIdx < 0) continue;
    const H = rows[hIdx].cells;
    const col = (re) => H.findIndex((c) => re.test(c));
    const iName = col(/^name$/i), iT = col(/^(tournament|turnier|torneio)$/i), iDate = col(/end-?date|ende|data/i);
    const iId = col(/^ID$/), iFide = col(/^fide-?id$/i), iFed = col(/^(FED|Land)$/i), iRtg = col(/^(Rtg|Elo|RtgI|FideElo)$/i);
    for (let k = hIdx + 1; k < rows.length; k++) {
      const r = rows[k];
      if (r.cells.length !== H.length) continue;
      const tLink = (r.rawCells[iT] || "").match(/tnr(\d+)\.aspx/i) || r.raw.match(/tnr(\d+)\.aspx/i);
      if (!tLink) continue;
      const tnr = tLink[1];
      const nLink = (r.rawCells[iName] || "").match(/href\s*=\s*["']([^"']*)["']/i);
      const snr = nLink ? (decodeEntities(nLink[1]).match(/[?&]snr=(\d+)/i) || [])[1] || null : null;
      const key = tnr + ":" + (snr || "") + ":" + r.cells[iName];
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        tnr,
        snr,
        name: r.cells[iT] || "",
        playerName: r.cells[iName] || "",
        elo: iRtg >= 0 ? parseInt(r.cells[iRtg], 10) || null : null,
        fed: iFed >= 0 ? r.cells[iFed] : "",
        date: normalizeDate(iDate >= 0 ? r.cells[iDate] : r.cells.find((c) => /\d{4}\/\d{2}\/\d{2}/.test(c))),
        ids: [iId >= 0 ? r.cells[iId] : "", iFide >= 0 ? r.cells[iFide] : ""].filter((x) => /^\d{4,10}$/.test(x)),
        fideId: iFide >= 0 && /^\d+$/.test(r.cells[iFide]) ? r.cells[iFide] : null,
        natId: iId >= 0 && /^\d+$/.test(r.cells[iId]) && r.cells[iId] !== "0" ? r.cells[iId] : null,
      });
    }
    if (out.length) break;
  }
  return out;
}

function normalizeDate(s) {
  if (!s) return null;
  let m = s.match(/(\d{4})[\/.\-](\d{1,2})[\/.\-](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  m = s.match(/(\d{1,2})[\/.](\d{1,2})[\/.](\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  return null;
}

async function playerSearch(base, args) {
  return withNodeRetry(`${base}/SpielerSuche.aspx?lan=1`, (url) => playerSearchOnce(url, args));
}
async function playerSearchOnce(url, { fideId, last, first }) {
  const s = new Session();
  const page = await s.fetch(url);
  if (detectBlock(page.text)) throw new Error("chess-results bloqueou a requisição (rate limit). Tente mais tarde.");
  const form = parseForm(page.text, page.url);
  const f = { ...form.fields, __EVENTTARGET: "", __EVENTARGUMENT: "", __LASTFOCUS: "" };
  const set = (re, fallback, v) => {
    f[findName(form.names, re) || fallback] = v ?? "";
  };
  set(/fide.?id/i, "ctl00$P1$txt_fideID", fideId ? String(fideId) : "");
  set(/txt_nachname/i, "ctl00$P1$txt_nachname", last || "");
  set(/txt_vorname/i, "ctl00$P1$txt_vorname", first || "");
  const rows = maxRowsValue(form);
  if (rows) f[rows[0]] = rows[1];
  const btn = findName(form.names, /cb_suchen$/i) || "ctl00$P1$cb_suchen";
  f[btn] = "Search";
  const res = await postForm(s, form, f, page.url);
  return parsePlayerRows(res.text);
}

async function playerTournaments(base, fideId) {
  return playerSearch(base, { fideId });
}

/* ------------------------------------------------------------ games (PGN) */

function countGridRows(html) {
  const grid = html.match(/<table[^>]*(?:id=["'][^"']*GridView[^"']*["']|class=["'][^"']*Grid[^"']*["'])[^>]*>([\s\S]*?)<\/table>/i);
  if (!grid) return 0;
  const rows = grid[1].match(/<tr\b/gi) || [];
  return Math.max(0, rows.length - 1);
}

async function searchGames(base, args) {
  return withNodeRetry(`${base}/PartieSuche.aspx?lan=1`, (url) => searchGamesOnce(url, args));
}
async function searchGamesOnce(url, { fideId, tnr, last, first }) {
  const s = new Session();
  const page = await s.fetch(url);
  if (detectBlock(page.text)) throw new Error("chess-results bloqueou a requisição (rate limit). Tente mais tarde.");
  const form = parseForm(page.text, page.url);
  const f = { ...form.fields, __EVENTTARGET: "", __EVENTARGUMENT: "", __LASTFOCUS: "" };
  const set = (re, fallback, v) => {
    const k = findName(form.names, re) || fallback;
    f[k] = v ?? "";
  };
  set(/fide.?id/i, "ctl00$P1$Txt_FideID", fideId ? String(fideId) : "");
  set(/txt_nachname/i, "ctl00$P1$txt_nachname", last || "");
  set(/txt_vorname/i, "ctl00$P1$txt_vorname", first || "");
  set(/txt_dbkey/i, "ctl00$P1$txt_dbkey", tnr ? String(tnr) : "");
  const rows = maxRowsValue(form);
  if (rows) f[rows[0]] = rows[1];

  // 1) busca
  const searchBtn = findName(form.names, /SuchenPartie/i) || "ctl00$P1$cb_SuchenPartie";
  const f1 = { ...f, [searchBtn]: "Search" };
  const r1 = await postForm(s, form, f1, page.url);
  const found = countGridRows(r1.text);
  if (!found && !/DownLoadPGN/i.test(r1.text)) return { count: 0, pgn: "" };

  // 2) download com os tokens novos
  const form2 = parseForm(r1.text, r1.url);
  const f2 = { ...f };
  for (const k of ["__VIEWSTATE", "__VIEWSTATEGENERATOR", "__EVENTVALIDATION"]) {
    if (form2.fields[k] != null) f2[k] = form2.fields[k];
  }
  const dlBtn = findName(form2.names, /DownLoadPGN/i) || "ctl00$P1$cb_DownLoadPGN";
  f2[dlBtn] = "Download as PGN-File";
  const r2 = await postForm(s, form2.action ? form2 : form, f2, r1.url);
  if (looksLikeHtml(r2.text)) return { count: 0, pgn: "", gridRows: found };
  const pgn = r2.text.trim();
  const count = (pgn.match(/\[Event\s/gi) || []).length;
  return { count, pgn, gridRows: found };
}

/* ------------------------------------------------- player card / games */

/** Parser de tabelas que respeita tabelas aninhadas (a ficha do chess-results tem). */
function parseTables(html) {
  const re = /<(\/?)(table|tr|td|th)\b[^>]*>/gi;
  const tables = [];
  const stack = [];
  let m;
  while ((m = re.exec(html))) {
    const close = m[1] === "/";
    const tag = m[2].toLowerCase();
    if (!close) {
      if (tag === "table") {
        const t = { rows: [] };
        tables.push(t);
        stack.push({ type: "table", t });
      } else if (tag === "tr") {
        let tb = null;
        for (let i = stack.length - 1; i >= 0; i--) if (stack[i].type === "table") { tb = stack[i]; break; }
        const row = { cells: [], th: false, start: m.index + m[0].length, raw: "" };
        if (tb) tb.t.rows.push(row);
        stack.push({ type: "tr", row });
      } else {
        let tr = null;
        for (let i = stack.length - 1; i >= 0; i--) if (stack[i].type === "tr") { tr = stack[i]; break; }
        stack.push({ type: "td", start: m.index + m[0].length, tr, th: tag === "th" });
      }
    } else {
      const want = tag === "th" ? "td" : tag;
      let i = stack.length - 1;
      while (i >= 0 && stack[i].type !== want) i--;
      if (i < 0) continue;
      const it = stack[i];
      stack.length = i;
      if (want === "td" && it.tr) {
        it.tr.row.cells.push(html.slice(it.start, m.index));
        if (it.th) it.tr.row.th = true;
      } else if (want === "tr") it.row.raw = html.slice(it.row.start, m.index);
    }
  }
  return tables.map((t) =>
    t.rows.map((r) => ({ raw: r.raw, th: r.th, rawCells: r.cells, cells: r.cells.map(stripTags) }))
  );
}
const tableRows = (html) => parseTables(html).flat();

/** Torneios antigos escondem os links ("shown after clicking the following button"). Aperta o botão. */
async function withLinks(session, url, depth = 0) {
  let page = await session.fetch(url);
  const hidden = /after clicking the following button|nach Klick auf folgenden Button|ap[oó]s clicar no bot[aã]o|despu[eé]s de hacer clic/i.test(page.text);
  if (!hidden) return { page, hidden: false, unlocked: false };
  const form = parseForm(page.text, page.url);
  const submits = (page.text.match(/<input\b[^>]*type\s*=\s*["']?submit["']?[^>]*>/gi) || []).map((t) => ({
    name: attr(t, "name"),
    value: attr(t, "value") || "",
  }));
  const btn =
    submits.find((b) => b.name && /alle|detail|link|show/i.test(b.name)) ||
    submits.find((b) => b.name && /show|exibir|mostrar|anzeigen|details|links/i.test(b.value)) ||
    null;
  if (!btn) return { page, hidden: true, unlocked: false };
  const f = { ...form.fields, __EVENTTARGET: "", __EVENTARGUMENT: "", [btn.name]: btn.value };
  try {
    const res = await postForm(session, form, f, page.url);
    return { page: res, hidden: true, unlocked: true };
  } catch (e) {
    if (!e.redirectTo || depth > 2) throw e;
    return withLinks(session, e.redirectTo, depth + 1);
  }
}

function normPerson(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\b(gm|im|fm|cm|wgm|wim|wfm|wcm|nm|cnm|mn|mf|cm)\b/g, " ")
    .replace(/[^a-z]+/g, " ")
    .trim()
    .split(" ")
    .filter((x) => x.length > 1);
}
function personScore(a, b) {
  const A = new Set(normPerson(a));
  const B = normPerson(b);
  if (!A.size || !B.length) return 0;
  let hit = 0;
  for (const t of B) if (A.has(t)) hit++;
  return hit / Math.max(A.size, B.length);
}

/** Acha o número inicial (snr) do jogador pela lista de participantes. */
async function findSnr(base, session, tnr, name) {
  const { page } = await withLinks(session, `${base}/tnr${tnr}.aspx?lan=1&art=0`);
  const rows = tableRows(page.text);
  const header = rows.find((r) => r.th && r.cells.some((c) => /^name$/i.test(c)));
  const nameIdx = header ? header.cells.findIndex((c) => /^name$/i.test(c)) : -1;
  let best = null;
  for (const r of rows) {
    if (r.th || !/^\d+$/.test(r.cells[0] || "")) continue;
    const nm = nameIdx >= 0 && r.cells.length === header.cells.length ? r.cells[nameIdx] : r.cells.slice(1).sort((a, b) => b.length - a.length)[0];
    const sc = personScore(name, nm);
    const snrLink = (r.raw.match(/[?&](?:amp;)?snr=(\d+)/i) || [])[1];
    if (sc > 0 && (!best || sc > best.score)) best = { snr: snrLink || r.cells[0], name: nm, score: sc };
  }
  return best && best.score >= 0.6 ? best : null;
}

function parseRes(t) {
  const x = String(t || "").replace(/\s/g, "").replace("0,5", "½").replace("1/2", "½");
  if (/^1K?$|^\+$/.test(x)) return { score: 1, forfeit: x === "+" };
  if (/^0K?$|^-$/.test(x)) return { score: 0, forfeit: x === "-" };
  if (/^½K?$|^=$/.test(x)) return { score: 0.5, forfeit: false };
  return null;
}

async function playerCard(base, { tnr, snr, name }) {
  const s = new Session();
  let found = null;
  if (!snr && name) {
    found = await findSnr(base, s, tnr, name);
    if (!found) return { tnr, snr: null, rounds: [], notFound: true };
    snr = found.snr;
  }
  const { page, hidden, unlocked } = await withLinks(s, `${base}/tnr${tnr}.aspx?lan=1&art=9&snr=${snr}`);
  const html = page.text;
  const rounds = [];
  for (const rows of parseTables(html)) {
    const hIdx = rows.findIndex((r) => r.th && r.cells.some((c) => /^Rd\.?$/i.test(c)) && r.cells.some((c) => /^Res\.?$/i.test(c)));
    if (hIdx < 0) continue;
    const H = rows[hIdx].cells;
    const col = (re) => H.findIndex((c) => re.test(c));
    const iRd = col(/^Rd\.?$/i), iBo = col(/^Bo\.?$/i), iName = col(/^Name$/i), iRes = col(/^Res\.?$/i);
    const iRtg = col(/^Rtg(I)?$|^Elo(I)?$|^FideElo$/i);
    for (let k = hIdx + 1; k < rows.length; k++) {
      const r = rows[k];
      if (r.th) break;
      const c = r.cells;
      if (!/^\d+$/.test(c[0] || "")) continue;
      const off = c.length - H.length; // alinhamento pela direita para Res
      const pick = (i, right) => (i < 0 ? "" : c[right ? i + off : i] ?? "");
      // o resultado fica na célula que tem a caixinha de cor (tabela aninhada); as linhas podem ter
      // células vazias a mais que o cabeçalho, então o alinhamento por índice não é confiável
      let res = null;
      const fi = r.rawCells.findIndex((x) => /Farbe|<table/i.test(x));
      if (fi >= 0) res = parseRes(c[fi]);
      if (!res) res = parseRes(c[iRes]);
      if (!res) res = parseRes(pick(iRes, true));
      const color = /Farbe\s*w|FarbewT|class=["'][^"']*\bwhite/i.test(r.raw) ? "w" : /Farbe\s*s|FarbesT|class=["'][^"']*\bblack/i.test(r.raw) ? "b" : null;
      const pgnId = (r.raw.match(/art=36(?:&|&amp;)id=(\d+)/i) || r.raw.match(/id=(\d+)(?:&|&amp;)art=36/i) || [])[1] || null;
      rounds.push({
        rd: +c[iRd >= 0 ? iRd : 0],
        board: iBo >= 0 ? pick(iBo, false) : "",
        opp: pick(iName, false),
        oppElo: parseInt(pick(iRtg, false), 10) || null,
        res: res ? res.score : null,
        forfeit: res ? res.forfeit : false,
        color,
        pgnId,
      });
    }
    if (rounds.length) break;
  }
  const pname = (html.match(/<td[^>]*>\s*Name\s*<\/td>\s*<td[^>]*>([\s\S]*?)<\/td>/i) || [])[1];
  const gamesLink = /art=3\b|games available|Partien|partidas dispon/i.test(html) && /PartieSuche/i.test(html);
  return { tnr, snr, playerName: pname ? stripTags(pname) : found ? found.name : null, rounds, linksHidden: hidden, unlocked, gamesLink };
}

const SAN_RE = /^([KQRBN][a-h]?[1-8]?x?[a-h][1-8]|[a-h](?:x[a-h])?[1-8](?:=?[QRBN])?|O-O(?:-O)?|0-0(?:-0)?)[+#]?[!?]*$/;
function findMoveRun(text) {
  const toks = text
    .replace(/(\d+)\.\.\./g, "$1... ")
    .replace(/(\d+)\.(?=\S)/g, "$1. ")
    .split(/\s+/);
  let best = null;
  for (let i = 0; i < toks.length; i++) {
    if (toks[i] !== "1.") continue;
    const run = [];
    let j = i, result = null;
    while (j < toks.length) {
      const t = toks[j];
      if (/^\d+\.(\.\.)?$/.test(t) || SAN_RE.test(t)) {
        run.push(t);
        j++;
        continue;
      }
      if (/^(1-0|0-1|1\/2-1\/2|½-½|\*)$/.test(t)) result = t;
      break;
    }
    const n = run.filter((t) => !/^\d+\./.test(t)).length;
    if (n >= 1 && (!best || n > best.n)) best = { n, text: run.join(" "), result };
  }
  return best;
}

async function gamePage(base, id) {
  const s = new Session();
  const page = await s.fetch(`${base}/PartieSuche.aspx?lan=1&art=36&id=${id}`);
  const html = page.text;
  const body = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ");
  let mv = findMoveRun(stripTags(body));
  if (!mv) mv = findMoveRun(decodeEntities(html.replace(/<[^>]+>/g, " ").replace(/\\n/g, " ")));
  let white = null, black = null, whiteElo = null, blackElo = null;
  const bold = body.match(/<(b|strong)\b[^>]*>([^<]+)<\/\1>\s*(?:\((\d*)\))?\s*[-–]\s*<(b|strong)\b[^>]*>([^<]+)<\/\4>\s*(?:\((\d*)\))?/i);
  if (bold) {
    white = decodeEntities(bold[2]).trim();
    whiteElo = parseInt(bold[3], 10) || null;
    black = decodeEntities(bold[5]).trim();
    blackElo = parseInt(bold[6], 10) || null;
  } else {
    const t = stripTags(body).match(/([^()|]{3,60}?)\s*\((\d{0,4})\)\s*[-–]\s*([^()|]{3,60}?)\s*\((\d{0,4})\)/);
    if (t) {
      white = t[1].trim();
      whiteElo = parseInt(t[2], 10) || null;
      black = t[3].trim();
      blackElo = parseInt(t[4], 10) || null;
    }
  }
  const plain = stripTags(body);
  const after = black ? plain.slice(Math.max(0, plain.indexOf(black))) : plain;
  const dm = after.match(/(\d{2})\.(\d{2})\.(\d{4})/);
  return {
    id: String(id),
    white,
    black,
    whiteElo,
    blackElo,
    date: dm ? `${dm[3]}.${dm[2]}.${dm[1]}` : null,
    moves: mv ? mv.text : "",
    result: mv ? mv.result : null,
  };
}

/* ------------------------------------------------------ Lichess broadcasts */
// O Lichess transmite muitos torneios de tabuleiro (com FideId nos PGNs).
// A página /fide/{id} lista os torneios do jogador; a API dá as partidas.

const ONLINE_RE = /titled[- ]tuesday|online|esports|e-sports|chess[- .]?com|speed[- ]?chess|bullet|freestyle|chess[- ]?960|fischer[- ]random|bughouse|global[- ]chess[- ]league|champions[- ]chess[- ]tour|training[- ]match|\bcct\b|division[- ]\d|airthings|chessable[- ]masters|chesskid[- ]cup|meltwater|julius[- ]baer|aimchess|opera[- ]euro|magnus[- ]carlsen[- ]invitational|play-?in/i;

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** Busca torneios do jogador no Lichess.
 *  1) página /fide/{id} (só funciona quando a Cloudflare do Lichess não pede desafio)
 *  2) API /api/broadcast/search?q=sobrenome (sempre funciona; o endpoint de jogador confirma depois) */
async function lichessTours(lbase, fideId, slug, queries, maxPages = 12) {
  const s = new Session();
  const out = [];
  const seen = new Set();
  let method = "html";
  for (let page = 1; page <= maxPages; page++) {
    const path = slug ? `/fide/${fideId}/${encodeURIComponent(slug)}` : `/fide/${fideId}`;
    const r = await s.fetch(`${lbase}${path}${page > 1 ? `?page=${page}` : ""}`);
    if (r.status >= 400 || /Just a moment|cf_chl_opt/i.test(r.text.slice(0, 4000))) break;
    const re = /<a\b[^>]*href=["']\/broadcast\/([a-z0-9-]+)\/([a-z0-9-]+)\/([A-Za-z0-9]{8})["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m, n = 0;
    while ((m = re.exec(r.text))) {
      n++;
      const [, tourSlug, roundSlug, roundId, inner] = m;
      if (seen.has(tourSlug)) continue;
      seen.add(tourSlug);
      out.push({ tourSlug, roundSlug, roundId, label: stripTags(inner).slice(0, 160) });
    }
    const hasNext = new RegExp(`href=["'][^"']*/fide/${fideId}[^"']*[?&](?:amp;)?page=${page + 1}\\b`, "i").test(r.text);
    if (!n || !hasNext) break;
  }
  if (!out.length && queries.length) {
    method = "search";
    for (const q of queries) {
      for (let page = 1; page && page <= 20; ) {
        const r = await s.fetch(`${lbase}/api/broadcast/search?q=${encodeURIComponent(q)}&page=${page}`, { headers: { Accept: "application/json" } });
        if (r.status === 429) {
          await sleepMs(30000);
          continue;
        }
        if (r.status >= 400) break;
        const d = JSON.parse(r.text);
        for (const x of d.currentPageResults || []) {
          const t = x.tour || {};
          if (!t.id || seen.has(t.slug)) continue;
          seen.add(t.slug);
          const meta = tourMeta(t);
          out.push({ tourId: t.id, tourSlug: t.slug, roundSlug: x.round?.slug, roundId: x.round?.id, label: t.name, ...meta });
        }
        page = d.nextPage || null;
        await sleepMs(250);
      }
    }
  }
  return { method, tours: out };
}

async function getJson(session, url) {
  for (let i = 0; i < 2; i++) {
    const r = await session.fetch(url, { headers: { Accept: "application/json" } });
    if (r.status === 429) {
      await sleepMs(30000);
      continue;
    }
    if (r.status >= 400) {
      const e = new Error(`HTTP ${r.status} em ${url.replace(/^https?:\/\/[^/]+/, "")}`);
      e.status = r.status;
      throw e;
    }
    return JSON.parse(r.text);
  }
  throw new Error("Lichess: muitas requisições (429). Tente de novo em alguns minutos.");
}

async function lichessTourGames(lbase, { tourId, tourSlug, roundSlug, roundId, fideId, maxGames }) {
  const s = new Session();
  let tour = { id: tourId, slug: tourSlug };
  if (!tourId) {
    const round = await getJson(s, `${lbase}/api/broadcast/${tourSlug}/${roundSlug}/${roundId}`);
    tour = round.tour || {};
  }
  let player;
  try {
    player = await getJson(s, `${lbase}/broadcast/${tour.id}/players/${fideId}`);
  } catch (e) {
    if (e.status === 404) return { tour: tourMeta(tour), notPlaying: true, games: [], pgn: "" };
    throw e;
  }
  const games = (player.games || []).filter((g) => !g.ongoing);
  const pgns = [];
  for (const g of games.slice(0, maxGames)) {
    let r = await s.fetch(`${lbase}/api/study/${g.round}/${g.id}.pgn?comments=false&variations=false&clocks=false`, { headers: { Accept: "application/x-chess-pgn" } });
    if (r.status === 429) {
      await sleepMs(30000);
      r = await s.fetch(`${lbase}/api/study/${g.round}/${g.id}.pgn?comments=false&variations=false&clocks=false`);
    }
    if (r.status < 400 && /\[Event|\[White/.test(r.text)) pgns.push(r.text.trim());
    await sleepMs(120);
  }
  return {
    tour: tourMeta(tour),
    player: { name: player.name, fideId: player.fideId },
    games,
    truncated: games.length > maxGames,
    pgn: pgns.join("\n\n"),
  };
}

function tourMeta(tour) {
  const info = tour.info || {};
  const text = `${tour.name || ""} ${info.location || ""} ${info.format || ""}`;
  return {
    id: tour.id,
    name: tour.name,
    slug: tour.slug,
    url: tour.url,
    dates: tour.dates || [],
    location: info.location || null,
    tc: info.tc || null,
    fideTC: info.fideTC || null,
    online: ONLINE_RE.test(text),
  };
}

/* ------------------------------------------------------------ PGN por URL */
function isPrivateHost(h) {
  return /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[?::1\]?$|\[?f[cd])/i.test(h) || !h.includes(".");
}
async function fetchPgnUrl(raw, allowPrivate) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("URL inválida");
  }
  if (!/^https?:$/.test(u.protocol)) throw new Error("só http/https");
  if (!allowPrivate && isPrivateHost(u.hostname)) throw new Error("endereço não permitido");
  const res = await fetch(u.href, { headers: { "User-Agent": UA, Accept: "application/x-chess-pgn,text/plain,*/*" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const len = +res.headers.get("content-length") || 0;
  if (len > 25e6) throw new Error("arquivo grande demais (máx. 25 MB)");
  const buf = await res.arrayBuffer();
  if (buf.byteLength > 25e6) throw new Error("arquivo grande demais (máx. 25 MB)");
  const bytes = new Uint8Array(buf.slice(0, 4));
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) throw new Error("é um .zip: descompacte e importe o .pgn");
  const text = decodeBytes(buf);
  if (looksLikeHtml(text) || !/\[(Event|White)\s+"/.test(text)) throw new Error("o endereço não devolveu um PGN");
  return text;
}

/* -------------------------------------------------------- tournament info */

async function tournamentInfo(base, tnr) {
  const s = new Session();
  const { page } = await withLinks(s, `${base}/tnr${tnr}.aspx?lan=1&turdet=YES`);
  const html = page.text;
  const info = { tnr: String(tnr), name: null, details: {} };
  const h2 = html.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
  if (h2) info.name = stripTags(h2[1]);
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = trRe.exec(html))) {
    const tds = [...m[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => stripTags(c[1]));
    if (tds.length === 2 && tds[0].length < 60 && tds[0] && tds[1]) info.details[tds[0]] = tds[1];
  }
  const d = info.details;
  const tcKey = Object.keys(d).find((k) => /time control|bedenkzeit|ritmo|tempo/i.test(k));
  info.timeControlLabel = tcKey || null;
  info.timeControl = tcKey ? d[tcKey] : null;
  let kind = null;
  if (tcKey) {
    if (/blitz/i.test(tcKey)) kind = "blitz";
    else if (/rapid/i.test(tcKey)) kind = "rapid";
    else if (/standard|classical/i.test(tcKey)) kind = "standard";
  }
  info.kind = kind;
  const rcKey = Object.keys(d).find((k) => /rating calculation|elo.?auswertung|wertung/i.test(k));
  info.ratingCalc = rcKey ? d[rcKey] : null;
  info.fideRated = info.ratingCalc ? /international|fide/i.test(info.ratingCalc) : null;
  const dateKey = Object.keys(d).find((k) => /^date|datum/i.test(k));
  info.date = dateKey ? d[dateKey] : null;
  return info;
}

/* ----------------------------------------------------------------- router */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Expose-Headers": "X-Games-Count",
};

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS, ...extra },
  });
}

async function route(request, env) {
  const url = new URL(request.url);
  const base = (env && env.CR_BASE) || DEFAULT_BASE;
  const p = url.pathname.replace(/\/+$/, "");
  const q = url.searchParams;
  const digits = (v) => (v && /^\d{1,12}$/.test(v) ? v : null);

  if (p.endsWith("/api/ping")) return json({ ok: true, base, version: 3, sources: ["chess-results", "lichess", "url"] });

  if (p.endsWith("/api/tournaments")) {
    const fideId = digits(q.get("fideId"));
    const last = (q.get("last") || "").slice(0, 60);
    const first = (q.get("first") || "").slice(0, 60);
    if (!fideId && !last) return json({ error: "informe fideId ou last" }, 400);
    const list = await playerSearch(base, { fideId, last, first });
    return json({ fideId, last, first, tournaments: list });
  }

  if (p.endsWith("/api/card")) {
    const tnr = digits(q.get("tnr"));
    const snr = digits(q.get("snr"));
    const name = (q.get("name") || "").slice(0, 100);
    if (!tnr || (!snr && !name)) return json({ error: "informe tnr e snr (ou name)" }, 400);
    return json(await playerCard(base, { tnr, snr, name }));
  }

  if (p.endsWith("/api/game")) {
    const id = digits(q.get("id"));
    if (!id) return json({ error: "id inválido" }, 400);
    return json(await gamePage(base, id));
  }

  if (p.endsWith("/api/games")) {
    const fideId = digits(q.get("fideId"));
    const tnr = digits(q.get("tnr"));
    const last = (q.get("last") || "").slice(0, 60);
    const first = (q.get("first") || "").slice(0, 60);
    if (!fideId && !tnr && !last) return json({ error: "informe fideId, tnr ou last" }, 400);
    const r = await searchGames(base, { fideId, tnr, last, first });
    return json({ fideId, tnr, ...r });
  }

  const lbase = (env && env.LICHESS_BASE) || "https://lichess.org";
  if (p.endsWith("/api/lichess/tours")) {
    const fideId = digits(q.get("fideId"));
    if (!fideId) return json({ error: "fideId inválido" }, 400);
    const slug = (q.get("slug") || "").replace(/[^A-Za-z0-9_\-]/g, "").slice(0, 80);
    const queries = q.getAll("q").map((x) => x.slice(0, 60)).filter(Boolean).slice(0, 3);
    const r = await lichessTours(lbase, fideId, slug, queries);
    return json({ fideId, ...r });
  }
  if (p.endsWith("/api/lichess/tourgames")) {
    const fideId = digits(q.get("fideId"));
    const tourSlug = (q.get("tourSlug") || "").replace(/[^a-z0-9-]/g, "");
    const roundSlug = (q.get("roundSlug") || "").replace(/[^a-z0-9-]/g, "");
    const roundId = (q.get("roundId") || "").replace(/[^A-Za-z0-9]/g, "");
    const tourId = (q.get("tourId") || "").replace(/[^A-Za-z0-9]/g, "");
    if (!fideId || (tourId.length !== 8 && (!tourSlug || !roundSlug || roundId.length !== 8))) return json({ error: "parâmetros inválidos" }, 400);
    const maxGames = Number((env && env.LICHESS_MAX_GAMES) || 45);
    return json(await lichessTourGames(lbase, { tourId, tourSlug, roundSlug, roundId, fideId, maxGames }));
  }
  if (p.endsWith("/api/fetchpgn")) {
    const target = q.get("url") || "";
    const pgn = await fetchPgnUrl(target, !!(env && env.ALLOW_PRIVATE_URLS));
    return json({ url: target, pgn });
  }

  if (p.endsWith("/api/tinfo")) {
    const tnr = digits(q.get("tnr"));
    if (!tnr) return json({ error: "tnr inválido" }, 400);
    return json(await tournamentInfo(base, tnr));
  }

  return json({ error: "rota desconhecida" }, 404);
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    const cache = typeof caches !== "undefined" && caches.default ? caches.default : null;
    const noCache = new URL(request.url).searchParams.has("fresh");
    if (cache && !noCache) {
      const hit = await cache.match(request);
      if (hit) return hit;
    }
    let res;
    try {
      res = await route(request, env || {});
    } catch (e) {
      return json({ error: String((e && e.message) || e) }, 502);
    }
    if (cache && res.status === 200) {
      const copy = new Response(res.clone().body, res);
      copy.headers.set("Cache-Control", `public, max-age=${CACHE_SECONDS}`);
      ctx && ctx.waitUntil ? ctx.waitUntil(cache.put(request, copy)) : await cache.put(request, copy);
    }
    return res;
  },
};

// exporta funções internas para testes
export { findMoveRun, parseRes, playerCard, gamePage, parseForm, parsePlayerRows, searchGames, playerTournaments, tournamentInfo, decodeBytes };
