// Tabuleiro simples (DOM + SVG), com clique, arrastar, setas e destaque.
// Peças: sprite SVG (Cburnett, CC BY-SA 3.0) injetado em index.html.

const FILES = "abcdefgh";

export class Board {
  /**
   * @param {HTMLElement} el
   * @param {{ onMove:(from:string,to:string)=>boolean|void, legalMoves:(sq:string)=>string[], turn:()=>'w'|'b' }} opts
   */
  constructor(el, opts) {
    this.el = el;
    this.opts = opts;
    this.orientation = "w";
    this.position = {}; // sq -> 'wp'
    this.lastMove = null;
    this.selected = null;
    this.arrows = [];
    this.hoverArrow = null;
    this.drag = null;
    this.build();
  }

  build() {
    this.el.classList.add("board");
    this.el.innerHTML = "";
    this.squaresEl = document.createElement("div");
    this.squaresEl.className = "squares";
    this.el.appendChild(this.squaresEl);
    this.svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    this.svg.setAttribute("viewBox", "0 0 800 800");
    this.svg.classList.add("arrows");
    this.el.appendChild(this.svg);
    this.squares = {};
    for (let i = 0; i < 64; i++) {
      const d = document.createElement("div");
      d.className = "sq";
      this.squaresEl.appendChild(d);
    }
    this.el.addEventListener("pointerdown", (e) => this.onDown(e));
    window.addEventListener("pointermove", (e) => this.onMoveP(e));
    window.addEventListener("pointerup", (e) => this.onUp(e));
    this.el.addEventListener("contextmenu", (e) => e.preventDefault());
  }

  sqAt(index) {
    const r = Math.floor(index / 8);
    const c = index % 8;
    return this.orientation === "w" ? FILES[c] + (8 - r) : FILES[7 - c] + (r + 1);
  }
  coords(sq) {
    const f = FILES.indexOf(sq[0]);
    const r = +sq[1] - 1;
    const x = this.orientation === "w" ? f : 7 - f;
    const y = this.orientation === "w" ? 7 - r : r;
    return { x, y };
  }

  setPosition(fen, lastMove) {
    this.position = {};
    const rows = fen.split(" ")[0].split("/");
    rows.forEach((row, ri) => {
      let c = 0;
      for (const ch of row) {
        if (/\d/.test(ch)) c += +ch;
        else {
          const color = ch === ch.toUpperCase() ? "w" : "b";
          this.position[FILES[c] + (8 - ri)] = color + ch.toLowerCase();
          c++;
        }
      }
    });
    this.lastMove = lastMove || null;
    this.selected = null;
    this.render();
  }

  flip() {
    this.orientation = this.orientation === "w" ? "b" : "w";
    this.render();
  }
  setOrientation(c) {
    if (c !== this.orientation) {
      this.orientation = c;
      this.render();
    }
  }

  render() {
    const kids = this.squaresEl.children;
    const legal = this.selected ? new Set(this.opts.legalMoves(this.selected)) : new Set();
    for (let i = 0; i < 64; i++) {
      const sq = this.sqAt(i);
      const d = kids[i];
      const f = FILES.indexOf(sq[0]);
      const r = +sq[1];
      const light = (f + r) % 2 === 1;
      let cls = "sq " + (light ? "light" : "dark");
      if (this.lastMove && (this.lastMove.from === sq || this.lastMove.to === sq)) cls += " last";
      if (this.selected === sq) cls += " sel";
      if (legal.has(sq)) cls += this.position[sq] ? " cap" : " dot";
      d.className = cls;
      d.dataset.sq = sq;
      const p = this.position[sq];
      const isDragging = this.drag && this.drag.from === sq && this.drag.moved;
      let html = p ? `<svg class="pc${isDragging ? " ghost" : ""}" viewBox="0 0 40 40"><use href="#${p}"/></svg>` : "";
      d.innerHTML = html;
    }
    this.renderArrows();
    if (this.opts.onOrientation && this._lastOri !== this.orientation) {
      this._lastOri = this.orientation;
      this.opts.onOrientation(this.orientation);
    }
  }

