// Attack surface as a radial graph: root → goal → handle → atom, coloured by verdict.
// The Cytoscape instance lives outside Alpine's reactive proxies; it is a disposable view of fgs.attackSurface.
const fgsSurface = { cy: null, container: null, structure: '', signature: '', raf: 0, timers: [] };
const surfaceMotion = () => !matchMedia('(prefers-reduced-motion: reduce)').matches;
const SURFACE_STATES = ['untested', 'discovered', 'testing', 'positive', 'negative', 'not-applicable', 'blocked'];
const SURFACE_LABELS = { untested: '未测', discovered: '已发现未测', testing: '测试中', positive: '阳性', negative: '否定', 'not-applicable': '不适用', blocked: '受阻' };
// Fit the whole graph into the area the floating panels leave free: summary on top, legend below.
const SURFACE_INSETS = { top: 104, bottom: 56, left: 28, right: 28 };
function surfaceFit(cy, duration = 0) {
  if (!cy) return;
  const bb = cy.elements().boundingBox(), w = cy.width() - SURFACE_INSETS.left - SURFACE_INSETS.right, h = cy.height() - SURFACE_INSETS.top - SURFACE_INSETS.bottom;
  const zoom = Math.min(w / bb.w, h / bb.h, 1.6);
  const pan = { x: SURFACE_INSETS.left + (w - bb.w * zoom) / 2 - bb.x1 * zoom, y: SURFACE_INSETS.top + (h - bb.h * zoom) / 2 - bb.y1 * zoom };
  duration ? cy.animate({ zoom, pan }, { duration }) : cy.viewport({ zoom, pan });
}
const surfaceShort = (text, max) => { const chars = Array.from(String(text || '').replace(/\s+/g, ' ').trim()); return chars.length > max ? chars.slice(0, max).join('') + '…' : chars.join(''); };

// Tier-by-tier reveal (root → goals → handles → atoms). Removing `.enter` lets the stylesheet's
// opacity transition run on the GPU-composited canvas draw, so the build-up stays smooth.
function surfaceReveal(cy) {
  surfaceStopMotion();
  if (!surfaceMotion()) return;
  const tiers = ['root', 'goal', 'handle', 'atom'].map(kind => cy.nodes(`[kind="${kind}"]`));
  const edges = [cy.edges('[kind="trunk"]'), cy.edges('[kind="branch"]'), cy.edges('[kind="leaf"]')];
  const all = cy.elements().addClass('enter');
  all.length && requestAnimationFrame(() => tiers.forEach((nodes, index) => {
    const group = index ? nodes.union(edges[index - 1]) : nodes;
    fgsSurface.timers.push(setTimeout(() => group.removeClass('enter'), index * 170));
  }));
}
// "Testing" and pending-claim atoms breathe (a gentle size pulse); one rAF loop drives every pulse and stops with the view.
function surfaceBreathe(cy) {
  if (!surfaceMotion()) return;
  const live = cy.nodes('[kind="atom"][state="testing"], [kind="atom"][claim="positive"]');
  if (!live.length) return;
  const tick = now => {
    if (fgsSurface.cy !== cy || !fgsSurface.container?.isConnected) return;
    if (fgsSurface.container.offsetParent) {
      const t = now / 1000;
      cy.batch(() => live.forEach((node, index) => { const size = (node.data('claim') ? 13 : 11) + 2.4 * (.5 + .5 * Math.sin(t * 2.6 + index * .9)); node.style({ width: size, height: size }); }));
    }
    fgsSurface.raf = requestAnimationFrame(tick);
  };
  fgsSurface.raf = requestAnimationFrame(tick);
}
function surfaceStopMotion() {
  cancelAnimationFrame(fgsSurface.raf);
  fgsSurface.timers.forEach(clearTimeout);
  fgsSurface.timers = [];
}

