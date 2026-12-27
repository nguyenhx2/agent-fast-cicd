#!/usr/bin/env python3
"""Write how-it-works.drawio from figures.json, and export it with the draw.io desktop app.

    python docs/assets/src/build_diagram.py                       write the .drawio file, one page for each language and theme
    python docs/assets/src/build_diagram.py --export DRAWIO_EXE   also export every page to docs/assets/how-it-works*.svg

Standard library only. The logos are embedded, so the exported files load nothing from elsewhere.
"""
import base64
import re
import subprocess
import sys
import tempfile
from html import escape
from pathlib import Path

from build_figures import DARK, DATA, HERE, LIGHT, OUT

WIDTH, HEIGHT = 1320, 600
DRAWN = {
    "key": '<circle cx="8" cy="12" r="4.5"/><path d="M12.5 12H22M18 12v4M21.5 12v3"/>',
    "shield": '<path d="M12 2.5 20 5.5V12c0 5-3.5 8-8 9.5C7.500 20 4 17 4 12V5.500Z"/><path d="m8.500 12 2.500 2.500 4.500-5"/>',
    "route": '<circle cx="5" cy="19" r="2.500"/><circle cx="19" cy="5" r="2.500"/><path d="M7.500 19H15a3.500 3.500 0 0 0 0-7H9a3.500 3.500 0 0 1 0-7h7.500"/>',
}


def image(svg):
    return "data:image/svg+xml," + base64.b64encode(svg.encode()).decode()


def drawn(name, color):
    return image(f'<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="{color}" '
                 f'stroke-width="2" stroke-linecap="round" stroke-linejoin="round">{DRAWN[name]}</svg>')


class Page:
    def __init__(self, colors):
        self.c, self.cells = colors, []

    def cell(self, ident, value, style, x, y, w, h):
        self.cells.append(f'<mxCell id="{ident}" value="{escape(value, quote=True)}" style="{style}" vertex="1" parent="1">'
                          f'<mxGeometry x="{x}" y="{y}" width="{w}" height="{h}" as="geometry"/></mxCell>')

    def box(self, ident, x, y, w, h, fill, stroke, dashed=False):
        self.cell(ident, "", f"rounded=1;absoluteArcSize=1;arcSize=20;html=0;fillColor={fill};strokeColor={stroke};strokeWidth=1.5;"
                  + ("dashed=1;dashPattern=6 5;" if dashed else ""), x, y, w, h)

    def text(self, ident, value, x, y, w, size, color, bold=False, align="center"):
        self.cell(ident, value, f"text;html=0;align={align};verticalAlign=middle;fontSize={size};fontStyle={int(bold)};fontColor={color};"
                  "fontFamily=Helvetica;strokeColor=none;fillColor=none;spacing=0;", x, y, w, size + 8)

    def picture(self, ident, data, x, y, size):
        self.cell(ident, "", f"shape=image;html=0;aspect=fixed;imageAspect=1;image={data};", x, y, size, size)

    def logo(self, ident, name, x, y, size=28):
        if self.c is DARK:
            pad = 3 if size < 24 else 4
            self.box(ident + "-chip", x - pad, y - pad, size + 2 * pad, size + 2 * pad, "#FFFFFF", "none")
        self.picture(ident, image((HERE / "logos" / f"{name}.svg").read_text(encoding="utf-8")), x, y, size)

    def edge(self, ident, source, target, color, leave, enter, points=(), dashed=False):
        style = (f"edgeStyle=orthogonalEdgeStyle;rounded=1;html=0;endArrow=block;endFill=1;strokeWidth=2.5;strokeColor={color};"
                 f"exitX={leave[0]};exitY={leave[1]};exitDx=0;exitDy=0;entryX={enter[0]};entryY={enter[1]};entryDx=0;entryDy=0;" + ("dashed=1;" if dashed else ""))
        way = "".join(f'<mxPoint x="{x}" y="{y}"/>' for x, y in points)
        self.cells.append(f'<mxCell id="{ident}" style="{style}" edge="1" parent="1" source="{source}" target="{target}"><mxGeometry relative="1" as="geometry">'
                          + (f'<Array as="points">{way}</Array>' if way else "") + "</mxGeometry></mxCell>")


