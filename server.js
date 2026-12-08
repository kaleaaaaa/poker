'use strict';
// Texas Hold'em multiplayer server (Node + Socket.IO). Standalone: just this file + poker.html.
//   npm install  &&  node server.js
// Profiles (name only, no password) are kept in memory and saved to profiles.json next to this file.
// Players can also export / import their progress as a JSON file from the start screen, and the
// browser keeps a copy to restore automatically if the server's file was wiped (e.g. a Render redeploy).
// The server is authoritative: hidden cards never leave it until showdown.

const http = require('http');
const fs = require('fs');
const path = require('path');

const MAX_SEATS = 6;
const RESULT_DELAY = 7000;      // pause after each hand
const GRACE_MS = 120000;        // how long a disconnected player keeps their seat
const NEW_PROFILE_CHIPS = 1000;
const RELOAD_CHIPS = 1000;
const FAST = process.env.POKER_FAST === '1'; // used by tests only

// ===================== cosmetics =====================
const CATALOG = {
  felt: [
    {id: 'green', name: 'Classic Green', price: 0},
    {id: 'blue', name: 'Midnight Blue', price: 0},
    {id: 'purple', name: 'Amethyst', price: 1500},
    {id: 'red', name: 'Crimson', price: 1500},
    {id: 'black', name: 'Onyx', price: 3000},
    {id: 'gold', name: 'Gold Rush', price: 10000},
    {id: 'royal', name: 'Royal Velvet', price: 0, reserved: true},
  ],
  back: [
    {id: 'blue', name: 'Classic Blue', price: 0},
    {id: 'red', name: 'Ruby', price: 400},
    {id: 'green', name: 'Emerald', price: 400},
    {id: 'purple', name: 'Amethyst', price: 1000},
    {id: 'black', name: 'Carbon', price: 2000},
    {id: 'gold', name: 'Gilded', price: 5000},
    {id: 'royal', name: 'Royal Crest', price: 0, reserved: true},
  ],
  avatar: [
    {id: 'smile', name: 'Smile', emoji: '🙂', price: 0},
    {id: 'cool', name: 'Cool', emoji: '😎', price: 0},
    {id: 'cowboy', name: 'Cowboy', emoji: '🤠', price: 0},
    {id: 'fox', name: 'Fox', emoji: '🦊', price: 300},
    {id: 'panda', name: 'Panda', emoji: '🐼', price: 300},
    {id: 'lion', name: 'Lion', emoji: '🦁', price: 800},
    {id: 'shark', name: 'Shark', emoji: '🦈', price: 1500},
    {id: 'joker', name: 'Joker', emoji: '🃏', price: 2500},
    {id: 'dragon', name: 'Dragon', emoji: '🐉', price: 4000},
    {id: 'crown', name: 'Crown', emoji: '👑', price: 10000},
    {id: 'phoenix', name: 'Phoenix', emoji: '🔥', price: 0, reserved: true},
  ],
};
// Reserved cosmetics are not for sale: they are granted to specific names.
// Key = profile name in lowercase, value = list of 'type:id'. Edit and redeploy to grant.
const RESERVED = {
  // 'yourname': ['felt:royal', 'back:royal', 'avatar:phoenix'],
};
const DEFAULTS = {felt: 'green', back: 'blue', avatar: 'smile'};
const itemOf = (type, id) => (CATALOG[type] || []).find(i => i.id === id) || null;
const reservedOf = key => RESERVED[key] || [];
function owns(p, type, id){
  const it = itemOf(type, id);
  if (!it) return false;
  if (!it.reserved && it.price === 0) return true;
  const k = type + ':' + id;
  return p.owned.includes(k) || reservedOf(p.key).includes(k);
}
const equippedOf = (p, type) => owns(p, type, p.equipped[type]) ? p.equipped[type] : DEFAULTS[type];
const emojiOf = (p) => { const it = itemOf('avatar', equippedOf(p, 'avatar')); return it ? it.emoji : '🙂'; };

// ===================== profiles =====================
function cleanName(s){
  s = String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 16).trim();
  if (s.length < 2 || !/^[\p{L}\p{N} _-]+$/u.test(s)) return '';
  return s;
}
const nameKey = s => s.toLowerCase();
function newProfile(name){
  return {
    key: nameKey(name), name, chips: NEW_PROFILE_CHIPS,
    stats: {hands: 0, won: 0, biggest: 0, best: null, tourneys: 0, reloads: 0, peak: NEW_PROFILE_CHIPS},
    owned: [], equipped: Object.assign({}, DEFAULTS), created: Date.now(), seen: Date.now()
  };
}
function normalizeProfile(raw){
  const p = Object.assign(newProfile(raw.name || 'Player'), raw);
  p.stats = Object.assign({hands: 0, won: 0, biggest: 0, best: null, tourneys: 0, reloads: 0, peak: Math.max(NEW_PROFILE_CHIPS, p.chips || 0)}, raw.stats || {});
  p.equipped = Object.assign({}, DEFAULTS, raw.equipped || {});
  p.owned = Array.isArray(raw.owned) ? raw.owned : [];
  p.key = raw.key || nameKey(p.name);
  p.chips = Math.max(0, Math.round(Number(p.chips) || 0));
  return p;
}
function publicProfile(p){
  const shop = [];
  for (const type of ['felt', 'back', 'avatar']) for (const it of CATALOG[type]){
    const granted = reservedOf(p.key).includes(type + ':' + it.id);
    if (it.reserved && !granted) continue;
    shop.push({type, id: it.id, name: it.name, price: it.reserved ? 0 : it.price, emoji: it.emoji || '', reserved: !!it.reserved, owned: owns(p, type, it.id)});
  }
  const s = p.stats;
  return {
    name: p.name, chips: p.chips,
    stats: {hands: s.hands, won: s.won, biggest: s.biggest, best: s.best ? s.best.desc : '', tourneys: s.tourneys, reloads: s.reloads, peak: s.peak},
    equipped: {felt: equippedOf(p, 'felt'), back: equippedOf(p, 'back'), avatar: equippedOf(p, 'avatar')},
    shop, save: exportSave(p)
  };
}