window.redtraceSurface = {
  surfaceStates: SURFACE_STATES,
  surfaceHidden: {},
  surfaceFocus: null,
  surfaceTip: null,
  surfaceStateLabel(state) { return SURFACE_LABELS[state] || state; },
  surfaceColor(state) {
    // Verdict colours are shared with the 3D overview so both views read as one system.
    return state === 'untested' ? '#6b7280' : window.redtraceOverview.overviewStates.find(item => item.state === state).color;
  },
  surfaceGoals() { return this.fgs?.attackSurface?.goals || []; },
  toggleSurfaceState(state) {
    this.surfaceHidden = { ...this.surfaceHidden, [state]: !this.surfaceHidden[state] };
    this.surfaceFocus = null;
    this.renderSurface();
  },
  clearSurfaceFocus() { this.surfaceFocus = null; fgsSurface.cy?.elements().unselect(); },
  resetSurface() {
    surfaceStopMotion();
    fgsSurface.cy?.destroy();
    Object.assign(fgsSurface, { cy: null, container: null, structure: '', signature: '' });
    this.surfaceHidden = {};
    this.surfaceFocus = null;
    this.surfaceTip = null;
  },
  fitSurface() { surfaceFit(fgsSurface.cy, 320); },

  // Deterministic radial tree: every goal owns an angular sector sized by its atoms, handles split the sector,
  // atoms fan out on the outer ring. No force simulation, so polling never makes the picture drift.
  surfaceModel() {
    const surface = this.fgs.attackSurface, hidden = this.surfaceHidden, color = state => this.surfaceColor(state);
    const groups = surface.goals.map(goal => {
      const handles = new Map();
      for (const atom of goal.atoms.filter(atom => !hidden[atom.state])) handles.set(atom.handle, [...(handles.get(atom.handle) || []), atom]);
      return { goal, handles: [...handles] };
    }).filter(group => group.handles.length);
    const slices = counts => { const total = SURFACE_STATES.reduce((n, state) => n + (counts[state] || 0), 0) || 1; return Object.fromEntries(SURFACE_STATES.map((state, index) => ['p' + index, (counts[state] || 0) / total * 100])); };
    const tally = atoms => atoms.reduce((counts, atom) => ({ ...counts, [atom.state]: (counts[atom.state] || 0) + 1 }), {});
    const visible = groups.flatMap(group => group.handles.flatMap(([, atoms]) => atoms));
    const outer = Math.max(260, visible.length * 4), inner = Math.max(105, outer * .36), middle = (inner + outer) / 2 + 10;
    const weight = atoms => Math.max(1.6, atoms.length), gap = .05;
    const total = groups.reduce((n, group) => n + group.handles.reduce((m, [, atoms]) => m + weight(atoms), 0), 0) || 1;
    const usable = Math.PI * 2 - gap * groups.length;
    const at = (radius, angle) => ({ x: Math.cos(angle) * radius, y: Math.sin(angle) * radius });
    const elements = [], percent = Math.round(surface.convergence * 100);
    elements.push({ data: { id: 'root', kind: 'root', label: `${percent}%`, size: 60 }, position: { x: 0, y: 0 } });
    let cursor = -Math.PI / 2;
    for (const { goal, handles } of groups) {
      const goalWeight = handles.reduce((n, [, atoms]) => n + weight(atoms), 0), span = goalWeight / total * usable, goalId = 'g:' + goal.goalId;
      const goalAtoms = handles.flatMap(([, atoms]) => atoms);
      elements.push({ data: { id: goalId, kind: 'goal', goalId: goal.goalId, label: surfaceShort(goal.description, 24), size: 38 + Math.min(14, goalAtoms.length), ...slices(tally(goalAtoms)) }, position: at(inner, cursor + span / 2) });
      elements.push({ data: { id: 'e:root:' + goalId, source: 'root', target: goalId, kind: 'trunk' } });
      let start = cursor;
      handles.forEach(([handle, atoms], index) => {
        const handleSpan = weight(atoms) / goalWeight * span, handleId = `h:${goal.goalId}:${handle}`;
        elements.push({ data: { id: handleId, kind: 'handle', goalId: goal.goalId, label: surfaceShort(handle, 24), full: handle, size: 20 + Math.min(10, atoms.length * 2), ...slices(tally(atoms)) }, position: at(middle + (index % 2) * 22, start + handleSpan / 2) });
        elements.push({ data: { id: `e:${goalId}:${handleId}`, source: goalId, target: handleId, kind: 'branch' } });
        atoms.forEach((atom, i) => {
          const angle = start + handleSpan * (i + .5) / atoms.length, atomId = 'a:' + atom.key;
          elements.push({ data: { id: atomId, kind: 'atom', key: atom.key, goalId: goal.goalId, handle, state: atom.state, claim: atom.claim || '', color: color(atom.state), full: `${atom.handle} · ${atom.action} · ${atom.hypothesis}` }, position: at(outer + (i % 2) * (visible.length > 90 ? 16 : 0), angle) });
          elements.push({ data: { id: `e:${handleId}:${atomId}`, source: handleId, target: atomId, kind: 'leaf', color: color(atom.state) } });
        });
        start += handleSpan;
      });
      cursor += span + gap;
    }
    return { elements, structure: elements.map(element => element.data.id).join('|'), signature: JSON.stringify(elements.map(element => element.data)) };
  },
  surfaceStyles() {
    const pie = {};
    SURFACE_STATES.forEach((state, index) => { pie[`pie-${index + 1}-background-color`] = this.surfaceColor(state); pie[`pie-${index + 1}-background-size`] = `data(p${index})`; });
    const label = { 'font-family': 'system-ui, -apple-system, "PingFang SC", sans-serif', 'font-size': 12, color: '#f0f0f0', 'min-zoomed-font-size': 10, 'text-valign': 'bottom', 'text-margin-y': 7, 'text-wrap': 'ellipsis', 'text-max-width': 96, 'text-background-color': '#000', 'text-background-opacity': .7, 'text-background-padding': 3, 'text-background-shape': 'roundrectangle' };
    return [
      { selector: 'node', style: { width: 'data(size)', height: 'data(size)', 'background-color': '#0c0c0d', 'border-width': 1.2, 'border-color': 'rgba(255,255,255,.18)', 'overlay-opacity': 0 } },
      { selector: 'node, edge', style: { 'transition-property': 'opacity, border-width, border-color, line-color', 'transition-duration': 260, 'transition-timing-function': 'ease-out-cubic' } },
      { selector: '.enter', style: { opacity: 0 } },
      { selector: 'node[kind="goal"], node[kind="handle"]', style: { 'pie-size': '84%', ...pie } },
      { selector: 'node[kind="root"]', style: { label: 'data(label)', 'font-family': 'system-ui, -apple-system, sans-serif', 'font-weight': 700, 'font-size': 15, color: '#f5f5f5', 'text-valign': 'center', 'text-halign': 'center', 'border-color': 'rgba(216,139,131,.7)', 'border-width': 2 } },
      { selector: 'node[kind="goal"]', style: { ...label, label: 'data(label)', 'border-color': 'rgba(255,255,255,.26)' } },
      { selector: 'node[kind="handle"]', style: { ...label, label: 'data(label)', color: '#d4d4d4', 'font-size': 11, 'min-zoomed-font-size': 15 } },
      { selector: 'node[kind="atom"]', style: { width: 11, height: 11, 'background-color': 'data(color)', 'border-width': 0 } },
      { selector: 'node[kind="atom"][claim="positive"]', style: { width: 13, height: 13, 'border-width': 2, 'border-color': '#f0cf87' } },
      { selector: 'edge', style: { 'curve-style': 'bezier', width: 1, 'line-color': 'rgba(255,255,255,.1)', 'target-arrow-shape': 'none' } },
      { selector: 'edge[kind="trunk"]', style: { width: 1.6, 'line-color': 'rgba(255,255,255,.18)' } },
      { selector: 'edge[kind="leaf"]', style: { width: .8, 'line-color': 'data(color)', opacity: .38 } },
      { selector: '.dim', style: { opacity: .28 } },
      { selector: 'edge.hot', style: { opacity: .95, width: 1.8, 'line-color': 'rgba(255,255,255,.55)' } },
      { selector: 'node.hot', style: { opacity: 1 } },
      { selector: 'node:selected', style: { 'border-width': 2.5, 'border-color': '#ffffff' } },
    ];
  },
  surfaceFocusOf(node) {
    const surface = this.fgs.attackSurface, data = node.data(), goal = surface.goals.find(goal => goal.goalId === data.goalId);
    const mix = atoms => SURFACE_STATES.filter(state => atoms.some(atom => atom.state === state)).map(state => `${this.surfaceStateLabel(state)} ${atoms.filter(atom => atom.state === state).length}`).join(' · ');
    if (data.kind === 'atom') {
      const atom = goal.atoms.find(atom => atom.key === data.key);
      return { kind: '原子', state: atom.state, color: data.color, claim: atom.claim, title: atom.handle, factIds: atom.factIds,
        rows: [['动作', atom.action], ['假设', atom.hypothesis], ['结论', this.surfaceStateLabel(atom.state)], ['目标', surfaceShort(goal.description, 40)]] };
    }
    if (data.kind === 'handle') {
      const atoms = goal.atoms.filter(atom => atom.handle === data.full);
      return { kind: '对象', color: '#d4d4d4', title: data.full, factIds: [...new Set(atoms.flatMap(atom => atom.factIds))].slice(0, 16),
        rows: [['原子', String(atoms.length)], ['结论', mix(atoms)], ['目标', surfaceShort(goal.description, 40)]] };
    }
    return { kind: '目标', color: '#d4d4d4', title: goal.description, factIds: [],
      rows: [['收敛', `${Math.round(goal.convergence * 100)}%`], ['终态', `${goal.terminal} / ${goal.total}`], ['结论', mix(goal.atoms)], ...(goal.activeSteps ? [['执行中', String(goal.activeSteps)]] : []), ...(goal.claims ? [['待验收声明', String(goal.claims)]] : [])] };
  },
  renderSurface() {
    if (this.appPage !== 'workspace' || this.view !== 'graph' || this.fgsMode !== 'coverage' || !this.fgs?.attackSurface?.total) return;
    const container = document.getElementById('cySurface');
    if (!container?.clientWidth || !container.clientHeight || typeof cytoscape === 'undefined') return;
    const self = this, model = this.surfaceModel();
    if (fgsSurface.cy && fgsSurface.container !== container) { fgsSurface.cy.destroy(); fgsSurface.cy = null; }
    if (!fgsSurface.cy) {
      const cy = cytoscape({ container, style: this.surfaceStyles(), pixelRatio: 2, minZoom: .15, maxZoom: 3.5, wheelSensitivity: .25, boxSelectionEnabled: false });
      fgsSurface.cy = cy;
      fgsSurface.container = container;
      fgsSurface.structure = '';
      const emphasise = node => { const hot = node.union(node.predecessors()).union(node.successors()); cy.elements().addClass('dim'); hot.removeClass('dim').addClass('hot'); };
      cy.on('mouseover', 'node', event => {
        const node = event.target;
        emphasise(node);
        const text = node.data('kind') === 'root' ? '' : node.data('full') || node.data('label');
        const at = node.renderedPosition();
        if (text) self.surfaceTip = { x: at.x + node.renderedWidth() / 2 + 8, y: at.y + 8, text };
      });
      cy.on('mouseout', 'node', () => { cy.elements().removeClass('dim hot'); self.surfaceTip = null; });
      cy.on('tap', 'node', event => {
        if (event.target.data('kind') === 'root') return;
        self.clearSelection();
        self.surfaceFocus = self.surfaceFocusOf(event.target);
        self.sideTab = 'detail';
        self.fgsPanelOpen = true;
      });
      cy.on('tap', event => { if (event.target === cy) self.clearSurfaceFocus(); });
    }
    const cy = fgsSurface.cy;
    if (model.structure !== fgsSurface.structure) {
      cy.batch(() => { cy.elements().remove(); cy.add(model.elements); });
      fgsSurface.structure = model.structure;
      cy.resize();
      surfaceFit(cy);
      surfaceReveal(cy);
      surfaceBreathe(cy);
    } else if (model.signature !== fgsSurface.signature) {
      // Same shape, new verdicts: recolour in place so the reader's pan and zoom survive polling.
      cy.batch(() => model.elements.forEach(element => cy.getElementById(element.data.id).data(element.data)));
      cancelAnimationFrame(fgsSurface.raf);
      surfaceBreathe(cy);
      const selected = cy.$(':selected');
      if (this.surfaceFocus && selected.length) this.surfaceFocus = this.surfaceFocusOf(selected);
    } else cy.resize();
    fgsSurface.signature = model.signature;
  },
};
