"""Split the dictionary CSV (id, word, pos, definition, example) into small files for tool.js:

    python tools/dictionary/build.py tools/dictionary/metadata.csv

data/words.json  every headword, in order; loaded when the dictionary page opens
data/<n>.json    [pos, definition, example] for CHUNK entries; loaded when a word is clicked
"""
import csv
import json
import sys
from pathlib import Path

CHUNK = 250  # keep in step with tool.js
DATA = Path(__file__).resolve().parent / "data"


def write(name, value):
    (DATA / f"{name}.json").write_text(json.dumps(value, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")


with open(sys.argv[1], encoding="utf-8-sig", newline="") as file:
    rows = list(csv.DictReader(file))

DATA.mkdir(exist_ok=True)
for old in DATA.glob("*.json"):
    old.unlink()
write("words", [row["word"].strip() for row in rows])
for start in range(0, len(rows), CHUNK):
    write(start // CHUNK, [[row[key].strip() for key in ("pos", "definition", "example")] for row in rows[start : start + CHUNK]])
print(f"{len(rows)} entries, {len(list(DATA.glob('*.json')))} files")
