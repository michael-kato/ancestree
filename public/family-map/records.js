export function partnerDates(data) {
  if (!data) return '';
  if (data.from && data.to) return `${data.from}–${data.to}`;
  if (data.from) return `from ${data.from}`;
  if (data.to) return `until ${data.to}`;
  return '';
}

export function recordDetails(state, id, name) {
  const entity = state.entities.get(id);
  if (!entity) return null;
  const { kind, data } = entity;
  if (kind === 'partner') {
    const typeLabel = data.type === 'married' ? 'Marriage' : 'Partners';
    const dates = partnerDates(data);
    return {
      id,
      kind,
      typeLabel,
      dates,
      connector: 'and',
      people: [
        { id: data.a, name: name(data.a) },
        { id: data.b, name: name(data.b) },
      ],
    };
  }
  const type = data.type || 'birth';
  return {
    id,
    kind,
    typeLabel: `${type[0].toUpperCase() + type.slice(1)} parent`,
    dates: '',
    connector: 'to',
    people: [
      { id: data.parent, name: name(data.parent) },
      { id: data.child, name: name(data.child) },
    ],
  };
}

export function describeRecord(state, id, name) {
  const details = recordDetails(state, id, name);
  if (!details) return '';
  const header = details.dates ? `${details.typeLabel} (${details.dates})` : details.typeLabel;
  return `${header} · ${details.people[0].name} ${details.connector} ${details.people[1].name}`;
}

export function relativeSummary(state, relative, role) {
  const entity = state.entities.get(relative.edge);
  if (role === 'partner') {
    const label = relative.type === 'married' ? 'marriage' : 'partners';
    const dates = partnerDates(entity?.data);
    return dates ? `${label} · ${dates}` : label;
  }
  const type = relative.type || 'birth';
  if (role === 'parent') return `${type} parent`;
  return `child · ${type}`;
}

export function bindEdgeAccessibility(selection, { describe, onInspect }) {
  return selection
    .attr('tabindex', 0)
    .attr('role', 'button')
    .attr('aria-label', e => e.refs.map(describe).filter(Boolean).join('; '))
    .attr('aria-pressed', 'false')
    .on('click', (event, edge) => onInspect(edge))
    .on('keydown', (event, edge) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        onInspect(edge);
      }
    });
}

export function connectionSummary(state, edge, name) {
  if (!edge?.refs?.length) return '';
  const items = edge.refs.map(id => describeRecord(state, id, name)).filter(Boolean);
  if (!items.length) return '';
  return `Selected connection: ${items.join('; ')}`;
}

export function renderConnectionPanel(container, edge, { state, name, onInspectPerson, doc = document, announce } = {}) {
  if (!container) return;
  if (!edge || !edge.refs?.length) {
    container.replaceChildren();
    container.hidden = true;
    return;
  }
  const records = edge.refs.map(id => recordDetails(state, id, name)).filter(Boolean);
  if (!records.length) {
    container.replaceChildren();
    container.hidden = true;
    return;
  }
  const heading = doc.createElement('h2');
  heading.textContent = 'Selected connection';
  const list = doc.createElement('ul');
  list.className = 'connection-records';
  for (const record of records) {
    const li = doc.createElement('li');
    const typeSpan = doc.createElement('span');
    typeSpan.className = 'record-type';
    typeSpan.textContent = record.dates ? `${record.typeLabel} · ${record.dates}` : record.typeLabel;
    const peopleSpan = doc.createElement('span');
    peopleSpan.className = 'record-people';
    const firstBtn = doc.createElement('button');
    firstBtn.type = 'button';
    firstBtn.textContent = record.people[0].name;
    firstBtn.onclick = () => onInspectPerson(record.people[0].id);
    const sep = doc.createElement('span');
    sep.textContent = ` ${record.connector} `;
    const secondBtn = doc.createElement('button');
    secondBtn.type = 'button';
    secondBtn.textContent = record.people[1].name;
    secondBtn.onclick = () => onInspectPerson(record.people[1].id);
    peopleSpan.append(firstBtn, sep, secondBtn);
    li.append(typeSpan, peopleSpan);
    list.append(li);
  }
  container.hidden = false;
  container.replaceChildren(heading, list);
  if (typeof announce === 'function') {
    const summary = connectionSummary(state, edge, name);
    if (summary) announce(summary, { politeness: 'polite' });
  }
}

export function renderRelativesList(list, personId, { state, relations, name, onInspectPerson, onInspectEdge, doc = document }) {
  for (const [map, role] of [[relations.parents, 'parent'], [relations.partners, 'partner'], [relations.children, 'child']]) {
    for (const relative of map.get(personId) || []) {
      const li = doc.createElement('li');
      const button = doc.createElement('button');
      button.type = 'button';
      button.textContent = name(relative.id);
      button.onclick = () => onInspectPerson(relative.id);
      const label = relativeSummary(state, relative, role);
      const inspectConnection = onInspectEdge ? onInspectEdge(relative.edge, relative) : null;
      if (inspectConnection) {
        const edgeButton = doc.createElement('button');
        edgeButton.type = 'button';
        edgeButton.className = 'edge-link';
        edgeButton.textContent = label;
        edgeButton.setAttribute('aria-label', `Inspect ${label} connection with ${name(relative.id)}`);
        edgeButton.onclick = inspectConnection;
        li.append(button, edgeButton);
      } else {
        const text = doc.createElement('span');
        text.textContent = label;
        li.append(button, text);
      }
      list.append(li);
    }
  }
}