// Validates a progress file coming from a player and turns it into a clean profile.
// Returns null when it is not a usable save. (Honor system: there are no passwords, so a
// save is trusted as long as it is well formed and within sane limits.)
function sanitizeSave(raw, key){
  try {
    if (!raw || typeof raw !== 'object' || raw.game !== 'poker' || !raw.profile || typeof raw.profile !== 'object') return null;
    const r = raw.profile;
    const nm = cleanName(r.name);
    if (!nm || nameKey(nm) !== key) return null;
    const num = (v, max) => Math.max(0, Math.min(max, Math.round(Number(v) || 0)));
    const st = r.stats || {};
    const p = newProfile(nm);
    p.chips = num(r.chips, 1e9);
    p.stats = {
      hands: num(st.hands, 1e7), won: num(st.won, 1e7), biggest: num(st.biggest, 1e10), tourneys: num(st.tourneys, 1e6),
      reloads: num(st.reloads, 1e6), peak: Math.max(p.chips, num(st.peak, 1e10)),
      best: st.best && typeof st.best === 'object' && Number.isFinite(Number(st.best.score)) ? {score: num(st.best.score, 1e9), desc: clean(st.best.desc, 60)} : null
    };
    p.owned = (Array.isArray(r.owned) ? r.owned : []).filter(k => {
      if (typeof k !== 'string') return false;
      const [type, id] = k.split(':'); const it = itemOf(type, id);
      return !!it && !it.reserved;
    }).slice(0, 100);
    const eq = r.equipped || {};
    for (const type of ['felt', 'back', 'avatar']) if (typeof eq[type] === 'string' && itemOf(type, eq[type])) p.equipped[type] = eq[type];
    p.created = num(r.created, 4e12) || Date.now();
    return p;
  } catch (e){ return null; }
}
function exportSave(p){
  return {game: 'poker', version: 1, exportedAt: new Date().toISOString(), profile: {
    name: p.name, chips: p.chips, stats: p.stats, owned: p.owned, equipped: p.equipped, created: p.created
  }};
}

class Store {
  // 'file' when a path is given (saved to JSON), otherwise 'memory' (tests)
  constructor(opts = {}){
    this.file = opts.file || '';
    this.mode = this.file ? 'file' : 'memory';
    this.cache = new Map();
    this.dirty = new Set();
    this.topCache = {at: 0, n: 0, list: []};
    if (this.file) this.loadFile();
  }
  loadFile(){
    let txt;
    try { txt = fs.readFileSync(this.file, 'utf8'); } catch (e){ if (e.code !== 'ENOENT') console.error('profile file read failed:', e.message); return; }
    try {
      const j = JSON.parse(txt);
      for (const k of Object.keys(j)) this.cache.set(k, normalizeProfile(j[k]));
    } catch (e){
      console.error('profile file is corrupt, keeping a copy at', this.file + '.corrupt');
      try { fs.writeFileSync(this.file + '.corrupt', txt); } catch (e2){}
    }
  }
  writeFile(){
    const obj = {};
    for (const [k, p] of this.cache) obj[k] = p;
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, this.file);
  }
  async getOrCreate(key, name){
    let p = this.cache.get(key);
    if (p) return p;
    p = newProfile(name);
    this.cache.set(key, p);
    this.dirty.add(key);
    return p;
  }
  // Replace the contents of a cached profile in place (other code holds references to it).
  replace(p, fresh){
    p.chips = fresh.chips; p.stats = fresh.stats; p.owned = fresh.owned; p.equipped = fresh.equipped; p.created = fresh.created;
    this.mark(p);
  }
  mark(p){ p.seen = Date.now(); this.dirty.add(p.key); }
  async flush(){
    if (!this.dirty.size) return;
    this.dirty.clear();
    if (this.mode !== 'file') return;
    try { this.writeFile(); }
    catch (e){ console.error('profile save failed (will retry):', e.message); this.dirty.add('*'); }
  }
  async top(n = 10){
    const now = Date.now();
    if (now - this.topCache.at < 5000 && this.topCache.n === n) return this.topCache.list;
    const list = [...this.cache.values()].sort((a, b) => b.chips - a.chips).slice(0, n)
      .map(p => ({name: p.name, chips: p.chips, won: p.stats.won, hands: p.stats.hands, tourneys: p.stats.tourneys, avatar: emojiOf(p)}));
    this.topCache = {at: now, n, list};
    return list;
  }
}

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
  {name: 'Rita', tag: 'Tight', avatar: '🦉', back: 'red', pers: {aggr: 0.35, loose: 0.15, bluff: 0.05}},
  {name: 'Vegas Vic', tag: 'Aggressive', avatar: '🎰', back: 'black', pers: {aggr: 0.85, loose: 0.7, bluff: 0.3}},
  {name: 'Doc', tag: 'Balanced', avatar: '🩺', back: 'green', pers: {aggr: 0.5, loose: 0.4, bluff: 0.12}},
  {name: 'Lucky Lou', tag: 'Loose', avatar: '🍀', back: 'purple', pers: {aggr: 0.2, loose: 0.9, bluff: 0.06}},
  {name: 'Shark', tag: 'Sharp', avatar: '🦈', back: 'blue', pers: {aggr: 0.65, loose: 0.3, bluff: 0.15}},
  {name: 'Bluffy', tag: 'Wild', avatar: '🎭', back: 'gold', pers: {aggr: 0.9, loose: 0.8, bluff: 0.4}},
];

