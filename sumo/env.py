"""SUMO environment for one signalised intersection (works for any network built by build_net.py).

State   queue on every incoming lane (lane-area detectors), current green phase, time since the last switch
Action  0 = keep the green phase, 1 = switch to the next phase of the cycle; decided every second
Reward  "queue": -(number of waiting vehicles)     "dwait": -(change in total waiting time)
Safety  minimum green 10 s, yellow 3 s + all-red 2 s on every switch, maximum green 60 s
"""
import json, math, os, random, tempfile
import libsumo, sumolib

HERE = os.path.dirname(os.path.abspath(__file__))
MIN_GREEN, MAX_GREEN, YELLOW, ALL_RED = 10, 60, 3, 2
GAMMA = 0.99
DETECTOR = 150.0                       # metres covered by each queue sensor
TURNS = {"s": 0.65, "l": 0.20, "r": 0.15}   # assumed turning shares
SCENARIOS = {                          # arrival rate of one approach, vehicles per second (axis A, axis B)
    "offpeak": lambda x: (0.06, 0.06),
    "medium": lambda x: (0.11, 0.11),
    "peak": lambda x: (0.16, 0.16),
    "unbalanced": lambda x: (0.20, 0.06),
    # never used in training: axis A is busy early, axis B late
    "heldout": lambda x: (0.05 + 0.15 * math.exp(-((x - 0.3) / 0.15) ** 2), 0.05 + 0.15 * math.exp(-((x - 0.7) / 0.15) ** 2)),
}
TRAIN = ["offpeak", "medium", "peak", "unbalanced"]


class Crossing:
    """Static description read from the network file."""

    def __init__(self, name):
        d = os.path.join(HERE, "nets", name)
        self.name, self.net_file = name, f"{d}/net.net.xml"
        meta = json.load(open(f"{d}/meta.json"))
        self.tls, self.scale = meta["tls"], meta.get("scale", 1.0)   # scale: multiply all demand
        net = sumolib.net.readNet(self.net_file, withPrograms=True)
        tl = net.getTLS(self.tls)
        conns = tl.getConnections()
        self.lanes = sorted({c[0].getID() for c in conns})
        self.edges = sorted({c[0].getEdge().getID() for c in conns})
        self.lane_edge = [self.edges.index(l.rsplit("_", 1)[0]) for l in self.lanes]
        self.length = {l: net.getLane(l).getLength() for l in self.lanes}
        prog = next(iter(tl.getPrograms().values()))
        # a green phase serves vehicles and shows no yellow
        self.phases = [p.state for p in prog.getPhases() if "y" not in p.state.lower() and "G" in p.state]
        self.phase_lanes = [{self.lanes.index(c[0].getID()) for c in conns if s[c[2]] in "Gg"} for s in self.phases]
        # movements: approach edge -> exit edge with its share of the approach flow
        self.axis, self.moves = {}, []
        a0 = None
        for e in self.edges:
            edge = net.getEdge(e)
            (x1, y1), (x2, y2) = edge.getShape()[-2:]
            ang = math.degrees(math.atan2(y2 - y1, x2 - x1)) % 180
            a0 = ang if a0 is None else a0
            diff = min(abs(ang - a0), 180 - abs(ang - a0))
            self.axis[e] = 0 if diff < 45 else 1
            outs = {}
            for c in conns:
                if c[0].getEdge().getID() == e:
                    cc = next(k for k in c[0].getOutgoing() if k.getToLane().getID() == c[1].getID())
                    outs[c[1].getEdge().getID()] = cc.getDirection().lower()[0]
            w = {o: TURNS.get(k, 0.0) for o, k in outs.items()}
            tot = sum(w.values())
            start = self._upstream(edge)
            for o, v in w.items():
                if v:
                    lanes = [self.lanes.index(c[0].getID()) for c in conns if c[0].getEdge().getID() == e and c[1].getEdge().getID() == o]
                    self.moves.append(dict(frm=e, to=o, share=v / tot, route=" ".join(start + [o]), lanes=sorted(set(lanes))))
        self.n_ph = len(self.phases)

    @staticmethod
    def _upstream(edge, want=200):
        """Extend short approaches upstream so that queues have room."""
        path, total = [edge], edge.getLength()
        while total < want:
            prev = [p for p in path[0].getIncoming() if p not in path]
            if not prev:
                break
            path.insert(0, max(prev, key=lambda p: (p.getPriority(), p.getLength())))
            total += path[0].getLength()
        return [p.getID() for p in path]

    def rates(self, scen, x):
        r = SCENARIOS[scen](x)
        return {e: r[self.axis[e]] * self.scale for e in self.edges}

    def webster(self, scen, sat=0.5, start_lost=2):
        """Green seconds of every phase from Webster's formula and the mean demand."""
        n = 60
        mean = {e: sum(self.rates(scen, i / n)[e] for i in range(n)) / n for e in self.edges}
        flow = [0.0] * len(self.lanes)
        for m in self.moves:
            for l in m["lanes"]:
                flow[l] += mean[m["frm"]] * m["share"] / len(m["lanes"])
        served = [sum(l in p for p in self.phase_lanes) or 1 for l in range(len(self.lanes))]
        y = [max([flow[l] / served[l] / sat for l in p] or [0.01]) for p in self.phase_lanes]
        Y, L = min(0.9, sum(y)), self.n_ph * (start_lost + YELLOW + ALL_RED)
        C = max(40, min(150, (1.5 * L + 5) / (1 - Y)))
        return [round(max(MIN_GREEN, min(MAX_GREEN, (C - L) * v / sum(y) + start_lost))) for v in y]


