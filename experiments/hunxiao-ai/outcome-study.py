"""Grouped out-of-opening predictions. Requires Python 3 and NumPy."""
import json
import sys
import numpy as np

games = json.load(open(sys.argv[1], encoding="utf8"))
rows = [row for g in games for row in g["rows"]]
groups = np.array([g["opening"] for g in games for _ in g["rows"]])
y = np.array([r["y"] for r in rows])
weights = np.array([1 / len(g["rows"]) for g in games for _ in g["rows"]])
# Fit only on other openings. The optimizer's tolerance has no game meaning.
def logistic(x, train, export=False):
    x = np.column_stack([np.ones(len(y)), x])
    a, b, w = x[train], y[train], weights[train]
    beta = np.zeros(x.shape[1])
    for _ in range(100):
        p = 1 / (1 + np.exp(-(a @ beta)))
        h = a.T @ ((w * p * (1 - p))[:, None] * a)
        step = np.linalg.lstsq(h, a.T @ (w * (b - p)), rcond=None)[0]
        beta += step
        if max(abs(step)) < 1e-9:
            break
    else:
        raise RuntimeError("Fit did not converge")
    if export:
        return beta
    return 1 / (1 + np.exp(-(x @ beta)))

def score(p):
    return np.average((p - y)**2, weights=weights)

print(len(games), "games,", len(rows), "positions,", len(set(groups)), "openings")
fold = np.searchsorted(np.unique(groups), groups) % 5

def report(label, p):
    errors = (p - y)**2
    print(label, round(score(p), 6), "folds", [
        round(float(np.average(errors[fold == f], weights=weights[fold == f])), 4)
        for f in range(5)])

if "lost" in rows[0]:
    # Bernoulli maximum likelihood on observed ownership after the attacker's turn.
    events = [[r["lost"][i] for r in rows if r["lost"][i] is not None] for i in range(2)]
    risk = [sum(group) / len(group) for group in events]
    print(list(map(len, events)), "observations, estimated risk", risk)
    if len(sys.argv) > 2:
        with open(sys.argv[2], "w", encoding="utf8") as output:
            print(json.dumps({"risk": risk}), file=output)
    sys.exit()

own, rival = [np.array([r[k] for r in rows]) for k in ("own", "rival")]
delta = own - rival
heads = np.array([[r["value"], r["turn"]] for r in rows])
for label, p in zip(["value", "turn", "average"], [*heads.T, heads.mean(axis=1)]):
    report(label, p)
# Current economic formula on a handoff with both purchase balances zeroed.
risk = np.where(own[:, 4], 2 * own[:, 4] - 1, 0) - np.where(rival[:, 4], 2 * rival[:, 4] - 1, 0)
economic = delta[:, 0] + delta[:, 1] - 0.5 * risk
for label, x in [
    ("calibrated economy", economic),
    ("troops and income", delta[:, :2]),
    ("all differences", delta),
    ("separate sides", np.column_stack([own, rival])),
    ("calibrated heads", heads),
    ("heads and board", np.column_stack([heads, own, rival])),
]:
    pred = np.empty(len(rows))
    for f in range(5):
        test = fold == f
        pred[test] = logistic(x, ~test)[test]
    report(label, pred)

if len(sys.argv) > 2:
    beta = logistic(np.column_stack([own, rival]), slice(None), export=True)
    with open(sys.argv[2], "w", encoding="utf8") as output:
        print(json.dumps(beta.tolist()), file=output)
    if len(sys.argv) > 3:
        known = set(groups)
        validation = json.load(open(sys.argv[3], encoding="utf8"))
        losses = []
        for game in validation:
            if game["opening"] in known:
                continue
            errors = []
            for r in game["rows"]:
                z = beta @ [1, *r["own"], *r["rival"]]
                p = 1 / (1 + np.exp(-z))
                old = (r["value"] + r["turn"]) / 2
                errors.append([(old - r["y"])**2, (p - r["y"])**2])
            losses.append(np.mean(errors, axis=0))
        if not losses:
            raise ValueError("No unseen opening")
        print(len(losses), "unseen games, old/new Brier", np.mean(losses, axis=0))
