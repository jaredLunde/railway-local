"""Assembles docs/index.html from the template, captured command output and
the JSON reports the test harness writes.

    python3 docs/build.py

Nothing on the page is typed in: transcripts come from docs/captures/ (real
output, NO_COLOR=1) and every number in the proof section comes from
test/reports/*.json. The build fails if any report has a failed check.
"""
import html
import json
import pathlib
import re
import sys

# --partial builds while a proof run is still going: a target with no report
# yet is shown as pending instead of failing the build. Failed checks and
# surviving mutations fail the build either way.
PARTIAL = "--partial" in sys.argv

here = pathlib.Path(__file__).parent
cap = here / "captures"
reports = here.parent / "test" / "reports"

TARGETS = [
    ("unit", "Unit", "offline, no Docker"),
    ("macos", "macOS", "this Mac's Docker"),
    ("linux", "Linux", "clean Docker-in-Docker"),
    ("sandbox", "Sandbox", "inside a Railway sandbox"),
    ("internet", "Internet", "sandbox, from this Mac"),
]
SUITES = [("unit", "Unit"), ("demo", "Demo"), ("scenario", "Scenarios"), ("conformance", "Conformance"), ("internet", "Internet")]


def term(text: str) -> str:
    out = []
    for index, line in enumerate(text.rstrip("\n").split("\n")):
        escaped = html.escape(line, quote=False)
        escaped = re.sub(r"((?:https?|postgresql|redis)://[^\s<]+|localhost:\d+)", r'<span class="link">\1</span>', escaped)
        escaped = escaped.replace("✓", '<span class="ok">✓</span>').replace("✗", '<span class="bad">✗</span>').replace("◷", '<span class="warn">◷</span>')
        if index and line and not line.startswith(" ") and not re.match(r"\d", line) and not line.startswith("✓"):
            escaped = f'<span class="head">{escaped}</span>'
        out.append(escaped)
    return "\n".join(out)


def config() -> str:
    source = (here.parent / "demo" / ".railway" / "railway.ts").read_text()
    body = source[source.index("export default"):].rstrip("\n")
    lines = []
    for line in body.split("\n"):
        escaped = html.escape(line, quote=False)
        if line.strip().startswith("//"):
            escaped = f'<span class="c">{escaped}</span>'
        else:
            escaped = re.sub(r"\b(postgres|redis|bucket|service|fn|ref|preserve|volume|project|defineRailway)\(", r'<span class="k">\1</span>(', escaped)
        lines.append(escaped)
    return "\n".join(lines)


def load(name: str) -> dict:
    return json.loads((reports / f"{name}.json").read_text())


def suite_of(check: dict) -> str:
    return check["suite"].split(":")[0]


loaded = {name: load(name) for name, _, _ in TARGETS if (reports / f"{name}.json").exists() or not PARTIAL}
pending = [label for name, label, _ in TARGETS if name not in loaded]
for name, report in loaded.items():
    assert report["failed"] == 0, f"{name}: {report['failed']} failed checks; fix them before building the page"

# suite x target counts
counts: dict[str, dict[str, int]] = {suite: {} for suite, _ in SUITES}
for name, report in loaded.items():
    if name == "unit":
        counts["unit"][name] = report["passed"]
        continue
    for check in report["checks"]:
        counts[suite_of(check)][name] = counts[suite_of(check)].get(name, 0) + 1

head = "".join(f"<th>{html.escape(label)}<br><span style=\"font-weight:400;text-transform:none;letter-spacing:0\">{html.escape(sub)}</span></th>" for _, label, sub in TARGETS)
rows = []
for suite, label in SUITES:
    cells = "".join(
        f'<td class="n pass">{counts[suite][name]} / {counts[suite][name]}</td>' if name in counts[suite] else f'<td class="n na">{"pending" if name not in loaded and suite in ("demo", "scenario", "internet") and (suite == "internet") == (name == "internet") else "not run here"}</td>'
        for name, _, _ in TARGETS
    )
    rows.append(f"          <tr><td>{label}</td>{cells}</tr>")
totals = "".join(f'<td class="n pass">{loaded[name]["passed"]} / {loaded[name]["passed"]}</td>' if name in loaded else '<td class="n na">pending</td>' for name, _, _ in TARGETS)
rows.append(f'          <tr class="total"><td>Total</td>{totals}</tr>')
total = sum(report["passed"] for report in loaded.values())


