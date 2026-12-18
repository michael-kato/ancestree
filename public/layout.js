function radialSeeds(nodes, links) {
  const adj = new Map(nodes.map((n) => [n.id, []]));
  for (const { source, target } of links) {
    adj.get(source).push(target);
    adj.get(target).push(source);
  }
  const remaining = new Set(adj.keys());
  const byId = new Map(nodes.map((n) => [n.id, n]));
  while (remaining.size) {
    const root = [...remaining].sort((a, b) => adj.get(b).length - adj.get(a).length || a.localeCompare(b))[0];
    const order = [{ id: root, depth: 0, children: [], weight: 1 }];
    remaining.delete(root);
    for (const branch of order) for (const id of adj.get(branch.id)) {
      if (!remaining.delete(id)) continue;
      const child = { id, depth: branch.depth + 1, children: [], weight: 1 };
      branch.children.push(child);
      order.push(child);
    }
    for (const branch of [...order].reverse()) branch.weight += branch.children.reduce((sum, c) => sum + c.weight, 0);
    const place = (branch, start, end) => {
      const angle = (start + end) / 2;
      Object.assign(byId.get(branch.id), { x: Math.cos(angle) * branch.depth * 220, y: Math.sin(angle) * branch.depth * 220 });
      const span = end - start;
      const total = branch.children.reduce((sum, c) => sum + c.weight, 0);
      for (const child of branch.children) {
        const next = start + span * child.weight / total;
        place(child, start, next);
        start = next;
      }
    };
    place(order[0], 0, Math.PI * 2);
  }
}

export function layoutKey(graph, cards) {
  return JSON.stringify([
    graph.people.map((p) => [p.id, cards.get(p.id)?.width ?? 0]),
    graph.unions.map((u) => [u.id, [...u.parents].sort(), u.children]),
  ]);
}

function resolveCollisions(nodes, pad = 18, maxPasses = 250) {
  const order = nodes.slice();
  const margin = pad * 2;
  for (let pass = 0; pass < maxPasses; pass++) {
    order.sort((a, b) => (a.x - a.radius) - (b.x - b.radius) || a.id.localeCompare(b.id));
    let moved = false;
    for (let i = 0; i < order.length; i++) {
      const a = order[i];
      const maxX = a.x + a.radius + margin;
      for (let j = i + 1; j < order.length; j++) {
        const b = order[j];
        if (b.x - b.radius >= maxX) break;
        const minDist = a.radius + b.radius + margin;
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        const distSq = dx * dx + dy * dy;
        const thresh = minDist - 0.01;
        if (distSq >= thresh * thresh) continue;
        let dist = Math.sqrt(distSq);
        if (dist < 1e-6) {
          dx = 1;
          dy = 0;
          dist = 1;
        }
        const push = (minDist - dist) * 0.5;
        const ux = dx / dist;
        const uy = dy / dist;
        a.x -= ux * push;
        a.y -= uy * push;
        b.x += ux * push;
        b.y += uy * push;
        moved = true;
      }
    }
    if (!moved) break;
  }
}

export function familyLayout(graph, cards, force) {
  const nodes = graph.people.map((p) => ({ id: p.id, radius: cards.get(p.id).width / 2 }));
  nodes.push(...graph.unions.map((u) => ({ id: u.id, radius: 14 })));
  if (!nodes.length) return { layout: { width: 0, height: 0 }, pos: new Map() };
  const links = graph.unions.flatMap((u) => [
    ...u.parents.map((p) => ({ source: p, target: u.id, gap: 28 })),
    ...u.children.map((c) => ({ source: u.id, target: c, gap: 76 })),
  ]);
  radialSeeds(nodes, links);
  const collision = force.forceCollide((n) => n.radius + 18).iterations(1);
  const simulation = force.forceSimulation(nodes).stop()
    .force('links', force.forceLink(links).id((n) => n.id).distance((e) => e.source.radius + e.target.radius + e.gap).strength(1))
    .force('charge', force.forceManyBody().strength(-150).distanceMax(800))
    .force('collision', collision)
    .force('x', force.forceX(0).strength(0.02))
    .force('y', force.forceY(0).strength(0.02));
  const alphaMin = simulation.alphaMin();
  for (let i = 0; i < 500 && simulation.alpha() > alphaMin; i++) simulation.tick();
  resolveCollisions(nodes, 18, 250);
  const left = Math.min(...nodes.map((n) => n.x - n.radius)), top = Math.min(...nodes.map((n) => n.y - n.radius));
  const right = Math.max(...nodes.map((n) => n.x + n.radius)), bottom = Math.max(...nodes.map((n) => n.y + n.radius));
  const pos = new Map(nodes.map((n) => [n.id, { ...cards.get(n.id), x: n.x - n.radius - left, y: n.y - n.radius - top, width: n.radius * 2, height: n.radius * 2 }]));
  return { layout: { width: right - left, height: bottom - top }, pos };
}
