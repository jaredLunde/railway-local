import type { LocalPlan, LocalService } from "./plan.ts";

// The page the router serves at http://<project>.localhost: the project drawn
// as a canvas, with every local address and every reference between
// resources. Static: it is written at `up` from the same plan that produced
// the compose file.

interface Card {
  id: string;
  name: string;
  kind: string;
  lines: string[];
  href?: string;
  address?: string;
  column: number;
}

const CARD_W = 256;
const CARD_H = 104;
const GAP_X = 190;
const GAP_Y = 20;
const PAD = 28;
/** Room left of the services column for service-to-service arcs. */
const GUTTER = 64;

export function renderSite(plan: LocalPlan): string {
  const cards: Card[] = [];
  for (const service of plan.services) cards.push(serviceCard(service));
  for (const bucket of plan.buckets) {
    cards.push({ id: bucket.name, name: bucket.name, kind: "bucket", lines: [`S3-compatible · ${bucket.bucket}`], address: plan.storage!.hostEndpoint.replace("http://", ""), column: 1 });
  }

  // Two columns: what runs code on the left, what holds data on the right.
  // Every code-to-data reference then crosses one empty gap, and references
  // between services arc through the gutter on the left.
  const columns = [0, 1].map(column => cards.filter(card => card.column === column));
  const position = new Map<string, { x: number; y: number; column: number }>();
  const tallest = Math.max(...columns.map(column => column.length), 1);
  const height = PAD * 2 + tallest * CARD_H + (tallest - 1) * GAP_Y;
  columns.forEach((column, index) => {
    const used = column.length * CARD_H + Math.max(0, column.length - 1) * GAP_Y;
    column.forEach((card, row) => {
      position.set(card.id, { x: PAD + GUTTER + index * (CARD_W + GAP_X), y: (height - used) / 2 + row * (CARD_H + GAP_Y), column: index });
    });
  });
  const width = PAD * 2 + GUTTER + (columns[1]!.length ? 2 * CARD_W + GAP_X : CARD_W);

  const references = plan.services.flatMap(service => service.refs.map(reference => ({ from: service.name, to: reference.target, variable: reference.variable, output: reference.output })));
  // One line per pair of resources, however many variables connect them.
  const pairs = new Map<string, { from: string; to: string; labels: string[] }>();
  for (const reference of references) {
    if (!position.has(reference.from) || !position.has(reference.to)) continue;
    const id = `${reference.from}\0${reference.to}`;
    const pair = pairs.get(id) ?? { from: reference.from, to: reference.to, labels: [] };
    pair.labels.push(`${reference.from}.${reference.variable} → ${reference.to}.${reference.output}`);
    pairs.set(id, pair);
  }
  // Each line gets its own point on a card's edge, ordered by where the other
  // end sits, so lines fan out instead of stacking.
  const ports = new Map<string, string[]>();
  const port = (card: string, side: string, other: string) => {
    const key = `${card}:${side}`;
    const list = ports.get(key) ?? [];
    if (!list.includes(other)) list.push(other);
    ports.set(key, list);
  };
  for (const pair of pairs.values()) {
    const sameColumn = position.get(pair.from)!.column === position.get(pair.to)!.column;
    port(pair.from, sameColumn ? "left" : "right", pair.to);
    port(pair.to, "left", pair.from);
  }
  const anchor = (card: string, side: string, other: string): number => {
    const list = [...(ports.get(`${card}:${side}`) ?? [other])].sort((a, b) => position.get(a)!.y - position.get(b)!.y);
    const step = CARD_H / (list.length + 1);
    return position.get(card)!.y + step * (list.indexOf(other) + 1);
  };
  const paths = [...pairs.values()]
    .map(pair => {
      const a = position.get(pair.from)!;
      const b = position.get(pair.to)!;
      let d: string;
      if (a.column === b.column) {
        const y1 = anchor(pair.from, "left", pair.to);
        const y2 = anchor(pair.to, "left", pair.from);
        const reach = Math.min(GUTTER - 10, 24 + Math.abs(y2 - y1) / 8);
        d = `M ${a.x} ${y1} C ${a.x - reach} ${y1}, ${b.x - reach} ${y2}, ${b.x - 2} ${y2}`;
      } else {
        const y1 = anchor(pair.from, "right", pair.to);
        const y2 = anchor(pair.to, "left", pair.from);
        const x1 = a.x + CARD_W;
        const bend = (b.x - x1) / 2;
        d = `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${b.x - bend} ${y2}, ${b.x - 2} ${y2}`;
      }
      return `<path d="${d}" marker-end="url(#arrow)"><title>${pair.labels.map(esc).join("\n")}</title></path>`;
    })
    .join("\n      ");
  const edges = references;

  const cardHtml = cards
    .map(card => {
      const at = position.get(card.id)!;
      const address = card.address
        ? card.href
          ? `<a class="addr" href="${esc(card.href)}">${esc(card.address)}</a>`
          : `<span class="addr">${esc(card.address)}</span>`
        : `<span class="addr none">private network only</span>`;
      return `<article class="card ${esc(card.kind.split(" ")[0]!)}" style="left:${at.x}px;top:${at.y}px">
        <header><span class="name">${esc(card.name)}</span><span class="kind">${esc(card.kind)}</span></header>
        <p>${card.lines.map(esc).join("<br>")}</p>
        ${address}
      </article>`;
    })
    .join("\n      ");

  const rows = edges
    .map(edge => `<tr><td><b>${esc(edge.from)}</b>.${esc(edge.variable)}</td><td class="arrow">→</td><td><b>${esc(edge.to)}</b>.${esc(edge.output)}</td></tr>`)
    .join("\n        ");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(plan.project)} · local</title>
