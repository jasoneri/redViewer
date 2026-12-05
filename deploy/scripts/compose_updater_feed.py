#!/usr/bin/env python3
"""Compose the updater feed (update.json) from built artifacts.

pot-desktop-style flow: the feed lives on a dedicated `updater` release
(stable URL across versions) instead of `releases/latest/download/latest.json`,
so beta/prerelease channels and rollback stay controllable. That `updater`
release carries **only update.json** — no payload copies. Every URL in the
feed points at the immutable, versioned assets of the release the feed
describes (desktop payloads and the Android APK alike).
CI publishes it via .github/workflows/release.yml -> softprops/action-gh-release
(tag `updater`).

Rules from https://v2.tauri.app/plugin/updater/ (static JSON file):
- `signature` must be the *content* of the .sig file, never a path
- the client validates the whole manifest before comparing versions, so every
  platform entry must be complete; half-fed platforms brick the update check

Android: the feed additionally carries a top-level `"android": {"url": ...}`
entry pointing at the versioned APK asset (`<base-url>/<tag>/<apk name>`),
mirroring the desktop convention — never a renamed/copied `rv.apk` slot.

Exits non-zero when no updater signature is found (CI gate), when arch
cannot be inferred, or when duplicate platforms/multiple APKs appear.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

ARCH_PATTERN = re.compile(r"aarch64|arm64|x86_64|x64|amd64|i686")
ARCH_NORMALIZE = {
    "aarch64": "aarch64",
    "arm64": "aarch64",
    "x86_64": "x86_64",
    "x64": "x86_64",
    "amd64": "x86_64",
    "i686": "i686",
}

# sig filename suffix -> updater OS; payload filename = stem + suffix minus ".sig"
SUFFIX_MAP = {
    ".app.tar.gz.sig": "darwin",       # rV_1.8.0_aarch64.app.tar.gz(.sig)
    "-setup.exe.sig": "windows",       # v2 default updater payload
    ".nsis.zip.sig": "windows",        # v1-compatible updater payload
    ".AppImage.tar.gz.sig": "linux",
}


def classify(sig: Path) -> tuple[str, str] | None:
    """Return (platform, payload filename) for a .sig path, or None if unrelated.

    Raises ValueError when the suffix matches a known updater payload but the
    arch token is missing (upstream naming bug -> fail loudly).
    """
    name = sig.name
    for suffix, os_name in SUFFIX_MAP.items():
        if not name.endswith(suffix):
            continue
        match = ARCH_PATTERN.search(name)
        if not match:
            raise ValueError(f"cannot infer arch from updater signature name: {name}")
        stem = name[: -len(suffix)]
        payload = stem + suffix[: -len(".sig")]
        return f"{os_name}-{ARCH_NORMALIZE[match.group(0)]}", payload
    return None


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--artifacts", required=True, type=Path)
    parser.add_argument("--version", required=True, help="SemVer, leading v stripped")
    parser.add_argument("--tag", required=True, help="release tag the payloads live on")
    parser.add_argument(
        "--base-url", required=True,
        help="e.g. https://github.com/OWNER/REPO/releases/download",
    )
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()

    platforms: dict[str, dict] = {}
    for sig in sorted(args.artifacts.rglob("*.sig")):
        try:
            classified = classify(sig)
        except ValueError as exc:
            print(f"ERROR: {exc}", file=sys.stderr)
            return 1
        if classified is None:
            continue  # dmg/msi/installer signatures are not updater payloads
        platform, payload = classified

        payload_path = sig.parent / payload
        if not payload_path.is_file():
            # Feed-download mode ships only .sig files; the URL still points at
            # the release asset, so a missing local payload is not fatal.
            print(
                f"WARNING: signature {sig} has no local sibling payload {payload}",
                file=sys.stderr,
            )
        if platform in platforms:
            print(f"ERROR: duplicate platform entry {platform}", file=sys.stderr)
            return 1

        signature = sig.read_text(encoding="utf-8").strip()
        if not signature:
            print(f"ERROR: empty signature file {sig}", file=sys.stderr)
            return 1

        url = f"{args.base_url.rstrip('/')}/{args.tag}/{payload}"
        platforms[platform] = {"signature": signature, "url": url}
        print(f"  {platform}: {payload}")

    if not platforms:
        print(
            "ERROR: no updater signatures (*.sig) found under "
            f"{args.artifacts}; refusing to emit an empty feed",
            file=sys.stderr,
        )
        return 1

    # Android: point at the immutable versioned APK asset instead of copying it
    # under a fixed name. 0 APKs -> desktop-only feed (still valid); >1 -> we
    # cannot know which one this tag is supposed to ship, so fail loudly.
    apks = sorted(args.artifacts.rglob("*.apk"))
    android: dict[str, str] | None = None
    if not apks:
        print(
            "WARNING: no *.apk found under "
            f"{args.artifacts}; emitting desktop-only feed",
            file=sys.stderr,
        )
    elif len(apks) > 1:
        print(
            f"ERROR: {len(apks)} APKs found under {args.artifacts}; "
            "refusing to guess which one this release ships:",
            file=sys.stderr,
        )
        for apk in apks:
            print(f"  {apk}", file=sys.stderr)
        return 1
    else:
        apk = apks[0]
        digest = hashlib.sha256()
        with apk.open("rb") as fh:
            for chunk in iter(lambda: fh.read(1024 * 1024), b""):
                digest.update(chunk)
        android = {
            "url": f"{args.base_url.rstrip('/')}/{args.tag}/{apk.name}",
            "sha256": digest.hexdigest(),
        }
        print(f"  android: {apk.name} (sha256={android['sha256'][:12]}...)")

    feed = {
        # Tauri accepts a leading v, but keep bare SemVer for tidiness
        "version": args.version.removeprefix("v"),
        "notes": "",
        "pub_date": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "platforms": {key: platforms[key] for key in sorted(platforms)},
    }
    if android is not None:
        feed["android"] = android
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(feed, indent=2) + "\n", encoding="utf-8")
    summary = ", ".join(sorted(platforms)) + (" + android" if android else "")
    print(f"Updater feed written: {args.out} ({summary})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