// ===================== table =====================
const LEVEL_MULT = [1, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 100];

class Table {
  constructor(id, opts, hooks){
    this.id = id;
    this.name = opts.name;
    this.isPublic = !!opts.isPublic;
    this.mode = opts.mode === 'tourney' ? 'tourney' : 'cash';
    this.startChips = opts.startChips;                 // bots' stack in cash, everyone's stack in a tournament
    this.levelHands = opts.levelHands || 8;
    this.schedule = LEVEL_MULT.map(m => Math.max(2, Math.round(opts.bb * m / 2) * 2));
    this.level = 0;
    if (this.mode === 'tourney'){ this.bb = this.schedule[0]; this.sb = this.bb / 2; }
    else { this.bb = opts.bb; this.sb = Math.max(1, Math.floor(opts.bb / 2)); }
    this.turnTime = opts.turnTime;                     // seconds, 0 = no limit
    this.h = hooks || {};
    this.sleep = opts.sleep || (ms => new Promise(r => setTimeout(r, ms)));
    this.resultDelay = opts.resultDelay != null ? opts.resultDelay : RESULT_DELAY;
    this.sims = opts.sims || 160;
    this.seats = new Array(MAX_SEATS).fill(null);
    this.spectators = new Map();
    this.banned = new Set();
    this.hostToken = null;
    this.running = false; this.loopRunning = false; this.destroyed = false; this.handActive = false;
    this.handNo = 0; this.dealer = -1; this.board = [];
    this.currentBet = 0; this.minRaise = this.bb;
    this.turn = -1; this.turnId = 0; this.deadline = 0;
    this.pending = null; this.pendingTimer = null; this.turnInfo = null;
    this.result = null; this.hl = new Set(); this.street = 0; this.nextHandAt = 0;
    this.finished = null;
    this.history = [];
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
  canPlay(p){ return !!p && p.chips > 0 && !p.leaving && !p.sittingOut && (p.isBot || p.connected); }
  funded(){ return this.seats.filter(p => this.canPlay(p)).length; }
  // Cash tables pause while no human can play (saves CPU); tournaments always play on to a winner.
  humanReady(){ return this.mode === 'tourney' || this.seats.some(p => p && !p.isBot && this.canPlay(p)); }
  setLevel(l){
    this.level = l;
    this.bb = this.schedule[l];
    this.sb = this.bb / 2;
  }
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
  canSeat(profile){
    if (this.mode === 'tourney') return !this.running;
    return !profile || profile.chips > 0;
  }
  stackFor(profile){
    if (this.mode === 'cash' && profile) return profile.chips;
    return this.startChips;
  }
  mkPlayer(o){
    return {
      token: o.token || null, name: o.name, isBot: !!o.isBot, pers: o.pers, tag: o.tag || '', seat: -1,
      avatar: o.avatar || '', back: o.back || '', profile: o.profile || null,
      chips: o.chips != null ? o.chips : this.startChips, hole: [], bet: 0, total: 0, folded: true, allIn: false, acted: false,
      inHand: false, last: '', showCards: false, desc: '', winner: false, score: 0, best: [],
      connected: !o.isBot, socketId: o.socketId || null, disconnectedAt: 0, leaving: false,
      sittingOut: false, timeouts: 0
    };
  }
  avatarOf(p){
    if (p.isBot) return p.avatar || '🤖';
    return p.profile ? emojiOf(p.profile) : '🙂';
  }
  backOf(p){
    if (p.isBot) return p.back || 'red';
    return p.profile ? equippedOf(p.profile, 'back') : 'blue';
  }
  syncPlayer(p){
    if (!p || p.isBot || !p.profile || this.mode !== 'cash') return;
    p.profile.chips = p.chips;
    if (p.chips > p.profile.stats.peak) p.profile.stats.peak = p.chips;
    if (this.h.onDirty) this.h.onDirty(p.profile);
  }
  fixHost(){
    const cur = this.hostToken && this.find(this.hostToken);
    if (cur && !cur.leaving) return;
    const next = this.seats.find(p => p && !p.isBot && !p.leaving) || [...this.spectators.values()][0];
    this.hostToken = next ? next.token : null;
  }

  // ---------- membership ----------
  addHuman(token, name, socketId, profile){
    if (this.banned.has(token)) return null;
    const ex = this.find(token);
    if (ex){
      ex.socketId = socketId; ex.connected = true; ex.disconnectedAt = 0; ex.leaving = false;
      if (name) ex.name = name;
      if (profile) ex.profile = profile;
      this.fixHost(); this.update(); this.ensureLoop();
      return ex;
    }
    const free = this.seats.indexOf(null);
    let p;
    if (free < 0 || !this.canSeat(profile)){
      p = {token, name, socketId, connected: true, disconnectedAt: 0, seat: -1, spectator: true, profile: profile || null};
      this.spectators.set(token, p);
      this.log(`${name} is watching`, 'sys');
    } else {
      p = this.mkPlayer({token, name, socketId, profile, chips: this.stackFor(profile)});
      p.seat = free; this.seats[free] = p;
      this.log(`${name} sat down`, 'sys');
    }
    this.fixHost();
    this.update(); this.ensureLoop();
    return p;
  }
  // returns '' on success or an error message
  sit(token){
    const sp = this.spectators.get(token);
    if (!sp) return 'You are already seated';
    if (this.mode === 'tourney' && this.running) return 'The tournament has already started';
    if (!this.canSeat(sp.profile)) return 'You are out of chips — reload first';
    const free = this.seats.indexOf(null);
    if (free < 0) return 'No free seat right now';
    this.spectators.delete(token);
    const p = this.mkPlayer({token, name: sp.name, socketId: sp.socketId, profile: sp.profile, chips: this.stackFor(sp.profile)});
    p.seat = free; this.seats[free] = p;
    this.log(`${p.name} sat down`, 'sys');
    this.update(); this.ensureLoop();
    return '';
  }
  addBot(){
    const free = this.seats.indexOf(null);
    if (free < 0) return false;
    const used = new Set(this.seats.filter(Boolean).map(p => p.name));
    const def = BOT_DEFS.find(d => !used.has(d.name)) || {name: 'Bot ' + (free + 1), tag: 'Balanced', avatar: '🤖', back: 'red', pers: {aggr: .5, loose: .4, bluff: .1}};
    const p = this.mkPlayer({name: def.name, isBot: true, pers: def.pers, tag: def.tag, avatar: def.avatar, back: def.back});
    p.seat = free; this.seats[free] = p;
    this.log(`${p.name} joined`, 'sys');
    this.update(); this.ensureLoop();
    return true;
  }
  removeBotAt(i){
    const p = this.seats[i];
    if (!p || !p.isBot) return false;
    if (p.inHand && this.handActive){ p.leaving = true; if (this.pending && this.pending.seat === i) this.resolvePending({type: 'fold'}); }
    else this.seats[i] = null;
    this.log(`${p.name} left`, 'sys');
    this.update();
    return true;
  }
  removeBot(){
    for (let i = MAX_SEATS - 1; i >= 0; i--) if (this.seats[i] && this.seats[i].isBot) return this.removeBotAt(i);
    return false;
  }
  removeSeated(p){
    if (p.inHand && this.handActive){
      p.leaving = true;
      this.syncPlayer(p);
      if (this.pending && this.pending.seat === p.seat) this.resolvePending({type: 'fold'});
    } else {
      this.syncPlayer(p);
      this.seats[p.seat] = null;
    }
    this.fixHost(); this.update();
  }
  leave(token){
    if (this.spectators.delete(token)){ this.fixHost(); this.update(); return; }
    const p = this.seats.find(x => x && !x.isBot && x.token === token);
    if (!p) return;
    this.log(`${p.name} left the table`, 'sys');
    this.removeSeated(p);
  }
  kick(hostToken, seat){
    if (this.hostToken !== hostToken) return 'Only the host can do that';
    const p = this.seats[seat];
    if (!p) return 'Nobody is in that seat';
    if (p.isBot){ this.removeBotAt(seat); return ''; }
    if (p.token === hostToken) return "You can't remove yourself";
    this.banned.add(p.token);
    this.log(`${p.name} was removed by the host`, 'sys');
    if (this.h.onKick) this.h.onKick(p);
    this.removeSeated(p);
    return '';
  }
  toggleSitOut(token){
    const p = this.seats.find(x => x && !x.isBot && x.token === token);
    if (!p) return false;
    p.sittingOut = !p.sittingOut;
    p.timeouts = 0;
    this.log(p.sittingOut ? `${p.name} is sitting out` : `${p.name} is back`, 'sys');
    this.update(); this.ensureLoop();
    return true;
  }
  showHand(token){
    const p = this.seats.find(x => x && !x.isBot && x.token === token);
    if (!p || !this.result || this.handActive || !p.inHand || !p.hole.length || p.showCards) return false;
    p.showCards = true;
    p.desc = this.board.length >= 3 ? describe(bestScore(p.hole.concat(this.board))) : '';
    this.log(`${p.name} shows ${p.hole.map(cardStr).join(' ')}${p.desc ? ' — ' + p.desc : ''}`);
    const rec = this.history[this.history.length - 1];
    if (rec && rec.no === this.handNo){
      const e = rec.players.find(x => x.seat === p.seat);
      if (e){ e.shown = true; e.desc = p.desc; }
    }
    this.update();
    return true;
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
  // Free reload when you are out of chips (cash tables only)
  rebuy(token){
    const p = this.seats.find(x => x && !x.isBot && x.token === token);
    if (!p || p.chips > 0 || this.mode !== 'cash') return false;
    if (p.inHand && this.handActive) return false;
    const amt = p.profile ? RELOAD_CHIPS : this.startChips;
    p.chips = amt;
    if (p.profile){
      p.profile.stats.reloads++;
      this.syncPlayer(p);
    }
    p.sittingOut = false;
    this.log(`${p.name} reloaded $${amt}`, 'sys');
    this.update(); this.ensureLoop();
    return true;
  }
  start(){
    this.running = true;
    this.log(this.mode === 'tourney' ? 'Tournament started' : 'Game started', 'sys');
    this.update(); this.ensureLoop();
  }
  rematch(hostToken){
    if (this.hostToken !== hostToken) return 'Only the host can do that';
    if (this.mode !== 'tourney' || !this.finished) return 'Nothing to restart';
    this.finished = null; this.handNo = 0; this.setLevel(0); this.dealer = -1;
    this.board = []; this.result = null; this.hl = new Set(); this.street = 0; this.history = [];
    this.seats.forEach((p, i) => {
      if (!p) return;
      if (p.leaving || (!p.isBot && !p.connected)){ this.seats[i] = null; return; }
      Object.assign(p, {chips: this.startChips, sittingOut: false, inHand: false, folded: true, hole: [], bet: 0, total: 0, last: '', showCards: false, desc: '', winner: false, allIn: false, timeouts: 0});
    });
    for (const [t, s] of [...this.spectators]){
      if (this.canSeat(s.profile) && this.seats.indexOf(null) >= 0) this.sit(t);
    }
    this.running = true;
    this.log('New tournament — good luck!', 'sys');
    this.update(); this.ensureLoop();
    return '';
  }
  purge(){
    const now = Date.now();
    this.seats.forEach((p, i) => {
      if (!p) return;
      if (p.leaving || (!p.isBot && !p.connected && now - p.disconnectedAt > GRACE_MS)){
        this.syncPlayer(p);
        this.seats[i] = null;
        if (!p.leaving) this.log(`${p.name} timed out and left`, 'sys');
        return;
      }
      if (p.isBot && p.chips === 0 && this.mode === 'cash') p.chips = this.startChips;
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
  historyFor(token){
    return this.history.slice().reverse().map(h => ({
      no: h.no, board: h.board, pots: h.pots,
      players: h.players.map(pl => ({
        name: pl.name, folded: pl.folded, won: pl.won, desc: pl.desc,
        hole: (pl.shown || (pl.token && pl.token === token)) ? pl.hole : []
      }))
    }));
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
        sittingOut: p.sittingOut, avatar: this.avatarOf(p), back: this.backOf(p),
        hole: (mine || p.showCards) ? p.hole : [],
        hasCards: p.inHand && !p.folded && p.hole.length > 0
      };
    });
    let toAct = null;
    if (self && this.pending && this.pending.seat === mySeat && this.turnInfo) toAct = this.turnInfo.info;
    const L = this.levelHands, h = Math.max(this.handNo, 1);
    const nextStart = (Math.floor((h - 1) / L) + 1) * L + 1;
    const canShow = !!(self && this.result && !this.handActive && self.inHand && self.hole.length && !self.showCards);
    const canReload = this.mode === 'cash' && (
      (self && self.chips === 0 && !(self.inHand && this.handActive)) ||
      (me && me.spectator && me.profile && me.profile.chips === 0));
    return {
      id: this.id, name: this.name, isPublic: this.isPublic, running: this.running, handNo: this.handNo,
      mode: this.mode, level: this.level, levelHands: L, handsToLevel: nextStart - h,
      nextBB: this.mode === 'tourney' ? (this.schedule[this.level + 1] || null) : null,
      finished: this.finished,
      sb: this.sb, bb: this.bb, startChips: this.startChips, turnTime: this.turnTime,
      board: this.board, pot: this.pot(),
      // side pots only exist once somebody is all-in
      pots: this.handActive && this.handPlayers().some(p => p.allIn && !p.folded) ? buildPots(this.handPlayers()).map(p => p.amount) : [],
      dealer: this.dealer, turn: this.turn, turnId: this.turnId,
      deadline: this.deadline, now: Date.now(), nextHandAt: this.nextHandAt, street: this.street,
      players, result: this.result, hl: [...this.hl], isHost: this.hostToken === token,
      you: {seat: mySeat, name: me ? me.name : '', sittingOut: !!(self && self.sittingOut), canShow, canReload},
      toAct, funded: this.funded(), seated: this.seats.filter(Boolean).length, spectators: this.spectators.size,
      historyCount: this.history.length,
      paused: this.running && !this.loopRunning && !this.destroyed
    };
  }

  // ---------- game loop ----------
  ensureLoop(){
    if (!this.running || this.loopRunning || this.destroyed) return;
    if (this.funded() < 2 || !this.humanReady()){ this.update(); return; }
    this.loopRunning = true;
    (async () => {
      try {
        while (this.running && !this.destroyed && this.funded() >= 2 && this.humanReady()){
          await this.playHand();
          if (this.destroyed) break;
          if (!this.finished){ this.nextHandAt = Date.now() + this.resultDelay; this.update(); }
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
    const elig = S.map((p, i) => this.canPlay(p) ? i : -1).filter(i => i >= 0);
    if (elig.length < 2) return;
    this.handNo++;
    if (this.mode === 'tourney' && this.handNo > 1 && (this.handNo - 1) % this.levelHands === 0 && this.level < this.schedule.length - 1){
      this.setLevel(this.level + 1);
      this.log(`Blinds go up to $${this.sb}/$${this.bb}`, 'sys');
    }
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
    this.update(); await this.sleep(900);

    let first = this.nextSeat(bbIdx);
    for (this.street = 0; this.street < 4; this.street++){
      if (this.destroyed) return;
      if (this.street > 0){
        this.handPlayers().forEach(p => { p.bet = 0; p.acted = false; if (!p.folded && !p.allIn) p.last = ''; });
        this.currentBet = 0; this.minRaise = this.bb;
        const n = this.street === 1 ? 3 : 1;
        for (let i = 0; i < n; i++) this.board.push(deck.pop());
        this.log(`${['', 'Flop', 'Turn', 'River'][this.street]}: ${this.board.map(cardStr).join(' ')}`);
        this.update(); await this.sleep(950);
        first = this.nextSeat(this.dealer);
      }
      await this.bettingRound(first);
      if (this.handPlayers().filter(p => !p.folded).length <= 1) break;
    }
    this.turn = -1; this.turnInfo = null; this.deadline = 0;
    if (this.destroyed) return;

    const HP = this.handPlayers();
    const live = HP.filter(p => !p.folded);
    const lines = [], potRecs = [];
    const won = new Map();
    const potTotal = this.pot();
    if (live.length === 1){
      const w = live[0];
      w.chips += potTotal; w.winner = true; won.set(w, potTotal);
      lines.push(`${w.name} wins $${potTotal} — everyone else folded`);
      potRecs.push({label: 'Pot', amount: potTotal, winners: [w.name], desc: ''});
      this.log(`${w.name} wins $${potTotal} (everyone folded)`, 'win');
    } else {
      live.forEach(p => {
        const b = bestOf(p.hole.concat(this.board));
        p.score = b.score; p.best = b.cards; p.desc = describe(b.score); p.showCards = true;
        this.log(`${p.name} shows ${p.hole.map(cardStr).join(' ')} — ${p.desc}`);
      });
      const pots = buildPots(HP);
      const multi = pots.length > 1;
      pots.forEach((pot, idx) => {
        const el = pot.eligible;
        const label = !multi ? 'Pot' : (idx === 0 ? 'Main pot' : `Side pot ${idx}`);
        if (el.length === 1 && multi){
          el[0].chips += pot.amount;
          const m = `${el[0].name} gets back $${pot.amount} (uncalled)`;
          this.log(m); lines.push(m);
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
        potRecs.push({label, amount: pot.amount, winners: ws.map(w => w.name), desc: ws[0].desc});
        if (multi){
          const m = `${label} $${pot.amount} → ${ws.map(w => w.name).join(' & ')} (${ws[0].desc})`;
          lines.push(m); this.log(m, 'win');
        }
      });
      if (!multi){
        for (const [w, a] of won){
          lines.push(`${w.name} wins $${a} with ${w.desc}`);
          this.log(`${w.name} wins $${a} with ${w.desc}`, 'win');
        }
      }
    }
    HP.forEach(p => {
      p.bet = 0; p.total = 0;
      if (p.chips <= 0 && !p.isBot){
        const m = `${p.name} is out of chips`;
        lines.push(m); this.log(m, 'sys');
      }
    });
    // stats + saving
    HP.forEach(p => {
      if (p.isBot || !p.profile) return;
      const st = p.profile.stats; st.hands++;
      const w = won.get(p) || 0;
      if (w > 0){ st.won++; if (w > st.biggest) st.biggest = w; }
      if (p.showCards && p.score && (!st.best || p.score > st.best.score)) st.best = {score: p.score, desc: p.desc};
      this.syncPlayer(p);
      if (this.mode === 'tourney' && this.h.onDirty) this.h.onDirty(p.profile);
    });
    // tournament finish
    if (this.mode === 'tourney'){
      const alive = this.seats.filter(p => p && p.chips > 0 && !p.leaving);
      if (alive.length === 1){
        const w = alive[0];
        this.finished = {winner: w.name, seat: w.seat, hands: this.handNo};
        const m = `🏆 ${w.name} wins the tournament after ${this.handNo} hands!`;
        lines.push(m); this.log(m, 'win');
        if (!w.isBot && w.profile){ w.profile.stats.tourneys++; if (this.h.onDirty) this.h.onDirty(w.profile); }
        this.running = false;
      }
    }
    const rec = {
      no: this.handNo, board: this.board.slice(), pots: potRecs,
      players: HP.map(p => ({
        seat: p.seat, name: p.name, token: p.isBot ? null : p.token, hole: p.hole.slice(), folded: p.folded,
        shown: p.showCards, desc: p.desc, won: won.get(p) || 0
      }))
    };
    this.history.push(rec);
    if (this.history.length > 25) this.history.shift();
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
    this.update(); await this.sleep(500);
  }

  apply(p, a, info){
    let t = a.type;
    if (t === 'timeout') t = info.canCheck ? 'check' : 'fold';
    if (t === 'check' && !info.canCheck) t = 'call';
    if (t === 'call' && info.canCheck) t = 'check';
    if (t === 'raise' && !info.canRaise) t = info.canCheck ? 'check' : 'call';
    p.acted = true;
    const nm = p.name;
    if (a.type === 'timeout'){
      this.log(`${nm} ran out of time`, 'sys');
      if (!p.isBot && p.connected){
        p.timeouts = (p.timeouts || 0) + 1;
        if (p.timeouts >= 2){ p.sittingOut = true; this.log(`${nm} is sitting out`, 'sys'); }
      }
    } else if (!p.isBot) p.timeouts = 0;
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
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

function attachSockets(io, rooms, deps){
  deps = deps || {};
  const store = deps.store || new Store({});
  const sessions = new Map();     // token -> {token, key, name, profile, socketId, connected}
  const ROOM_CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const newId = () => {
    for (let n = 0; n < 50; n++){
      let id = ''; for (let i = 0; i < 4; i++) id += ROOM_CH[Math.floor(Math.random() * ROOM_CH.length)];
      if (!rooms.has(id)) return id;
    }
    return 'R' + Date.now().toString(36).toUpperCase().slice(-5);
  };
  const findRoom = t => { for (const r of rooms.values()) if (r.find(t)) return r; return null; };
  const heldBy = (key, tok) => {
    for (const s of sessions.values())
      if (s.key === key && s.token !== tok && (s.connected || findRoom(s.token))) return true;
    return false;
  };
  const roomList = () => [...rooms.values()].filter(r => r.isPublic).map(r => ({
    id: r.id, name: r.name, humans: r.humanCount(), bots: r.botCount(), seated: r.seats.filter(Boolean).length,
    max: MAX_SEATS, running: r.running, mode: r.mode, startChips: r.startChips, sb: r.sb, bb: r.bb, turnTime: r.turnTime,
    levelHands: r.levelHands
  })).sort((a, b) => b.humans - a.humans);
  let listTimer = null;
  const pushList = () => {
    if (listTimer) return;
    listTimer = setTimeout(() => { listTimer = null; io.to('lobby').emit('rooms', roomList()); }, 400);
  };
  const toMember = (m, ev, data) => { if (m.socketId && m.connected) io.to(m.socketId).emit(ev, data); };

  function makeRoom(opts){
    const id = newId();
    const room = new Table(id, Object.assign({}, opts, FAST ? {resultDelay: Number(process.env.POKER_RESULT_DELAY) || 60, sims: 25, sleep: ms => new Promise(r => setTimeout(r, ms >= 2000 && process.env.POKER_RESULT_DELAY ? ms : 1))} : {}), {
      onUpdate: () => { room.members().forEach(m => toMember(m, 'state', room.view(m.token))); pushList(); },
      onFeed: item => room.members().forEach(m => toMember(m, 'feedItem', item)),
      onDirty: p => store.mark(p),
      onKick: p => toMember(p, 'kicked', {})
    });
    rooms.set(id, room);
    return room;
  }

  io.on('connection', socket => {
    let token = null, lastChat = 0;
    const loginTimes = [];
    const session = () => token ? sessions.get(token) || null : null;
    const room = () => token ? findRoom(token) : null;
    const err = msg => socket.emit('err', msg);
    const sendProfile = () => { const s = session(); if (s) socket.emit('profile', publicProfile(s.profile)); };
    const enter = (r, s) => {
      socket.leave('lobby');
      const m = r.addHuman(token, s.name, socket.id, s.profile);
      if (!m){ socket.join('lobby'); err('You were removed from that table'); return null; }
      socket.emit('joined', {roomId: r.id});
      socket.emit('feed', r.feed);
      socket.emit('state', r.view(token));
      return m;
    };
    const needName = msg => { if (msg) err(msg); socket.emit('needName'); };

    socket.on('login', async d => {
      d = d || {};
      if (typeof d.token !== 'string' || !TOKEN_RE.test(d.token)) return err('Bad session');
      const now = Date.now();
      while (loginTimes.length && now - loginTimes[0] > 60000) loginTimes.shift();
      if (loginTimes.length >= 10) return err('Too many attempts — wait a minute');
      loginTimes.push(now);
      token = d.token;
      const existing = sessions.get(token);
      const cur = findRoom(token);
      if (existing && cur){                       // reconnect to a seat
        existing.socketId = socket.id; existing.connected = true;
        socket.leave('lobby');
        cur.addHuman(token, null, socket.id, existing.profile);
        socket.emit('ready', {profile: publicProfile(existing.profile), rooms: [], roomId: cur.id});
        socket.emit('feed', cur.feed);
        socket.emit('state', cur.view(token));
        return;
      }
      const nm = cleanName(d.name) || (existing ? existing.name : '');
      if (!nm) return needName(d.name ? 'Names need 2–16 letters or numbers' : '');
      const key = nameKey(nm);
      if (heldBy(key, token)) return needName('That name is being used right now');
      let profile;
      try { profile = await store.getOrCreate(key, nm); }
      catch (e){ console.error('login failed:', e.message); return needName('Profile server is busy — try again in a moment'); }
      if (heldBy(key, token)) return needName('That name is being used right now');
      const s = {token, key, name: profile.name, profile, socketId: socket.id, connected: true};
      sessions.set(token, s);
      socket.join('lobby');
      const fresh = Date.now() - profile.created < 15000 && profile.stats.hands === 0;
      socket.emit('ready', {profile: publicProfile(profile), rooms: roomList(), roomId: null, fresh});
    });

    socket.on('logout', () => {
      if (!token || room()) return;
      sessions.delete(token);
      needName();
    });

    socket.on('importProfile', d => {
      const s = session(); if (!s) return;
      if (room()) return err('Leave your table to load a save');
      const p = sanitizeSave(d && d.save, s.key);
      if (!p) return err('That file is not a valid save for ' + s.name);
      store.replace(s.profile, p);
      sendProfile();
      socket.emit('imported', {name: s.name});
    });

    socket.on('getBoard', async () => {
      if (!session()) return;
      try { socket.emit('leaderboard', await store.top(10)); } catch (e){}
    });

    socket.on('createRoom', d => {
      const s = session(); if (!s || room()) return;
      d = d || {};
      const mode = d.mode === 'tourney' ? 'tourney' : 'cash';
      if (mode === 'cash' && s.profile.chips <= 0) return err('You are out of chips — reload first');
      const opts = {
        name: clean(d.tableName, 24) || `${s.name}'s table`,
        isPublic: d.isPublic !== false, mode,
        startChips: pick(d.startChips, [500, 1000, 1500, 2000, 5000, 10000], 1000),
        bb: pick(d.bb, [10, 20, 50, 100, 250, 500], 20),
        turnTime: pick(d.turnTime, [0, 15, 30, 60], 0),
        levelHands: pick(d.levelHands, [5, 8, 12], 8)
      };
      const r = makeRoom(opts);
      if (!enter(r, s)) return;
      const bots = Math.max(0, Math.min(MAX_SEATS - 1, Math.floor(Number(d.bots) || 0)));
      for (let i = 0; i < bots; i++) r.addBot();
      if (d.autoStart && r.seats.filter(Boolean).length >= 2) r.start();
    });

    socket.on('quickPlay', () => {
      const s = session(); if (!s || room()) return;
      if (s.profile.chips <= 0) return err('You are out of chips — reload first');
      const r = makeRoom({name: `${s.name} vs Bots`, isPublic: false, mode: 'cash', startChips: 1000, bb: 20, turnTime: 0});
      if (!enter(r, s)) return;
      for (let i = 0; i < 4; i++) r.addBot();
      r.start();
    });

    socket.on('joinRoom', d => {
      const s = session(); if (!s || room()) return;
      d = d || {};
      const r = rooms.get(String(d.id || '').toUpperCase().trim());
      if (!r) return err('Table not found — check the code');
      enter(r, s);
    });

    socket.on('leaveRoom', () => {
      if (!token) return;
      const r = room();
      if (r){
        r.leave(token);
        if (r.humanCount() === 0){ r.destroy(); rooms.delete(r.id); }
      }
      socket.join('lobby');
      const s = session();
      socket.emit('left', {rooms: roomList(), profile: s ? publicProfile(s.profile) : null});
      pushList();
    });

    socket.on('sit', () => { const r = room(); if (!r) return; const e = r.sit(token); if (e) err(e); });
    socket.on('sitOut', () => { const r = room(); if (r) r.toggleSitOut(token); });
    socket.on('startGame', () => {
      const r = room(); if (!r || r.hostToken !== token || r.running) return;
      if (r.seats.filter(Boolean).length < 2) return err('Need at least 2 players — add a bot or invite a friend');
      r.finished = null;
      r.start();
    });
    socket.on('rematch', () => { const r = room(); if (!r) return; const e = r.rematch(token); if (e) err(e); });
    socket.on('addBot', () => { const r = room(); if (r && r.hostToken === token && !r.addBot()) err('Table is full'); });
    socket.on('removeBot', () => { const r = room(); if (r && r.hostToken === token) r.removeBot(); });
    socket.on('kick', d => { const r = room(); if (!r) return; const e = r.kick(token, Number(d && d.seat)); if (e) err(e); });
    socket.on('showHand', () => { const r = room(); if (r) r.showHand(token); });
    socket.on('getHistory', () => { const r = room(); if (r) socket.emit('history', r.historyFor(token)); });
    socket.on('action', a => { const r = room(); if (r) r.humanAction(token, a); });

    socket.on('reload', () => {
      const s = session(); if (!s) return;
      const doReload = () => {
        s.profile.chips = RELOAD_CHIPS; s.profile.stats.reloads++;
        store.mark(s.profile);
      };
      const r = room();
      if (r){
        const m = r.find(token);
        if (m && m.spectator){
          if (s.profile.chips > 0) return err('You still have chips');
          doReload(); sendProfile();
          const e = r.sit(token); if (e) err(e);
          return;
        }
        if (!r.rebuy(token)) err('You can reload when you are out of chips, between hands');
        return;
      }
      if (s.profile.chips > 0) return err('You still have chips');
      doReload(); sendProfile();
    });

    socket.on('shopBuy', d => {
      const s = session(); if (!s) return;
      if (room()) return err('Leave your table to use the shop');
      d = d || {};
      const it = itemOf(d.type, d.id);
      if (!it || it.reserved) return err('That item is not available');
      if (owns(s.profile, d.type, d.id)) return err('You already own that');
      if (s.profile.chips < it.price) return err('Not enough chips');
      s.profile.chips -= it.price;
      s.profile.owned.push(d.type + ':' + d.id);
      s.profile.equipped[d.type] = d.id;
      store.mark(s.profile);
      sendProfile();
    });
    socket.on('equip', d => {
      const s = session(); if (!s) return;
      d = d || {};
      if (!itemOf(d.type, d.id) || !owns(s.profile, d.type, d.id)) return err('You do not own that');
      s.profile.equipped[d.type] = d.id;
      store.mark(s.profile);
      sendProfile();
    });

    socket.on('chat', text => {
      const r = room(); if (!r) return;
      const now = Date.now();
      if (now - lastChat < 600) return;
      lastChat = now;
      const t = clean(text, 200);
      if (!t) return;
      const m = r.find(token);
      r.pushFeed({t: 'chat', who: m ? m.name : 'Player', text: t});
    });

    socket.on('disconnect', () => {
      const s = session();
      if (s && s.socketId === socket.id) s.connected = false;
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
    for (const [t, s] of sessions) if (!s.connected && !findRoom(t)) sessions.delete(t);
    pushList();
  }, 30000);
  if (sweepTimer.unref) sweepTimer.unref();
  return {sessions, store};
}

module.exports = {Table, Store, sanitizeSave, exportSave, attachSockets, eval5, bestOf, describe, buildPots, makeDeck, equity, cleanName,
  newProfile, publicProfile, CATALOG, RESERVED, MAX_SEATS, RELOAD_CHIPS, NEW_PROFILE_CHIPS};

// ===================== http server =====================
if (require.main === module){
  const PORT = process.env.PORT || 3000;
  const htmlPath = path.join(__dirname, 'poker.html');
  const store = new Store({file: process.env.PROFILE_FILE || path.join(__dirname, 'profiles.json')});
  console.log('Profiles are saved to ' + store.file + '. On hosts with a wiped disk (Render free), players restore from their exported save.');
  setInterval(() => store.flush(), 3000);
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
  attachSockets(io, new Map(), {store});
  server.listen(PORT, () => console.log(`Poker server listening on :${PORT}`));
  const bye = async () => { try { await store.flush(); } catch (e){} process.exit(0); };
  process.on('SIGTERM', bye);
  process.on('SIGINT', bye);
}
