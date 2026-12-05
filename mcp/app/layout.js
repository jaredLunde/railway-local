// Layout for the architecture canvas: a layered drawing with orthogonal,
// rounded edges that never pass behind a card. Pure (no DOM), so it is unit
// tested as is (test/mcp.test.ts) and inlined into the app document by
// mcp/app/document.ts.
//
// Layers come from the references: a consumer sits above what it reads, so
// databases and buckets settle at the bottom. A layer too wide for the frame
// wraps onto another row. An edge that spans more than one row gets a narrow
// lane reserved in every row it passes, which is what keeps it off the cards.

const DEFAULTS = { width: 644, padX: 16, padTop: 14, padBottom: 16, gapX: 14, minCard: 132, maxCard: 208, lane: 10, rowGap: 34, track: 7, radius: 5 };

/**
 * @param {Array<{id: string, h: number}>} nodes in declaration order
 * @param {Array<{id: string, from: string, to: string}>} edges consumer -> provider
 * @param {Partial<typeof DEFAULTS>} [options]
 */
export function layoutGraph(nodes, edges, options) {
  const o = { ...DEFAULTS, ...(options || {}) };
  const index = new Map(nodes.map((node, at) => [node.id, at]));
  const heightOf = new Map(nodes.map(node => [node.id, node.h]));

  // One line for a pair that references each other.
  const work = [];
  for (const edge of edges) {
    if (!index.has(edge.from) || !index.has(edge.to) || edge.from === edge.to) continue;
    const twin = work.find(other => other.u === edge.to && other.v === edge.from);
    if (twin) {
      twin.both = true;
      twin.twin = edge.id;
      continue;
    }
    if (work.some(other => other.u === edge.from && other.v === edge.to)) continue;
    work.push({ id: edge.id, u: edge.from, v: edge.to, reversed: false, both: false });
  }

  // Break cycles: an edge back to something still being visited is turned round.
  const out = new Map(nodes.map(node => [node.id, []]));
  for (const edge of work) out.get(edge.u).push(edge);
  const mark = new Map();
  const visit = id => {
    mark.set(id, 1);
    for (const edge of [...out.get(id)]) {
      if (edge.u !== id) continue;
      const seen = mark.get(edge.v);
      if (seen === 1) {
        out.set(id, out.get(id).filter(other => other !== edge));
        [edge.u, edge.v] = [edge.v, edge.u];
        edge.reversed = true;
        out.get(edge.u).push(edge);
      } else if (seen === undefined) visit(edge.v);
    }
    mark.set(id, 2);
  };
  for (const node of nodes) if (!mark.has(node.id)) visit(node.id);

  // Depth: 0 for what nothing else is read through, growing towards the consumers.
  const depth = new Map();
  const depthOf = id => {
    if (depth.has(id)) return depth.get(id);
    depth.set(id, 0);
    const value = Math.max(-1, ...out.get(id).filter(edge => edge.u === id).map(edge => depthOf(edge.v))) + 1;
    depth.set(id, value);
    return value;
  };
  for (const node of nodes) depthOf(node.id);
  const connected = new Set(work.flatMap(edge => [edge.u, edge.v]));
  const maxDepth = Math.max(0, ...nodes.map(node => depth.get(node.id)));
  const layers = Array.from({ length: maxDepth + 1 }, () => []);
  // Something with no references at all goes with the consumers at the top.
  for (const node of nodes) layers[connected.has(node.id) || work.length === 0 ? maxDepth - depth.get(node.id) : 0].push(node.id);

  // Wrap a layer that is wider than the frame.
  const avail = Math.max(o.minCard, o.width - o.padX * 2);
  const perRow = Math.max(1, Math.floor((avail + o.gapX) / (o.minCard + o.gapX)));
  const rows = [];
  const rowOf = new Map();
  for (const layer of layers) {
    if (layer.length === 0) continue;
    const parts = Math.ceil(layer.length / perRow);
    const size = Math.ceil(layer.length / parts);
    for (let at = 0; at < layer.length; at += size) {
      const ids = layer.slice(at, at + size);
      for (const id of ids) rowOf.set(id, rows.length);
      rows.push(ids.map(id => ({ id, dummy: false })));
    }
  }

  // A lane in every row an edge passes through.
  const chains = new Map();
  for (const edge of work) {
    const chain = [edge.u];
    for (let row = rowOf.get(edge.u) + 1; row < rowOf.get(edge.v); row += 1) {
      const id = `${edge.id}@${row}`;
      rows[row].push({ id, dummy: true });
      rowOf.set(id, row);
      chain.push(id);
    }
    chain.push(edge.v);
    chains.set(edge.id, chain);
  }
  const up = new Map();
  const down = new Map();
  const link = (map, a, b) => map.set(a, [...(map.get(a) || []), b]);
  for (const chain of chains.values()) {
    for (let at = 0; at + 1 < chain.length; at += 1) {
      link(down, chain[at], chain[at + 1]);
      link(up, chain[at + 1], chain[at]);
    }
  }

  // Order each row by where its neighbours sit, a few passes each way.
  const place = (row, cardW, totalWidth) => {
    const width = row.reduce((sum, item) => sum + (item.dummy ? o.lane : cardW), 0) + o.gapX * (row.length - 1);
    let x = (totalWidth - width) / 2;
    for (const item of row) {
      const w = item.dummy ? o.lane : cardW;
      item.x = x;
      item.w = w;
      item.cx = x + w / 2;
      x += w + o.gapX;
    }
    return width;
  };
  const byId = new Map();
  for (const row of rows) for (const item of row) byId.set(item.id, item);
  for (const row of rows) place(row, o.minCard, o.width);
  const sweep = (row, neighbours) => {
    const keyed = row.map((item, at) => {
      const near = (neighbours.get(item.id) || []).map(id => byId.get(id).cx);
      return { item, at, key: near.length ? near.reduce((sum, value) => sum + value, 0) / near.length : item.cx };
    });
    keyed.sort((a, b) => a.key - b.key || a.at - b.at);
    row.splice(0, row.length, ...keyed.map(entry => entry.item));
    place(row, o.minCard, o.width);
  };
  for (let pass = 0; pass < 4; pass += 1) {
    for (let at = 1; at < rows.length; at += 1) sweep(rows[at], up);
    for (let at = rows.length - 2; at >= 0; at -= 1) sweep(rows[at], down);
  }

  // One card width for the whole drawing: as wide as the fullest row allows.
  let cardW = o.maxCard;
  for (const row of rows) {
    const cards = row.filter(item => !item.dummy).length;
    if (!cards) continue;
    const lanes = row.length - cards;
    cardW = Math.min(cardW, Math.floor((avail - lanes * o.lane - (row.length - 1) * o.gapX) / cards));
  }
  cardW = Math.max(o.minCard, Math.min(o.maxCard, cardW));
  const widest = Math.max(...rows.map(row => row.reduce((sum, item) => sum + (item.dummy ? o.lane : cardW), 0) + o.gapX * (row.length - 1)), 0);
  const width = Math.max(o.width, Math.ceil(widest + o.padX * 2));
  for (const row of rows) place(row, cardW, width);

  // Where each edge leaves and enters a card: spread along the side, in the order of the far ends.
  const ports = new Map();
  const want = (id, side, edgeId, farX) => {
    const key = `${id}|${side}`;
    ports.set(key, [...(ports.get(key) || []), { edgeId, farX }]);
  };
  for (const [edgeId, chain] of chains) {
    want(chain[0], "bottom", edgeId, byId.get(chain[1]).cx);
    want(chain.at(-1), "top", edgeId, byId.get(chain.at(-2)).cx);
  }
  const portX = new Map();
  for (const [key, list] of ports) {
    const item = byId.get(key.split("|")[0]);
    list.sort((a, b) => a.farX - b.farX);
    const step = Math.min(18, (item.w - 32) / Math.max(1, list.length));
    list.forEach((entry, at) => portX.set(`${entry.edgeId}|${key}`, Math.round(item.cx + (at - (list.length - 1) / 2) * step)));
  }

  // The horizontal runs in each gap between rows, each on its own track.
  const gaps = rows.slice(1).map(() => []);
  for (const [edgeId, chain] of chains) {
    for (let at = 0; at + 1 < chain.length; at += 1) {
      const a = byId.get(chain[at]), b = byId.get(chain[at + 1]);
      const x1 = at === 0 ? portX.get(`${edgeId}|${chain[0]}|bottom`) : Math.round(a.cx);
      const x2 = at + 2 === chain.length ? portX.get(`${edgeId}|${chain.at(-1)}|top`) : Math.round(b.cx);
      gaps[rowOf.get(chain[at])].push({ edgeId, at, x1, x2 });
    }
  }
  const gapHeights = gaps.map(segments => {
    const bends = segments.filter(segment => segment.x1 !== segment.x2);
    // Going right, the one that starts furthest right turns first; going left, the mirror. Fewest crossings.
    const right = bends.filter(segment => segment.x2 > segment.x1).sort((a, b) => b.x1 - a.x1);
    const left = bends.filter(segment => segment.x2 < segment.x1).sort((a, b) => a.x1 - b.x1);
    [...right, ...left].forEach((segment, at) => (segment.track = at));
    return Math.max(o.rowGap, 24 + o.track * Math.max(0, bends.length - 1));
  });

  // Rows from the top down.
  const rowTop = [];
  const rowHeight = rows.map(row => Math.max(0, ...row.filter(item => !item.dummy).map(item => heightOf.get(item.id))));
  let y = o.padTop;
  rows.forEach((row, at) => {
    rowTop.push(y);
    y += rowHeight[at] + (at < gaps.length ? gapHeights[at] : 0);
  });
  const height = Math.ceil(y + o.padBottom);
  const boxes = {};
  rows.forEach((row, at) => {
    for (const item of row) {
      if (item.dummy) continue;
      boxes[item.id] = { x: Math.round(item.x), y: rowTop[at], w: cardW, h: heightOf.get(item.id), row: at, cx: Math.round(item.cx) };
    }
  });
  const trackY = (gap, segment) => {
    const top = rowTop[gap] + rowHeight[gap], bottom = rowTop[gap + 1];
    const count = gaps[gap].filter(other => other.track !== undefined).length;
    const middle = (top + bottom) / 2;
    return Math.round(middle + (segment.track - (count - 1) / 2) * o.track);
  };

  const routes = {};
  for (const edge of work) {
    const chain = chains.get(edge.id);
    const first = boxes[chain[0]], last = boxes[chain.at(-1)];
    const points = [[portX.get(`${edge.id}|${chain[0]}|bottom`), first.y + first.h]];
    for (let at = 0; at + 1 < chain.length; at += 1) {
      const gap = rowOf.get(chain[at]);
      const segment = gaps[gap].find(other => other.edgeId === edge.id && other.at === at);
      if (segment.x1 !== segment.x2) {
        const yTrack = trackY(gap, segment);
        points.push([segment.x1, yTrack], [segment.x2, yTrack]);
      }
      // Straight down the lane of the row it passes.
      if (at + 2 < chain.length) points.push([segment.x2, rowTop[gap + 1] + rowHeight[gap + 1]]);
    }
    points.push([portX.get(`${edge.id}|${chain.at(-1)}|top`), last.y]);
    const clean = simplify(points);
    // `from` is the consumer. A turned edge was drawn from its provider down to its consumer.
    const start = { x: clean[0][0], y: clean[0][1], dir: -1 }, end = { x: clean.at(-1)[0], y: clean.at(-1)[1], dir: 1 };
    routes[edge.id] = { id: edge.id, points: clean, d: roundedPath(clean, o.radius), reversed: edge.reversed, both: edge.both, ...(edge.twin ? { twin: edge.twin } : {}), to: edge.reversed ? start : end, from: edge.reversed ? end : start };
  }
  return { width, height, cardW, boxes, routes, rows: rows.map(row => row.filter(item => !item.dummy).map(item => item.id)) };
}

