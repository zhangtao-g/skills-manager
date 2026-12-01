import {
  clusterPalette, computeRadialLayout, createForceLayout, graphNodeRadius, MORANDI_SILK_PALETTE,
  type filterMemoryGraph, type MemoryGraph, type MemoryGraphCluster, type PositionedNode,
} from "./memoryGraph";

export type GraphPoint = { x: number; y: number };
type Viewport = { width: number; height: number };
type Camera = GraphPoint & { scale: number };
type FilteredGraph = ReturnType<typeof filterMemoryGraph>;
type SpriteHue = keyof typeof MORANDI_SILK_PALETTE | "crystal";
type Orb = { node: PositionedNode; radius: number; hue: SpriteHue; name: string };
type ActiveEdge = { from: PositionedNode; to: PositionedNode; warm: boolean };
type CrystalZone = GraphPoint & { crystalId: string; rx: number; ry: number };
type Cloud = { cluster: MemoryGraphCluster; x: number; y: number; rx: number; ry: number; title: string };
type CloudBounds = GraphPoint & { width: number; height: number };

const ROSE_GOLD = { mist: "216, 142, 125", pearl: "#d99b87", shade: "#935a56", speck: "#fff6e9", light: "#f3c9b8" };
const roseGold = (alpha: number) => `rgba(${ROSE_GOLD.mist}, ${alpha})`;
const CRYSTAL_TERRITORY = {
  center: roseGold(0.17), middle: roseGold(0.09), edge: roseGold(0),
  contour: roseGold(0.42), focusedContour: roseGold(0.68), dimmedContour: roseGold(0.16),
};
const MIN_CRYSTAL_RADIUS = 74;
const MAX_CRYSTAL_RADIUS = 265;
const CRYSTAL_PADDING = 44;
const PEARL_LIGHT = { speck: "#fffdfa", light: "#f3edf0", outline: "rgba(255, 255, 255, 0.48)" };
const GLINT = { center: "rgba(255, 255, 255, 0.94)", edge: "rgba(255, 255, 255, 0)" };
const WARM_EDGE = "#bc7a71";
const SPRITE_SIZE = 48;
const SPRITE_CORE = 17;
const MIN_HEAT = 0.015;
export const MIN_GRAPH_ZOOM = 0.02;
export const MAX_GRAPH_ZOOM = 3.2;

export const graphBackdrop = "radial-gradient(ellipse at 48% 46%, var(--color-surface) 0%, transparent 80%), " +
  "radial-gradient(circle, var(--color-border-subtle) 0.8px, transparent 1px)";
export const graphSwatch = (palette?: string) => MORANDI_SILK_PALETTE[clusterPalette(palette)].pearl;
export const crystalSwatch = ROSE_GOLD.pearl;
export const crystalTerritorySwatch = { backgroundColor: CRYSTAL_TERRITORY.center, borderColor: CRYSTAL_TERRITORY.contour };

function fitCamera(orbs: Orb[], { width, height }: Viewport): Camera {
  if (!orbs.length) return { x: 0, y: 0, scale: 1 };
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  for (const { node, radius } of orbs) {
    left = Math.min(left, node.x - radius);
    right = Math.max(right, node.x + radius);
    top = Math.min(top, node.y - radius);
    bottom = Math.max(bottom, node.y + radius);
  }
  const paddingX = Math.max(220, Math.min(380, width * 0.24));
  const paddingY = Math.max(220, Math.min(340, height * 0.25));
  const insetX = Math.min(paddingX, width * 0.5);
  const insetY = Math.min(paddingY, height * 0.65);
  const scale = Math.max(MIN_GRAPH_ZOOM, Math.min(1.05,
    (width - insetX) / (right - left), (height - insetY) / (bottom - top)));
  // Reserve more room above the graph for the search and filter controls.
  return { x: -(left + right) * scale / 2, y: insetY / 6 - (top + bottom) * scale / 2, scale };
}

