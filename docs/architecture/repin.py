#!/usr/bin/env python3
"""Re-pins the line numbers cited in docs/ARCHITECTURE.md.

Every `file:line` citation in the document stands for a piece of code, named in anchors.json as
[file, text that appears on the cited line, the line it was last seen on]. Code moves; this finds
each text again and rewrites the citation. Run it from the repository root before committing a
change to the document or to a file it cites:

    python3 docs/architecture/repin.py

It prints UNANCHORED for a citation with no anchor (add one to anchors.json) and LOST for an anchor
whose text is gone (the code changed: read it, then fix the document and the anchor).
test/architecture.test.ts fails while any anchor is lost.
"""
import json, os, re

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
STATE = os.path.join(HERE, "anchors.json")
DOC = os.path.join(ROOT, "docs", "ARCHITECTURE.md")
CITE = re.compile(r"`([\w./-]+):(\d+)`")

anchors = json.load(open(STATE))
doc = open(DOC).read()
moves, lost = {}, []
for row in anchors:
    file, text, seen = row
    lines = open(os.path.join(ROOT, file)).read().split("\n")
    hits = [index + 1 for index, line in enumerate(lines) if text in line]
    if not hits:
        lost.append(row)
        continue
    now = min(hits, key=lambda line: abs(line - seen))
    moves[(file, str(seen))] = now
    row[2] = now

for file, line in sorted(set(CITE.findall(doc))):
    if (file, line) not in moves and not file.startswith("packages/"):
        print("UNANCHORED", f"{file}:{line}")

moved = 0
def rewrite(match):
    global moved
    key = (match.group(1), match.group(2))
    if key not in moves:
        return match.group(0)
    moved += str(moves[key]) != key[1]
    return f"`{key[0]}:{moves[key]}`"

open(DOC, "w").write(CITE.sub(rewrite, doc))
json.dump(sorted(anchors), open(STATE, "w"), indent=1)
print(f"{moved} citation(s) moved")
for file, text, seen in lost:
    print("LOST", f"{file}:{seen}", repr(text))
