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

// Keep Three objects outside Alpine's reactive proxies. This is a disposable 3D view of /graph -> surface.
const fgsOverview = {
  graph: null,
  container: null,
  observer: null,
  signature: '',
  selection: null,
  fitPending: false,
  textures: {},
  born: new Map(),
};

const SURFACE_STATUS_LIST = [
  { status: 'discovered', label: '待测', color: '#5b9bd5', radius: 4.5 },
  { status: 'in_progress', label: '进行中', color: '#f59e0b', radius: 5.2 },
  { status: 'done', label: '已测', color: '#64748b', radius: 3.8 },
  { status: 'hit', label: '命中', color: '#f43f5e', radius: 6.8 },
];
const SURFACE_STATUS_MAP = Object.fromEntries(SURFACE_STATUS_LIST.map(item => [item.status, item]));
const SURFACE_REL_COLORS = {
  contains: '#64748b',
  reaches: '#38bdf8',
  auth_to: '#fb923c',
  calls: '#a78bfa',
  reads_from: '#34d399',
  writes_to: '#f472b6',
};
const SURFACE_PARTICLE_RELS = new Set(['reaches', 'auth_to']);

const fgsMotion = () => typeof matchMedia === 'function' ? !matchMedia('(prefers-reduced-motion: reduce)').matches : true;
const fgsEaseOutBack = k => 1 + 2.70158 * (k - 1) ** 3 + 1.70158 * (k - 1) ** 2;

/** Deterministic Fibonacci-sphere anchor for each prefix so edgeless nodes form non-overlapping star clusters. */
function surfacePrefixAnchor(prefix, sortedPrefixes, radius = 95) {
  const count = sortedPrefixes.length;
  if (count <= 1) return { x: 0, y: 0, z: 0 };
  const idx = Math.max(0, sortedPrefixes.indexOf(prefix));
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const y = 1 - (idx / (count - 1)) * 2;
  const r = Math.sqrt(Math.max(0, 1 - y * y));
  const theta = goldenAngle * idx;
  return {
    x: Math.cos(theta) * r * radius,
    y: y * radius * 0.72,
    z: Math.sin(theta) * r * radius,
  };
}

/** Custom 3D force: pulls isolated (degree === 0) nodes gently toward their prefix cluster anchor. */
function createPrefixClusterForce(strength = 0.08, radius = 95) {
  let nodes = [];
  let anchors = new Map();
  function force(alpha) {
    const k = strength * alpha;
    for (const node of nodes) {
      if (node.degree > 0) continue;
      const anchor = anchors.get(node.prefix || 'other');
      if (!anchor) continue;
      node.vx = (node.vx || 0) + (anchor.x - (node.x || 0)) * k;
      node.vy = (node.vy || 0) + (anchor.y - (node.y || 0)) * k;
      node.vz = (node.vz || 0) + (anchor.z - (node.z || 0)) * k;
    }
  }
  force.initialize = (nextNodes) => {
    nodes = nextNodes || [];
    const prefixes = [...new Set(nodes.map(n => n.prefix || 'other'))].sort();
    anchors = new Map(prefixes.map(p => [p, surfacePrefixAnchor(p, prefixes, radius)]));
  };
  return force;
}

// Selection ring texture is drawn once and shared by every node.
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

function fgsLabelSprite(text, muted = false) {
  const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
  const font = '600 24px system-ui, -apple-system, "PingFang SC", sans-serif';
  ctx.font = font;
  canvas.width = Math.ceil(ctx.measureText(text).width) + 24;
  canvas.height = 40;
  ctx.font = font;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = muted ? 'rgba(203,213,225,.72)' : 'rgba(255,255,255,.94)';
  ctx.fillText(text, 12, 21);
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
    map: new THREE.CanvasTexture(canvas),
    transparent: true,
    depthWrite: false,
    depthTest: false,
  }));
  sprite.scale.set(canvas.width / canvas.height * 4.0, 4.0, 1);
  sprite.renderOrder = 10;
  return sprite;
}