def page(t, c):
    p = Page(c)
    p.box("panel", 0, 0, WIDTH, HEIGHT, c["panel"], "none")
    p.text("title", t["title"], 32, 24, 700, 28, c["ink"], True, "left")
    middle = 265

    p.box("change", 32, 190, 170, 150, c["bg"], c["line"])
    p.logo("change-git", "git", 81, 206)
    p.logo("change-github", "github", 125, 206)
    p.box("plan", 256, 180, 210, 170, c["bg"], c["line"])
    p.logo("plan-actions", "githubactions", 325, 197, 30)
    p.picture("plan-route", drawn("route", c["ink"]), 369, 197, 30)
    p.box("gate", 940, 190, 160, 150, c["ink"], c["ink"])
    p.picture("gate-shield", drawn("shield", c["bg"]), 1002, 206, 36)
    p.box("ship", 1150, 180, 150, 170, c["pass"], c["pass"])
    p.box("ship-chip", 1181, 192, 88, 40, "#FFFFFF", "none")
    p.picture("ship-docker", image((HERE / "logos/docker.svg").read_text(encoding="utf-8")), 1190, 197, 30)
    p.picture("ship-kubernetes", image((HERE / "logos/kubernetes.svg").read_text(encoding="utf-8")), 1231, 198, 28)
    for name, x, w, top, ink, soft in (("change", 32, 170, 246, c["ink"], c["soft"]), ("plan", 256, 210, 244, c["ink"], c["soft"]),
                                       ("gate", 940, 160, 254, c["bg"], c["bg"]), ("ship", 1150, 150, 244, c["on"], c["on"])):
        for i, line in enumerate(t[name]):
            p.text(f"{name}-text{i}", line, x, top + (0 if i == 0 else 10 + 22 * i), w, 20 if i == 0 else 14, ink if i == 0 else soft, i == 0)

    logos = [[], ["nodejs", "python", "go", "java", "rust"], ["postgresql", "playwright"], []]
    for i, (name, note) in reversed(list(enumerate(t["jobs"]))):  # the skipped job first, so that its dashed line lies below
        y, skipped = 84 + i * 94, i == 3
        p.box(f"job{i}", 530, y, 346, 78, "none" if skipped else c["bg"], c["rest"] if skipped else c["line"], skipped)
        wide = 316 - 36 * len(logos[i]) if i != 1 else 316
        p.text(f"job{i}-name", name, 546, y + (6 if i == 1 else 14), 316, 17, c["soft"] if skipped else c["ink"], True, "left")
        p.text(f"job{i}-note", note, 546, y + (28 if i == 1 else 40), wide, 13, c["soft"], False, "left")
        for n, logo in enumerate(logos[i]):
            size = 20 if i == 1 else 24
            p.logo(f"job{i}-{logo}", logo, (548 + n * 34) if i == 1 else (804 + n * 36), y + (50 if i == 1 else 27), size)
        color = c["rest"] if skipped else c["ink"]
        p.edge(f"in{i}", "plan", f"job{i}", color, (1, 0.5), (0, 0.5), [(498, middle), (498, y + 39)], skipped)
        p.edge(f"out{i}", f"job{i}", "gate", color, (1, 0.5), (0, 0.5), [(908, y + 39), (908, middle)], skipped)
    p.picture("job0-key", drawn("key", c["pass"]), 830, 84 + 24, 30)

    p.edge("e-plan", "change", "plan", c["ink"], (1, 0.5), (0, 0.5))
    p.edge("e-ship", "gate", "ship", c["pass"], (1, 0.5), (0, 0.5))
    p.box("full", 256, 500, 560, 72, c["bg"], c["ink"])
    p.box("red", 860, 500, 428, 72, c["bg"], c["misplaced"])
    for name, x, w, color in (("full", 256, 560, c["ink"]), ("red", 860, 428, c["misplaced"])):
        p.text(f"{name}-name", t[name][0], x, 507, w, 18, color, True)
        p.text(f"{name}-note", t[name][1], x, 537, w, 14, c["soft"])
    p.edge("e-full", "plan", "full", c["ink"], (0.5, 1), (105 / 560, 0))
    p.edge("e-red", "gate", "red", c["misplaced"], (0.5, 1), (160 / 428, 0))
    return "".join(p.cells)


def spoken(t):
    return " ".join([t["title"] + ".", ", ".join(t["change"]) + ".", ", ".join(t["plan"]) + ".", " ".join(f"{a}: {b}." for a, b in t["jobs"]),
                     ", ".join(t["gate"]) + ".", ", ".join(t["ship"]) + ".", ": ".join(t["full"]) + ".", ": ".join(t["red"]) + "."])


def pages():
    for language, t in DATA["text"].items():
        for theme, colors in (("", LIGHT), ("-dark", DARK)):
            yield f"how-it-works{theme}{'' if language == 'en' else '.' + language}", t, colors


def clean(svg, t):
    """Keep the colours of the page, use fonts with Vietnamese and Japanese, and describe the picture."""
    svg = re.sub(r"<\?xml[^>]*\?>\s*|<!DOCTYPE[^>]*>\s*", "", svg)
    svg = re.sub(r'\s(?:content|style|pointer-events|data-cell-id|version|class)="[^"]*"', "", svg)
    svg = re.sub(r'font-family="[^"]*"', f'font-family="{t["font"]}"', svg)
    svg = re.sub(r'(width|height)="(\d+)px"', r'\1="\2"', svg)
    return svg.replace("<svg ", f'<svg role="img" aria-label="{escape(spoken(t["how"]), quote=True)}" ', 1).strip() + "\n"


def main():
    source = HERE / "how-it-works.drawio"
    body = "".join(f'<diagram id="{name}" name="{name}"><mxGraphModel grid="0" page="1" pageWidth="{WIDTH}" pageHeight="{HEIGHT}"><root><mxCell id="0"/>'
                   f'<mxCell id="1" parent="0"/>{page(t["how"], c)}</root></mxGraphModel></diagram>' for name, t, c in pages())
    source.write_text(f"<mxfile>{body}</mxfile>\n", encoding="utf-8", newline="\n")
    print(f"wrote {source.name}")
    if "--export" in sys.argv:
        program = sys.argv[sys.argv.index("--export") + 1]
        with tempfile.TemporaryDirectory() as folder:
            for number, (name, t, _) in enumerate(pages(), 1):
                raw = Path(folder) / f"{name}.svg"
                subprocess.run([program, "-x", "-f", "svg", "--svg-theme", "light", "--page-index", str(number), "-o", str(raw), str(source)],
                               check=True, capture_output=True, timeout=120)
                (OUT / f"{name}.svg").write_text(clean(raw.read_text(encoding="utf-8"), t), encoding="utf-8", newline="\n")
                print(f"exported {name}.svg")


if __name__ == "__main__":
    main()