  setArrows(list) {
    this.arrows = list || [];
    this.renderArrows();
  }
  setHoverArrow(a) {
    this.hoverArrow = a;
    this.renderArrows();
  }

  renderArrows() {
    const all = [...this.arrows];
    if (this.hoverArrow) all.push({ ...this.hoverArrow, hover: true });
    let out = `<defs>
      <marker id="ah" markerWidth="4" markerHeight="4" refX="2.05" refY="2" orient="auto"><path d="M0,0 L4,2 L0,4 z" fill="context-stroke"/></marker>
    </defs>`;
    for (const a of all) {
      const p1 = this.coords(a.from);
      const p2 = this.coords(a.to);
      const x1 = p1.x * 100 + 50, y1 = p1.y * 100 + 50;
      let x2 = p2.x * 100 + 50, y2 = p2.y * 100 + 50;
      const dx = x2 - x1, dy = y2 - y1;
      const len = Math.hypot(dx, dy) || 1;
      const w = a.hover ? 16 : Math.max(6, Math.min(22, a.weight || 10));
      const shorten = w * 1.6;
      x2 -= (dx / len) * shorten;
      y2 -= (dy / len) * shorten;
      const color = a.color || "rgba(21,120,27,.75)";
      out += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${color}" stroke-width="${w}" stroke-linecap="round" marker-end="url(#ah)" opacity="${a.hover ? 0.95 : a.opacity ?? 0.8}"/>`;
    }
    this.svg.innerHTML = out;
  }

  squareFromPoint(x, y) {
    const r = this.squaresEl.getBoundingClientRect();
    if (x < r.left || y < r.top || x >= r.right || y >= r.bottom) return null;
    const c = Math.floor(((x - r.left) / r.width) * 8);
    const rr = Math.floor(((y - r.top) / r.height) * 8);
    return this.sqAt(rr * 8 + c);
  }

  onDown(e) {
    if (e.button !== 0) return;
    const sq = this.squareFromPoint(e.clientX, e.clientY);
    if (!sq) return;
    const p = this.position[sq];
    const turn = this.opts.turn();
    if (this.selected && this.selected !== sq && (!p || p[0] !== turn)) {
      const from = this.selected;
      this.selected = null;
      if (this.opts.onMove(from, sq) === false) this.render();
      return;
    }
    if (p && p[0] === turn) {
      e.preventDefault();
      this.selected = sq;
      this.drag = { from: sq, x: e.clientX, y: e.clientY, moved: false, piece: p };
      this.render();
    } else {
      this.selected = null;
      this.render();
    }
  }

  onMoveP(e) {
    if (!this.drag) return;
    const d = this.drag;
    if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 4) return;
    if (!d.moved) {
      d.moved = true;
      const size = this.squaresEl.getBoundingClientRect().width / 8;
      d.el = document.createElement("div");
      d.el.className = "drag-piece";
      d.el.style.width = d.el.style.height = size + "px";
      d.el.innerHTML = `<svg viewBox="0 0 40 40"><use href="#${d.piece}"/></svg>`;
      document.body.appendChild(d.el);
      this.render();
    }
    const s = parseFloat(d.el.style.width);
    d.el.style.transform = `translate(${e.clientX - s / 2}px, ${e.clientY - s / 2}px)`;
  }

  onUp(e) {
    if (!this.drag) return;
    const d = this.drag;
    this.drag = null;
    if (d.el) d.el.remove();
    if (!d.moved) return; // clique simples: mantém seleção
    const to = this.squareFromPoint(e.clientX, e.clientY);
    this.selected = null;
    if (to && to !== d.from) {
      if (this.opts.onMove(d.from, to) === false) this.render();
    } else this.render();
  }
}
