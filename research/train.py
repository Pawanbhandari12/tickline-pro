"""Train the signal filter on every historical signal produced by the live engine (research/data/signals.csv).

Method (standard practice for trading models, chosen to avoid fooling ourselves):
  * Label    = did the trade reach TP1 (1:2) before its stop, with the exact live fill rules (tools/label.js).
  * Model    = gradient-boosted decision trees (scikit-learn), shallow trees, strong regularisation.
  * Testing  = purged walk-forward: the model is always trained on the past and tested on the future it never saw.
               Training rows whose trade was still running when the test period starts are removed (purging).
  * Threshold= picked on earlier out-of-sample folds only, then checked once on the final untouched period (holdout).
  * Export   = trees to server/models/model.json + test vectors so Node.js can prove it reproduces Python exactly.
  * Report   = research/reports/report.html (open via http://localhost:8080/report).

    python research/train.py
"""
import json, os, sys, html
from datetime import datetime, timezone
import numpy as np
import pandas as pd
from sklearn.ensemble import GradientBoostingClassifier
from sklearn.metrics import roc_auc_score, brier_score_loss

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SIGNALS = os.path.join(ROOT, "research", "data", "signals.csv")
MODEL_OUT = os.path.join(ROOT, "server", "models", "model.json")
REPORT = os.path.join(ROOT, "research", "reports", "report.html")
META = ["time", "sym", "tf", "dir", "order", "combo", "score", "status", "outcome", "win", "r", "r_gross", "entry", "sl", "tp1", "tp2", "close_time"]
FOLDS = 5
FEE = json.load(open(os.path.join(ROOT, "config.json"))).get("feePct", 0.05)
PARAMS = dict(n_estimators=250, learning_rate=0.03, max_depth=3, min_samples_leaf=40, subsample=0.8, max_features=0.8, random_state=7)


def perf(df):
    """Trading metrics for a set of closed trades (r = net R after fees)."""
    n = len(df)
    if n == 0:
        return dict(n=0, win_rate=None, expectancy=None, profit_factor=None, net_r=0.0, max_dd_r=0.0)
    r = df["r"].to_numpy()
    gp, gl = r[r > 0].sum(), -r[r < 0].sum()
    eq = np.cumsum(r); dd = float((np.maximum.accumulate(np.concatenate([[0], eq]))[1:] - eq).max())
    return dict(n=int(n), win_rate=float(df["win"].mean()), expectancy=float(r.mean()),
                profit_factor=float(gp / gl) if gl > 0 else None, net_r=float(r.sum()), max_dd_r=dd)


def walk_forward(df, feats):
    """Expanding-window, purged walk-forward. Returns out-of-sample probabilities (NaN for the first training block)."""
    oos = np.full(len(df), np.nan); fold_of = np.full(len(df), -1)
    edges = np.quantile(df["time"], np.linspace(0.4, 1.0, FOLDS + 1))
    folds = []
    for k in range(FOLDS):
        lo, hi = edges[k], edges[k + 1]
        test = (df["time"] >= lo) & ((df["time"] < hi) if k < FOLDS - 1 else (df["time"] <= hi))
        train = (df["close_time"] < lo)                 # purge: only trades fully finished before the test period
        if train.sum() < 200 or test.sum() < 20:
            continue
        m = GradientBoostingClassifier(**PARAMS).fit(df.loc[train, feats].to_numpy(np.float32), df.loc[train, "win"])
        p = m.predict_proba(df.loc[test, feats].to_numpy(np.float32))[:, 1]
        oos[test.to_numpy()] = p; fold_of[test.to_numpy()] = k
        auc = roc_auc_score(df.loc[test, "win"], p) if df.loc[test, "win"].nunique() > 1 else float("nan")
        folds.append(dict(fold=k + 1, train=int(train.sum()), test=int(test.sum()),
                          start=datetime.fromtimestamp(lo, timezone.utc).strftime("%Y-%m-%d"),
                          end=datetime.fromtimestamp(hi, timezone.utc).strftime("%Y-%m-%d"), auc=float(auc)))
    return oos, fold_of, folds


def pick_threshold(df):
    """Highest total R on earlier out-of-sample folds, keeping at least 25% of signals (avoid cherry-picking a tiny lucky set)."""
    best, best_r = None, -1e18
    min_n = max(30, int(0.25 * len(df)))
    for t in np.round(np.arange(0.30, 0.81, 0.01), 2):
        sel = df[df["p"] >= t]
        if len(sel) < min_n:
            break
        tot = sel["r"].sum()
        if tot > best_r:
            best, best_r = float(t), tot
    return best


