/* Background training so the page stays smooth. */
importScripts('sim.js');
const T = self.TrafficRL;
self.onmessage = (e) => {
  const { kind, seed } = e.data;
  const tr = new T.Trainer(kind, { seed });
  const t0 = Date.now();
  let lastPost = 0;
  while (!tr.done()) {
    tr.step();
    const now = Date.now();
    if (now - lastPost > 120 || tr.done()) {
      lastPost = now;
      self.postMessage({ type: 'progress', kind, ep: tr.ep, episodes: tr.episodes, val: tr.val, best: tr.best, bestEp: tr.bestEp, seconds: (now - t0) / 1000 });
    }
  }
  self.postMessage({ type: 'done', kind, snap: tr.snap, val: tr.val, best: tr.best, bestEp: tr.bestEp, seconds: (Date.now() - t0) / 1000,
    statesVisited: tr.agent.statesVisited ? tr.agent.statesVisited() : null, epLen: tr.epLen, episodes: tr.episodes });
};
