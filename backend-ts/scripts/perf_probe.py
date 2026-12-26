#!/usr/bin/env python3
"""Small sequential p50/p95/p99 probe for S0 T6 baseline (no external deps)."""

from __future__ import annotations

import json
import statistics
import sys
import time
import urllib.request


def probe(url: str, *, warmup: int = 10, samples: int = 100) -> dict[str, float | int]:
    for _ in range(warmup):
        with urllib.request.urlopen(url, timeout=5) as resp:
            resp.read()
    timings: list[float] = []
    status = 0
    for _ in range(samples):
        start = time.perf_counter()
        with urllib.request.urlopen(url, timeout=5) as resp:
            status = resp.status
            resp.read()
        timings.append((time.perf_counter() - start) * 1000.0)
    timings.sort()

    def pct(p: float) -> float:
        idx = min(len(timings) - 1, max(0, int(round((p / 100.0) * (len(timings) - 1)))))
        return round(timings[idx], 3)

    return {
        "status": status,
        "samples": samples,
        "p50_ms": round(statistics.median(timings), 3),
        "p95_ms": pct(95),
        "p99_ms": pct(99),
        "mean_ms": round(statistics.fmean(timings), 3),
    }


def main() -> None:
    py_base = sys.argv[1].rstrip("/")
    ts_base = sys.argv[2].rstrip("/")
    endpoints = ["/api/health", "/api/ready", "/metrics"]
    out: dict[str, object] = {"samples_per_endpoint": 100, "warmup_per_endpoint": 10, "results": {}}
    results: dict[str, object] = {}
    for path in endpoints:
        results[path] = {
            "python": probe(py_base + path),
            "typescript": probe(ts_base + path),
        }
    out["results"] = results
    print(json.dumps(out, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