function makeSprite(hue: SpriteHue) {
  const image = document.createElement("canvas");
  image.width = image.height = SPRITE_SIZE;
  const ctx = image.getContext("2d")!;
  const center = SPRITE_SIZE / 2;
  const crystal = hue === "crystal";
  const colors = crystal ? ROSE_GOLD : MORANDI_SILK_PALETTE[hue];
  if (crystal) {
    const glow = ctx.createRadialGradient(center, center, 10, center, center, center);
    glow.addColorStop(0, "rgba(" + colors.mist + ", 0.35)");
    glow.addColorStop(1, "rgba(" + colors.mist + ", 0)");
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, SPRITE_SIZE, SPRITE_SIZE);
  }
  const body = ctx.createRadialGradient(18, 16, 0.5, 25, 26, 19);
  const light = crystal ? ROSE_GOLD : PEARL_LIGHT;
  body.addColorStop(0, light.speck);
  body.addColorStop(0.26, light.light);
  body.addColorStop(0.64, colors.pearl);
  body.addColorStop(1, colors.shade);
  ctx.beginPath();
  ctx.arc(center, center, SPRITE_CORE, 0, Math.PI * 2);
  ctx.fillStyle = body;
  ctx.fill();
  ctx.strokeStyle = crystal ? colors.pearl : PEARL_LIGHT.outline;
  ctx.lineWidth = 0.8;
  ctx.stroke();

  const glint = ctx.createRadialGradient(17, 15, 0, 17, 15, crystal ? 5.5 : 4.5);
  glint.addColorStop(0, GLINT.center);
  glint.addColorStop(1, GLINT.edge);
  ctx.fillStyle = glint;
  ctx.fillRect(10, 8, 14, 14);
  return image;
}

function buildClouds(orbs: Orb[], clusters: MemoryGraphCluster[], labels: ReadonlyMap<string, string>): Cloud[] {
  const extents = new Map<string, { left: number; right: number; top: number; bottom: number }>();
  for (const { node: { cluster, x, y } } of orbs) {
    if (!cluster) continue;
    const extent = extents.get(cluster);
    if (extent) {
      extent.left = Math.min(extent.left, x);
      extent.right = Math.max(extent.right, x);
      extent.top = Math.min(extent.top, y);
      extent.bottom = Math.max(extent.bottom, y);
    } else extents.set(cluster, { left: x, right: x, top: y, bottom: y });
  }
  return clusters.flatMap((cluster) => {
    const extent = extents.get(cluster.id);
    if (!extent || !cluster.count) return [];
    return [{
      cluster, x: (extent.left + extent.right) / 2, y: (extent.top + extent.bottom) / 2,
      rx: (extent.right - extent.left) / 2 + 92, ry: (extent.bottom - extent.top) / 2 + 80,
      title: labels.get(cluster.id) ?? cluster.label,
    }];
  });
}

function buildCrystalZones(orbs: Orb[], edges: ActiveEdge[]): CrystalZone[] {
  const cores = new Map<string, { node: PositionedNode; left: number; right: number; top: number; bottom: number }>();
  for (const { node } of orbs) {
    if (node.kind === "crystal") cores.set(node.id, { node, left: node.x, right: node.x, top: node.y, bottom: node.y });
  }
  if (!cores.size) return [];

  const include = (crystalId: string, { x, y }: PositionedNode) => {
    const core = cores.get(crystalId);
    if (!core || Math.hypot(x - core.node.x, y - core.node.y) > MAX_CRYSTAL_RADIUS - CRYSTAL_PADDING) return;
    core.left = Math.min(core.left, x);
    core.right = Math.max(core.right, x);
    core.top = Math.min(core.top, y);
    core.bottom = Math.max(core.bottom, y);
  };
  for (const { from, to, warm } of edges) {
    if (!warm) continue;
    include(from.id, to);
    include(to.id, from);
  }

  // The diagonal of the evidence bounds fits inside the ellipse with room for the veil to fade.
  const radius = (span: number) => Math.max(MIN_CRYSTAL_RADIUS, Math.min(MAX_CRYSTAL_RADIUS, span * Math.SQRT1_2 + CRYSTAL_PADDING));
  return Array.from(cores, ([crystalId, { left, right, top, bottom }]) => ({
    crystalId, x: (left + right) / 2, y: (top + bottom) / 2,
    rx: radius(right - left), ry: radius(bottom - top),
  }));
}

