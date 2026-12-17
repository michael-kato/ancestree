export const TABLIST_LABEL = 'Side panel views';
export const TABPANEL_ID = 'panel-tabpanel';
export const tabId = (key) => `tab-${key}`;

export function nextTabIndex(currentIndex, key, count) {
  if (count <= 0) return null;
  if (key === 'ArrowRight') return (currentIndex + 1) % count;
  if (key === 'ArrowLeft') return (currentIndex - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

export function renderTablist({
  tablist,
  panel,
  tabs,
  activeKey,
  focusTab = false,
  onSelect,
  h,
  doc = typeof document === 'undefined' ? null : document,
}) {
  const hadFocus = Boolean(doc?.activeElement && tablist.contains(doc.activeElement));
  const selectedKey = tabs.some(([key]) => key === activeKey) ? activeKey : null;
  const panelId = panel.getAttribute?.('id') || panel.id || TABPANEL_ID;

  if (selectedKey) panel.setAttribute('aria-labelledby', tabId(selectedKey));
  else panel.removeAttribute('aria-labelledby');

  const buttons = tabs.map(([key, label], index) => {
    const selected = key === selectedKey;
    const reachable = selectedKey ? selected : index === 0;
    return h('button', {
      type: 'button',
      role: 'tab',
      id: tabId(key),
      'aria-selected': String(selected),
      'aria-controls': panelId,
      tabindex: reachable ? '0' : '-1',
      onclick: (ev) => onSelect(key, ev?.detail === 0),
      onkeydown: (ev) => {
        const next = nextTabIndex(index, ev.key, tabs.length);
        if (next === null) return;
        ev.preventDefault();
        onSelect(tabs[next][0], true);
      },
    }, label);
  });

  tablist.replaceChildren(...buttons);

  if (focusTab || hadFocus) {
    const targetIndex = selectedKey ? tabs.findIndex(([key]) => key === selectedKey) : 0;
    buttons[targetIndex]?.focus();
  }
}
