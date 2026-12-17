#!/usr/bin/env python3
import datetime
import pathlib
import sys

# npm 12.2.1 requires tar 7's Node stream API; tar 8.1.2 breaks npm pack
# (pacote's source.once is not a function). Accept only the observed findings
# in npm's own copy until the expiry while waiting for a compatible npm release;
# npm 12.2.3 still pins tar ^7.5.22 and tar 8.1.7 still breaks npm pack.
# These vulnerabilities are not fixed or assumed unreachable; remove this
# exception and rescan at the expiry.
EXPIRES = datetime.datetime(2026, 12, 24, 18, tzinfo=datetime.timezone.utc)
ADVISORIES = (
    "GHSA-343g-5v7x-x325",
    "GHSA-3wwj-8j6r-q339",
    "GHSA-4pf9-5fpx-xmr6",
    "GHSA-5qxq-cgm8-6j7r",
    "GHSA-6wwr-g865-f46r",
    "GHSA-72fp-85cc-g945",
    "GHSA-7c32-79xj-j3jp",
    "GHSA-9239-v992-p74f",
    "GHSA-98v3-7xjr-fg83",
    "GHSA-9hmx-4f52-v64x",
    "GHSA-ffhw-4r4q-5cwv",
    "GHSA-gvrf-jx37-rjv5",
    "GHSA-hqgx-p3r3-2cfg",
    "GHSA-jmj2-9c5q-vw73",
    "GHSA-mhqm-9wj8-w7r4",
    "GHSA-mpg7-vg3p-wc3m",
    "GHSA-ph3c-p786-j4rp",
    "GHSA-qv2w-fc3h-pm27",
    "GHSA-rgjp-p5j7-w36x",
    "GHSA-wpwg-r92p-fjjh",
    "GHSA-xm6h-2993-3ch9",
)


def render_config(base: str, now: datetime.datetime) -> str:
    if now >= EXPIRES:
        return base
    entries = "".join(
        f'\n  - vulnerability: {advisory}\n'
        '    package:\n'
        '      name: tar\n'
        '      version: "7.5.22"\n'
        '      type: npm\n'
        '      location: "/usr/local/lib/node_modules/npm/node_modules/tar/package.json"\n'
        for advisory in ADVISORIES
    )
    return base.rstrip() + "\n" + entries


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("Usage: generate-grype-config.py <base-config> <output-config>")
    config = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")
    now = datetime.datetime.now(datetime.timezone.utc)
    output = render_config(config, now)
    pathlib.Path(sys.argv[2]).write_text(output, encoding="utf-8")
    if now < EXPIRES:
        print("::warning::Temporary npm tar 7.5.22 Grype exceptions expire 2026-12-24 18:00 UTC")
    else:
        print("::notice::Temporary npm tar exceptions expired; Grype will report the findings")
