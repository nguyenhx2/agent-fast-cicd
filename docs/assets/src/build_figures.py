#!/usr/bin/env python3
"""Draw the logo and the banners of the README from figures.json.

    python docs/assets/src/build_figures.py            write the SVG files
    python docs/assets/src/build_figures.py --check    fail when a file differs from what would be written

Standard library only. The flow diagram is made by build_diagram.py. Every figure exists for a light and a dark page, in every language of figures.json.
"""
import json
import sys
from html import escape
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent
DATA = json.loads((HERE / "figures.json").read_text(encoding="utf-8"))

LIGHT = {"bg": "#FFFFFF", "panel": "#F4F7F8", "line": "#D3DDE0", "ink": "#10242B", "soft": "#4A5F67",
         "pass": "#0B7A5B", "misplaced": "#C2570C", "rest": "#93A4AA", "on": "#FFFFFF"}
DARK = {"bg": "#0E171B", "panel": "#16232A", "line": "#2C3D45", "ink": "#EAF2F4", "soft": "#A9BBC2",
        "pass": "#2FBF8F", "misplaced": "#E0762F", "rest": "#61747C", "on": "#0E171B"}


def mark(bars, through):
    """Jobs run into one gate; only what passed goes through the opening."""
    return (f'<g fill="none" stroke-linecap="round" stroke-linejoin="round"><g stroke="{bars}" stroke-width="30">'
            f'<path d="M62 62H137M137 31V93"/><path d="M92 194H137M137 163V225"/></g>'
            f'<path stroke="{through}" stroke-width="34" d="M33 128H223M185 90L223 128L185 166"/></g>')


def svg(width, height, label, body, background=None):
    back = f'<rect width="{width}" height="{height}" rx="14" fill="{background}"/>' if background else ""
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}" '
            f'role="img" aria-label="{escape(label, quote=True)}">{back}{body}</svg>\n')


def text(x, y, value, size, fill, weight=400, anchor="start"):
    return f'<text x="{x}" y="{y}" font-size="{size}" font-weight="{weight}" fill="{fill}" text-anchor="{anchor}">{escape(value)}</text>'


def banner(t, c):
    body = (f'<g transform="translate(96,72)">{mark(c["ink"], c["pass"])}</g><g font-family="{t["font"]}">'
            + text(420, 172, "Agent Fast CI/CD", 88, c["ink"], 700) + text(423, 240, t["tagline"], 38, c["pass"], 600)
            + text(423, 296, t["sub"], 27, c["soft"]) + "</g>")
    return svg(1600, 400, f'Agent Fast CI/CD. {t["tagline"]} {t["sub"]}', body, c["panel"])


def files():
    made = {"logo-mark.svg": svg(256, 256, "Agent Fast CI/CD", mark(LIGHT["ink"], LIGHT["pass"])),
            "logo-mark-dark.svg": svg(256, 256, "Agent Fast CI/CD", mark(DARK["ink"], DARK["pass"]))}
    for language, t in DATA["text"].items():
        tag = "" if language == "en" else "." + language
        for theme, c in (("", LIGHT), ("-dark", DARK)):
            made[f"readme-banner{theme}{tag}.svg"] = banner(t, c)
    return made


def main():
    wrong = []
    for name, content in files().items():
        path = OUT / name
        if "--check" in sys.argv:
            if not path.exists() or path.read_text(encoding="utf-8") != content:
                wrong.append(name)
        else:
            path.write_text(content, encoding="utf-8", newline="\n")
    if wrong:
        sys.exit("out of date, run build_figures.py: " + ", ".join(wrong))
    print("figures are up to date" if "--check" in sys.argv else f"wrote {len(files())} files to {OUT}")


if __name__ == "__main__":
    main()