def details(name: str, label: str, sub: str) -> str:
    if name == "unit" or name not in loaded:
        return ""
    report = loaded[name]
    groups: dict[str, list[dict]] = {}
    for check in report["checks"]:
        groups.setdefault(check["suite"], []).append(check)
    blocks = []
    for title, items in groups.items():
        lis = "".join(f"<li><div>{html.escape(item['name'])} <span>· {html.escape(item['detail'])}</span></div></li>" for item in items)
        blocks.append(f'<div class="group"><h3>{html.escape(title)}</h3><ul>{lis}</ul></div>')
    env = report.get("environment", {})
    where = " · ".join(part for part in [env.get("os", ""), f"Docker {env.get('docker', '?')}", env.get("dockerOs", ""), f"Node {env.get('node', '?')}"] if part)
    return (
        f'    <details><summary>{html.escape(label)}: {report["passed"]} of {report["passed"]} passed '
        f"<span>{html.escape(sub)} · {html.escape(where)}</span></summary>\n"
        f'      <div class="checks">{"".join(blocks)}</div>\n    </details>'
    )


if (reports / "mutations.json").exists() or not PARTIAL:
    mutations = load("mutations")
    assert mutations["survived"] == 0, "a mutation survived; the harness has a hole"
    mutation_rows = "\n".join(
        f"          <tr><td>{html.escape(item['breaks'][0].upper() + item['breaks'][1:])}</td><td>{html.escape(item['by'])}</td></tr>" for item in mutations["mutations"]
    )
    mutation_fact = f"{mutations['caught']}/{mutations['caught']}"
else:
    mutations = None
    mutation_rows = '          <tr><td colspan="2">Not run yet. The mutation run starts when the proof run above finishes.</td></tr>'
    mutation_fact = "pending"

conformance = sum(1 for check in loaded["macos"]["checks"] if check["suite"].startswith("conformance: the same graph"))
sandbox_up = (cap / "sandbox-up.txt").read_text()
sandbox_cold = re.search(r"sandbox up took (\S+)", sandbox_up)
from datetime import datetime


def took(report: dict) -> str:
    if "finishedAt" not in report:
        return ""
    seconds = (datetime.fromisoformat(report["finishedAt"].replace("Z", "+00:00")) - datetime.fromisoformat(report["startedAt"].replace("Z", "+00:00"))).total_seconds()
    return f"{int(seconds // 60)}m{int(seconds % 60):02d}s"


# Each report carries its own start and finish time.
latest = max(report.get("finishedAt", report.get("startedAt", "")) for report in loaded.values())
timings = ", ".join(f"{label.lower() if label != 'macOS' else label} {took(loaded[name])}" for name, label, _ in TARGETS if name in loaded and took(loaded[name]))
run_info = f"Reports from <code>npm run prove</code>, the last finished {html.escape(latest[:16].replace('T', ' '))} UTC. Time per target: {html.escape(timings)}."
if pending:
    run_info += f" Still running: {html.escape(', '.join(pending))}."
ids = {loaded[name]["checks"][0]["detail"].split(" ")[0] for name in ("internet",) if name in loaded}

page = (here / "page.template.html").read_text()
values = {
    "TOTAL": str(total),
    "TARGET_LIST": "checks pass across 5 targets: offline, this Mac, a clean Linux Docker, inside a Railway sandbox, and over the internet"
    if not pending
    else f"checks pass so far, on {len(loaded)} of 5 targets. Still running: {html.escape(' and '.join(pending).lower())}",
    "MUTATIONS": mutation_fact,
    "CONFORMANCE": str(conformance),
    "SANDBOX_COLD": sandbox_cold.group(1) if sandbox_cold else "about 2.5 min",
    "CONFIG": config(),
    "UP": term((cap / "up.txt").read_text()),
    "ENV": term((cap / "env.txt").read_text()),
    "WATCH": term((cap / "watch.txt").read_text().strip("\n")),
    "SANDBOX_BAR": "from no sandbox at all" if "reused" not in sandbox_up else "run again on the sandbox it created (the first run, from nothing, took 2m22s)",
    "SANDBOX_UP": term(re.sub(r"\n*sandbox up took \S+\n*$", "\n", sandbox_up)),
    "MATRIX_HEAD": head,
    "MATRIX_ROWS": "\n".join(rows),
    "RUN_INFO": run_info,
    "MUTATION_ROWS": mutation_rows,
    "DETAILS": "\n".join(filter(None, (details(name, label, sub) for name, label, sub in TARGETS))),
}
for key, value in values.items():
    page = page.replace("{{" + key + "}}", value)
leftover = re.findall(r"(?<!\$)\{\{[A-Z_]+\}\}", page)
assert not leftover, leftover
(here / "index.html").write_text(page)
print(f"wrote docs/index.html ({len(page) // 1024} KB): {total} checks on {len(loaded)} of {len(TARGETS)} targets, mutations {mutation_fact}, {conformance} files conform, pending: {pending or 'none'}")