function surfaceShortHandle(handle, max = 26) {
  const s = String(handle || '');
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function fgsNodeObject(node, geometries) {
  const meta = SURFACE_STATUS_MAP[node.status] || SURFACE_STATUS_LIST[0];
  const radius = node.radius ?? meta.radius;
  const color = new THREE.Color(node.color || meta.color);
  const group = new THREE.Group();
  if (!geometries.has(radius)) geometries.set(radius, new THREE.SphereGeometry(radius, 36, 24));
  const isDone = node.status === 'done';
  const isHit = node.status === 'hit';
  const core = new THREE.Mesh(
    geometries.get(radius),
    new THREE.MeshPhysicalMaterial({
      color,
      roughness: isDone ? .65 : .36,
      metalness: .04,
      clearcoat: isDone ? .2 : .6,
      clearcoatRoughness: .26,
      sheen: isDone ? .3 : 1,
      sheenColor: color,
      sheenRoughness: .35,
      emissive: color,
      emissiveIntensity: isHit ? .42 : isDone ? .08 : .22,
    }),
  );
  const ring = new THREE.Sprite(new THREE.SpriteMaterial({ map: fgsRingTexture(), transparent: true, opacity: .95, depthWrite: false }));
  ring.scale.setScalar(radius * 3.3);
  ring.visible = false;
  group.add(core, ring);

  const label = fgsLabelSprite(surfaceShortHandle(node.handle || node.id), isDone);
  label.position.set(0, -(radius + 4.8), 0);
  group.add(label);

  if (!fgsOverview.born.has(node.id)) fgsOverview.born.set(node.id, performance.now());
  const born = fgsOverview.born.get(node.id), motion = fgsMotion(), phase = Math.random() * 6.28;
  const baseEmissive = isHit ? .42 : isDone ? .08 : .22;
  const parts = group.userData = {
    ring,
    radius,
    selected: false,
    scale: 1,
    targetScale: 1,
    live: node.status === 'in_progress',
    hit: isHit,
  };
  core.onBeforeRender = () => {
    const now = performance.now(), grow = motion ? Math.min(1, (now - born) / 650) : 1;
    parts.scale += (parts.targetScale - parts.scale) * (motion ? .16 : 1);
    group.scale.setScalar(Math.max(.001, parts.scale * (grow < 1 ? fgsEaseOutBack(grow) : 1)));
    const wave = motion ? Math.sin(now / 280) : 0;
    if (parts.selected) {
      ring.material.opacity = .8 + .2 * wave;
      ring.scale.setScalar(radius * 3.3 * (1 + .05 * wave));
    }
    if (parts.live && motion) {
      core.material.emissiveIntensity = .32 + .26 * Math.sin(now / 380 + phase);
    } else if (parts.hit && motion) {
      core.material.emissiveIntensity = .42 + .14 * Math.sin(now / 520 + phase);
    } else {
      core.material.emissiveIntensity = baseEmissive;
    }
  };
  return group;
}

window.redtraceSurfaceHelpers = { surfacePrefixAnchor, createPrefixClusterForce, SURFACE_STATUS_LIST, SURFACE_REL_COLORS };

window.redtraceOverview = {
  overviewQuery: '',
  overviewFrozen: false,
  overviewAutoRotate: true,
  overviewMessage: '',
  surfaceStatusFilter: 'all',
  surfaceFocus: null,
  surfaceStatuses: SURFACE_STATUS_LIST,
  surfaceStatusLabel(status) {
    return SURFACE_STATUS_MAP[status]?.label || status;
  },
  surfaceStatusColor(status) {
    return SURFACE_STATUS_MAP[status]?.color || '#5b9bd5';
  },
  surfaceStatusCounts() {
    const nodes = this.fgs?.surface?.nodes || [];
    const counts = { all: nodes.length, discovered: 0, in_progress: 0, done: 0, hit: 0 };
    for (const node of nodes) if (node.status in counts) counts[node.status]++;
    return counts;
  },
  setSurfaceStatusFilter(status) {
    this.surfaceStatusFilter = (status === 'all' || this.surfaceStatusFilter === status) ? 'all' : status;
    if (this.surfaceFocus && this.surfaceStatusFilter !== 'all' && this.surfaceFocus.status !== this.surfaceStatusFilter) {
      this.surfaceFocus = null;
    }
    this.renderOverview();
  },
  surfaceFocusOf(handle) {
    const surface = this.fgs?.surface;
    const node = surface?.nodes?.find(n => n.handle === handle);
    if (!node) return null;
    const edges = surface.edges || [];
    const meta = SURFACE_STATUS_MAP[node.status] || SURFACE_STATUS_LIST[0];
    return {
      handle: node.handle,
      prefix: node.prefix || 'other',
      status: node.status,
      statusLabel: meta.label,
      color: meta.color,
      incoming: edges.filter(e => e.dst === handle).map(e => ({ src: e.src, rel: e.rel })),
      outgoing: edges.filter(e => e.src === handle).map(e => ({ dst: e.dst, rel: e.rel })),
      factIds: [...(node.factIds || [])],
      facts: (node.facts || []).map(f => ({ id: f.id, title: f.title })),
      updatedAt: node.updatedAt,
    };
  },
  clearSurfaceFocus() {
    this.surfaceFocus = null;
    this.highlightOverviewSelection();
  },
  overviewData() {
    const surface = this.fgs?.surface || { nodes: [], edges: [] };
    const rawNodes = surface.nodes || [];
    const rawEdges = surface.edges || [];
    const filter = this.surfaceStatusFilter || 'all';
    const degree = new Map();
    for (const edge of rawEdges) {
      degree.set(edge.src, (degree.get(edge.src) || 0) + 1);
      degree.set(edge.dst, (degree.get(edge.dst) || 0) + 1);
    }
    const visibleNodes = filter === 'all' ? rawNodes : rawNodes.filter(n => n.status === filter);
    const visibleSet = new Set(visibleNodes.map(n => n.handle));
    return {
      nodes: visibleNodes.map(node => {
        const meta = SURFACE_STATUS_MAP[node.status] || SURFACE_STATUS_LIST[0];
        return {
          id: node.handle,
          handle: node.handle,
          status: node.status,
          prefix: node.prefix || 'other',
          factIds: [...(node.factIds || [])],
          facts: (node.facts || []).map(f => ({ id: f.id, title: f.title })),
          updatedAt: node.updatedAt,
          degree: degree.get(node.handle) || 0,
          color: meta.color,
          radius: meta.radius,
        };
      }),
      links: rawEdges
        .filter(edge => visibleSet.has(edge.src) && visibleSet.has(edge.dst))
        .map(edge => ({
          id: `${edge.src}\u0000${edge.dst}\u0000${edge.rel}`,
          source: edge.src,
          target: edge.dst,
          src: edge.src,
          dst: edge.dst,
          rel: edge.rel,
        })),
    };
  },
  overviewSearchResults() {
    const query = this.overviewQuery.trim().toLowerCase();
    if (!query) return [];
    const nodes = this.fgs?.surface?.nodes || [];
    return nodes
      .filter(node => {
        const factText = (node.facts || []).map(f => `${f.id} ${f.title}`).join(' ');
        return `${node.handle} ${node.prefix || ''} ${factText}`.toLowerCase().includes(query);
      })
      .slice(0, 8);
  },
  overviewLabel(text) {
    const label = document.createElement('div');
    label.className = 'fgs-overview-tooltip';
    label.textContent = text;
    return label;
  },
  async openOverview() {
    this.overviewMessage = '正在加载 3D 攻击面…';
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
    if (this.overviewMessage || this.appPage !== 'workspace' || this.view !== 'graph' || this.fgsMode !== 'surface' || !this.fgs) return;
    const container = document.getElementById('fgsOverview');
    if (!container?.clientWidth || !container.clientHeight) return;
    if (!fgsOverview.graph) {
      const graph = new ForceGraph3D(container, { controlType: 'orbit' });
      fgsOverview.graph = graph;
      fgsOverview.container = container;
      fgsOverview.fitPending = true;
      graph.backgroundColor('rgba(0,0,0,0)')
        .showNavInfo(false)
        .nodeLabel(node => {
          const facts = (node.facts || []).slice(0, 3).map(f => `${f.id}: ${f.title}`).join('\n');
          return this.overviewLabel(`${node.handle}\n${this.surfaceStatusLabel(node.status)} · ${node.prefix}${facts ? '\n' + facts : ''}`);
        })
        .linkColor(link => SURFACE_REL_COLORS[link.rel] || '#7c8ba1')
        .linkOpacity(link => link.rel === 'contains' ? 0.35 : 0.8)
        .linkWidth(link => link.rel === 'contains' ? 0.4 : SURFACE_PARTICLE_RELS.has(link.rel) ? 1.1 : 0.7)
        .linkCurvature(link => link.rel === 'contains' ? 0.04 : 0.12)
        .linkDirectionalArrowLength(3.2)
        .linkDirectionalArrowRelPos(0.88)
        .linkDirectionalParticles(link => SURFACE_PARTICLE_RELS.has(link.rel) ? 3 : 0)
        .linkDirectionalParticleWidth(1.5)
        .linkDirectionalParticleSpeed(0.006)
        .linkLabel(link => this.overviewLabel(`${link.rel}\n${link.src} → ${link.dst}`))
        .d3Force('prefixCluster', createPrefixClusterForce())
        .d3Force('charge').strength(-75);
      graph.d3Force('link').distance(link => link.rel === 'contains' ? 28 : 44);
      graph.cooldownTicks(this.overviewFrozen ? 0 : 120)
        .onNodeClick(node => this.focusOverviewNode(node.handle || node.id))
        .onBackgroundClick(() => this.clearSurfaceFocus())
        .onNodeHover(node => { container.style.cursor = node ? 'pointer' : ''; })
        .onEngineStop(() => {
          if (fgsOverview.fitPending) { fgsOverview.fitPending = false; graph.zoomToFit(450, 64); }
        });
      const controls = graph.controls();
      controls.autoRotate = !this.overviewFrozen && this.overviewAutoRotate && fgsMotion();
      controls.autoRotateSpeed = 0.45;
      controls.addEventListener('start', () => {
        fgsOverview.fitPending = false;
        this.overviewAutoRotate = false;
        controls.autoRotate = false;
      });
      fgsOverview.observer = new ResizeObserver(() => {
        if (!container.clientWidth || !container.clientHeight) return;
        graph.width(container.clientWidth).height(container.clientHeight);
        if (fgsOverview.fitPending && graph.graphData().nodes.some(node => Number.isFinite(node.x))) graph.zoomToFit(0, 64);
      });
      fgsOverview.observer.observe(container);
    }
    const graph = fgsOverview.graph, data = this.overviewData();
    const signature = JSON.stringify([
      data.nodes.map(node => [node.handle, node.status, node.prefix, node.degree, node.factIds]),
      data.links.map(link => [link.src, link.dst, link.rel]),
    ]);
    if (signature !== fgsOverview.signature) {
      const previous = new Map(graph.graphData().nodes.map(node => [node.id, node]));
      data.nodes = data.nodes.map(node => previous.has(node.id) ? Object.assign(previous.get(node.id), node) : node);
      const geometries = new Map();
      graph.nodeThreeObject(node => fgsNodeObject(node, geometries)).graphData(data);
      fgsOverview.signature = signature;
      fgsOverview.selection = null;
      if (this.surfaceFocus) {
        this.surfaceFocus = this.surfaceFocusOf(this.surfaceFocus.handle);
      }
    }
    graph.width(container.clientWidth).height(container.clientHeight).resumeAnimation();
    this.highlightOverviewSelection();
  },
  highlightOverviewSelection() {
    const graph = fgsOverview.graph;
    if (!graph) return;
    const selectedHandle = this.surfaceFocus?.handle || null;
    if (selectedHandle === fgsOverview.selection) return;
    fgsOverview.selection = selectedHandle;
    for (const node of graph.graphData().nodes) {
      const parts = node.__threeObj?.userData;
      if (!parts) continue;
      const selected = node.id === selectedHandle;
      parts.selected = selected;
      parts.ring.visible = selected;
      parts.targetScale = selected ? 1.24 : 1;
    }
    const touches = link => !!selectedHandle && (link.src === selectedHandle || link.dst === selectedHandle);
    graph
      .linkWidth(link => touches(link) ? 1.5 : link.rel === 'contains' ? 0.4 : SURFACE_PARTICLE_RELS.has(link.rel) ? 1.1 : 0.7)
      .linkDirectionalParticles(link => touches(link) ? 3 : SURFACE_PARTICLE_RELS.has(link.rel) ? 3 : 0);
  },
  focusOverviewNode(handle) {
    const focus = this.surfaceFocusOf(handle);
    if (!focus) return;
    // If the searched node was hidden by a status filter, switch back to 'all' so it is visible.
    if (this.surfaceStatusFilter !== 'all' && focus.status !== this.surfaceStatusFilter) {
      this.surfaceStatusFilter = 'all';
      this.renderOverview();
    }
    if (typeof this.clearSelection === 'function') this.clearSelection();
    this.surfaceFocus = focus;
    this.sideTab = 'detail';
    this.fgsPanelOpen = true;
    this.highlightOverviewSelection();
    const graph = fgsOverview.graph, node = graph?.graphData().nodes.find(n => n.id === handle);
    if (node && [node.x, node.y, node.z].every(Number.isFinite)) {
      const distance = 120, ratio = 1 + distance / Math.hypot(node.x, node.y, node.z || 1);
      graph.cameraPosition({ x: node.x * ratio, y: node.y * ratio, z: node.z * ratio }, { x: node.x, y: node.y, z: node.z }, 550);
    }
  },
  fitOverview() { fgsOverview.graph?.zoomToFit(450, 64); },
  freezeOverview() {
    this.overviewFrozen = !this.overviewFrozen;
    const graph = fgsOverview.graph;
    if (!graph) return;
    graph.controls().autoRotate = !this.overviewFrozen && this.overviewAutoRotate && fgsMotion();
    graph.cooldownTicks(this.overviewFrozen ? 0 : 120).d3ReheatSimulation();
  },
  toggleOverviewRotate() {
    this.overviewAutoRotate = !this.overviewAutoRotate;
    const graph = fgsOverview.graph;
    if (!graph) return;
    graph.controls().autoRotate = !this.overviewFrozen && this.overviewAutoRotate && fgsMotion();
  },
  pauseOverview() { fgsOverview.graph?.pauseAnimation(); },
  destroyOverview() {
    fgsOverview.observer?.disconnect();
    fgsOverview.graph?._destructor();
    fgsOverview.container?.replaceChildren();
    Object.assign(fgsOverview, { graph: null, container: null, observer: null, signature: '', selection: null, fitPending: false, born: new Map() });
    this.overviewQuery = '';
    this.overviewFrozen = false;
    this.overviewAutoRotate = true;
    this.surfaceStatusFilter = 'all';
    this.surfaceFocus = null;
  },
};