<style>
  :root { color-scheme: light dark; --bg:#f6f5f8; --dots:#dcd9e4; --card:#ffffff; --line:#e1dee9; --text:#17141f; --muted:#6f6a80; --accent:#7c3aed; --edge:#a79bc4; --ok:#15803d; }
  @media (prefers-color-scheme: dark) { :root { --bg:#13111c; --dots:#262235; --card:#1d1a2a; --line:#2f2a43; --text:#f2f0f8; --muted:#9b95b0; --accent:#b79cff; --edge:#5d5480; --ok:#4ade80; } }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.45 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--text); background: var(--bg); }
  main { max-width: ${Math.max(width, 720) + 48}px; margin: 0 auto; padding: 32px 24px 56px; }
  h1 { font-size: 22px; margin: 0; letter-spacing: -0.01em; }
  .sub { color: var(--muted); margin: 4px 0 24px; }
  .sub code, td, .addr { font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 12.5px; }
  .scroll { overflow-x: auto; border: 1px solid var(--line); border-radius: 14px; background: radial-gradient(var(--dots) 1px, transparent 1px) 0 0 / 18px 18px, var(--bg); }
  .canvas { position: relative; width: ${width}px; height: ${height}px; margin: 0 auto; }
  svg { position: absolute; inset: 0; }
  svg path { fill: none; stroke: var(--edge); stroke-width: 1.5; }
  svg marker path { fill: var(--edge); stroke: none; }
  .card { position: absolute; width: ${CARD_W}px; height: ${CARD_H}px; padding: 12px 14px; background: var(--card); border: 1px solid var(--line); border-radius: 12px; box-shadow: 0 1px 2px rgb(0 0 0 / 0.06); display: flex; flex-direction: column; }
  .card header { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
  .name { font-weight: 650; font-size: 15px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .kind { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); white-space: nowrap; }
  .card p { margin: 4px 0 0; color: var(--muted); font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .addr { margin-top: auto; color: var(--accent); text-decoration: none; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  a.addr:hover { text-decoration: underline; }
  .addr.none { color: var(--muted); }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); margin: 32px 0 10px; }
  table { border-collapse: collapse; }
  td { padding: 3px 10px 3px 0; color: var(--muted); }
  td b { color: var(--text); font-weight: 600; }
  td.arrow { color: var(--edge); }
  footer { margin-top: 32px; color: var(--muted); font-size: 12.5px; }
</style>
</head>
<body>
<main>
  <h1>${esc(plan.project)}</h1>
  <p class="sub">Running locally from <code>.railway/railway.ts</code>, evaluated as environment <code>${esc(plan.environment)}</code>.</p>
  <div class="scroll">
    <div class="canvas">
      <svg viewBox="0 0 ${width} ${height}" aria-hidden="true">
        <defs><marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0 8 4 0 8z"/></marker></defs>
      ${paths}
      </svg>
      ${cardHtml}
    </div>
  </div>
  <h2>References</h2>
  <table>
        ${rows}
  </table>
  <footer>Written by <code>rlocal up</code>. An arrow means a variable on the left resource reads a value from the right one.</footer>
</main>
</body>
</html>
`;
}

function serviceCard(service: LocalService): Card {
  const lines: string[] = [];
  if (service.build) lines.push(`built with ${service.build.builder}`);
  else lines.push(service.image.replace(/^ghcr\.io\//, ""));
  const extras: string[] = [];
  if (service.cron) extras.push(`cron ${service.cron}`);
  if (service.preDeploy.length) extras.push("pre-deploy");
  if (service.healthcheck?.path) extras.push(`health ${service.healthcheck.path}`);
  if (service.replicas > 1) extras.push(`${service.replicas} replicas`);
  if (service.volumes.length) extras.push("volume");
  if (extras.length) lines.push(extras.join(" · "));
  const kind = service.kind === "database" ? service.engine ?? "database" : service.cron ? "cron" : service.kind === "code" ? "service" : service.kind;
  const column = service.kind === "database" ? 1 : 0;
  if (service.publicDomain) {
    return { id: service.name, name: service.name, kind, lines, href: service.publicUrl!, address: service.publicDomain, column };
  }
  if (service.tcp.length) return { id: service.name, name: service.name, kind, lines, address: `localhost:${service.tcp[0]!.host}`, column };
  return { id: service.name, name: service.name, kind, lines, column };
}

function esc(text: string): string {
  return text.replace(/[&<>"]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]!);
}