const lobes = [
  { x: 0, y: 0, size: 1, alpha: 0.09 },
  { x: -0.46, y: -0.18, size: 0.68, alpha: 0.07 },
  { x: 0.48, y: 0.18, size: 0.65, alpha: 0.07 },
  { x: 0.1, y: -0.35, size: 0.62, alpha: 0.05 },
];

function paintCloudLayer(layer: HTMLCanvasElement, clouds: Cloud[], zones: CrystalZone[], canvas: HTMLCanvasElement, dpr: number): CloudBounds | undefined {
  if (!clouds.length && !zones.length) {
    layer.width = layer.height = 0;
    return;
  }
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  for (const { x, y, rx, ry } of clouds) {
    left = Math.min(left, x - rx * 1.2);
    right = Math.max(right, x + rx * 1.2);
    top = Math.min(top, y - ry * 1.1);
    bottom = Math.max(bottom, y + ry * 1.1);
  }
  for (const { x, y, rx, ry } of zones) {
    left = Math.min(left, x - rx);
    right = Math.max(right, x + rx);
    top = Math.min(top, y - ry);
    bottom = Math.max(bottom, y + ry);
  }
  // Keep the cached bitmap within one viewport's pixel budget, even for a very wide graph.
  const width = right - left;
  const height = bottom - top;
  const scale = Math.min(dpr, canvas.width / width, canvas.height / height);
  layer.width = Math.max(1, Math.floor(width * scale));
  layer.height = Math.max(1, Math.floor(height * scale));
  const ctx = layer.getContext("2d")!;
  ctx.setTransform(layer.width / width, 0, 0, layer.height / height, -left * layer.width / width, -top * layer.height / height);
  ctx.globalAlpha = zones.length ? 0.82 : 1;
  for (const { cluster, x, y, rx, ry } of clouds) {
    const { mist } = MORANDI_SILK_PALETTE[clusterPalette(cluster.palette)];
    for (const lobe of lobes) {
      ctx.save();
      ctx.translate(x + rx * lobe.x, y + ry * lobe.y);
      ctx.scale(rx * lobe.size, ry * lobe.size);
      const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
      gradient.addColorStop(0, "rgba(" + mist + ", " + lobe.alpha + ")");
      gradient.addColorStop(0.53, "rgba(" + mist + ", " + lobe.alpha * 0.54 + ")");
      gradient.addColorStop(1, "rgba(" + mist + ", 0)");
      ctx.fillStyle = gradient;
      ctx.fillRect(-1, -1, 2, 2);
      ctx.restore();
    }
  }
  ctx.globalAlpha = 1;
  for (const { x, y, rx, ry } of zones) {
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(rx, ry);
    const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    gradient.addColorStop(0, CRYSTAL_TERRITORY.center);
    gradient.addColorStop(0.53, CRYSTAL_TERRITORY.middle);
    gradient.addColorStop(1, CRYSTAL_TERRITORY.edge);
    ctx.fillStyle = gradient;
    ctx.fillRect(-1, -1, 2, 2);
    ctx.restore();
  }
  return { x: left, y: top, width, height };
}

function themeColors(canvas: HTMLCanvasElement) {
  const style = getComputedStyle(canvas);
  return {
    text: style.getPropertyValue("--color-text-primary").trim() || "#18181b",
    muted: style.getPropertyValue("--color-text-muted").trim() || "#71717a",
    surface: style.getPropertyValue("--color-surface").trim() || "#ffffff",
  };
}

