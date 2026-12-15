"""Two baselines of the proposal, one extra baseline, and the two learning agents (NumPy only)."""
import numpy as np
from env import GAMMA, MAX_GREEN


class FixedTime:
    def __init__(self, greens): self.greens = greens
    def act(self, env): return int(env.green >= self.greens[env.phase])


class LongestQueue:
    """Rule-based baseline of the proposal: after minimum green, give green to the longest queue."""
    def act(self, env):
        best = max(env.q)
        served = max((env.q[l] for l in env.c.phase_lanes[env.phase]), default=0)
        return int(best > served)


class Actuated:
    """Extra baseline: keep green until the served queues are empty and someone waits on red."""
    def act(self, env):
        on = env.c.phase_lanes[env.phase]
        return int(sum(env.q[l] for l in on) == 0 and sum(env.q) > 0)


class _Agent:
    def select(self, s, eps):
        if self.rng.random() < eps: return int(self.rng.random() < 0.1)
        return self.greedy(s)
    def act(self, env): return self.greedy(self.state(env))


class QLearning(_Agent):
    """Agent A. One bin per approach (its longest lane): 0, 1-3, 4-7, 8+."""
    def __init__(self, crossing, seed, alpha=0.1):
        self.rng, self.alpha = np.random.default_rng(seed), alpha
        self.n_e = len(crossing.edges)
        self.Q = np.zeros((4 ** self.n_e * crossing.n_ph * 3, 2), np.float32)
    def state(self, env):
        m = [0] * self.n_e
        for q, e in zip(env.q, env.c.lane_edge): m[e] = max(m[e], q)
        s = 0
        for v in m: s = s * 4 + (0 if v == 0 else 1 if v <= 3 else 2 if v <= 7 else 3)
        return (s * env.c.n_ph + env.phase) * 3 + (0 if env.green < 20 else 1 if env.green < 40 else 2)
    def greedy(self, s): return int(self.Q[s, 1] > self.Q[s, 0])
    def learn(self, s, a, R, disc, s2): self.Q[s, a] += self.alpha * (R + disc * self.Q[s2].max() - self.Q[s, a])
    def get(self): return self.Q.copy()
    def set(self, w): self.Q = w.copy()


class DQN(_Agent):
    """Agent B. Exact queue of every lane -> 64 -> 64 -> 2, replay memory, target network, Adam, Huber loss."""
    def __init__(self, crossing, seed, lr=1e-3, batch=32, cap=30000, every=4, sync=500):
        self.rng = np.random.default_rng(seed)
        n = len(crossing.lanes) + crossing.n_ph + 1
        sz = [n, 64, 64, 2]
        self.p = []
        for i, o in zip(sz, sz[1:]):
            lim = (6 / (i + o)) ** 0.5
            self.p += [self.rng.uniform(-lim, lim, (i, o)).astype(np.float32), np.zeros(o, np.float32)]
        self.tp = self.get(); self.m = [np.zeros_like(x) for x in self.p]; self.v = [np.zeros_like(x) for x in self.p]
        self.lr, self.batch, self.cap, self.every, self.sync = lr, batch, cap, every, sync
        self.S, self.S2 = np.zeros((cap, n), np.float32), np.zeros((cap, n), np.float32)
        self.A, self.R, self.D = np.zeros(cap, np.int64), np.zeros(cap, np.float32), np.zeros(cap, np.float32)
        self.n = self.seen = self.upd = 0
    def state(self, env):
        ph = [0.0] * env.c.n_ph; ph[env.phase] = 1.0
        return np.array([min(q, 40) / 10 for q in env.q] + ph + [env.green / MAX_GREEN], np.float32)
    @staticmethod
    def _f(p, x):
        h1 = np.maximum(x @ p[0] + p[1], 0); h2 = np.maximum(h1 @ p[2] + p[3], 0)
        return h1, h2, h2 @ p[4] + p[5]
    def values(self, s): return self._f(self.p, s)[2]
    def greedy(self, s): o = self.values(s); return int(o[1] > o[0])
    def learn(self, s, a, R, disc, s2):
        i = self.seen % self.cap
        self.S[i], self.S2[i], self.A[i], self.R[i], self.D[i] = s, s2, a, R * 0.1, disc
        self.seen += 1; self.n = min(self.n + 1, self.cap)
        if self.n >= 1000 and self.seen % self.every == 0: self._train()
    def _train(self):
        b = self.rng.integers(0, self.n, self.batch); k = np.arange(self.batch); p = self.p
        y = self.R[b] + self.D[b] * self._f(self.tp, self.S2[b])[2].max(1)
        x = self.S[b]; h1, h2, o = self._f(p, x)
        d = np.zeros_like(o); d[k, self.A[b]] = np.clip(o[k, self.A[b]] - y, -1, 1) / self.batch
        d2 = (d @ p[4].T) * (h2 > 0); d1 = (d2 @ p[2].T) * (h1 > 0)
        g = [x.T @ d1, d1.sum(0), h1.T @ d2, d2.sum(0), h2.T @ d, d.sum(0)]
        self.upd += 1; c1, c2 = 1 - 0.9 ** self.upd, 1 - 0.999 ** self.upd
        for w, gi, m, v in zip(p, g, self.m, self.v):
            m += 0.1 * (gi - m); v += 0.001 * (gi * gi - v)
            w -= self.lr * (m / c1) / (np.sqrt(v / c2) + 1e-8)
        if self.upd % self.sync == 0: self.tp = self.get()
    def get(self): return [w.copy() for w in self.p]
    def set(self, w): self.p = [x.copy() for x in w]


def train_episode(agent, env, eps):
    env.reset(); prev = None
    while not env.done():
        sw = env.forced()
        if not sw and env.can_decide():
            s = agent.state(env)
            if prev: agent.learn(prev[0], prev[1], prev[2], prev[3], s)
            a = agent.select(s, eps); prev = [s, a, 0.0, 1.0]; sw = a == 1
        r = env.step(sw)
        if prev: prev[2] += prev[3] * r; prev[3] *= GAMMA
    if prev: agent.learn(prev[0], prev[1], prev[2], prev[3], agent.state(env))
    return env.close()
