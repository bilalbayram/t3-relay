#!/usr/bin/env python3
"""Regenerate src/assets.blood directly from extension/* so embedded assets never drift."""
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXT = ROOT / "extension"
OUT = ROOT / "src" / "assets.blood"

FILES = [
    ("MANIFEST_JSON", "manifest.json"),
    ("BACKGROUND_JS", "background.js"),
    ("OPTIONS_HTML", "options.html"),
    ("OPTIONS_JS", "options.js"),
]


def quote_raw(text: str) -> str:
    # Choose enough `#` delimiters so `"` + `#`*n never appears in text.
    hashes = "##"
    while f'"{hashes}' in text:
        hashes += "#"
    return f'r{hashes}"{text}"{hashes}'


def main() -> None:
    lines = [
        "/// Embedded MV3 Chrome/Helium extension assets for `t3-relay install`.",
        "///",
        "/// Generated from `extension/` by `scripts/sync-assets.py` so the native",
        "/// `t3-relay` binary is completely self-contained and never drifts.",
        "namespace t3_relay.assets",
        "",
    ]
    for const_name, rel_name in FILES:
        content = (EXT / rel_name).read_text(encoding="utf-8")
        lines.append(f"pub const {const_name}: str = {quote_raw(content)}")
        lines.append("")
    lines.extend(
        [
            "/// Writes all MV3 extension files to `dir`, creating parent directories as needed.",
            "pub fn install_extension(dir: str) needs { std.sys.Fs } fails { std.sys.IoError } {",
            "    std.sys.Fs.make_dir_all(dir)?",
            '    std.sys.write_text(std.path.join(dir, "manifest.json"), MANIFEST_JSON)?',
            '    std.sys.write_text(std.path.join(dir, "background.js"), BACKGROUND_JS)?',
            '    std.sys.write_text(std.path.join(dir, "options.html"), OPTIONS_HTML)?',
            '    std.sys.write_text(std.path.join(dir, "options.js"), OPTIONS_JS)?',
            "}",
            "",
        ]
    )
    OUT.write_text("\n".join(lines), encoding="utf-8")
    print(f"Synced {OUT} from {EXT}")


if __name__ == "__main__":
    main()
