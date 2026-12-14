"""Build the small fonts the site loads first (NotoSans-core, NotoSansSC-core).

The full fonts stay in place and are only downloaded when a page needs a character
that is missing here, so nothing breaks if this is not re-run. Re-run it after adding
Chinese text to asset/content.json, to keep that text fast:

    pip install fonttools brotli
    python tools/build-fonts.py

It also updates the matching unicode-range in asset/styles.css.
"""
import re
from io import BytesIO
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

ASSET = Path(__file__).resolve().parent.parent / "asset"
LATIN = [(0x20, 0x36F), (0x2000, 0x209C), (0x20A0, 0x20C0), (0x2100, 0x214F), (0x2212, 0x2212)]


def build(name, codes):
    font = TTFont(ASSET / f"fonts/{name}.woff2")
    codes = sorted(set(codes) & set(font.getBestCmap()))
    if "fvar" in font and any(axis.axisTag == "wdth" for axis in font["fvar"].axes):
        font = instantiateVariableFont(font, {"wdth": 100})  # the site never changes width
        buffer = BytesIO()
        font.save(buffer)  # the subsetter needs a freshly loaded font
        font = TTFont(buffer)
    options = subset.Options(flavor="woff2", layout_features=["*"])
    subsetter = subset.Subsetter(options)
    subsetter.populate(unicodes=codes)
    subsetter.subset(font)
    target = ASSET / f"fonts/{name}-core.woff2"
    subset.save_font(font, target, options)
    print(f"{target.name}: {len(codes)} characters, {target.stat().st_size // 1024} KB")
    return codes


def is_latin(code):
    return any(start <= code <= end for start, end in LATIN)


def is_khmer(code):
    return 0x1780 <= code <= 0x17FF or 0x19E0 <= code <= 0x19FF


build("NotoSans", [code for start, end in LATIN for code in range(start, end + 1)])

text = (ASSET / "content.json").read_text(encoding="utf-8") + "▾→"  # menu arrow, tool arrow
used = {ord(c) for c in text if ord(c) >= 0x20}
chinese = build("NotoSansSC", [code for code in used if not is_latin(code) and not is_khmer(code)])

css = ASSET / "styles.css"
ranges = ", ".join(f"U+{code:X}" for code in chinese)
updated, count = re.subn(r"(NotoSansSC-core\.woff2.*?unicode-range: )[^;]*", lambda m: m[1] + ranges, css.read_text(encoding="utf-8"), count=1, flags=re.S)
assert count == 1, "NotoSansSC-core rule not found in styles.css"
css.write_text(updated, encoding="utf-8", newline="\n")