def export_model(m, feats, X):
    trees = []
    for est in m.estimators_[:, 0]:
        t = est.tree_
        trees.append(dict(f=[int(v) for v in t.feature], t=[float(v) for v in t.threshold],
                          l=[int(v) for v in t.children_left], r=[int(v) for v in t.children_right],
                          v=[float(v) for v in t.value[:, 0, 0]]))
    x0 = X[:1]
    init = float(m.decision_function(x0)[0] - m.learning_rate * sum(e.predict(x0)[0] for e in m.estimators_[:, 0]))
    idx = np.linspace(0, len(X) - 1, min(50, len(X))).astype(int)
    tv = [dict(x=[float(v) for v in X[i]], p=float(m.predict_proba(X[i:i + 1])[0, 1])) for i in idx]
    return dict(features=feats, init=init, lr=float(m.learning_rate), trees=trees, test_vectors=tv)


def fmt(v, kind="f"):
    if v is None or (isinstance(v, float) and np.isnan(v)):
        return "—"
    return {"pct": f"{v * 100:.1f}%", "r": f"{v:+.3f}R", "f": f"{v:.2f}", "n": f"{v:,}"}[kind]


def table(rows, head):
    h = "".join(f"<th>{html.escape(c)}</th>" for c in head)
    b = "".join("<tr>" + "".join(f"<td>{c}</td>" for c in r) + "</tr>" for r in rows)
    return f"<table><thead><tr>{h}</tr></thead><tbody>{b}</tbody></table>"


def perf_row(name, p):
    return [html.escape(name), fmt(p["n"], "n"), fmt(p["win_rate"], "pct"), fmt(p["expectancy"], "r"), fmt(p["profit_factor"]), f"{p['net_r']:+.1f}R", f"{p['max_dd_r']:.1f}R"]