export function createMemoryGraphCanvas(canvas: HTMLCanvasElement, graph: MemoryGraph, force: boolean, onZoom: (value: number) => void) {
  const ctx = canvas.getContext("2d");
  const layer = document.createElement("canvas");
  layer.width = layer.height = 0;
  const sprites = new Map<SpriteHue, HTMLCanvasElement>();
  const nodes = computeRadialLayout(graph.nodes, graph.edges, 0, 0);
  const simulate = force && ctx ? createForceLayout(nodes, graph.edges, 0, 0) : undefined;
  const clusterHues = new Map(graph.clusters.map(({ id, palette }) => [id, clusterPalette(palette)]));
  const orbs = new Map(nodes.map((node): [string, Orb] => [node.id, {
    node, radius: graphNodeRadius(node), name: node.label,
    hue: node.kind === "crystal" ? "crystal" : clusterHues.get(node.cluster ?? "") ?? "slate",
  }]));
  let viewport = { width: 960, height: 560 };
  let dpr = 1;
  let camera: Camera = { x: 0, y: 0, scale: 1 };
  let motion: { from: Camera; target: PositionedNode; start?: number } | undefined;
  let lastPercent: number | undefined;
  let heat = simulate ? 1 : 0;
  let dragged = false;
  let frame: number | undefined;
  let cloudDirty = true;
  let clouds: Cloud[] = [];
  let cloudBounds: CloudBounds | undefined;
  let showCrystalMask = true;
  let crystalZones: CrystalZone[] = [];
  let activeOrbs: Orb[] = [];
  let labelOrbs: Orb[] = [];
  let activeEdges: ActiveEdge[] = [];
  let filter: FilteredGraph | undefined;
  let focus = new Set<string>();
  let neighbors = new Set<string>();
  let colors = themeColors(canvas);
  let names: ReadonlyMap<string, string> | undefined;
  let labels: ReadonlyMap<string, string> = new Map();
  let initialFit = true;
  let userAdjusted = false;
  const schedule = () => { frame ??= requestAnimationFrame(tick); };
  const assignCamera = (next: Camera) => {
    camera = next;
    const percent = Math.round(next.scale * 100);
    if (lastPercent !== percent) {
      lastPercent = percent;
      onZoom(percent);
    }
  };

  function paint() {
    if (!ctx) return;
    if (cloudDirty) {
      clouds = buildClouds(activeOrbs, graph.clusters, labels);
      crystalZones = showCrystalMask ? buildCrystalZones(activeOrbs, activeEdges) : [];
      cloudBounds = paintCloudLayer(layer, clouds, crystalZones, canvas, dpr);
      cloudDirty = false;
    }
    const { width, height } = viewport;
    const tx = width / 2 + camera.x, ty = height / 2 + camera.y;
    const scale = camera.scale;
    ctx.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.globalAlpha = 1;
    if (cloudBounds) {
      const { x, y, width, height } = cloudBounds;
      ctx.drawImage(layer, tx + x * scale, ty + y * scale, width * scale, height * scale);
    }
    if (crystalZones.length) {
      ctx.save();
      ctx.setLineDash([5, 4]);
      ctx.lineWidth = 1.1;
      for (const zone of crystalZones) {
        const x = tx + zone.x * scale, y = ty + zone.y * scale;
        const rx = zone.rx * scale, ry = zone.ry * scale;
        if (x + rx < 0 || x - rx > width || y + ry < 0 || y - ry > height) continue;
        ctx.strokeStyle = focus.has(zone.crystalId) ? CRYSTAL_TERRITORY.focusedContour
          : focus.size && !neighbors.has(zone.crystalId) ? CRYSTAL_TERRITORY.dimmedContour : CRYSTAL_TERRITORY.contour;
        ctx.beginPath();
        ctx.ellipse(x, y, rx, ry, 0, 0, 2 * Math.PI);
        ctx.stroke();
      }
      ctx.restore();
    }
    for (const lit of [false, true]) {
      if (lit && !focus.size) break;
      ctx.globalAlpha = lit ? 0.92 : focus.size ? 0.08 : 0.2;
      ctx.lineWidth = lit ? 1.4 : 0.6;
      for (const warm of [false, true]) {
        ctx.beginPath();
        ctx.strokeStyle = warm ? WARM_EDGE : lit ? colors.text : colors.muted;
        for (const edge of activeEdges) {
          if (edge.warm !== warm || (focus.has(edge.from.id) || focus.has(edge.to.id)) !== lit) continue;
          const x1 = tx + edge.from.x * scale, x2 = tx + edge.to.x * scale;
          const y1 = ty + edge.from.y * scale, y2 = ty + edge.to.y * scale;
          if ((x1 < 0 && x2 < 0) || (x1 > width && x2 > width) || (y1 < 0 && y2 < 0) || (y1 > height && y2 > height)) continue;
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
        }
        ctx.stroke();
      }
    }

    for (const { node, radius, hue } of activeOrbs) {
      const x = tx + node.x * scale, y = ty + node.y * scale;
      const r = Math.max(node.kind === "crystal" ? 3 : 1.35, radius * scale);
      const drawRadius = r * SPRITE_SIZE / (2 * SPRITE_CORE);
      if (x + drawRadius < 0 || x - drawRadius > width || y + drawRadius < 0 || y - drawRadius > height) continue;
      const active = focus.has(node.id);
      ctx.globalAlpha = focus.size && !active && !neighbors.has(node.id) && !filter?.matches.has(node.id) ? 0.32 : 1;
      if (active) {
        ctx.beginPath();
        ctx.arc(x, y, r + 4, 0, 2 * Math.PI);
        ctx.strokeStyle = hue === "crystal" ? crystalSwatch : graphSwatch(hue);
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
      ctx.drawImage(sprites.get(hue)!, x - drawRadius, y - drawRadius, drawRadius * 2, drawRadius * 2);
    }

    ctx.globalAlpha = 1;
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.lineJoin = "round";
    ctx.lineWidth = 3;
    ctx.strokeStyle = colors.surface;
    const occupied: { left: number; top: number; right: number; bottom: number }[] = [];
    const overlapsLabel = (left: number, top: number, right: number, bottom: number) => occupied.some((box) =>
      right + 8 > box.left && left - 8 < box.right && bottom + 6 > box.top && top - 6 < box.bottom);
    const maxLabelWidth = 152;
    for (const { node, radius, name } of labelOrbs) {
      const focused = focus.has(node.id);
      const strong = focused || node.kind === "crystal" || filter?.matches.has(node.id);
      if (!strong && !neighbors.has(node.id) && scale < 1.35) continue;
      const x = tx + node.x * scale, y = ty + node.y * scale + Math.max(3, radius * scale) + 5;
      if (x < -maxLabelWidth / 2 || x > width + maxLabelWidth / 2 || y < -14 || y > height) continue;
      ctx.font = (strong ? 600 : 400) + " 11px system-ui, sans-serif";
      const half = Math.min(maxLabelWidth, ctx.measureText(name).width) / 2;
      const left = x - half, right = x + half, bottom = y + 14;
      if (right < 0 || left > width || (!focused && overlapsLabel(left, y, right, bottom))) continue;
      occupied.push({ left, top: y, right, bottom });
      ctx.fillStyle = strong ? colors.text : colors.muted;
      ctx.strokeText(name, x, y, maxLabelWidth);
      ctx.fillText(name, x, y, maxLabelWidth);
    }

    ctx.font = "600 11px system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.lineWidth = 1;
    for (const cloud of clouds) {
      const x = tx + cloud.x * scale, y = ty + cloud.y * scale;
      if (x + cloud.rx * scale < 0 || x - cloud.rx * scale > width || y + cloud.ry * scale < 0 || y - cloud.ry * scale > height) continue;
      const w = Math.min(160, ctx.measureText(cloud.title).width) + 31;
      const left = Math.max(6, Math.min(width - w - 6, x - w / 2));
      const top = [y - cloud.ry * scale - 23, y + cloud.ry * scale].find((candidate) =>
        candidate >= 8 && candidate + 23 <= height - 8 && !overlapsLabel(left, candidate, left + w, candidate + 23));
      if (top === undefined) continue;
      occupied.push({ left, top, right: left + w, bottom: top + 23 });
      const swatch = graphSwatch(cloud.cluster.palette);
      ctx.beginPath();
      ctx.arc(left + w - 11.5, top + 11.5, 11.5, -Math.PI / 2, Math.PI / 2);
      ctx.arc(left + 11.5, top + 11.5, 11.5, Math.PI / 2, Math.PI * 1.5);
      ctx.closePath();
      ctx.globalAlpha = 0.88;
      ctx.fillStyle = colors.surface;
      ctx.fill();
      ctx.globalAlpha = 0.54;
      ctx.strokeStyle = swatch;
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.arc(left + 12, top + 11.5, 3, 0, 2 * Math.PI);
      ctx.fillStyle = swatch;
      ctx.fill();
      ctx.fillStyle = colors.text;
      ctx.fillText(cloud.title, left + 22, top + 12, w - 30);
    }
  }

  function tick(time: number) {
    if (simulate && heat >= MIN_HEAT && !dragged) {
      simulate(heat);
      heat *= 0.96;
      if (heat < MIN_HEAT) cloudDirty = true;
    }
    if (motion) {
      motion.start ??= time;
      const progress = Math.min(1, (time - motion.start) / 280);
      const eased = 1 - (1 - progress) ** 3;
      const { from, target } = motion;
      const finalScale = Math.max(1, from.scale);
      assignCamera({
        x: from.x + (-target.x * finalScale - from.x) * eased,
        y: from.y + (-target.y * finalScale - from.y) * eased,
        scale: from.scale + (finalScale - from.scale) * eased,
      });
      if (progress === 1) motion = undefined;
    }
    paint();
    if (motion || (!dragged && heat >= MIN_HEAT)) frame = requestAnimationFrame(tick);
    else {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
    }
  }

  function resize() {
    const { clientWidth, clientHeight } = canvas;
    const width = clientWidth || viewport.width;
    const height = clientHeight || viewport.height;
    const sizeChanged = width !== viewport.width || height !== viewport.height;
    const rect = canvas.getBoundingClientRect();
    const zoom = rect.width ? rect.width / width : 1;
    const ratio = Math.min(2, (window.devicePixelRatio || 1) * zoom);
    const pixelsWide = Math.max(1, Math.round(width * ratio));
    const pixelsHigh = Math.max(1, Math.round(height * ratio));
    if (canvas.width !== pixelsWide || canvas.height !== pixelsHigh || sizeChanged) {
      viewport = { width, height };
      dpr = ratio;
      canvas.width = pixelsWide;
      canvas.height = pixelsHigh;
      cloudDirty = true;
      schedule();
    }
    if (!userAdjusted && filter && clientWidth && clientHeight && (initialFit || sizeChanged)) {
      assignCamera(fitCamera(activeOrbs, viewport));
      initialFit = false;
      schedule();
    }
  }

  return {
    setScene(
      next: FilteredGraph, focused: ReadonlySet<string>, nodeNames: ReadonlyMap<string, string>, clusterLabels: ReadonlyMap<string, string>,
      crystalMask = true,
    ) {
      if (showCrystalMask !== crystalMask) {
        showCrystalMask = crystalMask;
        cloudDirty = true;
      }
      if (names !== nodeNames) {
        names = nodeNames;
        for (const [id, orb] of orbs) orb.name = names.get(id) ?? orb.node.label;
      }
      if (labels !== clusterLabels) {
        labels = clusterLabels;
        for (const cloud of clouds) cloud.title = labels.get(cloud.cluster.id) ?? cloud.cluster.label;
      }
      if (next !== filter) {
        filter = next;
        activeOrbs = next.nodes.map(({ id }) => orbs.get(id)!).sort((a, b) => a.radius - b.radius);
        if (ctx) {
          for (const { hue } of activeOrbs) {
            if (!sprites.has(hue)) sprites.set(hue, makeSprite(hue));
          }
        }
        activeEdges = next.edges.map(({ source, target, kind }) => ({
          from: orbs.get(source)!.node, to: orbs.get(target)!.node, warm: kind === "crystal",
        }));
        cloudDirty = true;
      }
      focus = new Set(focused);
      const priority = (node: PositionedNode) => focus.has(node.id) ? 3 : next.matches.has(node.id) ? 2 : node.kind === "crystal" ? 1 : 0;
      labelOrbs = [...activeOrbs].sort((a, b) => priority(b.node) - priority(a.node) ||
        (b.node.level ?? 0) - (a.node.level ?? 0) || b.radius - a.radius);
      neighbors = new Set();
      for (const { from, to } of activeEdges) {
        if (focus.has(from.id)) neighbors.add(to.id);
        if (focus.has(to.id)) neighbors.add(from.id);
      }
      if (initialFit) resize();
      schedule();
    },
    resize,
    themeChanged() { colors = themeColors(canvas); schedule(); },
    point(clientX: number, clientY: number): GraphPoint {
      const rect = canvas.getBoundingClientRect();
      return {
        x: (clientX - rect.left) * (rect.width ? viewport.width / rect.width : 1) - viewport.width / 2,
        y: (clientY - rect.top) * (rect.height ? viewport.height / rect.height : 1) - viewport.height / 2,
      };
    },
    hit(point: GraphPoint) {
      for (let i = activeOrbs.length - 1; i >= 0; i--) {
        const { node, radius } = activeOrbs[i];
        const r = Math.max(5, radius * camera.scale + 2);
        if ((point.x - camera.x - node.x * camera.scale) ** 2 + (point.y - camera.y - node.y * camera.scale) ** 2 <= r * r) return node;
      }
    },
    get camera() { return camera; },
    stopCamera() { motion = undefined; },
    pan(x: number, y: number) {
      userAdjusted = true;
      motion = undefined;
      assignCamera({ x, y, scale: camera.scale });
      schedule();
    },
    zoom(factor: number, point: GraphPoint = { x: 0, y: 0 }) {
      userAdjusted = true;
      motion = undefined;
      const scale = Math.max(MIN_GRAPH_ZOOM, Math.min(MAX_GRAPH_ZOOM, camera.scale * factor));
      const ratio = scale / camera.scale;
      assignCamera({ scale, x: point.x - (point.x - camera.x) * ratio, y: point.y - (point.y - camera.y) * ratio });
      schedule();
    },
    fit() {
      userAdjusted = false;
      motion = undefined;
      assignCamera(fitCamera(activeOrbs, viewport));
      schedule();
    },
    jump(id: string) {
      const target = orbs.get(id)?.node;
      if (!target) return;
      userAdjusted = true;
      if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        const scale = Math.max(1, camera.scale);
        assignCamera({ x: -target.x * scale, y: -target.y * scale, scale });
      } else motion = { from: camera, target };
      schedule();
    },
    drag(node: PositionedNode, x: number, y: number) {
      userAdjusted = true;
      dragged = true;
      node.x = node.fx = x;
      node.y = node.fy = y;
      node.vx = node.vy = 0;
      schedule();
    },
    finishDrag() {
      dragged = false;
      if (simulate) heat = Math.max(heat, 0.36);
      else cloudDirty = true;
      schedule();
    },
    release(node: PositionedNode) {
      if (node.fx === undefined && node.fy === undefined) return;
      delete node.fx;
      delete node.fy;
      if (simulate) heat = Math.max(heat, 0.36);
      schedule();
    },
    dispose() {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      canvas.width = canvas.height = layer.width = layer.height = 0;
      for (const sprite of sprites.values()) sprite.width = sprite.height = 0;
      sprites.clear();
    },
  };
}
