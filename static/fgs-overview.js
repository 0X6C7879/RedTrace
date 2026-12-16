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
const fgsOverview = { graph: null, container: null, observer: null, signature: '', selection: null, fitPending: false, textures: {}, born: new Map() };
const fgsRelationColors = { derived: '#8fb7d0', supports: '#b9a5dc', evidence: '#8fcab3', executes: '#dcc080' };
const fgsNodeRadius = { scope: 7, goal: 9, subgoal: 6.5, finding: 6.5, step: 4.2, fact: 3.3 };
const fgsLabelled = new Set(['scope', 'goal', 'subgoal', 'finding']);
const fgsMotion = () => !matchMedia('(prefers-reduced-motion: reduce)').matches;
const fgsEaseOutBack = k => 1 + 2.70158 * (k - 1) ** 3 + 1.70158 * (k - 1) ** 2;
// Selection ring / name tag textures are drawn once and shared by every node.
function fgsTexture(name, draw, size = 128) {
  if (fgsOverview.textures[name]) return fgsOverview.textures[name];
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  draw(canvas.getContext('2d'), size);
  return fgsOverview.textures[name] = new THREE.CanvasTexture(canvas);
}
const fgsRingTexture = () => fgsTexture('ring', (ctx, s) => {
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.arc(s / 2, s / 2, s / 2 - 6, 0, Math.PI * 2);
  ctx.stroke();
});
function fgsLabelSprite(text) {
  const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d'), font = '600 26px system-ui, -apple-system, "PingFang SC", sans-serif';
  ctx.font = font;
  canvas.width = Math.ceil(ctx.measureText(text).width) + 24;
  canvas.height = 44;
  ctx.font = font;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = 'rgba(255,255,255,.94)';
  ctx.fillText(text, 12, 23);
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(canvas), transparent: true, depthWrite: false, depthTest: false }));
  sprite.scale.set(canvas.width / canvas.height * 4.4, 4.4, 1);
  sprite.renderOrder = 10;
  return sprite;
}
function fgsNodeObject(node, geometries) {
  const radius = fgsNodeRadius[node.nodeType] ?? 3, color = new THREE.Color(node.color), group = new THREE.Group();
  if (!geometries.has(radius)) geometries.set(radius, new THREE.SphereGeometry(radius, 36, 24));
  const core = new THREE.Mesh(geometries.get(radius), new THREE.MeshPhysicalMaterial({ color, roughness: .42, metalness: .04, clearcoat: .55, clearcoatRoughness: .28, sheen: 1, sheenColor: color, sheenRoughness: .35, emissive: color, emissiveIntensity: .2 }));
  const ring = new THREE.Sprite(new THREE.SpriteMaterial({ map: fgsRingTexture(), transparent: true, opacity: .95, depthWrite: false }));
  ring.scale.setScalar(radius * 3.3);
  ring.visible = false;
  group.add(core, ring);
  if (fgsLabelled.has(node.nodeType)) {
    const label = fgsLabelSprite(node.nodeType === 'finding' ? node.id : (node.label || node.id).replace(/\s+/g, ' ').slice(0, 14));
    label.position.set(0, -(radius + 5.5), 0);
    group.add(label);
  }
  // Per-frame motion rides the renderer's own loop (onBeforeRender), so it follows the display refresh rate:
  // nodes pop in with a little overshoot, selection eases the scale and pulses the ring, live nodes breathe.
  if (!fgsOverview.born.has(node.id)) fgsOverview.born.set(node.id, performance.now());
  const born = fgsOverview.born.get(node.id), motion = fgsMotion(), phase = Math.random() * 6.28;
  const parts = group.userData = { ring, radius, selected: false, scale: 1, targetScale: 1, live: node.state === 'testing' || node.status === 'running' };
  core.onBeforeRender = () => {
    const now = performance.now(), grow = motion ? Math.min(1, (now - born) / 700) : 1;
    parts.scale += (parts.targetScale - parts.scale) * (motion ? .16 : 1);
    group.scale.setScalar(Math.max(.001, parts.scale * (grow < 1 ? fgsEaseOutBack(grow) : 1)));
    const wave = motion ? Math.sin(now / 280) : 0;
    if (parts.selected) {
      ring.material.opacity = .8 + .2 * wave;
      ring.scale.setScalar(radius * 3.3 * (1 + .05 * wave));
    }
    core.material.emissiveIntensity = parts.live && motion ? .28 + .22 * Math.sin(now / 420 + phase) : .2;
  };
  return group;
}
window.redtraceOverview = {
  overviewQuery: '',
  overviewFrozen: false,
  overviewMessage: '',
  overviewTypes: [
    { type: 'scope', label: '范围', color: '#a3b1c6' },
    { type: 'fact', label: '事实', color: '#5fb0d8' },
    { type: 'finding', label: '发现', color: '#b08cf0' },
    { type: 'goal', label: '目标', color: '#f08a9a' },
    { type: 'subgoal', label: '子目标', color: '#e9a3c0' },
    { type: 'step', label: '执行', color: '#ee9b4d' },
  ],
  overviewStates: [
    { state: 'discovered', color: '#a5b4c8' },
    { state: 'testing', color: '#6cb2ef' },
    { state: 'positive', color: '#7bc5aa' },
    { state: 'negative', color: '#66758a' },
    { state: 'not-applicable', color: '#475569' },
    { state: 'blocked', color: '#d59797' },
  ],
  // Goal and Step colours reflect their own status, independently of Fact observations.
  overviewStatuses: [
    { status: 'achieved', label: '目标已验收', color: '#f2dc6b' },
    { status: 'running', label: '执行中', color: '#83b7dd' },
    { status: 'blocked', label: '阻塞', color: '#d59797' },
    { status: 'cancelled', label: '已取消', color: '#66758a' },
  ],
  overviewNodeState(node, observation) {
    if (observation) {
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
      // Transparent canvas: the stage's own gradient shows through so the scene matches the app shell.
      graph.backgroundColor('rgba(0,0,0,0)')
        .showNavInfo(false)
        .nodeLabel(node => this.overviewLabel(`${node.id} · ${node.label}\n${node.nodeType}${node.state ? ' · ' + this.surfaceStateLabel(node.state) : node.status ? ' · ' + (node.status === 'achieved' ? '目标已验收' : this.legionStatus(node.status)) : ''}`))
        .linkColor(link => fgsRelationColors[link.relation] || '#56627a')
        .linkOpacity(0.75)
        .linkWidth(0.35)
        .linkCurvature(0.08)
        .linkDirectionalArrowLength(3)
        .linkDirectionalArrowRelPos(0.88)
        .linkDirectionalParticleWidth(1.3)
        .linkDirectionalParticleSpeed(0.006)
        .linkLabel(link => this.overviewLabel(`${this.fgsRelationLabel(link.relation)}\n${link.source.id} → ${link.target.id}`))
        .d3Force('charge').strength(-90);
      graph.d3Force('link').distance(34);
      graph.cooldownTicks(this.overviewFrozen ? 0 : 120)
        .onNodeClick(node => this.focusOverviewNode(node.id))
        .onLinkClick(link => this.selectFgsEdge(this.fgs.edges.find(edge => edge.id === link.id)))
        .onBackgroundClick(() => this.clearSelection())
        .onNodeHover(node => { container.style.cursor = node ? 'pointer' : ''; })
        .onEngineStop(() => {
          if (fgsOverview.fitPending) { fgsOverview.fitPending = false; graph.zoomToFit(450, 64); }
        });
      const controls = graph.controls();
      controls.autoRotate = !this.overviewFrozen && fgsMotion();
      controls.autoRotateSpeed = 0.45;
      controls.addEventListener('start', () => { fgsOverview.fitPending = false; controls.autoRotate = false; });
      fgsOverview.observer = new ResizeObserver(() => {
        if (!container.clientWidth || !container.clientHeight) return;
        graph.width(container.clientWidth).height(container.clientHeight);
        // Until the reader moves the camera, a late resize (panel drawer, first layout) must still fill the stage.
        if (fgsOverview.fitPending && graph.graphData().nodes.some(node => Number.isFinite(node.x))) graph.zoomToFit(0, 64);
      });
      fgsOverview.observer.observe(container);
    }
    const graph = fgsOverview.graph, data = this.overviewData();
    const signature = JSON.stringify([data.nodes.map(node => [node.id, node.nodeType, node.label, node.status, node.state]), data.links]);
    if (signature !== fgsOverview.signature) {
      const previous = new Map(graph.graphData().nodes.map(node => [node.id, node]));
      // Retain positions/velocities across polling without allowing the force engine to mutate the FGS.
      data.nodes = data.nodes.map(node => previous.has(node.id) ? Object.assign(previous.get(node.id), node) : node);
      const geometries = new Map();
      graph.nodeThreeObject(node => fgsNodeObject(node, geometries)).graphData(data);
      fgsOverview.signature = signature;
      fgsOverview.selection = null;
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
    const nodeId = this.fgsSelection?.id, edgeId = this.fgsEdgeSelection?.id;
    for (const node of graph.graphData().nodes) {
      const parts = node.__threeObj?.userData;
      if (!parts) continue;
      const selected = node.id === nodeId;
      parts.selected = selected;
      parts.ring.visible = selected;
      parts.targetScale = selected ? 1.22 : 1;
    }
    const touches = link => link.id === edgeId || link.source.id === nodeId || link.target.id === nodeId;
    graph.linkWidth(link => touches(link) ? 1.2 : .35)
      .linkDirectionalParticles(link => nodeId && touches(link) ? 3 : link.relation === 'executes' ? 2 : 0);
  },
  focusOverviewNode(id) {
    const graph = fgsOverview.graph, node = graph?.graphData().nodes.find(node => node.id === id);
    if (!node) return;
    this.selectFgsNode(node.nodeType, node.id);
    if ([node.x, node.y, node.z].every(Number.isFinite)) {
      const distance = 130, ratio = 1 + distance / Math.hypot(node.x, node.y, node.z || 1);
      graph.cameraPosition({ x: node.x * ratio, y: node.y * ratio, z: node.z * ratio }, { x: node.x, y: node.y, z: node.z }, 600);
    }
  },
  fitOverview() { fgsOverview.graph?.zoomToFit(450, 64); },
  freezeOverview() {
    this.overviewFrozen = !this.overviewFrozen;
    const graph = fgsOverview.graph;
    if (!graph) return;
    graph.controls().autoRotate = !this.overviewFrozen && fgsOverview.fitPending;
    graph.cooldownTicks(this.overviewFrozen ? 0 : 120).d3ReheatSimulation();
  },
  pauseOverview() { fgsOverview.graph?.pauseAnimation(); },
  destroyOverview() {
    fgsOverview.observer?.disconnect();
    fgsOverview.graph?._destructor();
    fgsOverview.container?.replaceChildren();
    Object.assign(fgsOverview, { graph: null, container: null, observer: null, signature: '', selection: null, fitPending: false, born: new Map() });
    this.overviewQuery = '';
    this.overviewFrozen = false;
  },
};