class Env:
    def __init__(self, crossing, scen, seed, T=3600, reward="queue"):
        self.c, self.scen, self.seed, self.T, self.reward_kind = crossing, scen, seed, T, reward

    def _write_inputs(self):
        c, rng, rows = self.c, random.Random(self.seed * 7919 + 17), []
        for t in range(self.T):
            r = c.rates(self.scen, t / self.T)
            for e in c.edges:
                if rng.random() < r[e]:          # at most one arrival per second and approach
                    u, acc = rng.random(), 0
                    for m in (ms := [m for m in c.moves if m["frm"] == e]):
                        acc += m["share"]
                        if u < acc or m is ms[-1]:
                            rows.append((t, m["route"])); break
        self.n_planned = len(rows)
        fd, self.rou = tempfile.mkstemp(suffix=".rou.xml"); os.close(fd)
        with open(self.rou, "w") as f:
            f.write('<routes><vType id="car" sigma="0.5"/>')
            for i, (t, route) in enumerate(rows):
                f.write(f'<vehicle id="{i}" type="car" depart="{t}" departLane="best" departSpeed="max"><route edges="{route}"/></vehicle>')
            f.write("</routes>")
        fd, self.add = tempfile.mkstemp(suffix=".add.xml"); os.close(fd)
        with open(self.add, "w") as f:
            f.write("<additional>" + "".join(
                f'<laneAreaDetector id="q{i}" lane="{l}" pos="{max(0.0, c.length[l] - DETECTOR):.2f}" endPos="{c.length[l]:.2f}" period="100000" file="/dev/null"/>'
                for i, l in enumerate(c.lanes)) + "</additional>")

    def reset(self):
        self._write_inputs()
        libsumo.start(["sumo", "-n", self.c.net_file, "-r", self.rou, "-a", self.add, "--seed", str(self.seed), "--step-length", "1",
                       "--no-step-log", "--no-warnings", "--time-to-teleport", "300", "--collision.action", "warn", "--waiting-time-memory", "10000"])
        os.remove(self.rou); os.remove(self.add)
        self.t = self.phase = self.green = self.mode_t = 0
        self.mode = "green"
        self.loaded = self.n_planned
        self.wait_int = self.arrived = self.teleports = self.collisions = self.switches = self.stops = 0
        self._prev_wait, self._halted = 0.0, {}
        self.log = []                            # length of each finished green, for the safety check
        libsumo.trafficlight.setRedYellowGreenState(self.c.tls, self.c.phases[0])
        self._read()

    def _read(self):
        self.q = [libsumo.lanearea.getLastStepHaltingNumber(f"q{i}") for i in range(len(self.c.lanes))]

    def can_decide(self): return self.mode == "green" and MIN_GREEN <= self.green < MAX_GREEN
    def forced(self): return self.mode == "green" and self.green >= MAX_GREEN
    def done(self): return self.t >= self.T

    def step(self, switch):
        c, tl = self.c, libsumo.trafficlight
        cur, nxt = c.phases[self.phase], c.phases[(self.phase + 1) % c.n_ph]
        if self.mode == "green" and switch and self.green >= MIN_GREEN:
            self.log.append(self.green); self.switches += 1
            self.mode, self.mode_t = "yellow", 0
            tl.setRedYellowGreenState(c.tls, "".join("y" if a in "Gg" and b not in "Gg" else a for a, b in zip(cur, nxt)))
        elif self.mode == "yellow" and self.mode_t >= YELLOW:
            self.mode, self.mode_t = "red", 0
            tl.setRedYellowGreenState(c.tls, "".join(a if a in "Gg" and b in "Gg" else "r" for a, b in zip(cur, nxt)))
        elif self.mode == "red" and self.mode_t >= ALL_RED:
            self.mode, self.mode_t, self.green = "green", 0, 0
            self.phase = (self.phase + 1) % c.n_ph
            tl.setRedYellowGreenState(c.tls, c.phases[self.phase])
        libsumo.simulationStep()
        s = libsumo.simulation
        self.arrived += s.getArrivedNumber()
        self.teleports += s.getStartingTeleportNumber(); self.collisions += s.getCollidingVehiclesNumber()
        waiting, pending, halted = 0, len(s.getPendingVehicles()), {}
        for v in libsumo.vehicle.getIDList():
            if libsumo.vehicle.getSpeed(v) < 0.1:
                waiting += 1; halted[v] = 1
                if v not in self._halted: self.stops += 1
        self._halted = halted
        waiting += pending                       # vehicles that cannot enter the full road also wait
        self.wait_int += waiting; self.waiting = waiting
        if self.reward_kind == "dwait":
            tot = sum(libsumo.vehicle.getAccumulatedWaitingTime(v) for v in libsumo.vehicle.getIDList()) + pending
            r, self._prev_wait = -(tot - self._prev_wait) * 0.1, tot
        else:
            r = -waiting * 0.1
        self._read()
        if self.mode == "green": self.green += 1
        self.mode_t += 1; self.t += 1
        return r

    def close(self):
        in_net = libsumo.vehicle.getIDCount() + len(libsumo.simulation.getPendingVehicles())
        m = dict(wait=self.wait_int / max(1, self.loaded), queue=self.wait_int / self.T, throughput=self.arrived * 3600 / self.T,
                 stops=self.stops / max(1, self.loaded), switches=self.switches, teleports=self.teleports, collisions=self.collisions,
                 loaded=self.loaded, arrived=self.arrived, in_net=in_net)
        libsumo.close()
        return m


def run(env, ctl):
    env.reset()
    while not env.done():
        env.step(env.forced() or (env.can_decide() and ctl.act(env) == 1))
    return env.close()
