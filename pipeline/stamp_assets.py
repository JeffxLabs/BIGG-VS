#!/usr/bin/env python3
"""Stamp the dashboard's static data scripts with their content hashes.

Run after building translations or weeks. Week versions are already maintained
by build_week.py; this tool only edits the three script URLs in index.html.
"""

import hashlib
from pathlib import Path
import re
from urllib.parse import parse_qsl, urlencode


BASE = Path(__file__).resolve().parent.parent
ASSETS = ("data/site.js", "data/i18n.js", "data/manifest.js", "data/stages.js")
OPTIONAL_ASSETS = ("data/prior_history.js",)


def _hash(path):
    return hashlib.sha1(Path(path).read_bytes()).hexdigest()[:10]


def _stamp_file(html_path, asset_map, optional=()):
    html = html_path.read_text(encoding="utf-8")
    original = html
    versions = {}
    for ref, file_path in asset_map.items():
        if not file_path.exists():
            if ref in optional:
                continue
            raise FileNotFoundError(file_path)
        version = _hash(file_path)
        pattern = re.compile(
            r"(?P<quote>[\"'])(?P<path>" + re.escape(ref)
            + r")(?P<query>\?[^\"'#]*)?(?P<fragment>\#[^\"']*)?(?P=quote)"
        )

        def replace(match):
            query = (match.group("query") or "").lstrip("?")
            params = [(key, value) for key, value in parse_qsl(query, keep_blank_values=True) if key != "v"]
            params.append(("v", version))
            quote = match.group("quote")
            return quote + ref + "?" + urlencode(params) + (match.group("fragment") or "") + quote

        html, count = pattern.subn(replace, html)
        if not count:
            if ref in optional:
                continue
            raise ValueError(f"{html_path.relative_to(BASE)} does not reference {ref}")
        versions[ref] = version
    if html != original:
        html_path.write_text(html, encoding="utf-8")
    return versions


def stamp():
    """Update index.html (and logs/index.html if present) in place, returning stamped versions."""
    asset_map = {asset: BASE / asset for asset in (*ASSETS, *OPTIONAL_ASSETS)}
    versions = _stamp_file(BASE / "index.html", asset_map, optional=OPTIONAL_ASSETS)
    logs_page = BASE / "logs" / "index.html"
    if logs_page.exists():
        _stamp_file(logs_page, {"../data/site.js": BASE / "data/site.js", "../data/i18n.js": BASE / "data/i18n.js"})
    season_page = BASE / "season" / "index.html"
    if season_page.exists():
        _stamp_file(season_page, {"../data/site.js": BASE / "data/site.js", "i18n.js": BASE / "season/i18n.js"})
    return versions


if __name__ == "__main__":
    for asset, version in stamp().items():
        print(f"Stamped {asset}?v={version}")
