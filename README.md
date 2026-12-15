# Adaptive Traffic Light Control Using Reinforcement Learning

SIS team project · Omar Zhaniya, Kineshova Aruzhan

An interactive website for our project. It simulates a 4-way intersection, trains two
reinforcement-learning agents **in the browser** (tabular Q-learning and a Deep Q-Network),
and compares them with three baselines (fixed-time control tuned with Webster's method, the
longest-queue rule and actuated control) on traffic the agents have never seen.

Everything runs client-side in plain JavaScript: no build step, no server, no libraries.

## What is on the page

| Section | What it does |
|---|---|
| Live demo | Animated intersection; switch between the 5 controllers and 5 traffic scenarios |
| Method | State, action, reward, the two agents, safety constraints, baselines |
| Training | Trains Q-learning (≈2 s) automatically and DQN (≈25 s) on a button; learning curves vs. baselines |
| Results | Benchmark: 5 controllers × 5 scenarios × 10 unseen seeds, chart + table (mean ± std) + summary with 95% paired intervals; repeated-training study (5 training seeds, pre-computed) |
| Environment | Simulator description and 5 automatic validation checks (pass/fail) |
| Plan, References | Two-stage work plan, 10 references |

## Project structure

```
index.html        page layout and text
css/style.css     styles
js/sim.js         simulator, baselines, Q-learning, DQN (also runs in Node)
js/worker.js      trains agents in a background thread
js/charts.js      small SVG charts (no libraries)
js/app.js         page logic: demo, training, benchmark, checks
js/study-data.js  results of the repeated-training study (generated)
sumo/             SUMO experiment: network builder, environment, agents, results
js/sumo-data.js   SUMO results shown on the page (generated)
tools/study.js    script that produces them (Node, not used by the page)
.nojekyll         tells GitHub Pages to serve files as they are
```

## Model in short

- 1-second time step, one lane per approach, two phases (N–S and E–W).
- Poisson arrivals; queues discharge at 0.5 veh/s while green after a 2 s start-up delay.
- Safety: minimum green 10 s, yellow 3 s + all-red 2 s, maximum green 60 s.
- **State:** queues on the 4 approaches, current phase, time since the last switch.
  **Action:** keep or switch. **Reward:** −(number of waiting vehicles) per second.
- Q-learning: queues binned 0 / 1–3 / 4–7 / 8+, 1,536 states, 3,000 one-hour episodes.
- DQN: 7 inputs → 64 → 64 → 2, experience replay, target network, Adam, Huber loss, 150 episodes.
- Seeds: training 1–3000, validation 5001–5002 (picks the best checkpoint), test 10001–10010.

## Run locally

Open the folder with any static server (Web Workers do not run from `file://`):

```bash
python3 -m http.server 8000
# then open http://localhost:8000
```

The simulator can also be tested in Node:

```bash
node -e "const T=require('./js/sim.js'); console.log(T.evaluate('fixed','peak',{}).avgWait)"
```

## Repeat the training study

```bash
node tools/study.js run q 3000 3600     # seconds
node tools/study.js run q 150 1800      # seconds
node tools/study.js run dqn 150 1800    # about 2-3 minutes
node tools/study.js run dqn 1200 1800   # about 20 minutes
node tools/study.js merge               # rewrites js/study-data.js
```

If the numbers change, update the three conclusions under the table in `index.html`.

## Publish on GitHub Pages

1. Create a new public repository on GitHub, for example `traffic-light-rl`.
2. Upload all files from this folder (keep the folder structure), or:
   ```bash
   git init
   git add .
   git commit -m "Traffic light RL website"
   git branch -M main
   git remote add origin https://github.com/<your-username>/traffic-light-rl.git
   git push -u origin main
   ```
3. In the repository: **Settings → Pages → Build and deployment → Source: Deploy from a branch**,
   branch `main`, folder `/ (root)` → **Save**.
4. After about a minute the site is live at `https://<your-username>.github.io/traffic-light-rl/`.

## Publish on Vercel

1. Push the folder to GitHub (steps 1–2 above).
2. On vercel.com: **Add New → Project → Import** the repository.
3. Framework preset: **Other**. Leave build command and output directory empty → **Deploy**.

(Or from the terminal: `npx vercel` inside this folder.)

## SUMO experiment (folder `sumo/`)

```bash
pip install eclipse-sumo libsumo sumolib numpy
cd sumo
python build_net.py simple      # Stage 1: simple 4-way intersection
python run.py check simple      # validation checks
python run.py study simple      # trains 20 agents: about 25 min on 2 cores
python run.py web simple        # updates the website data
```

**Stage 2, real intersection:** export the area as `map.osm` from openstreetmap.org, then

```bash
python build_net.py osm map.osm my_crossing
netedit nets/my_crossing/net.net.xml    # compare lanes and phases with the satellite view
python run.py check my_crossing
python run.py study my_crossing
```

Traffic volumes and turning shares are assumptions, set at the top of `sumo/env.py`.
A fair Webster plan, the same seeds and the same safety limits apply to every controller.

## References

1. H. Wei, G. Zheng, V. Gayah, Z. Li. A survey on traffic signal control methods. arXiv:1904.08117, 2019.
2. B. Abdulhai, R. Pringle, G. J. Karakoulas. Reinforcement learning for true adaptive traffic signal control. J. Transportation Engineering 129(3), 2003.
3. H. Wei, G. Zheng, H. Yao, Z. Li. IntelliLight: A reinforcement learning approach for intelligent traffic light control. KDD 2018.
4. W. Genders, S. Razavi. Using a deep reinforcement learning agent for traffic signal control. arXiv:1611.01142, 2016.
5. R. S. Sutton, A. G. Barto. Reinforcement Learning: An Introduction, 2nd ed. MIT Press, 2018.
6. C. J. C. H. Watkins, P. Dayan. Q-learning. Machine Learning 8, 1992.
7. V. Mnih et al. Human-level control through deep reinforcement learning. Nature 518, 2015.
8. P. Alvarez Lopez et al. Microscopic traffic simulation using SUMO. IEEE ITSC 2018.
9. M. Haklay, P. Weber. OpenStreetMap: User-generated street maps. IEEE Pervasive Computing 7(4), 2008.
10. F. V. Webster. Traffic signal settings. Road Research Technical Paper No. 39, HMSO, 1958.
