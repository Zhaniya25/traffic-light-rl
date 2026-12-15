/* Traffic-light RL: simulation engine, baselines and agents.
 * Runs in the browser (window.TrafficRL) and in Node (module.exports).
 * One 4-way intersection, one lane per approach, two signal phases:
 *   phase 0 = North-South green, phase 1 = East-West green.
 * Time step = 1 second.
 */
(function (root) {
  'use strict';

  // ---------- Random numbers (seeded, so every controller sees the same traffic) ----------
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function poisson(lambda, rng) {
    const L = Math.exp(-lambda);
    let k = 0, p = 1;
    do { k++; p *= rng(); } while (p > L);
    return k - 1;
  }

  // ---------- Configuration ----------
  const CFG = {
    satFlow: 0.5,       // vehicles per second per lane while green (1 car every 2 s)
    startupLost: 2,     // seconds at the start of green before the first car moves
    yellow: 3,          // seconds
    allRed: 2,          // seconds
    minGreen: 10,       // seconds
    maxGreen: 60,       // seconds
    episodeLen: 3600,   // seconds (1 simulated hour)
    gamma: 0.99,        // discount per second
    rewardScale: 0.1
  };
  const LANES = ['N', 'S', 'E', 'W'];
  const PHASE_LANES = [[0, 1], [2, 3]];

  // Arrival rates in vehicles per second for [N, S, E, W]
  const SCENARIOS = {
    low:        { name: 'Off-peak traffic',   short: 'Off-peak',        rate: () => [0.06, 0.06, 0.06, 0.06] },
    medium:     { name: 'Medium traffic',     short: 'Medium',     rate: () => [0.11, 0.11, 0.11, 0.11] },
    peak:       { name: 'Peak traffic',       short: 'Peak',       rate: () => [0.16, 0.16, 0.16, 0.16] },
    unbalanced: { name: 'Unbalanced (N–S heavy)', short: 'Unbalanced', rate: () => [0.22, 0.22, 0.06, 0.06] },
    heldout:    { name: 'Held-out: shifting rush hour', short: 'Held-out', heldOut: true,
      // N–S peak early in the hour, E–W peak late. Never used in training.
      rate: (t, T) => {
        const x = t / T;
        const ns = 0.05 + 0.17 * Math.exp(-Math.pow((x - 0.3) / 0.15, 2));
        const ew = 0.05 + 0.17 * Math.exp(-Math.pow((x - 0.7) / 0.15, 2));
        return [ns, ns, ew, ew];
      } }
  };
  const TRAIN_SCENARIOS = ['low', 'medium', 'peak', 'unbalanced'];
  const EVAL_SCENARIOS = ['low', 'medium', 'peak', 'unbalanced', 'heldout'];

  function meanRates(key, T) {
    const sc = SCENARIOS[key], acc = [0, 0, 0, 0];
    for (let t = 0; t < T; t += 10) { const r = sc.rate(t, T); for (let i = 0; i < 4; i++) acc[i] += r[i]; }
    const n = Math.ceil(T / 10);
    return acc.map(v => v / n);
  }

  // ---------- Environment ----------
  class Intersection {
    constructor(scenarioKey, seed, T) {
      this.scenarioKey = scenarioKey;
      this.sc = SCENARIOS[scenarioKey];
      this.T = T || CFG.episodeLen;
      this.seed = seed;
      this.reset();
    }
    reset() {
      this.rng = mulberry32(this.seed * 7919 + 17);
      this.t = 0;
      this.queues = [[], [], [], []];      // arrival time of each waiting vehicle
      this.phase = 0;
      this.mode = 'green';                 // 'green' | 'yellow' | 'allred'
      this.modeTime = 0;
      this.greenTime = 0;
      this.credit = [0, 0, 0, 0];
      this.arrived = 0; this.departed = 0; this.waitSum = 0; this.stops = 0;
      this.queueIntegral = 0; this.switches = 0;
      this.lastDepartures = [];            // lane indices that discharged this tick (for drawing)
      this.lastArrivals = [0, 0, 0, 0];
      return this;
    }
    queueLens() { return this.queues.map(q => q.length); }
    totalQueue() { let s = 0; for (const q of this.queues) s += q.length; return s; }
    done() { return this.t >= this.T; }
    // Agent may choose only in green, after min green, before max green.
    canDecide() { return this.mode === 'green' && this.greenTime >= CFG.minGreen && this.greenTime < CFG.maxGreen; }
    forcedSwitch() { return this.mode === 'green' && this.greenTime >= CFG.maxGreen; }

    // Advance one second. Returns the reward for this second.
    tick(switchRequested) {
      // 1) signal state machine
      if (this.mode === 'green') {
        if (switchRequested && this.greenTime >= CFG.minGreen) { this.mode = 'yellow'; this.modeTime = 0; this.switches++; }
      } else if (this.mode === 'yellow' && this.modeTime >= CFG.yellow) {
        this.mode = 'allred'; this.modeTime = 0;
      } else if (this.mode === 'allred' && this.modeTime >= CFG.allRed) {
        this.mode = 'green'; this.modeTime = 0; this.greenTime = 0; this.phase = 1 - this.phase;
        this.credit = [0, 0, 0, 0];
      }
      // 2) arrivals (Poisson)
      const rates = this.sc.rate(this.t, this.T);
      for (let i = 0; i < 4; i++) {
        const k = poisson(rates[i], this.rng);
        this.lastArrivals[i] = k;
        for (let j = 0; j < k; j++) this.queues[i].push(this.t);
        this.arrived += k;
      }
      // 3) discharge at saturation flow, after start-up lost time
      this.lastDepartures = [];
      if (this.mode === 'green' && this.greenTime >= CFG.startupLost) {
        for (const i of PHASE_LANES[this.phase]) {
          this.credit[i] = Math.min(1, this.credit[i] + CFG.satFlow);
          if (this.credit[i] >= 1 && this.queues[i].length) {
            const at = this.queues[i].shift();
            const w = this.t - at;
            this.waitSum += w; this.departed++; if (w > 0) this.stops++;
            this.credit[i] -= 1;
            this.lastDepartures.push(i);
          }
        }
      }
      // 4) bookkeeping
      const q = this.totalQueue();
      this.queueIntegral += q;
      if (this.mode === 'green') this.greenTime++;
      this.modeTime++;
      this.t++;
      return -q * CFG.rewardScale;
    }

    metrics() {
      let pendingWait = 0, pending = 0;
      for (const q of this.queues) for (const at of q) { pendingWait += this.t - at; pending++; }
      const n = this.departed + pending;
      return {
        avgWait: n ? (this.waitSum + pendingWait) / n : 0,           // seconds per vehicle
        avgQueue: this.t ? this.queueIntegral / this.t : 0,          // vehicles
        throughput: this.t ? this.departed * 3600 / this.t : 0,      // vehicles per hour
        stopRate: this.departed ? this.stops / this.departed : 0,    // share of vehicles that stopped
        switches: this.switches
      };
    }
  }

  // ---------- Baseline 1: fixed-time, tuned with Webster's method ----------
  function websterPlan(key, T) {
    const r = meanRates(key, T || CFG.episodeLen);
    const y = PHASE_LANES.map(ls => Math.max(...ls.map(i => r[i])) / CFG.satFlow);
    const Y = Math.min(0.9, y[0] + y[1]);
    const L = 2 * (CFG.startupLost + CFG.yellow + CFG.allRed);
    let C = (1.5 * L + 5) / (1 - Y);
    C = Math.max(40, Math.min(150, C));
    const greens = y.map(yi => {
      const g = (C - L) * yi / (y[0] + y[1]);                     // effective green
      return Math.round(Math.max(CFG.minGreen, Math.min(CFG.maxGreen, g + CFG.startupLost)));
    });
    return { cycle: Math.round(C), greens };
  }
  class FixedTime {
    constructor(plan) { this.plan = plan; this.name = 'Fixed-time'; }
    act(env) { return env.greenTime >= this.plan.greens[env.phase] ? 1 : 0; }
  }

  // ---------- Baseline 2: longest queue first ----------
  // Switch as soon as more vehicles wait on red than on green. In heavy traffic it
  // switches very often, so most of the time is lost on yellow and all-red.
  class LongestQueue {
    constructor() { this.name = 'Longest-queue'; }
    act(env) {
      const q = env.queueLens();
      const g = PHASE_LANES[env.phase], r = PHASE_LANES[1 - env.phase];
      return q[r[0]] + q[r[1]] > q[g[0]] + q[g[1]] ? 1 : 0;
    }
  }

  // ---------- Baseline 3: rule-based actuated control ----------
  // Keep green while vehicles are still queued on the green approaches;
  // switch as soon as the green queue is cleared and someone waits on red.
  // Min/max green still apply (max green forces a switch).
  class RuleBased {
    constructor() { this.name = 'Rule-based'; }
    act(env) {
      const q = env.queueLens();
      const g = PHASE_LANES[env.phase], r = PHASE_LANES[1 - env.phase];
      return (q[g[0]] + q[g[1]] === 0 && q[r[0]] + q[r[1]] > 0) ? 1 : 0;
    }
  }

  // ---------- Agent A: tabular Q-learning ----------
  function qBin(n) { return n === 0 ? 0 : n <= 3 ? 1 : n <= 7 ? 2 : 3; }
  function tBin(g) { return g < 20 ? 0 : g < 40 ? 1 : 2; }
  const N_STATES = 4 * 4 * 4 * 4 * 2 * 3;   // 1536

  class QLearningAgent {
    constructor(opts) {
      opts = opts || {};
      this.name = 'Q-learning';
      this.alpha = opts.alpha || 0.1;
      this.pSwitch = opts.pSwitch !== undefined ? opts.pSwitch : 0.1;   // chance a random action is 'switch'
      this.Q = new Float32Array(N_STATES * 2);
      this.visits = new Uint32Array(N_STATES);
      this.rng = mulberry32(opts.seed || 1);
    }
    stateOf(env) {
      const q = env.queueLens();
      return qBin(q[0]) + 4 * qBin(q[1]) + 16 * qBin(q[2]) + 64 * qBin(q[3]) + 256 * env.phase + 512 * tBin(env.greenTime);
    }
    greedy(s) { return this.Q[2 * s + 1] > this.Q[2 * s] ? 1 : 0; }
    select(s, eps) { return this.rng() < eps ? (this.rng() < this.pSwitch ? 1 : 0) : this.greedy(s); }
    learn(s, a, R, disc, s2) {
      this.visits[s]++;
      const target = R + disc * Math.max(this.Q[2 * s2], this.Q[2 * s2 + 1]);
      this.Q[2 * s + a] += this.alpha * (target - this.Q[2 * s + a]);
    }
    act(env) { return this.greedy(this.stateOf(env)); }
    statesVisited() { let n = 0; for (const v of this.visits) if (v) n++; return n; }
  }

  // ---------- Agent B: Deep Q-Network ----------
  // Small MLP with ReLU, trained with Adam and Huber loss.
  class MLP {
    constructor(sizes, rng) {
      this.sizes = sizes; this.W = []; this.b = [];
      for (let l = 0; l < sizes.length - 1; l++) {
        const nin = sizes[l], nout = sizes[l + 1], w = new Float32Array(nin * nout);
        const lim = Math.sqrt(6 / (nin + nout));
        for (let i = 0; i < w.length; i++) w[i] = (rng() * 2 - 1) * lim;
        this.W.push(w); this.b.push(new Float32Array(nout));
      }
      this.acts = sizes.map(n => new Float32Array(n));
      this.deltas = sizes.map(n => new Float32Array(n));
      this.initAdam();
    }
    initAdam() {
      this.mW = this.W.map(w => new Float32Array(w.length)); this.vW = this.W.map(w => new Float32Array(w.length));
      this.mb = this.b.map(b => new Float32Array(b.length)); this.vb = this.b.map(b => new Float32Array(b.length));
      this.gW = this.W.map(w => new Float32Array(w.length)); this.gb = this.b.map(b => new Float32Array(b.length));
      this.step = 0;
    }
    copyFrom(o) { for (let l = 0; l < this.W.length; l++) { this.W[l].set(o.W[l]); this.b[l].set(o.b[l]); } }
    forward(x) {             // returns activations of every layer (buffers are reused)
      const acts = this.acts;
      acts[0].set(x);
      for (let l = 0; l < this.W.length; l++) {
        const nin = this.sizes[l], nout = this.sizes[l + 1], W = this.W[l], b = this.b[l], a = acts[l], z = acts[l + 1];
        const last = l === this.W.length - 1;
        for (let j = 0; j < nout; j++) {
          let s = b[j];
          for (let i = 0; i < nin; i++) s += a[i] * W[i * nout + j];
          z[j] = (!last && s < 0) ? 0 : s;
        }
      }
      return acts;
    }
    predict(x) { const a = this.forward(x), o = a[a.length - 1]; return [o[0], o[1]]; }
    zeroGrad() { for (const g of this.gW) g.fill(0); for (const g of this.gb) g.fill(0); }
    backward(acts, dOut) {   // accumulate gradients
      let d = dOut;
      for (let l = this.W.length - 1; l >= 0; l--) {
        const nin = this.sizes[l], nout = this.sizes[l + 1], a = acts[l], W = this.W[l], gW = this.gW[l], gb = this.gb[l];
        const dPrev = this.deltas[l]; dPrev.fill(0);
        for (let j = 0; j < nout; j++) {
          const dj = d[j]; if (dj === 0) continue;
          gb[j] += dj;
          for (let i = 0; i < nin; i++) { gW[i * nout + j] += a[i] * dj; dPrev[i] += W[i * nout + j] * dj; }
        }
        if (l > 0) for (let i = 0; i < nin; i++) if (a[i] <= 0) dPrev[i] = 0;
        d = dPrev;
      }
    }
    adam(lr, scale) {
      const b1 = 0.9, b2 = 0.999, eps = 1e-8; this.step++;
      const c1 = 1 - Math.pow(b1, this.step), c2 = 1 - Math.pow(b2, this.step);
      const upd = (p, g, m, v) => {
        for (let i = 0; i < p.length; i++) {
          const gi = g[i] * scale;
          m[i] = b1 * m[i] + (1 - b1) * gi; v[i] = b2 * v[i] + (1 - b2) * gi * gi;
          p[i] -= lr * (m[i] / c1) / (Math.sqrt(v[i] / c2) + eps);
        }
      };
      for (let l = 0; l < this.W.length; l++) { upd(this.W[l], this.gW[l], this.mW[l], this.vW[l]); upd(this.b[l], this.gb[l], this.mb[l], this.vb[l]); }
    }
  }

  class DQNAgent {
    constructor(opts) {
      opts = opts || {};
      this.name = 'DQN';
      this.rng = mulberry32(opts.seed || 2);
      this.hidden = opts.hidden || 64;
      this.pSwitch = opts.pSwitch !== undefined ? opts.pSwitch : 0.1;
      this.net = new MLP([7, this.hidden, this.hidden, 2], this.rng);
      this.target = new MLP([7, this.hidden, this.hidden, 2], this.rng);
      this.target.copyFrom(this.net);
      this.lr = opts.lr || 5e-4;
      this.batch = opts.batch || 32;
      this.capacity = opts.capacity || 30000;
      this.warmup = opts.warmup || 1000;
      this.trainEvery = opts.trainEvery || 2;
      this.syncEvery = opts.syncEvery || 1000;
      this.rScale = opts.rScale || 0.1;
      this.double = opts.double !== undefined ? opts.double : false;          // extra reward scaling keeps Q-values near -10..0
      this.buf = { s: new Float32Array(this.capacity * 7), a: new Uint8Array(this.capacity), R: new Float32Array(this.capacity),
        d: new Float32Array(this.capacity), s2: new Float32Array(this.capacity * 7) };
      this.size = 0; this.ptr = 0; this.updates = 0; this.seen = 0;
      this.dOut = new Float32Array(2);
    }
    stateOf(env) {
      const q = env.queueLens();
      const c = v => Math.min(v, 40) / 20;
      // Same information as the raw state, ordered relative to the signal:
      // [green approach 1, green approach 2, red approach 1, red approach 2, phase one-hot, green time]
      const g = PHASE_LANES[env.phase], r = PHASE_LANES[1 - env.phase];
      return Float32Array.of(c(q[g[0]]), c(q[g[1]]), c(q[r[0]]), c(q[r[1]]), env.phase === 0 ? 1 : 0, env.phase === 1 ? 1 : 0, Math.min(env.greenTime, 60) / 60);
    }
    greedy(s) { const o = this.net.predict(s); return o[1] > o[0] ? 1 : 0; }
    select(s, eps) { return this.rng() < eps ? (this.rng() < this.pSwitch ? 1 : 0) : this.greedy(s); }
    act(env) { return this.greedy(this.stateOf(env)); }
    learn(s, a, R, disc, s2) {
      const p = this.ptr;
      this.buf.s.set(s, p * 7); this.buf.s2.set(s2, p * 7);
      this.buf.a[p] = a; this.buf.R[p] = R * this.rScale; this.buf.d[p] = disc;
      this.ptr = (p + 1) % this.capacity; this.size = Math.min(this.size + 1, this.capacity);
      this.seen++;
      if (this.size >= this.warmup && this.seen % this.trainEvery === 0) this.trainStep();
    }
    trainStep() {
      const net = this.net, B = this.batch;
      net.zeroGrad();
      let loss = 0;
      for (let k = 0; k < B; k++) {
        const i = Math.floor(this.rng() * this.size);
        const s = this.buf.s.subarray(i * 7, i * 7 + 7), s2 = this.buf.s2.subarray(i * 7, i * 7 + 7);
        const qn = this.target.predict(s2);
        let next;
        if (this.double) { const qo = this.net.predict(s2); next = qo[1] > qo[0] ? qn[1] : qn[0]; }  // Double DQN target
        else next = Math.max(qn[0], qn[1]);
        const y = this.buf.R[i] + this.buf.d[i] * next;
        const acts = net.forward(s), out = acts[acts.length - 1];
        const a = this.buf.a[i];
        const err = out[a] - y;
        const g = Math.max(-1, Math.min(1, err));         // Huber gradient
        loss += Math.abs(err) <= 1 ? 0.5 * err * err : Math.abs(err) - 0.5;
        const dOut = this.dOut; dOut[0] = 0; dOut[1] = 0; dOut[a] = g;
        net.backward(acts, dOut);
      }
      net.adam(this.lr, 1 / B);
      this.updates++;
      if (this.updates % this.syncEvery === 0) this.target.copyFrom(net);
      this.lastLoss = loss / B;
    }
  }

  // ---------- Running and training ----------
  function runEpisode(env, controller, onTick) {
    env.reset();
    while (!env.done()) {
      let sw = false;
      if (env.forcedSwitch()) sw = true;
      else if (env.canDecide()) sw = controller.act(env) === 1;
      env.tick(sw);
      if (onTick) onTick(env);
    }
    return env.metrics();
  }

  // One training episode with SMDP-style updates between decision points.
  function trainEpisode(agent, env, eps) {
    env.reset();
    let prev = null, totalR = 0;
    while (!env.done()) {
      let sw = false;
      if (env.forcedSwitch()) sw = true;
      else if (env.canDecide()) {
        const s = agent.stateOf(env);
        if (prev) agent.learn(prev.s, prev.a, prev.R, prev.disc, s);
        const a = agent.select(s, eps);
        prev = { s, a, R: 0, disc: 1 };
        sw = a === 1;
      }
      const r = env.tick(sw);
      totalR += r;
      if (prev) { prev.R += prev.disc * r; prev.disc *= CFG.gamma; }
    }
    if (prev) agent.learn(prev.s, prev.a, prev.R, prev.disc, agent.stateOf(env));
    return { totalReward: totalR, ...env.metrics() };
  }

  function epsilonAt(ep, total) {
    const end = Math.max(1, Math.floor(total * 0.8));
    return ep >= end ? 0.05 : 1 - 0.95 * ep / end;
  }

  // Training seeds: 1..3000; evaluation seeds: 10001..10010 (never seen in training)
  const EVAL_SEEDS = Array.from({ length: 10 }, (_, i) => 10001 + i);
  function trainScenarioFor(ep, seedBase) {
    const key = TRAIN_SCENARIOS[ep % TRAIN_SCENARIOS.length];
    return { key, seed: (seedBase || 1) + ep };
  }

  // Validation seeds (separate from training and from the final test seeds)
  const VAL_SEEDS = [5001, 5002];
  function validationScore(agent, epLen) {
    let sum = 0, n = 0;
    for (const key of TRAIN_SCENARIOS) for (const seed of VAL_SEEDS) {
      sum += runEpisode(new Intersection(key, seed, epLen), agent).avgWait; n++;
    }
    return sum / n;
  }
  function snapshot(agent) {
    if (agent.Q) return { Q: agent.Q.slice() };
    return { W: agent.net.W.map(w => w.slice()), b: agent.net.b.map(b => b.slice()) };
  }
  function restore(agent, snap) {
    if (snap.Q) { agent.Q.set(snap.Q); return; }
    for (let l = 0; l < snap.W.length; l++) { agent.net.W[l].set(snap.W[l]); agent.net.b[l].set(snap.b[l]); }
  }

  // Runs training one episode at a time so a page can stay responsive.
  class Trainer {
    constructor(kind, opts) {
      opts = opts || {};
      this.kind = kind;
      this.episodes = opts.episodes || (kind === 'q' ? 3000 : 150);
      this.epLen = opts.epLen || (kind === 'q' ? 3600 : 1800);
      this.validateEvery = opts.validateEvery || (kind === 'q' ? 100 : 10);
      const ps = opts.pSwitch !== undefined ? opts.pSwitch : 0.1;
      this.agent = kind === 'q' ? new QLearningAgent({ seed: opts.seed || 1, pSwitch: ps })
        : new DQNAgent({ seed: opts.seed || 2, lr: 1e-3, syncEvery: 500, trainEvery: 4, pSwitch: ps });
      this.ep = 0; this.history = []; this.val = []; this.best = Infinity; this.bestEp = -1; this.snap = null;
    }
    done() { return this.ep >= this.episodes; }
    step() {
      const { key, seed } = trainScenarioFor(this.ep, 1);
      const eps = epsilonAt(this.ep, this.episodes);
      const r = trainEpisode(this.agent, new Intersection(key, seed, this.epLen), eps);
      this.history.push({ ep: this.ep, scenario: key, eps, avgWait: r.avgWait });
      this.ep++;
      if (this.ep % this.validateEvery === 0 || this.done()) {
        const v = validationScore(this.agent, this.epLen);
        this.val.push({ ep: this.ep, score: v });
        if (v < this.best) { this.best = v; this.bestEp = this.ep; this.snap = snapshot(this.agent); }
      }
      if (this.done() && this.snap) restore(this.agent, this.snap);
      return r;
    }
  }

  function makeController(kind, scenarioKey, agents) {
    if (kind === 'fixed') return new FixedTime(websterPlan(scenarioKey));
    if (kind === 'longest') return new LongestQueue();
    if (kind === 'rule') return new RuleBased();
    if (kind === 'q') return agents.q;
    if (kind === 'dqn') return agents.dqn;
    throw new Error('unknown controller ' + kind);
  }

  function evaluate(kind, scenarioKey, agents, seeds) {
    seeds = seeds || EVAL_SEEDS;
    const rows = seeds.map(seed => runEpisode(new Intersection(scenarioKey, seed), makeController(kind, scenarioKey, agents)));
    const agg = {};
    for (const k of Object.keys(rows[0])) {
      const v = rows.map(r => r[k]), m = v.reduce((a, b) => a + b, 0) / v.length;
      const sd = Math.sqrt(v.reduce((a, b) => a + (b - m) * (b - m), 0) / Math.max(1, v.length - 1));
      agg[k] = { mean: m, std: sd };
    }
    return agg;
  }

  const api = { CFG, LANES, PHASE_LANES, SCENARIOS, TRAIN_SCENARIOS, EVAL_SCENARIOS, EVAL_SEEDS, N_STATES,
    mulberry32, Intersection, websterPlan, FixedTime, LongestQueue, RuleBased, QLearningAgent, DQNAgent, MLP,
    runEpisode, trainEpisode, Trainer, validationScore, VAL_SEEDS, snapshot, restore, epsilonAt, trainScenarioFor, makeController, evaluate, meanRates };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.TrafficRL = api;
})(typeof window !== 'undefined' ? window : globalThis);