def main():
    if not os.path.exists(SIGNALS):
        sys.exit("research/data/signals.csv not found. Run: npm run history && npm run label")
    raw = pd.read_csv(SIGNALS)
    feats = [c for c in raw.columns if c not in META]
    df = raw[raw["status"] == "closed"].copy().sort_values("time").reset_index(drop=True)
    print(f"{len(raw)} signals, {len(df)} filled and closed trades, {len(feats)} features")
    if len(df) < 300:
        sys.exit("Not enough closed trades to train honestly (need 300+). Download more history: python research/download.py --start 2021-01-01")

    oos, fold_of, folds = walk_forward(df, feats)
    df["p"] = oos; df["fold"] = fold_of
    ev = df[df["fold"] >= 0].copy()
    last = ev["fold"].max()
    tune, hold = ev[ev["fold"] < last], ev[ev["fold"] == last]
    thr = pick_threshold(tune) if len(tune) >= 60 else None
    if thr is None:
        thr = 0.5
    auc = roc_auc_score(ev["win"], ev["p"]) if ev["win"].nunique() > 1 else float("nan")
    brier = brier_score_loss(ev["win"], ev["p"])

    # calibration on all out-of-sample predictions
    bins = [0, .3, .4, .45, .5, .55, .6, .65, .7, 1.01]
    calib = []
    for lo, hi in zip(bins[:-1], bins[1:]):
        s = ev[(ev["p"] >= lo) & (ev["p"] < hi)]
        if len(s):
            calib.append(dict(lo=lo, hi=hi, n=int(len(s)), win=float(s["win"].mean()), avg_r=float(s["r"].mean()), pred=float(s["p"].mean())))

    # final model on everything
    X = df[feats].to_numpy(np.float32)
    final = GradientBoostingClassifier(**PARAMS).fit(X, df["win"])
    out = export_model(final, feats, X)
    hold_all, hold_f = perf(hold), perf(hold[hold["p"] >= thr])
    out.update(threshold=thr, calibration=calib, samples=int(len(df)), trained_at=datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
               holdout=dict(all=hold_all, filtered=hold_f), oos_auc=float(auc))
    os.makedirs(os.path.dirname(MODEL_OUT), exist_ok=True)
    json.dump(out, open(MODEL_OUT, "w"))

    # ---------------- report ----------------
    head = ["Set", "Trades", "Win rate (TP1 first)", "Avg R / trade", "Profit factor", "Net", "Max drawdown"]
    seg = []
    for (sym, tf), g in ev.groupby(["sym", "tf"]):
        seg.append(perf_row(f"{sym} {tf} · all signals", perf(g)))
        seg.append(perf_row(f"{sym} {tf} · model ≥ {thr:.2f}", perf(g[g["p"] >= thr])))
    combos = []
    for (c, sym), g in ev.groupby(["combo", "sym"]):
        if len(g) >= 15:
            p = perf(g); combos.append([html.escape(str(c)), sym, fmt(p["n"], "n"), fmt(p["win_rate"], "pct"), fmt(p["expectancy"], "r")])
    combos.sort(key=lambda r: -float(r[4].replace("R", "")) if r[4] != "—" else 0)
    imp = sorted(zip(feats, final.feature_importances_), key=lambda x: -x[1])[:15]
    verdict = ("The filter improved results on the untouched holdout period." if hold_f["n"] and hold_all["n"] and hold_f["expectancy"] is not None and hold_all["expectancy"] is not None and hold_f["expectancy"] > hold_all["expectancy"]
               else "The filter did NOT improve results on the untouched holdout period. Treat its scores with caution.")
    edge = ("Positive" if (hold_f["expectancy"] or 0) > 0 else "Negative") + " expectancy on holdout after fees."
    page = f"""<!doctype html><meta charset="utf-8"><title>Tickline model report</title>
<style>body{{font:14px/1.5 system-ui,sans-serif;background:#0b0d10;color:#eef1f5;max-width:980px;margin:0 auto;padding:24px 16px}}h1{{font-size:22px}}h2{{font-size:16px;margin-top:28px}}
table{{border-collapse:collapse;width:100%;font:12.5px ui-monospace,Menlo,monospace}}th,td{{border-bottom:1px solid #222831;padding:6px 8px;text-align:right}}th:first-child,td:first-child{{text-align:left}}th{{color:#8b94a1;font-weight:600}}
.box{{border:1px solid #2a2f36;border-radius:6px;padding:12px 14px;background:#11141a}}.warn{{border-color:#5a4410;background:#1a1407}}p{{color:#c8ced6}}</style>
<h1>Tickline signal model</h1>
<p>Trained {out['trained_at']} on {len(df):,} filled trades from {len(raw):,} signals ({', '.join(sorted(df['sym'].unique()))} · {', '.join(sorted(df['tf'].unique()))}). Win = TP1 (1:2) reached before the stop, using the live fill rules with {FEE}% fees per side deducted.</p>
<div class="box"><b>Holdout (the most recent period, never used for training or tuning):</b> {verdict} {edge}<br>
Threshold {thr:.2f} · out-of-sample AUC {auc:.3f} (0.5 = no skill) · Brier score {brier:.3f}</div>
<h2>Holdout result</h2>{table([perf_row('All signals', hold_all), perf_row(f'Model ≥ {thr:.2f}', hold_f)], head)}
<h2>All out-of-sample periods by symbol and timeframe</h2>{table(seg, head)}
<h2>Walk-forward folds</h2>{table([[f['fold'], f['start'] + ' → ' + f['end'], fmt(f['train'], 'n'), fmt(f['test'], 'n'), fmt(f['auc'])] for f in folds], ['Fold', 'Test period', 'Train rows', 'Test rows', 'AUC'])}
<h2>Calibration: does a higher score really win more?</h2>{table([[f"{c['lo']:.2f}–{min(c['hi'], 1):.2f}", fmt(c['n'], 'n'), fmt(c['pred'], 'pct'), fmt(c['win'], 'pct'), fmt(c['avg_r'], 'r')] for c in calib], ['Model score', 'Trades', 'Predicted', 'Actual win rate', 'Avg R'])}
<h2>Confluence combinations (out-of-sample, 15+ trades)</h2>{table(combos, ['Combination', 'Symbol', 'Trades', 'Win rate', 'Avg R']) if combos else '<p>Not enough trades per combination yet.</p>'}
<h2>Most important inputs</h2>{table([[html.escape(f), f"{v * 100:.1f}%"] for f, v in imp], ['Feature', 'Importance'])}
<div class="box warn" style="margin-top:28px"><b>Read this before trading real money.</b> These are simulated results on past data. Real fills, spreads, slippage and news can make live results worse. No model can guarantee winning trades. Use the live paper-trading record in the dashboard to confirm the edge holds before risking money, and never risk money you cannot afford to lose.</div>
"""
    os.makedirs(os.path.dirname(REPORT), exist_ok=True)
    open(REPORT, "w").write(page)
    print(f"Out-of-sample AUC {auc:.3f} · threshold {thr:.2f}")
    print(f"Holdout all signals : {hold_all['n']} trades, win {fmt(hold_all['win_rate'], 'pct')}, {fmt(hold_all['expectancy'], 'r')}/trade, PF {fmt(hold_all['profit_factor'])}")
    print(f"Holdout model-picked: {hold_f['n']} trades, win {fmt(hold_f['win_rate'], 'pct')}, {fmt(hold_f['expectancy'], 'r')}/trade, PF {fmt(hold_f['profit_factor'])}")
    print(f"Saved {os.path.relpath(MODEL_OUT, ROOT)} and {os.path.relpath(REPORT, ROOT)}. The server reloads the model automatically.")


if __name__ == "__main__":
    main()
