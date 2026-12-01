"""Download historical candles from Binance into research/data/<SYMBOL>_<tf>.csv (closed candles only).

Uses the same sources as the live server:
  BTCUSDT -> Binance spot              (TradingView BINANCE:BTCUSDT)
  XAUUSDT -> Binance USD-M gold perp   (TradingView BINANCE:XAUUSDT.P, listed January 2026)

Re-running only downloads what is missing.
    python research/download.py                 # timeframes from config.json + their higher timeframes
    python research/download.py --start 2021-01-01
"""
import argparse, csv, json, os, sys, time, urllib.request, urllib.error
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "research", "data")
REST = {"BTCUSDT": ["https://api.binance.com/api/v3", "https://data-api.binance.vision/api/v3"],
        "XAUUSDT": ["https://fapi.binance.com/fapi/v1"]}
LIMIT = {"BTCUSDT": 1000, "XAUUSDT": 1500}
DEFAULT_START = {"BTCUSDT": "2022-01-01", "XAUUSDT": "2026-01-01"}
TF_MS = {"1m": 60e3, "3m": 180e3, "5m": 300e3, "15m": 900e3, "30m": 1800e3, "1h": 3600e3, "2h": 7200e3, "4h": 14400e3, "1d": 86400e3, "1w": 604800e3}
HTF_OF = {"1m": "15m", "3m": "30m", "5m": "1h", "15m": "4h", "30m": "4h", "1h": "4h", "2h": "1d", "4h": "1d", "1d": "1w"}


def get(sym, path):
    last = None
    for base in REST[sym]:
        for attempt in range(5):
            try:
                with urllib.request.urlopen(base + path, timeout=20) as r:
                    return json.loads(r.read())
            except urllib.error.HTTPError as e:
                last = e
                if e.code in (418, 429):          # rate limited: back off
                    time.sleep(10 * (attempt + 1)); continue
                break
            except Exception as e:                # network hiccup
                last = e; time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"Binance request failed for {sym}: {last}")


def download(sym, tf, start):
    os.makedirs(DATA, exist_ok=True)
    path = os.path.join(DATA, f"{sym}_{tf}.csv")
    since = int(datetime.strptime(start, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp() * 1000)
    if os.path.exists(path):
        with open(path) as f:
            rows = f.read().strip().splitlines()
        if len(rows) > 1:
            since = int(float(rows[-1].split(",")[0]) * 1000 + TF_MS[tf])
    else:
        with open(path, "w", newline="") as f:
            csv.writer(f).writerow(["time", "open", "high", "low", "close", "volume"])
    now = int(time.time() * 1000); added = 0
    with open(path, "a", newline="") as f:
        w = csv.writer(f)
        while since < now - TF_MS[tf]:
            k = get(sym, f"/klines?symbol={sym}&interval={tf}&startTime={since}&limit={LIMIT[sym]}")
            if not k:
                break
            for r in k:
                if r[6] < now:                    # closed candles only
                    w.writerow([int(r[0] / 1000), r[1], r[2], r[3], r[4], r[5]]); added += 1
            since = int(k[-1][0] + TF_MS[tf])
            sys.stdout.write(f"\r  {sym} {tf}: {added} new candles, up to {datetime.fromtimestamp(k[-1][0] / 1000, timezone.utc):%Y-%m-%d %H:%M}   "); sys.stdout.flush()
            time.sleep(0.12)
    print(f"\r  {sym} {tf}: +{added} candles -> {os.path.relpath(path, ROOT)}" + " " * 20)


def main():
    cfg = json.load(open(os.path.join(ROOT, "config.json")))
    ap = argparse.ArgumentParser()
    ap.add_argument("--start", help="first date YYYY-MM-DD for every symbol (default: BTC 2022-01-01, XAU 2026-01-01)")
    a = ap.parse_args()
    tfs = sorted(set(cfg["timeframes"]) | {HTF_OF[t] for t in cfg["timeframes"]}, key=lambda t: TF_MS[t])
    print(f"Downloading {', '.join(cfg['symbols'])} on {', '.join(tfs)}")
    for sym in cfg["symbols"]:
        for tf in tfs:
            download(sym, tf, a.start or DEFAULT_START.get(sym, "2023-01-01"))
    print("Done. Next: npm run label")


if __name__ == "__main__":
    main()
