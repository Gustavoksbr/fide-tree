// Parser de PGN tolerante (cabeçalhos + lances da linha principal).

export function splitPgn(text) {
  if (!text) return [];
  const t = String(text).replace(/\r\n?/g, "\n").replace(/^﻿/, "");
  const chunks = [];
  let cur = [];
  let seenMoves = false;
  for (const line of t.split("\n")) {
    const isHeader = HEADER_LINE.test(line);
    if (isHeader && seenMoves) {
      chunks.push(cur.join("\n"));
      cur = [];
      seenMoves = false;
    }
    if (!isHeader && line.trim()) seenMoves = true;
    cur.push(line);
  }
  if (cur.join("").trim()) chunks.push(cur.join("\n"));
  return chunks.map((c) => c.trim()).filter((c) => c && /\[\w+\s+"/.test(c));
}

// Uma linha de cabeçalho por linha; o valor vai até a ÚLTIMA aspa da linha, porque há PGNs
// com aspas não escapadas no nome do evento, ex.: [Event "1º Aberto do Brasil "Memorial X""]
const HEADER_LINE = /^\s*\[(\w+)\s+"(.*)"\s*\]\s*$/;

export function parseHeaders(chunk) {
  const h = {};
  for (const line of chunk.split(/\r?\n/)) {
    const m = line.match(HEADER_LINE);
    if (m) h[m[1]] = m[2].replace(/\\"/g, '"');
  }
  return h;
}

export function movetext(chunk) {
  return chunk
    .split(/\r?\n/)
    .filter((line) => !HEADER_LINE.test(line))
    .join("\n")
    .trim();
}

// SAN válido (com captura, promoção, roque, xeque); descarta palavras soltas que não são lances
const SAN_RE = /^([KQRBN][a-h]?[1-8]?x?[a-h][1-8]|[a-h](?:x[a-h])?[1-8](?:=?[QRBN])?|O-O(?:-O)?)[+#]?$/;

export function sanTokens(text) {
  let s = text.replace(/\{[^}]*\}/g, " ").replace(/;[^\n]*/g, " ");
  // remove variantes aninhadas
  let prev;
  do {
    prev = s;
    s = s.replace(/\([^()]*\)/g, " ");
  } while (s !== prev);
  s = s.replace(/\$\d+/g, " ").replace(/\d+\.(\.\.)?/g, " ");
  return s
    .split(/\s+/)
    .map((x) => x.replace(/[!?]+$/, ""))
    .map((x) => x.replace(/^0-0-0/, "O-O-O").replace(/^0-0/, "O-O"))
    .filter((x) => x && SAN_RE.test(x));
}

export function normDate(d) {
  if (!d) return "";
  const m = String(d).match(/(\d{4})[.\-/](\d{2}|\?\?)?[.\-/]?(\d{2}|\?\?)?/);
  if (!m) return "";
  const y = m[1];
  if (y === "????" || y === "0000") return "";
  const mo = m[2] && m[2] !== "??" ? m[2] : "";
  const da = m[3] && m[3] !== "??" ? m[3] : "";
  return [y, mo, da].filter(Boolean).join("-");
}

export function resultScore(result, color) {
  if (result === "1-0") return color === "w" ? 1 : 0;
  if (result === "0-1") return color === "b" ? 1 : 0;
  if (result === "1/2-1/2" || result === "½-½") return 0.5;
  return null;
}

export function normName(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\b(gm|im|fm|cm|wgm|wim|wfm|wcm|dr|prof)\b\.?/g, " ")
    .replace(/[^a-z\s,]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Pontua a semelhança entre um nome do PGN e um conjunto de apelidos do jogador. */
export function nameScore(pgnName, aliases) {
  const n = normName(pgnName);
  if (!n) return 0;
  const [last = "", rest = ""] = n.includes(",") ? n.split(",") : [n.split(" ").slice(-1)[0], n.split(" ").slice(0, -1).join(" ")];
  const lastT = last.trim().split(" ").filter(Boolean);
  const restT = rest.trim().split(" ").filter(Boolean);
  let best = 0;
  for (const a of aliases) {
    const an = normName(a);
    if (!an) continue;
    if (an.replace(/[,\s]/g, "") === n.replace(/[,\s]/g, "")) return 10;
    const [al = "", ar = ""] = an.includes(",") ? an.split(",") : [an.split(" ").slice(-1)[0], an.split(" ").slice(0, -1).join(" ")];
    const alT = al.trim().split(" ").filter(Boolean);
    const arT = ar.trim().split(" ").filter(Boolean);
    const allA = new Set([...alT, ...arT]);
    let s = 0;
    if (lastT.length && lastT.every((t) => allA.has(t))) s += 4;
    else if (lastT.some((t) => t.length > 2 && allA.has(t))) s += 2;
    for (const t of restT) {
      if (allA.has(t)) s += 1.5;
      else if (t.length <= 2 && [...allA].some((x) => x[0] === t[0])) s += 0.5;
    }
    best = Math.max(best, s);
  }
  return best;
}
