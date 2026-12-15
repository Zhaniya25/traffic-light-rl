"""Build a SUMO network.

  python build_net.py simple                     Stage 1: simple 4-way intersection
  python build_net.py osm map.osm my_crossing    Stage 2: real intersection from OpenStreetMap
  python build_net.py osm map.osm my_crossing --tls ID   choose the traffic light by its id

Result: nets/<name>/net.net.xml and nets/<name>/meta.json (id of the controlled light).
Open the .net.xml in netedit and compare lanes and phases with the satellite view.
"""
import argparse, json, os, subprocess
import sumo, sumolib

HERE = os.path.dirname(os.path.abspath(__file__))
NETCONVERT = os.path.join(sumo.SUMO_HOME, "bin", "netconvert")


def simple(out):
    d, n = 300, {"C": (0, 0, "traffic_light")}
    n.update({"N": (0, d, "priority"), "S": (0, -d, "priority"), "E": (d, 0, "priority"), "W": (-d, 0, "priority")})
    with open(f"{out}/plain.nod.xml", "w") as f:
        f.write("<nodes>" + "".join(f'<node id="{k}" x="{x}" y="{y}" type="{t}"/>' for k, (x, y, t) in n.items()) + "</nodes>")
    with open(f"{out}/plain.edg.xml", "w") as f:
        f.write("<edges>" + "".join(
            f'<edge id="{a}_in" from="{a}" to="C" numLanes="2" speed="13.89"/><edge id="{a}_out" from="C" to="{a}" numLanes="1" speed="13.89"/>'
            for a in "NSEW") + "</edges>")
    # lane 0 = straight + right, lane 1 = left (left turns yield to oncoming traffic)
    left = dict(N="E", E="S", S="W", W="N")
    straight = dict(N="S", S="N", E="W", W="E")
    with open(f"{out}/plain.con.xml", "w") as f:
        f.write("<connections>")
        for a in "NSEW":
            right = next(b for b in "NSEW" if b not in (a, left[a], straight[a]))
            for lane, b in ((0, right), (0, straight[a]), (1, left[a])):
                f.write(f'<connection from="{a}_in" to="{b}_out" fromLane="{lane}" toLane="0"/>')
        f.write("</connections>")
    return ["-n", f"{out}/plain.nod.xml", "-e", f"{out}/plain.edg.xml", "-x", f"{out}/plain.con.xml", "--tls.left-green.time", "0"]


def osm(path):
    return ["--osm-files", path, "--keep-edges.by-vclass", "passenger", "--geometry.remove", "--junctions.join",
            "--tls.guess-signals", "--tls.join", "--tls.discard-simple", "--remove-edges.isolated", "--output.street-names",
            "--type-files", os.path.join(sumo.SUMO_HOME, "data/typemap/osmNetconvert.typ.xml")]


def main():
    p = argparse.ArgumentParser()
    p.add_argument("kind", choices=["simple", "osm"])
    p.add_argument("file", nargs="?")
    p.add_argument("name", nargs="?", default="simple")
    p.add_argument("--tls")
    a = p.parse_args()
    out = os.path.join(HERE, "nets", a.name)
    os.makedirs(out, exist_ok=True)
    args = simple(out) if a.kind == "simple" else osm(a.file)
    net_file = f"{out}/net.net.xml"
    subprocess.run([NETCONVERT, *args, "--no-turnarounds", "-o", net_file], check=True)
    net = sumolib.net.readNet(net_file, withPrograms=True)
    lights = {t.getID(): sorted({c[0].getEdge().getID() for c in t.getConnections()}) for t in net.getTrafficLights()}
    for k, v in lights.items():
        names = sorted({net.getEdge(e).getName() for e in v} - {""})
        print(f"traffic light {k}: {len(v)} approaches {names or v}")
    if not lights:
        raise SystemExit("No traffic light found in this map area.")
    tls = a.tls or max(lights, key=lambda k: len(lights[k]))
    json.dump({"tls": tls, "source": a.kind}, open(f"{out}/meta.json", "w"))
    print("controlled light:", tls)


if __name__ == "__main__":
    main()
