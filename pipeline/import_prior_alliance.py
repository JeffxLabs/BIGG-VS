#!/usr/bin/env python3
"""Import historical VS records for merged alliance members into data/prior_history.{json,js}.

Preserves prior performance records (e.g., [P2MP]) for members who merged into
this alliance without modifying any local weekly capture under data/weeks/.
"""

from __future__ import annotations

import argparse
import json
from collections import defaultdict
from pathlib import Path
from typing import Any


def _fold(key: str | None) -> str:
    return str(key or "").replace("0", "o").replace("1", "l").replace("i", "l")


def _load_week_data(path: Path) -> dict[str, Any]:
    text = path.read_text(encoding="utf-8")
    marker = "={" if "={" in text else "= {"
    idx = text.index(marker) + len(marker) - 1
    return json.loads(text[idx:].rstrip(";\n\r "))


def _is_left(member: dict[str, Any]) -> bool:
    return (member.get("check") or {}).get("status") == "left" or bool(member.get("not_on_weekly"))


def _quota_status(member: dict[str, Any]) -> str:
    if _is_left(member):
        return "left"
    if member.get("quota_met"):
        return "met"
    if member.get("tier") == "near_quota":
        return "near"
    return "below"


def build_prior_history(source_root: Path, target_root: Path) -> dict[str, Any]:
    target_manifest = json.loads((target_root / "data" / "manifest.json").read_text(encoding="utf-8"))
    target_site_raw = (target_root / "data" / "site.js").read_text(encoding="utf-8")
    source_manifest = json.loads((source_root / "data" / "manifest.json").read_text(encoding="utf-8"))
    source_site_text = (source_root / "data" / "site.js").read_text(encoding="utf-8")
    source_site = json.loads(source_site_text.split("=", 1)[1].rstrip(";\n\r "))

    # Collect target roster members across target weeks (latest week wins canonical metadata).
    target_players: dict[str, dict[str, Any]] = {}
    fold_counts: dict[str, int] = defaultdict(int)
    for entry in sorted(target_manifest, key=lambda x: x["id"]):
        wd = _load_week_data(target_root / "data" / "weeks" / entry["id"] / "week_data.js")
        for m in wd.get("members", []):
            pid = str(m.get("player_id") or "").strip()
            ident = pid or str(m.get("key") or "")
            if not ident:
                continue
            target_players[ident] = {
                "player_id": pid or None,
                "key": str(m.get("key") or ""),
                "player": str(m.get("player") or ""),
            }
    for info in target_players.values():
        fold_counts[_fold(info["key"])] += 1

    src_tag = str(source_site.get("home_tag") or "P2MP")
    src_name = str(source_site.get("home_name") or "")
    src_repo = str(source_site.get("repo") or "")

    source_weeks_meta: list[dict[str, Any]] = []
    players_out: dict[str, dict[str, Any]] = {}
    by_key: dict[str, str] = {}

    for entry in sorted(source_manifest, key=lambda x: x["id"]):
        wid = entry["id"]
        wd = _load_week_data(source_root / "data" / "weeks" / wid / "week_data.js")
        sm = wd.get("summary", {})
        opp = sm.get("opponent") or {}
        source_weeks_meta.append(
            {
                "id": wid,
                "opponent": {
                    "tag": opp.get("tag", ""),
                    "name": opp.get("name", ""),
                    "server": opp.get("server", ""),
                },
                "quota": sm.get("quota", 11400000),
                "near_quota": sm.get("near_quota"),
            }
        )

        members = wd.get("members", [])
        by_pid: dict[str, list[dict[str, Any]]] = defaultdict(list)
        by_exact_key_no_pid: dict[str, list[dict[str, Any]]] = defaultdict(list)
        by_fold_no_pid: dict[str, list[dict[str, Any]]] = defaultdict(list)

        for m in members:
            mpid = str(m.get("player_id") or "").strip()
            mkey = str(m.get("key") or "")
            if mpid:
                by_pid[mpid].append(m)
            elif not _is_left(m):
                by_exact_key_no_pid[mkey].append(m)
                by_fold_no_pid[_fold(mkey)].append(m)

        for ident, tinfo in target_players.items():
            tpid = str(tinfo["player_id"] or "")
            tkey = tinfo["key"]
            match: dict[str, Any] | None = None

            # Tier 1: exact player_id (prefer non-left).
            if tpid and tpid in by_pid:
                cands = by_pid[tpid]
                non_left = [c for c in cands if not _is_left(c)]
                match = (non_left or cands)[0]
            # Tier 2: exact key without conflicting player_id (non-left).
            elif len(by_exact_key_no_pid.get(tkey, [])) == 1:
                match = by_exact_key_no_pid[tkey][0]
            # Tier 3: unique folded key without player_id (non-left, unique on both sides).
            elif fold_counts.get(_fold(tkey), 0) == 1 and len(by_fold_no_pid.get(_fold(tkey), [])) == 1:
                match = by_fold_no_pid[_fold(tkey)][0]

            if not match:
                continue

            rec = players_out.setdefault(
                ident,
                {
                    "player_id": tinfo["player_id"],
                    "key": tkey,
                    "player": tinfo["player"],
                    "prior_tag": src_tag,
                    "prior_name": src_name,
                    "prior_player_names": [],
                    "weeks": {},
                },
            )
            pname = str(match.get("player") or "")
            if pname and pname not in rec["prior_player_names"]:
                rec["prior_player_names"].append(pname)
            rec["weeks"][wid] = {
                "tag": src_tag,
                "player": pname,
                "weekly_points": int(match.get("weekly_points") or 0),
                "alliance_rank": match.get("alliance_rank"),
                "weekly_rank": match.get("weekly_rank"),
                "quota_met": bool(match.get("quota_met")),
                "tier": match.get("tier"),
                "deficit": int(match.get("deficit") or 0),
                "active_days": int(match.get("active_days") or 0),
                "new_member": bool(match.get("new_member")),
                "status": _quota_status(match),
                "opponent_tag": opp.get("tag", ""),
                "opponent_name": opp.get("name", ""),
                "quota": sm.get("quota", 11400000),
            }
            by_key[tkey] = ident
            folded = _fold(tkey)
            if fold_counts.get(folded, 0) == 1 and folded not in by_key:
                by_key[folded] = ident

    return {
        "schema_version": 1,
        "sources": [
            {
                "tag": src_tag,
                "name": src_name,
                "repo": src_repo,
                "weeks": source_weeks_meta,
            }
        ],
        "players": players_out,
        "by_key": by_key,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Carry forward prior alliance records for merged members")
    parser.add_argument("--source", type=Path, default=Path("/home/jeff/src/P2MP-VS"))
    parser.add_argument("--target", type=Path, default=Path(__file__).resolve().parent.parent)
    args = parser.parse_args()

    payload = build_prior_history(args.source, args.target)
    json_path = args.target / "data" / "prior_history.json"
    js_path = args.target / "data" / "prior_history.js"
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    json_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    js_path.write_text(
        "// Generated by pipeline/import_prior_alliance.py; do not edit by hand.\n"
        + f"window.VS_PRIOR_HISTORY = {raw};\n",
        encoding="utf-8",
    )
    total_entries = sum(len(p["weeks"]) for p in payload["players"].values())
    print(f"Imported {len(payload['players'])} merged players ({total_entries} prior week records) into {js_path.name}")


if __name__ == "__main__":
    main()
