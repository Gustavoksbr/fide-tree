// Construção da árvore de aberturas (estilo OpeningTree).
import { Chess } from "./vendor/chess.js";

export const START_KEY = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -";
export const fenKey = (fen) => fen.split(" ").slice(0, 4).join(" ");

const MAX_INDEX_PLY = 80;

/** Calcula (uma única vez por partida) a sequência de posições. */
export function ensurePath(game) {
  if (game.path) return game.path;
  const c = new Chess();
  const path = [];
  for (let i = 0; i < Math.min(game.moves.length, MAX_INDEX_PLY); i++) {
    const key = fenKey(c.fen());
    let mv;
    try {
      mv = c.move(game.moves[i]);
    } catch {
      mv = null;
    }
    if (!mv) {
      game.invalidAt = i;
      break;
    }
    path.push({ key, san: mv.san, from: mv.from, to: mv.to });
  }
  game.endKey = fenKey(c.fen());
  game.path = path;
  return path;
}

function emptyStats() {
  return { n: 0, w: 0, d: 0, l: 0, oppSum: 0, oppN: 0, last: "", games: [] };
}
function add(st, g) {
  st.n++;
  if (g.score === 1) st.w++;
  else if (g.score === 0.5) st.d++;
  else if (g.score === 0) st.l++;
  if (g.oppElo) {
    st.oppSum += g.oppElo;
    st.oppN++;
  }
  if (g.date && g.date > st.last) st.last = g.date;
  st.games.push(g.id);
}

/**
 * @returns {Map<string,{stats:any, moves:Map<string,any>}>}
 */
export function buildTree(games, maxPly) {
  const tree = new Map();
  for (const g of games) {
    const path = ensurePath(g);
    const lim = Math.min(path.length, maxPly);
    for (let i = 0; i <= lim; i++) {
      const key = i < path.length ? path[i].key : i === path.length ? g.endKey : null;
      if (!key) break;
      let node = tree.get(key);
      if (!node) {
        node = { stats: emptyStats(), moves: new Map() };
        tree.set(key, node);
      }
      add(node.stats, g);
      if (i < lim) {
        const step = path[i];
        let m = node.moves.get(step.san);
        if (!m) {
          m = { san: step.san, from: step.from, to: step.to, ...emptyStats() };
          node.moves.set(step.san, m);
        }
        add(m, g);
      }
    }
  }
  return tree;
}

/** Performance aproximada (fórmula logística com teto de ±800). */
export function performance(avgOpp, score, n) {
  if (!n || !avgOpp) return null;
  let p = score / n;
  p = Math.min(Math.max(p, 0.01), 0.99);
  const dp = Math.max(-800, Math.min(800, -400 * Math.log10(1 / p - 1)));
  return Math.round(avgOpp + dp);
}