/** Drops repeated points and the middle of three in a line. */
export function simplify(points) {
  const out = [];
  for (const point of points) {
    const last = out.at(-1);
    if (last && last[0] === point[0] && last[1] === point[1]) continue;
    const before = out.at(-2);
    if (before && last && ((before[0] === last[0] && last[0] === point[0]) || (before[1] === last[1] && last[1] === point[1]))) out.pop();
    out.push(point);
  }
  return out;
}

/** An SVG path through right-angled points with rounded corners, as Railway's smooth-step edges. */
export function roundedPath(points, radius) {
  if (points.length === 0) return "";
  let d = `M${points[0][0]},${points[0][1]}`;
  for (let at = 1; at < points.length; at += 1) {
    const [x, y] = points[at];
    const next = points[at + 1];
    if (!next) {
      d += ` L${x},${y}`;
      break;
    }
    const [px, py] = points[at - 1];
    const r = Math.min(radius, Math.hypot(x - px, y - py) / 2, Math.hypot(next[0] - x, next[1] - y) / 2);
    const ax = x - Math.sign(x - px) * r, ay = y - Math.sign(y - py) * r;
    const bx = x + Math.sign(next[0] - x) * r, by = y + Math.sign(next[1] - y) * r;
    d += ` L${ax},${ay} Q${x},${y} ${bx},${by}`;
  }
  return d;
}

/** Ids of the cards an edge's route passes through, other than the two it joins. Empty when the layout is sound. */
export function cardsCrossed(route, boxes, ends) {
  const hit = [];
  for (const [id, box] of Object.entries(boxes)) {
    if (ends.includes(id)) continue;
    for (let at = 0; at + 1 < route.points.length; at += 1) {
      const [x1, y1] = route.points[at], [x2, y2] = route.points[at + 1];
      const left = Math.min(x1, x2), right = Math.max(x1, x2), top = Math.min(y1, y2), bottom = Math.max(y1, y2);
      if (right > box.x && left < box.x + box.w && bottom > box.y && top < box.y + box.h) {
        hit.push(id);
        break;
      }
    }
  }
  return hit;
}

/** The scale and offset that fit a drawing into a viewport, centred, within the zoom range. */
export function fitView(content, viewport, range) {
  const limits = { min: 0.5, max: 1.26, ...(range || {}) };
  const scale = Math.max(limits.min, Math.min(limits.max, viewport.width / content.width, viewport.height / content.height));
  return { scale, x: Math.round((viewport.width - content.width * scale) / 2), y: Math.round((viewport.height - content.height * scale) / 2) };
}
