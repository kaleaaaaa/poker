'use strict';
// Texas Hold'em multiplayer server (Node + Socket.IO).
// Run:  npm install  &&  node server.js
// The server is authoritative: hidden cards never leave it until showdown.

const http = require('http');
const fs = require('fs');
const path = require('path');

const MAX_SEATS = 6;
const RESULT_DELAY = 7000;      // pause after each hand
const GRACE_MS = 120000;        // how long a disconnected player keeps their seat
const FAST = process.env.POKER_FAST === '1'; // used by tests only

// ===================== cards & hand evaluation =====================
const RNAME = {2:'Two',3:'Three',4:'Four',5:'Five',6:'Six',7:'Seven',8:'Eight',9:'Nine',10:'Ten',11:'Jack',12:'Queen',13:'King',14:'Ace'};
const plural = r => RNAME[r] === 'Six' ? 'Sixes' : RNAME[r] + 's';
const SUIT_CH = ['♠','♥','♦','♣'];
const rch = r => r <= 10 ? String(r) : 'JQKA'[r - 11];
const cardStr = c => rch(c.r) + SUIT_CH[c.s];

function makeDeck(){
  const d = [];
  for (let s = 0; s < 4; s++) for (let r = 2; r <= 14; r++) d.push({r, s, k: s * 15 + r});
  return d;
}
function shuffle(a){
  for (let i = a.length - 1; i > 0; i--){
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function eval5(c){
  const r = [c[0].r, c[1].r, c[2].r, c[3].r, c[4].r].sort((a, b) => b - a);
  const flush = c[0].s === c[1].s && c[1].s === c[2].s && c[2].s === c[3].s && c[3].s === c[4].s;
  let sh = 0;
  if (r[0] !== r[1] && r[1] !== r[2] && r[2] !== r[3] && r[3] !== r[4]){
    if (r[0] - r[4] === 4) sh = r[0];
    else if (r[0] === 14 && r[1] === 5 && r[4] === 2) sh = 5;
  }
  const g = [];
  for (let i = 0; i < 5;){ let j = i; while (j < 5 && r[j] === r[i]) j++; g.push([r[i], j - i]); i = j; }
  g.sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  let cat, tb;
  if (sh && flush){ cat = 8; tb = [sh]; }
  else if (g[0][1] === 4){ cat = 7; tb = [g[0][0], g[1][0]]; }
  else if (g[0][1] === 3 && g[1][1] === 2){ cat = 6; tb = [g[0][0], g[1][0]]; }
  else if (flush){ cat = 5; tb = r; }
  else if (sh){ cat = 4; tb = [sh]; }
  else if (g[0][1] === 3){ cat = 3; tb = [g[0][0], g[1][0], g[2][0]]; }
  else if (g[0][1] === 2 && g[1][1] === 2){ cat = 2; tb = [g[0][0], g[1][0], g[2][0]]; }
  else if (g[0][1] === 2){ cat = 1; tb = [g[0][0], g[1][0], g[2][0], g[3][0]]; }
  else { cat = 0; tb = r; }
  let score = cat;
  for (let i = 0; i < 5; i++) score = score * 15 + (tb[i] || 0);
  return score;
}
function genCombos(n, k){
  const out = [];
  (function rec(start, cur){
    if (cur.length === k){ out.push(cur.slice()); return; }
    for (let i = start; i < n; i++){ cur.push(i); rec(i + 1, cur); cur.pop(); }
  })(0, []);
  return out;
}
const COMBOS = {5: genCombos(5, 5), 6: genCombos(6, 5), 7: genCombos(7, 5)};
function bestOf(cards){
  const cs = COMBOS[cards.length];
  let best = -1, bi = 0;
  for (let i = 0; i < cs.length; i++){
    const c = cs[i];
    const sc = eval5([cards[c[0]], cards[c[1]], cards[c[2]], cards[c[3]], cards[c[4]]]);
    if (sc > best){ best = sc; bi = i; }
  }
  return {score: best, cards: cs[bi].map(i => cards[i])};
}
function bestScore(cards){
  const cs = COMBOS[cards.length];
  let best = -1;
  for (let i = 0; i < cs.length; i++){
    const c = cs[i];
    const sc = eval5([cards[c[0]], cards[c[1]], cards[c[2]], cards[c[3]], cards[c[4]]]);
    if (sc > best) best = sc;
  }
  return best;
}
function describe(score){
  const cat = Math.floor(score / 759375);
  const t0 = Math.floor(score / 50625) % 15, t1 = Math.floor(score / 3375) % 15;
  switch (cat){
    case 8: return t0 === 14 ? 'Royal Flush' : `Straight Flush, ${RNAME[t0]} high`;
    case 7: return `Four of a Kind, ${plural(t0)}`;
    case 6: return `Full House, ${plural(t0)} full of ${plural(t1)}`;
    case 5: return `Flush, ${RNAME[t0]} high`;
    case 4: return `Straight, ${RNAME[t0]} high`;
    case 3: return `Three of a Kind, ${plural(t0)}`;
    case 2: return `Two Pair, ${plural(t0)} and ${plural(t1)}`;
    case 1: return `Pair of ${plural(t0)}`;
    default: return `${RNAME[t0]} high`;
  }
}
function equity(hole, board, nOpp, sims){
  const used = new Set(hole.concat(board).map(c => c.k));
  const deck = makeDeck().filter(c => !used.has(c.k));
  const need = 5 - board.length + 2 * nOpp;
  let wins = 0;
  for (let s = 0; s < sims; s++){
    for (let i = 0; i < need; i++){
      const j = i + Math.floor(Math.random() * (deck.length - i));
      const t = deck[i]; deck[i] = deck[j]; deck[j] = t;
    }
    const full = board.concat(deck.slice(0, 5 - board.length));
    const mine = bestScore(hole.concat(full));
    let idx = 5 - board.length, lost = false, ties = 1;
    for (let o = 0; o < nOpp; o++){
      const os = bestScore([deck[idx], deck[idx + 1]].concat(full));
      idx += 2;
      if (os > mine){ lost = true; break; }
      if (os === mine) ties++;
    }
    if (!lost) wins += 1 / ties;
  }
  return wins / sims;
}
function buildPots(players){
  const live = players.filter(p => !p.folded);
  const levels = [...new Set(live.map(p => p.total))].sort((a, b) => a - b);
  const pots = [];
  let prev = 0;
  for (const lvl of levels){
    let amount = 0;
    for (const p of players) amount += Math.max(0, Math.min(p.total, lvl) - prev);
    const eligible = live.filter(p => p.total >= lvl);
    if (amount > 0) pots.push({amount, eligible});
    prev = lvl;
  }
  const sum = players.reduce((s, p) => s + p.total, 0);
  const inPots = pots.reduce((s, p) => s + p.amount, 0);
  if (sum > inPots && pots.length) pots[pots.length - 1].amount += sum - inPots;
  return pots;
}

// ===================== bots =====================
const BOT_DEFS = [
  {name: 'Rita', tag: 'Tight', pers: {aggr: 0.35, loose: 0.15, bluff: 0.05}},
  {name: 'Vegas Vic', tag: 'Aggressive', pers: {aggr: 0.85, loose: 0.7, bluff: 0.3}},
  {name: 'Doc', tag: 'Balanced', pers: {aggr: 0.5, loose: 0.4, bluff: 0.12}},
  {name: 'Lucky Lou', tag: 'Loose', pers: {aggr: 0.2, loose: 0.9, bluff: 0.06}},
  {name: 'Shark', tag: 'Sharp', pers: {aggr: 0.65, loose: 0.3, bluff: 0.15}},
  {name: 'Bluffy', tag: 'Wild', pers: {aggr: 0.9, loose: 0.8, bluff: 0.4}},
];

// ===================== table =====================
class Table {
  constructor(id, opts, hooks){
    this.id = id;
    this.name = opts.name;
    this.isPublic = !!opts.isPublic;
    this.startChips = opts.startChips;
    this.bb = opts.bb;
    this.sb = Math.max(1, Math.floor(opts.bb / 2));
    this.turnTime = opts.turnTime;                    // seconds, 0 = no limit
    this.h = hooks || {};
    this.sleep = opts.sleep || (ms => new Promise(r => setTimeout(r, ms)));
    this.resultDelay = opts.resultDelay != null ? opts.resultDelay : RESULT_DELAY;
    this.sims = opts.sims || 160;
    this.seats = new Array(MAX_SEATS).fill(null);
    this.spectators = new Map();
    this.hostToken = null;
    this.running = false; this.loopRunning = false; this.destroyed = false; this.handActive = false;
    this.handNo = 0; this.dealer = -1; this.board = [];
    this.currentBet = 0; this.minRaise = this.bb;
    this.turn = -1; this.turnId = 0; this.deadline = 0;
    this.pending = null; this.pendingTimer = null; this.turnInfo = null;
    this.result = null; this.hl = new Set(); this.street = 0; this.nextHandAt = 0;
    this.feed = [];
  }

  // ---------- helpers ----------
  update(){ if (this.h.onUpdate) this.h.onUpdate(); }
  pushFeed(item){
    this.feed.push(item);
    if (this.feed.length > 80) this.feed.shift();
    if (this.h.onFeed) this.h.onFeed(item);
  }
  log(text, cls){ this.pushFeed({t: 'log', text, cls: cls || ''}); }
  pot(){ return this.seats.reduce((s, p) => s + (p ? p.total : 0), 0); }
  handPlayers(){ return this.seats.filter(p => p && p.inHand); }
  funded(){ return this.seats.filter(p => p && p.chips > 0 && !p.leaving).length; }
  nextSeat(i){
    for (let k = 1; k <= MAX_SEATS; k++){
      const j = (((i + k) % MAX_SEATS) + MAX_SEATS) % MAX_SEATS;
      if (this.seats[j] && this.seats[j].inHand) return j;
    }
    return i;
  }
  find(token){
    for (const p of this.seats) if (p && !p.isBot && p.token === token) return p;
    return this.spectators.get(token) || null;
  }
  humanCount(){ return this.seats.filter(p => p && !p.isBot && !p.leaving).length + this.spectators.size; }
  botCount(){ return this.seats.filter(p => p && p.isBot).length; }
  mkPlayer(o){
    return {
      token: o.token || null, name: o.name, isBot: !!o.isBot, pers: o.pers, tag: o.tag || '', seat: -1,
      chips: this.startChips, hole: [], bet: 0, total: 0, folded: true, allIn: false, acted: false,
      inHand: false, last: '', showCards: false, desc: '', winner: false, score: 0, best: [],
      connected: !o.isBot, socketId: o.socketId || null, disconnectedAt: 0, leaving: false
    };
  }
  fixHost(){
    const cur = this.hostToken && this.find(this.hostToken);
    if (cur && !cur.leaving) return;
    const next = this.seats.find(p => p && !p.isBot && !p.leaving) || [...this.spectators.values()][0];
    this.hostToken = next ? next.token : null;
  }

  // ---------- membership ----------
  addHuman(token, name, socketId){
    const ex = this.find(token);
    if (ex){
      ex.socketId = socketId; ex.connected = true; ex.disconnectedAt = 0; ex.leaving = false;
      if (name) ex.name = name;
      this.fixHost(); this.update();
      return ex;
    }
    const free = this.seats.indexOf(null);
    let p;
    if (free < 0){
      p = {token, name, socketId, connected: true, disconnectedAt: 0, seat: -1, spectator: true};
      this.spectators.set(token, p);
      this.log(`${name} is watching`, 'sys');
    } else {
      p = this.mkPlayer({token, name, socketId});
      p.seat = free; this.seats[free] = p;
      this.log(`${name} sat down`, 'sys');
    }
    this.fixHost();
    this.update(); this.ensureLoop();
    return p;
  }
  sit(token){
    const sp = this.spectators.get(token);
    if (!sp) return false;
    const free = this.seats.indexOf(null);
    if (free < 0) return false;
    this.spectators.delete(token);
    const p = this.mkPlayer({token, name: sp.name, socketId: sp.socketId});
    p.seat = free; this.seats[free] = p;
    this.log(`${p.name} sat down`, 'sys');
    this.update(); this.ensureLoop();
    return true;
  }
  addBot(){
    const free = this.seats.indexOf(null);
    if (free < 0) return false;
    const used = new Set(this.seats.filter(Boolean).map(p => p.name));
    const def = BOT_DEFS.find(d => !used.has(d.name)) || {name: 'Bot ' + (free + 1), tag: 'Balanced', pers: {aggr: .5, loose: .4, bluff: .1}};
    const p = this.mkPlayer({name: def.name, isBot: true, pers: def.pers, tag: def.tag});
    p.seat = free; this.seats[free] = p;
    this.log(`${p.name} joined`, 'sys');
    this.update(); this.ensureLoop();
    return true;
  }
  removeBot(){
    for (let i = MAX_SEATS - 1; i >= 0; i--){
      const p = this.seats[i];
      if (p && p.isBot){
        if (p.inHand && this.handActive){ p.leaving = true; if (this.pending && this.pending.seat === i) this.resolvePending({type: 'fold'}); }
        else this.seats[i] = null;
        this.log(`${p.name} left`, 'sys');
        this.update();
        return true;
      }
    }
    return false;
  }
  leave(token){
    if (this.spectators.delete(token)){ this.fixHost(); this.update(); return; }
    const p = this.seats.find(x => x && !x.isBot && x.token === token);
    if (!p) return;
    this.log(`${p.name} left the table`, 'sys');
    if (p.inHand && this.handActive){
      p.leaving = true;
      if (this.pending && this.pending.seat === p.seat) this.resolvePending({type: 'fold'});
    } else this.seats[p.seat] = null;
    this.fixHost(); this.update();
  }
  onDisconnect(p){
    p.connected = false; p.disconnectedAt = Date.now();
    if (this.pending && p.seat >= 0 && this.pending.seat === p.seat){
      clearTimeout(this.pendingTimer);
      this.deadline = Date.now() + 10000;
      this.pendingTimer = setTimeout(() => this.resolvePending({type: 'timeout'}), 10000);
    }
    this.update();
  }
  rebuy(token){
    const p = this.seats.find(x => x && !x.isBot && x.token === token);
    if (!p || p.chips > 0 || p.inHand && this.handActive && !p.folded) return false;
    if (p.inHand && this.handActive) return false; // wait until the hand is over
    p.chips = this.startChips;
    this.log(`${p.name} rebought for $${this.startChips}`, 'sys');
    this.update(); this.ensureLoop();
    return true;
  }
  start(){
    this.running = true;
    this.log('Game started', 'sys');
    this.update(); this.ensureLoop();
  }
  purge(){
    const now = Date.now();
    this.seats.forEach((p, i) => {
      if (!p) return;
      if (p.leaving || (!p.isBot && !p.connected && now - p.disconnectedAt > GRACE_MS)){
        this.seats[i] = null;
        if (!p.leaving) this.log(`${p.name} timed out and left`, 'sys');
        return;
      }
      if (p.isBot && p.chips === 0) p.chips = this.startChips;
    });
    for (const [t, s] of this.spectators) if (!s.connected && now - s.disconnectedAt > GRACE_MS) this.spectators.delete(t);
    this.fixHost();
  }
  // returns true when the room is empty and should be deleted
  sweep(){
    const now = Date.now();
    if (!this.handActive) this.purge();
    else this.seats.forEach(p => {
      if (p && !p.isBot && !p.connected && now - p.disconnectedAt > GRACE_MS) p.leaving = true;
    });
    return this.humanCount() === 0;
  }
  destroy(){
    this.destroyed = true;
    clearTimeout(this.pendingTimer);
    this.resolvePending({type: 'fold'});
  }

  // ---------- views ----------
  members(){
    const out = [];
    this.seats.forEach(p => { if (p && !p.isBot) out.push(p); });
    this.spectators.forEach(p => out.push(p));
    return out;
  }
  view(token){
    const me = this.find(token);
    const mySeat = me && me.seat >= 0 ? me.seat : -1;
    const self = mySeat >= 0 ? me : null;
    const players = this.seats.map((p, i) => {
      if (!p) return null;
      const mine = p === self;
      let desc = p.showCards ? p.desc : '';
      if (mine && p.inHand && !p.folded && this.board.length >= 3 && p.hole.length && !p.showCards)
        desc = describe(bestScore(p.hole.concat(this.board)));
      return {
        seat: i, name: p.name, tag: p.tag, isBot: p.isBot, chips: p.chips, bet: p.bet,
        folded: p.inHand ? p.folded : false, allIn: p.allIn, inHand: p.inHand, connected: p.connected,
        last: p.last, desc, showCards: p.showCards, winner: p.winner, leaving: p.leaving, busted: p.chips === 0,
        hole: (mine || p.showCards) ? p.hole : [],
        hasCards: p.inHand && !p.folded && p.hole.length > 0
      };
    });
    let toAct = null;
    if (self && this.pending && this.pending.seat === mySeat && this.turnInfo) toAct = this.turnInfo.info;
    return {
      id: this.id, name: this.name, isPublic: this.isPublic, running: this.running, handNo: this.handNo,
      sb: this.sb, bb: this.bb, startChips: this.startChips, turnTime: this.turnTime,
      board: this.board, pot: this.pot(), dealer: this.dealer, turn: this.turn, turnId: this.turnId,
      deadline: this.deadline, now: Date.now(), nextHandAt: this.nextHandAt, street: this.street,
      players, result: this.result, hl: [...this.hl], isHost: this.hostToken === token,
      you: {seat: mySeat, name: me ? me.name : ''}, toAct, funded: this.funded(),
      seated: this.seats.filter(Boolean).length, spectators: this.spectators.size
    };
  }

  // ---------- game loop ----------
  ensureLoop(){
    if (!this.running || this.loopRunning || this.destroyed) return;
    if (this.funded() < 2){ this.update(); return; }
    this.loopRunning = true;
    (async () => {
      try {
        while (this.running && !this.destroyed && this.funded() >= 2){
          await this.playHand();
          if (this.destroyed) break;
          this.nextHandAt = Date.now() + this.resultDelay; this.update();
          await this.sleep(this.resultDelay);
          this.nextHandAt = 0;
          this.purge();
        }
      } catch (e){ console.error('hand loop error', e); }
      this.loopRunning = false; this.nextHandAt = 0;
      if (!this.destroyed) this.update();
    })();
  }

  async playHand(){
    const S = this.seats;
    this.purge();
    const elig = S.map((p, i) => p && p.chips > 0 ? i : -1).filter(i => i >= 0);
    if (elig.length < 2) return;
    this.handNo++;
    S.forEach(p => {
      if (!p) return;
      p.hole = []; p.bet = 0; p.total = 0; p.folded = true; p.inHand = false; p.allIn = false; p.acted = false;
      p.last = ''; p.showCards = false; p.desc = ''; p.winner = false; p.score = 0; p.best = [];
    });
    elig.forEach(i => { S[i].inHand = true; S[i].folded = false; });
    this.board = []; this.result = null; this.hl = new Set(); this.street = 0; this.nextHandAt = 0;
    this.handActive = true;
    this.dealer = this.nextSeat(this.dealer);
    const deck = shuffle(makeDeck());
    const sbIdx = elig.length === 2 ? this.dealer : this.nextSeat(this.dealer);
    const bbIdx = this.nextSeat(sbIdx);
    this.commit(S[sbIdx], this.sb); S[sbIdx].last = 'SB';
    this.commit(S[bbIdx], this.bb); S[bbIdx].last = 'BB';
    elig.forEach(i => { S[i].hole = [deck.pop(), deck.pop()]; });
    this.currentBet = this.bb; this.minRaise = this.bb;
    this.log(`Hand #${this.handNo} — dealer: ${S[this.dealer].name}`, 'sys');
    this.update(); await this.sleep(700);

    let first = this.nextSeat(bbIdx);
    for (this.street = 0; this.street < 4; this.street++){
      if (this.destroyed) return;
      if (this.street > 0){
        this.handPlayers().forEach(p => { p.bet = 0; p.acted = false; if (!p.folded && !p.allIn) p.last = ''; });
        this.currentBet = 0; this.minRaise = this.bb;
        const n = this.street === 1 ? 3 : 1;
        for (let i = 0; i < n; i++) this.board.push(deck.pop());
        this.log(`${['', 'Flop', 'Turn', 'River'][this.street]}: ${this.board.map(cardStr).join(' ')}`);
        this.update(); await this.sleep(700);
        first = this.nextSeat(this.dealer);
      }
      await this.bettingRound(first);
      if (this.handPlayers().filter(p => !p.folded).length <= 1) break;
    }
    this.turn = -1; this.turnInfo = null; this.deadline = 0;
    if (this.destroyed) return;

    const HP = this.handPlayers();
    const live = HP.filter(p => !p.folded);
    const lines = [];
    const potTotal = this.pot();
    if (live.length === 1){
      const w = live[0];
      w.chips += potTotal; w.winner = true;
      lines.push(`${w.name} wins $${potTotal} — everyone else folded`);
      this.log(`${w.name} wins $${potTotal} (everyone folded)`, 'win');
    } else {
      live.forEach(p => {
        const b = bestOf(p.hole.concat(this.board));
        p.score = b.score; p.best = b.cards; p.desc = describe(b.score); p.showCards = true;
        this.log(`${p.name} shows ${p.hole.map(cardStr).join(' ')} — ${p.desc}`);
      });
      const pots = buildPots(HP);
      const won = new Map();
      pots.forEach((pot, idx) => {
        const el = pot.eligible;
        if (el.length === 1 && pots.length > 1){
          el[0].chips += pot.amount;
          this.log(`${el[0].name} gets back $${pot.amount} (uncalled)`);
          return;
        }
        const top = Math.max(...el.map(p => p.score));
        const ws = el.filter(p => p.score === top);
        ws.sort((a, b) => ((a.seat - this.dealer + MAX_SEATS) % MAX_SEATS) - ((b.seat - this.dealer + MAX_SEATS) % MAX_SEATS));
        const share = Math.floor(pot.amount / ws.length);
        let rem = pot.amount - share * ws.length;
        ws.forEach(w => {
          const a = share + (rem > 0 ? 1 : 0); if (rem > 0) rem--;
          w.chips += a;
          won.set(w, (won.get(w) || 0) + a);
          w.winner = true;
          w.best.forEach(c => this.hl.add(c.k));
        });
      });
      for (const [w, a] of won){
        lines.push(`${w.name} wins $${a} with ${w.desc}`);
        this.log(`${w.name} wins $${a} with ${w.desc}`, 'win');
      }
    }
    HP.forEach(p => {
      p.bet = 0; p.total = 0;
      if (p.chips <= 0 && !p.isBot){
        const m = `${p.name} is out of chips`;
        lines.push(m); this.log(m, 'sys');
      }
    });
    this.result = {lines};
    this.handActive = false;
    this.update();
  }

  commit(p, amt){
    amt = Math.min(amt, p.chips);
    p.chips -= amt; p.bet += amt; p.total += amt;
    if (p.chips === 0) p.allIn = true;
    return amt;
  }

  async bettingRound(first){
    const S = this.seats;
    let i = first, guard = 0;
    while (guard++ < 800 && !this.destroyed){
      const live = this.handPlayers().filter(p => !p.folded);
      if (live.length <= 1) return;
      const can = live.filter(p => !p.allIn);
      if (can.length === 0) return;
      if (can.length === 1 && can[0].bet >= this.currentBet) return;
      if (can.every(p => p.acted && p.bet === this.currentBet)) return;
      const p = S[i]; i = (i + 1) % MAX_SEATS;
      if (!p || !p.inHand || p.folded || p.allIn) continue;
      if (p.acted && p.bet === this.currentBet) continue;
      await this.act(p);
    }
  }

  resolvePending(a){
    clearTimeout(this.pendingTimer);
    if (this.pending){ const r = this.pending.res; this.pending = null; r(a); }
  }
  humanAction(token, a){
    const p = this.seats.find(x => x && !x.isBot && x.token === token);
    if (!p || !this.pending || this.pending.seat !== p.seat) return false;
    if (!a || !['fold', 'check', 'call', 'raise'].includes(a.type)) return false;
    const to = Number(a.to);
    this.resolvePending({type: a.type, to: Number.isFinite(to) ? to : 0});
    return true;
  }

  async act(p){
    const owed = this.currentBet - p.bet;
    const info = {
      toCall: Math.min(owed, p.chips), canCheck: owed === 0,
      minTo: this.currentBet + this.minRaise, maxTo: p.bet + p.chips,
      pot: this.pot(), canRaise: p.chips > owed, currentBet: this.currentBet
    };
    this.turn = p.seat; this.turnId++;
    let a;
    if (p.isBot){
      this.turnInfo = null; this.deadline = 0;
      this.update();
      await this.sleep(600 + Math.random() * 900);
      a = this.botDecide(p, info);
    } else if (p.leaving){
      a = {type: 'fold'};
    } else {
      this.turnInfo = {seat: p.seat, info};
      // A disconnected player gets 10s only on the turn they dropped (see onDisconnect);
      // on later turns they are checked/folded almost immediately so the table keeps moving.
      const limit = !p.connected ? 1200 : this.turnTime * 1000;
      this.deadline = limit ? Date.now() + limit : 0;
      a = await new Promise(res => {
        this.pending = {seat: p.seat, res};
        if (limit > 0) this.pendingTimer = setTimeout(() => this.resolvePending({type: 'timeout'}), limit);
        this.update();
      });
    }
    if (this.destroyed) return;
    this.apply(p, a, info);
    this.turn = -1; this.turnInfo = null; this.deadline = 0;
    this.update(); await this.sleep(450);
  }

  apply(p, a, info){
    let t = a.type;
    if (t === 'timeout') t = info.canCheck ? 'check' : 'fold';
    if (t === 'check' && !info.canCheck) t = 'call';
    if (t === 'call' && info.canCheck) t = 'check';
    if (t === 'raise' && !info.canRaise) t = info.canCheck ? 'check' : 'call';
    p.acted = true;
    const nm = p.name;
    if (a.type === 'timeout') this.log(`${nm} ran out of time`, 'sys');
    if (t === 'fold'){
      p.folded = true; p.last = 'Fold'; this.log(`${nm} folds`);
    } else if (t === 'check'){
      p.last = 'Check'; this.log(`${nm} checks`);
    } else if (t === 'call'){
      const amt = this.commit(p, info.toCall);
      p.last = p.allIn ? 'All-in' : 'Call';
      this.log(`${nm} calls $${amt}${p.allIn ? ' (all-in)' : ''}`);
    } else {
      let to = Math.round(a.to);
      to = Math.min(Math.max(to, info.minTo), info.maxTo);
      const wasBet = this.currentBet === 0;
      this.commit(p, to - p.bet);
      const size = p.bet - this.currentBet;
      if (size >= this.minRaise){
        this.minRaise = size;
        this.handPlayers().forEach(o => { if (o !== p && !o.folded && !o.allIn) o.acted = false; });
      }
      this.currentBet = Math.max(this.currentBet, p.bet);
      p.last = p.allIn ? 'All-in' : (wasBet ? 'Bet' : 'Raise');
      this.log(`${nm} ${wasBet ? 'bets' : 'raises to'} $${p.bet}${p.allIn ? ' (all-in)' : ''}`);
    }
  }

  botDecide(p, info){
    const pers = p.pers || {aggr: 0.5, loose: 0.4, bluff: 0.1};
    const opps = this.handPlayers().filter(o => !o.folded && o !== p).length;
    const pot = this.pot();
    const toCall = info.toCall;
    let eq = equity(p.hole, this.board, Math.max(1, opps), this.sims);
    eq += (Math.random() - 0.5) * 0.08;
    if (toCall > 0) eq -= 0.12 * Math.min(1, toCall / Math.max(pot - toCall, 1));
    const fair = 1 / (opps + 1);
    const valueT = fair + 0.17 - 0.04 * pers.aggr;
    const potOdds = toCall / (pot + toCall || 1);
    const step = Math.max(1, Math.floor(this.sb / 2));
    const sizeTo = frac => {
      let to = this.currentBet + Math.max(this.minRaise, Math.round(pot * frac / step) * step);
      to = Math.max(to, info.minTo);
      if (to >= p.bet + p.chips * 0.7) to = info.maxTo;
      return Math.min(to, info.maxTo);
    };
    const bluffChance = pers.bluff * (opps <= 1 ? 1 : 0.5);
    if (info.canCheck){
      if (eq > valueT && Math.random() < 0.5 + pers.aggr * 0.4)
        return {type: 'raise', to: sizeTo(Math.min(1, 0.45 + (eq - valueT) * 1.5))};
      if (info.canRaise && Math.random() < bluffChance * 0.6)
        return {type: 'raise', to: sizeTo(0.4 + Math.random() * 0.2)};
      return {type: 'check'};
    }
    if (info.canRaise && eq > valueT + 0.1 && Math.random() < 0.35 + pers.aggr * 0.5)
      return {type: 'raise', to: sizeTo(0.6 + Math.random() * 0.4)};
    const cheap = toCall <= this.bb * 0.5 && eq > fair * 0.8;
    if (eq > potOdds + 0.02 - pers.loose * 0.06 || cheap) return {type: 'call'};
    if (info.canRaise && toCall < pot * 0.5 && Math.random() < bluffChance * 0.25)
      return {type: 'raise', to: sizeTo(0.7)};
    return {type: 'fold'};
  }
}

// ===================== sockets / rooms =====================
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, n);
const pick = (v, allowed, d) => allowed.includes(Number(v)) ? Number(v) : d;

function attachSockets(io, rooms){
  const ROOM_CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const newId = () => {
    for (let n = 0; n < 50; n++){
      let id = ''; for (let i = 0; i < 4; i++) id += ROOM_CH[Math.floor(Math.random() * ROOM_CH.length)];
      if (!rooms.has(id)) return id;
    }
    return 'R' + Date.now().toString(36).toUpperCase().slice(-5);
  };
  const roomList = () => [...rooms.values()].filter(r => r.isPublic).map(r => ({
    id: r.id, name: r.name, humans: r.humanCount(), bots: r.botCount(), seated: r.seats.filter(Boolean).length,
    max: MAX_SEATS, running: r.running, startChips: r.startChips, sb: r.sb, bb: r.bb, turnTime: r.turnTime
  })).sort((a, b) => b.humans - a.humans);
  let listTimer = null;
  const pushList = () => {
    if (listTimer) return;
    listTimer = setTimeout(() => { listTimer = null; io.to('lobby').emit('rooms', roomList()); }, 400);
  };
  const toMember = (m, ev, data) => { if (m.socketId && m.connected) io.to(m.socketId).emit(ev, data); };

  function makeRoom(opts){
    const id = newId();
    const room = new Table(id, Object.assign({}, opts, FAST ? {resultDelay: 60, sims: 25, sleep: () => new Promise(r => setTimeout(r, 1))} : {}), {
      onUpdate: () => { room.members().forEach(m => toMember(m, 'state', room.view(m.token))); pushList(); },
      onFeed: item => room.members().forEach(m => toMember(m, 'feedItem', item))
    });
    rooms.set(id, room);
    return room;
  }

  io.on('connection', socket => {
    let token = null, name = 'Player', roomId = null, lastChat = 0;
    const room = () => roomId ? rooms.get(roomId) : null;
    const err = msg => socket.emit('err', msg);
    const enter = (r, nm) => {
      roomId = r.id;
      socket.leave('lobby');
      const m = r.addHuman(token, nm, socket.id);
      socket.emit('joined', {roomId: r.id});
      socket.emit('feed', r.feed);
      socket.emit('state', r.view(token));
      return m;
    };
    const exit = () => {
      const r = room();
      if (r){
        r.leave(token);
        if (r.humanCount() === 0){ r.destroy(); rooms.delete(r.id); }
      }
      roomId = null;
      socket.join('lobby');
      pushList();
    };

    socket.on('hello', d => {
      d = d || {};
      if (typeof d.token !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(d.token)) return err('Bad session');
      token = d.token;
      name = clean(d.name, 16) || 'Player';
      let found = null;
      for (const r of rooms.values()) if (r.find(token)){ found = r; break; }
      if (found){
        roomId = found.id; socket.leave('lobby');
        found.addHuman(token, null, socket.id);
        socket.emit('ready', {rooms: [], roomId: found.id});
        socket.emit('feed', found.feed);
        socket.emit('state', found.view(token));
      } else {
        socket.join('lobby');
        socket.emit('ready', {rooms: roomList(), roomId: null});
      }
    });

    socket.on('createRoom', d => {
      if (!token || room()) return;
      d = d || {};
      name = clean(d.name, 16) || name;
      const bb = pick(d.bb, [10, 20, 50, 100], 20);
      const opts = {
        name: clean(d.tableName, 24) || `${name}'s table`,
        isPublic: d.isPublic !== false,
        startChips: pick(d.startChips, [500, 1000, 2000, 5000], 1000),
        bb, turnTime: pick(d.turnTime, [0, 15, 30, 60], 0)
      };
      const r = makeRoom(opts);
      enter(r, name);
      const bots = Math.max(0, Math.min(MAX_SEATS - 1, Math.floor(Number(d.bots) || 0)));
      for (let i = 0; i < bots; i++) r.addBot();
      if (d.autoStart && r.seats.filter(Boolean).length >= 2) r.start();
    });

    socket.on('quickPlay', d => {
      if (!token || room()) return;
      name = clean(d && d.name, 16) || name;
      const r = makeRoom({name: `${name} vs Bots`, isPublic: false, startChips: 1000, bb: 20, turnTime: 0});
      enter(r, name);
      for (let i = 0; i < 4; i++) r.addBot();
      r.start();
    });

    socket.on('joinRoom', d => {
      if (!token || room()) return;
      d = d || {};
      const r = rooms.get(String(d.id || '').toUpperCase().trim());
      if (!r) return err('Table not found — check the code');
      name = clean(d.name, 16) || name;
      enter(r, name);
    });

    socket.on('leaveRoom', () => { if (!token) return; exit(); socket.emit('left', {rooms: roomList()}); });
    socket.on('sit', () => { const r = room(); if (r && !r.sit(token)) err('No free seat right now'); });
    socket.on('startGame', () => {
      const r = room(); if (!r || r.hostToken !== token || r.running) return;
      if (r.seats.filter(Boolean).length < 2) return err('Need at least 2 players — add a bot or invite a friend');
      r.start();
    });
    socket.on('addBot', () => { const r = room(); if (r && r.hostToken === token && !r.addBot()) err('Table is full'); });
    socket.on('removeBot', () => { const r = room(); if (r && r.hostToken === token) r.removeBot(); });
    socket.on('rebuy', () => { const r = room(); if (r && !r.rebuy(token)) err('You can rebuy once the hand is over'); });
    socket.on('action', a => { const r = room(); if (r) r.humanAction(token, a); });
    socket.on('chat', text => {
      const r = room(); if (!r) return;
      const now = Date.now();
      if (now - lastChat < 600) return;
      lastChat = now;
      const t = clean(text, 200);
      if (!t) return;
      const m = r.find(token);
      r.pushFeed({t: 'chat', who: m ? m.name : name, text: t});
    });

    socket.on('disconnect', () => {
      const r = room();
      if (r){
        const m = r.find(token);
        if (m && m.socketId === socket.id) r.onDisconnect(m);
      }
      pushList();
    });
  });

  const sweepTimer = setInterval(() => {
    for (const [id, r] of rooms){
      if (r.sweep()){ r.destroy(); rooms.delete(id); }
    }
    pushList();
  }, 30000);
  if (sweepTimer.unref) sweepTimer.unref();
}

module.exports = {Table, attachSockets, eval5, bestOf, describe, buildPots, makeDeck, equity, MAX_SEATS};

// ===================== http server =====================
if (require.main === module){
  const PORT = process.env.PORT || 3000;
  const htmlPath = path.join(__dirname, 'poker.html');
  const server = http.createServer((req, res) => {
    const url = (req.url || '/').split('?')[0];
    if (url === '/health'){ res.writeHead(200, {'Content-Type': 'text/plain'}); return res.end('ok'); }
    if (url === '/' || url === '/index.html' || url === '/poker.html'){
      fs.readFile(htmlPath, (e, buf) => {
        if (e){ res.writeHead(404); return res.end('poker.html not found next to server.js'); }
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
        res.end(buf);
      });
      return;
    }
    res.writeHead(404); res.end('Not found');
  });
  const {Server} = require('socket.io');
  const io = new Server(server, {cors: {origin: '*'}, pingInterval: 10000, pingTimeout: 20000});
  attachSockets(io, new Map());
  server.listen(PORT, () => console.log(`Poker server listening on :${PORT}`));
}
