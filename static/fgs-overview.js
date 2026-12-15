// These classic scripts register globals. Load a plugin only after its dependencies succeeded.
const fgsVendorLoads = new Map();
function loadFgsVendor(file) {
  if (fgsVendorLoads.has(file)) return fgsVendorLoads.get(file);
  const loaded = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/static/vendor/' + file;
    script.onload = () => resolve();
    script.onerror = () => {
      fgsVendorLoads.delete(file);
      script.remove();
      reject(new Error(`图形组件 ${file.split('?')[0]} 加载失败，请重新打开视图。`));
    };
    document.head.append(script);
  });
  fgsVendorLoads.set(file, loaded);
  return loaded;
}
window.loadFgs2D = async () => {
  await Promise.all([loadFgsVendor('dagre.min.js'), loadFgsVendor('cytoscape.min.js')]);
  await loadFgsVendor('cytoscape-dagre.js');
};

// Keep Three objects outside Alpine's reactive proxies. This is a disposable view of /graph.
const fgsOverview = { graph: null, container: null, observer: null, signature: '', selection: null, fitPending: false };
window.redtraceOverview = {
  overviewQuery: '',
  overviewFrozen: false,
  overviewMessage: '',
  overviewTypes: [
    { type: 'scope', label: '范围', color: '#94a3b8' },
    { type: 'fact', label: '事实', color: '#82b3ca' },
    { type: 'finding', label: '发现', color: '#b4a0d7' },
    { type: 'goal', label: '目标', color: '#d5a4ad' },
    { type: 'subgoal', label: '子目标', color: '#bb929f' },
    { type: 'step', label: '执行', color: '#d5b980' },
  ],
  overviewStates: [
    { state: 'discovered', color: '#a5b4c8' },
    { state: 'testing', color: '#83b7dd' },
    { state: 'positive', color: '#7bc5aa' },
    { state: 'negative', color: '#66758a' },
    { state: 'not-applicable', color: '#475569' },
    { state: 'blocked', color: '#d59797' },
  ],
  // Goal/Step status is not an observation: an accepted Goal must not share the gate-only positive colour.
  overviewStatuses: [
    { status: 'achieved', label: '目标已验收', color: '#e3cf6e' },
    { status: 'running', label: '执行中', color: '#83b7dd' },
    { status: 'blocked', label: '阻塞', color: '#d59797' },
    { status: 'cancelled', label: '已取消', color: '#66758a' },
  ],
  overviewNodeState(node, observation) {
    if (observation) {
      if (observation.verified && observation.outcome === 'confirmed') return 'positive';
      if (observation.candidate) return 'discovered';
      return { confirmed: 'testing', inconclusive: 'testing', 'denied-for-identity': 'negative', 'not-applicable': 'not-applicable', blocked: 'blocked' }[observation.outcome];
    }
    return '';
  },
  overviewData() {
    const observations = new Map(this.fgs.facts.map(fact => [fact.id, fact.observation]));
    const types = new Map(this.overviewTypes.map(item => [item.type, item.color]));
    const states = new Map(this.overviewStates.map(item => [item.state, item.color]));
    const statuses = new Map(this.overviewStatuses.map(item => [item.status, item.color]));
    return {
      // Include folded Facts and every goal; the audit's frontier and 2D focus are separate slices.
      nodes: this.fgs.nodes.map(node => {
        const state = this.overviewNodeState(node, observations.get(node.id));
        return { ...node, state, color: states.get(state) || statuses.get(node.status) || types.get(node.nodeType) };
      }),
      links: this.fgs.edges.map(edge => ({ ...edge, stepIds: [...edge.stepIds] })),
    };
  },
  overviewSearchResults() {
    const query = this.overviewQuery.trim().toLowerCase();
    return query ? this.fgs.nodes.filter(node => `${node.id} ${node.label}`.toLowerCase().includes(query)).slice(0, 8) : [];
  },
  overviewLabel(text) {
    const label = document.createElement('div');
    label.className = 'fgs-overview-tooltip';
    label.textContent = text;
    return label;
  },
  async openOverview() {
    this.overviewMessage = '正在加载 3D 总览…';
    try {
      await loadFgsVendor('three.min.js?v=0.187.0');
      await loadFgsVendor('3d-force-graph.min.js?v=1.80.3');
    } catch (error) {
      this.overviewMessage = error.message;
      return;
    }
    this.overviewMessage = '';
    this.$nextTick(() => this.renderOverview());
  },
  renderOverview() {
    if (this.overviewMessage || this.appPage !== 'workspace' || this.view !== 'graph' || this.fgsMode !== 'overview' || !this.fgs) return;
    const container = document.getElementById('fgsOverview');
    if (!container?.clientWidth || !container.clientHeight) return;
    if (!fgsOverview.graph) {
      const graph = new ForceGraph3D(container, { controlType: 'orbit' });
      fgsOverview.graph = graph;
      fgsOverview.container = container;
      fgsOverview.fitPending = true;
      graph.backgroundColor('#090d14')
        .showNavInfo(false)
        .nodeResolution(8)
        .nodeRelSize(4)
        .nodeVal(node => ({ scope: 5, goal: 5, subgoal: 3, finding: 3, step: 2, fact: 1.5 })[node.nodeType])
        .nodeOpacity(0.95)
        .nodeLabel(node => this.overviewLabel(`${node.id} · ${node.label}\n${node.nodeType}${node.state ? ' · ' + this.surfaceStateLabel(node.state) : node.status ? ' · ' + (node.status === 'achieved' ? '目标已验收' : this.legionStatus(node.status)) : ''}`))
        .linkColor(link => ({ derived: '#7498b1', supports: '#a18cbd', evidence: '#78ad99', executes: '#b49b6e' })[link.relation] || '#4c596f')
        .linkOpacity(0.65)
        .linkDirectionalArrowLength(2.5)
        .linkDirectionalArrowRelPos(0.85)
        .linkLabel(link => this.overviewLabel(`${this.fgsRelationLabel(link.relation)}\n${link.source.id} → ${link.target.id}`))
        .cooldownTicks(this.overviewFrozen ? 0 : 100)
        .onNodeClick(node => this.focusOverviewNode(node.id))
        .onLinkClick(link => this.selectFgsEdge(this.fgs.edges.find(edge => edge.id === link.id)))
        .onBackgroundClick(() => this.clearSelection())
        .onNodeHover(node => { container.style.cursor = node ? 'pointer' : ''; })
        .onEngineStop(() => {
          if (fgsOverview.fitPending) { fgsOverview.fitPending = false; graph.zoomToFit(450, 60); }
        });
      graph.controls().addEventListener('start', () => { fgsOverview.fitPending = false; });
      fgsOverview.observer = new ResizeObserver(() => {
        if (container.clientWidth && container.clientHeight) graph.width(container.clientWidth).height(container.clientHeight);
      });
      fgsOverview.observer.observe(container);
    }
    const graph = fgsOverview.graph, data = this.overviewData();
    const signature = JSON.stringify([data.nodes.map(node => [node.id, node.nodeType, node.label, node.status, node.state]), data.links]);
    if (signature !== fgsOverview.signature) {
      const previous = new Map(graph.graphData().nodes.map(node => [node.id, node]));
      // Retain positions/velocities across polling without allowing the force engine to mutate the FGS.
      data.nodes = data.nodes.map(node => previous.has(node.id) ? Object.assign(previous.get(node.id), node) : node);
      graph.graphData(data);
      fgsOverview.signature = signature;
    }
    graph.width(container.clientWidth).height(container.clientHeight).resumeAnimation();
    this.highlightOverviewSelection();
  },
  highlightOverviewSelection() {
    const graph = fgsOverview.graph;
    if (!graph) return;
    const selection = JSON.stringify([this.fgsSelection?.id, this.fgsEdgeSelection?.id]);
    if (selection === fgsOverview.selection) return;
    fgsOverview.selection = selection;
    graph.nodeColor(node => node.id === this.fgsSelection?.id ? '#f1f5f9' : node.color)
      .linkWidth(link => link.id === this.fgsEdgeSelection?.id || link.source.id === this.fgsSelection?.id || link.target.id === this.fgsSelection?.id ? 1.2 : 0);
  },
  focusOverviewNode(id) {
    const graph = fgsOverview.graph, node = graph?.graphData().nodes.find(node => node.id === id);
    if (!node) return;
    this.selectFgsNode(node.nodeType, node.id);
    if ([node.x, node.y, node.z].every(Number.isFinite)) {
      graph.cameraPosition({ x: node.x, y: node.y, z: node.z + 100 }, { x: node.x, y: node.y, z: node.z }, 500);
    }
  },
  fitOverview() { fgsOverview.graph?.zoomToFit(450, 60); },
  freezeOverview() {
    this.overviewFrozen = !this.overviewFrozen;
    fgsOverview.graph?.cooldownTicks(this.overviewFrozen ? 0 : 100).d3ReheatSimulation();
  },
  pauseOverview() { fgsOverview.graph?.pauseAnimation(); },
  destroyOverview() {
    fgsOverview.observer?.disconnect();
    fgsOverview.graph?._destructor();
    fgsOverview.container?.replaceChildren();
    Object.assign(fgsOverview, { graph: null, container: null, observer: null, signature: '', selection: null, fitPending: false });
    this.overviewQuery = '';
    this.overviewFrozen = false;
  },
};
