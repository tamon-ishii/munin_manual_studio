import {
  cleanOutlineNodeStyle,
  hasOutlineAppearanceStyle,
  mergeOutlineAppearanceKeepingPos,
  OUTLINE_KIND_LABELS,
  OUTLINE_STATUS_LABELS,
  type OutlineDocumentData,
  type OutlineNodeItem,
  type OutlineNodeKind,
  type OutlineNodeSize,
  type OutlineNodeStatus,
  type OutlineNodeStyle,
} from "./outlineHelpers";

export type OutlineMapLayoutMode = "right" | "balanced" | "free";

export interface OutlineMapTagDef {
  id: string;
  icon: string;
  label: string;
}

export const OUTLINE_MAP_TAGS: OutlineMapTagDef[] = [
  { id: "important", icon: "★", label: "重要" },
  { id: "screenshot", icon: "📷", label: "スクショ要" },
  { id: "check", icon: "?", label: "要確認" },
  { id: "updated", icon: "NEW", label: "更新" },
  { id: "warning", icon: "!", label: "注意" },
];

export interface OutlineMapCallbacks {
  getDoc: () => OutlineDocumentData;
  getVisibleTopNodes: () => OutlineNodeItem[];
  onTitleChange: (nodeId: string, title: string) => void;
  onNoteChange: (nodeId: string, note: string) => void;
  onKindChange: (nodeId: string, kind: OutlineNodeKind) => void;
  onStatusChange: (nodeId: string, status: OutlineNodeStatus) => void;
  onStyleChange: (nodeId: string, style: OutlineNodeStyle | undefined) => void;
  onRootTitleChange?: (title: string) => void;
  onRootStyleChange?: (style: OutlineNodeStyle | undefined) => void;
  onBatchStyleChange: (nodeIds: string[], patch: Partial<OutlineNodeStyle> | null) => void;
  onApplySubtreeColors: (nodeId: string) => void;
  onApplyKindStyle?: (kind: OutlineNodeKind, style: OutlineNodeStyle | undefined) => void;
  onApplyAllKindStyles?: (
    styles: Partial<Record<OutlineNodeKind | "root", OutlineNodeStyle | undefined>>,
  ) => void;
  onToggleTag: (nodeIds: string[], tagId: string) => void;
  onToggleCollapse: (nodeId: string) => void;
  onAddChild: (parentId: string) => void;
  onAddSibling: (nodeId: string) => void;
  onAddTopNode: (kind: "section" | "page") => void;
  onDeleteNodes: (nodeIds: string[]) => void;
  onMoveNode: (sourceId: string, targetId: string, position: "before" | "inside" | "after") => void;
  onMoveNodes?: (sourceIds: string[], targetId: string, position: "before" | "inside" | "after") => void;
  onMoveToRoot?: (sourceId: string) => void;
  onMoveNodesToRoot?: (sourceIds: string[]) => void;
  onFreeMoveNode?: (nodeId: string, x: number, y: number) => void;
  onFreeMoveNodes?: (moves: Array<{ id: string; x: number; y: number }>) => void;
  onFreeMoveRoot?: (x: number, y: number) => void;
  onResetFreePositions?: () => void;
  onAiCreatePages?: () => void;
  onAiExpandNode?: (nodeId: string) => void;
  onReportStatus?: (message: string, isError?: boolean) => void;
}

interface LayoutNode {
  id: string;
  isRoot?: boolean;
  side: "center" | "right" | "left";
  item?: OutlineNodeItem;
  depth: number;
  insidePage: boolean;
  ownerPagePath: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  hiddenChildCount: number;
  children: LayoutNode[];
}

const ROOT_NODE_ID = "__outline_map_root__";
const STORAGE_KEY_MAP_LAYOUT = "munin.outline.mapLayout";

// Layout & geometry constants
const H_GAP = 54;
const V_GAP = 14;
const PAD_X = 36;
const PAD_Y = 32;
const MIN_FREE_COORD = 16;
const CANVAS_MIN_WIDTH = 640;
const CANVAS_MIN_HEIGHT = 360;
const CANVAS_EXTRA_PAD_TREE = 40;
const CANVAS_EXTRA_PAD_FREE = 200;

const ROOT_WIDTH_BY_SIZE: Record<OutlineNodeSize, number> = { sm: 176, md: 204, lg: 268 };
const ROOT_BASE_HEIGHT_BY_SIZE: Record<OutlineNodeSize, number> = { sm: 54, md: 64, lg: 76 };
const CARD_WIDTH_BY_SIZE: Record<OutlineNodeSize, number> = { sm: 192, md: 228, lg: 284 };
const CARD_BASE_HEIGHT_BY_SIZE: Record<OutlineNodeSize, number> = { sm: 50, md: 58, lg: 66 };
const CHARS_PER_LINE_BY_SIZE: Record<OutlineNodeSize, number> = { sm: 12, md: 15, lg: 20 };
const TITLE_WRAP_BONUS_DEFAULT = 16;
const TITLE_WRAP_BONUS_LG = 22;
const FONT_LG_HEIGHT_BONUS = 10;
const NOTE_HEIGHT_BONUS = 16;
const TAGS_HEIGHT_BONUS = 20;

// Interaction & rendering constants
const ZOOM_MIN = 0.45;
const ZOOM_MAX = 1.6;
const ZOOM_STEP_BTN = 0.15;
const ZOOM_STEP_WHEEL = 0.1;
const FIT_VIEWPORT_PAD = 24;
const FIT_MIN_WIDTH = 320;
const FIT_MIN_HEIGHT = 240;
const DRAG_THRESHOLD_PX = 5;
const FREE_DRAG_THRESHOLD_PX = 4;
const GHOST_OFFSET_PX = 12;
const DROP_ZONE_BEFORE_RATIO = 0.28;
const DROP_ZONE_AFTER_RATIO = 0.72;
const BEZIER_CONTROL_RATIO_TREE = 0.52;
const BEZIER_CONTROL_RATIO_FREE = 0.5;
const MINIMAP_WIDTH = 160;
const MINIMAP_HEIGHT = 100;
const MINIMAP_PAD = 4;
const MINIMAP_MIN_VIEW_W = 12;
const MINIMAP_MIN_VIEW_H = 10;
const PNG_EXPORT_SCALE = 2;
const EXPORT_TITLE_MAX_LEN = 28;
const EXPORT_ROOT_TITLE_MAX_LEN = 22;
const EXPORT_SUB_MAX_LEN = 32;
const DEFAULT_PICKER_COLOR = "#3b82f6";
const CARD_BG_TINT_PCT = 22;
const ROOT_BG_TINT_PCT = 24;

const KIND_ACCENT_HEX: Record<OutlineNodeKind, string> = {
  section: "#6366f1",
  page: "#2563eb",
  heading: "#0d9488",
  point: "#d97706",
};

const ALL_KINDS: OutlineNodeKind[] = ["section", "page", "heading", "point"];

function rootWidthFor(style?: OutlineNodeStyle): number {
  return ROOT_WIDTH_BY_SIZE[style?.card_size || "md"];
}

function rootHeightFor(style?: OutlineNodeStyle): number {
  let h = ROOT_BASE_HEIGHT_BY_SIZE[style?.card_size || "md"];
  if (style?.font_size === "lg") h += FONT_LG_HEIGHT_BONUS;
  return h;
}

const BORDER_SWATCHES: Array<[string, string]> = [
  ["#3b82f6", "ブルー"],
  ["#6366f1", "インディゴ"],
  ["#14b8a6", "ティール"],
  ["#22c55e", "グリーン"],
  ["#f59e0b", "アンバー"],
  ["#ef4444", "レッド"],
  ["#a855f7", "パープル"],
];

const TEXT_SWATCHES: Array<[string, string]> = [
  ["#f8fafc", "ホワイト"],
  ["#1e293b", "スレート"],
  ["#60a5fa", "ブルー"],
  ["#4ade80", "グリーン"],
  ["#fbbf24", "アンバー"],
  ["#f87171", "レッド"],
  ["#c084fc", "パープル"],
];

const BG_SWATCHES: Array<[string, string]> = [
  ["#3b82f6", "ブルー系"],
  ["#14b8a6", "ティール系"],
  ["#22c55e", "グリーン系"],
  ["#f59e0b", "アンバー系"],
  ["#ef4444", "レッド系"],
  ["#a855f7", "パープル系"],
  ["#64748b", "スレート系"],
];

function cardWidthFor(item: OutlineNodeItem): number {
  return CARD_WIDTH_BY_SIZE[item.style?.card_size || "md"];
}

function estimateNodeHeight(item: OutlineNodeItem): number {
  const size: OutlineNodeSize = item.style?.card_size || "md";
  const charsPerLine = CHARS_PER_LINE_BY_SIZE[size];
  let h = CARD_BASE_HEIGHT_BY_SIZE[size];
  const titleLen = (item.title || "").length;
  if (titleLen > charsPerLine) {
    h += item.style?.font_size === "lg" ? TITLE_WRAP_BONUS_LG : TITLE_WRAP_BONUS_DEFAULT;
  }
  if (item.style?.font_size === "lg") h += FONT_LG_HEIGHT_BONUS;
  if (item.note) h += NOTE_HEIGHT_BONUS;
  if (Array.isArray(item.tags) && item.tags.length > 0) h += TAGS_HEIGHT_BONUS;
  return h;
}

function resetAppearanceOnly(current?: OutlineNodeStyle): OutlineNodeStyle | undefined {
  return mergeOutlineAppearanceKeepingPos(current, undefined);
}

function countAllDescendants(node: OutlineNodeItem): number {
  let total = node.children.length;
  for (const child of node.children) total += countAllDescendants(child);
  return total;
}

function buildLayoutTree(
  visibleTopNodes: OutlineNodeItem[],
  layoutMode: OutlineMapLayoutMode,
  rootStyle?: OutlineNodeStyle,
): { root: LayoutNode; canvasWidth: number; canvasHeight: number; allNodes: LayoutNode[] } {
  const buildChild = (
    item: OutlineNodeItem,
    depth: number,
    side: "right" | "left",
    insidePage: boolean,
    ownerPagePath: string | null,
  ): LayoutNode => {
    const nextInsidePage = insidePage || item.kind === "page" || Boolean(item.page);
    const nextOwnerPage = item.page || ownerPagePath;
    const collapsed = Boolean(item.collapsed);
    const children = collapsed
      ? []
      : item.children.map((c) => buildChild(c, depth + 1, side, nextInsidePage, nextOwnerPage));
    return {
      id: item.id,
      side,
      item,
      depth,
      insidePage,
      ownerPagePath: nextOwnerPage,
      x: 0,
      y: 0,
      width: cardWidthFor(item),
      height: estimateNodeHeight(item),
      hiddenChildCount: collapsed ? countAllDescendants(item) : 0,
      children,
    };
  };

  const splitIndex =
    layoutMode === "balanced" && visibleTopNodes.length >= 2
      ? Math.ceil(visibleTopNodes.length / 2)
      : visibleTopNodes.length;

  const rightChildren = visibleTopNodes
    .slice(0, splitIndex)
    .map((n) => buildChild(n, 1, "right", false, null));
  const leftChildren = visibleTopNodes
    .slice(splitIndex)
    .map((n) => buildChild(n, 1, "left", false, null));

  const root: LayoutNode = {
    id: ROOT_NODE_ID,
    isRoot: true,
    side: "center",
    depth: 0,
    insidePage: false,
    ownerPagePath: null,
    x: PAD_X,
    y: PAD_Y,
    width: rootWidthFor(rootStyle),
    height: rootHeightFor(rootStyle),
    hiddenChildCount: 0,
    children: [...rightChildren, ...leftChildren],
  };

  const subtreeHeight = new Map<LayoutNode, number>();
  const measureHeight = (node: LayoutNode): number => {
    if (node.children.length === 0) {
      subtreeHeight.set(node, node.height);
      return node.height;
    }
    let total = 0;
    for (let i = 0; i < node.children.length; i++) {
      if (i > 0) total += V_GAP;
      total += measureHeight(node.children[i]);
    }
    const h = Math.max(node.height, total);
    subtreeHeight.set(node, h);
    return h;
  };

  const measureBranchSpan = (nodes: LayoutNode[]): number => {
    let maxSpan = 0;
    const walk = (n: LayoutNode, acc: number) => {
      const next = acc + H_GAP + n.width;
      if (next > maxSpan) maxSpan = next;
      for (const c of n.children) walk(c, next);
    };
    for (const n of nodes) walk(n, 0);
    return maxSpan;
  };

  const measureGroupHeight = (nodes: LayoutNode[]): number => {
    if (nodes.length === 0) return 0;
    let total = 0;
    for (let i = 0; i < nodes.length; i++) {
      if (i > 0) total += V_GAP;
      total += measureHeight(nodes[i]);
    }
    return total;
  };

  const rightH = measureGroupHeight(rightChildren);
  const leftH = measureGroupHeight(leftChildren);
  const totalH = Math.max(root.height, rightH, leftH);
  const leftSpan = leftChildren.length > 0 ? measureBranchSpan(leftChildren) : 0;

  root.x = PAD_X + leftSpan;
  root.y = PAD_Y + (totalH - root.height) / 2;

  const assignBranch = (node: LayoutNode, anchorX: number, topY: number, dir: 1 | -1): void => {
    const myH = subtreeHeight.get(node) ?? node.height;
    node.x = dir === 1 ? anchorX : anchorX - node.width;
    node.y = topY + (myH - node.height) / 2;
    if (node.children.length === 0) return;
    const cTotal = measureGroupHeight(node.children);
    let curY = topY + (myH - cTotal) / 2;
    const nextAnchorX = dir === 1 ? node.x + node.width + H_GAP : node.x - H_GAP;
    for (const child of node.children) {
      const ch = subtreeHeight.get(child) ?? child.height;
      assignBranch(child, nextAnchorX, curY, dir);
      curY += ch + V_GAP;
    }
  };

  const assignGroup = (nodes: LayoutNode[], groupH: number, anchorX: number, dir: 1 | -1): void => {
    if (nodes.length === 0) return;
    let curY = PAD_Y + (totalH - groupH) / 2;
    for (const child of nodes) {
      const ch = subtreeHeight.get(child) ?? child.height;
      assignBranch(child, anchorX, curY, dir);
      curY += ch + V_GAP;
    }
  };

  assignGroup(rightChildren, rightH, root.x + root.width + H_GAP, 1);
  assignGroup(leftChildren, leftH, root.x - H_GAP, -1);

  const allNodes: LayoutNode[] = [];
  let maxX = root.x + root.width;
  let maxY = root.y + root.height;
  const collect = (n: LayoutNode) => {
    if (layoutMode === "free") {
      const style = n.isRoot ? rootStyle : n.item?.style;
      if (typeof style?.x === "number" && Number.isFinite(style.x)) {
        n.x = Math.max(MIN_FREE_COORD, style.x);
      }
      if (typeof style?.y === "number" && Number.isFinite(style.y)) {
        n.y = Math.max(MIN_FREE_COORD, style.y);
      }
    }
    allNodes.push(n);
    maxX = Math.max(maxX, n.x + n.width);
    maxY = Math.max(maxY, n.y + n.height);
    for (const c of n.children) collect(c);
  };
  collect(root);

  const extraPad = layoutMode === "free" ? CANVAS_EXTRA_PAD_FREE : CANVAS_EXTRA_PAD_TREE;
  return {
    root,
    canvasWidth: Math.max(maxX + PAD_X + extraPad, CANVAS_MIN_WIDTH),
    canvasHeight: Math.max(maxY + PAD_Y + extraPad, CANVAS_MIN_HEIGHT),
    allNodes,
  };
}

function kindLabel(item: OutlineNodeItem): string {
  return OUTLINE_KIND_LABELS[item.kind] || "サブトピック";
}

function kindAccentHex(kind: OutlineNodeKind): string {
  return KIND_ACCENT_HEX[kind];
}

function findNodeInList(nodes: OutlineNodeItem[], id: string): OutlineNodeItem | null {
  for (const n of nodes) {
    if (n.id === id) return n;
    const found = findNodeInList(n.children, id);
    if (found) return found;
  }
  return null;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function edgePathData(parent: LayoutNode, child: LayoutNode, isFree = false): string {
  if (isFree) {
    const pcx = parent.x + parent.width / 2;
    const pcy = parent.y + parent.height / 2;
    const ccx = child.x + child.width / 2;
    const ccy = child.y + child.height / 2;
    const dx = ccx - pcx;
    const dy = ccy - pcy;
    if (Math.abs(dx) >= Math.abs(dy)) {
      const goRight = dx >= 0;
      const x1 = goRight ? parent.x + parent.width : parent.x;
      const x2 = goRight ? child.x : child.x + child.width;
      const cx = x1 + (x2 - x1) * BEZIER_CONTROL_RATIO_FREE;
      return `M ${x1} ${pcy} C ${cx} ${pcy}, ${cx} ${ccy}, ${x2} ${ccy}`;
    }
    const goDown = dy >= 0;
    const y1 = goDown ? parent.y + parent.height : parent.y;
    const y2 = goDown ? child.y : child.y + child.height;
    const cy = y1 + (y2 - y1) * BEZIER_CONTROL_RATIO_FREE;
    return `M ${pcx} ${y1} C ${pcx} ${cy}, ${ccx} ${cy}, ${ccx} ${y2}`;
  }
  const isLeft = child.side === "left";
  const x1 = isLeft ? parent.x : parent.x + parent.width;
  const y1 = parent.y + parent.height / 2;
  const x2 = isLeft ? child.x + child.width : child.x;
  const y2 = child.y + child.height / 2;
  const cx = x1 + (x2 - x1) * BEZIER_CONTROL_RATIO_TREE;
  return `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`;
}

function safeExportFilename(title: string, ext: "svg" | "png"): string {
  const baseName = (title.trim() || "manual-map").replace(/[\\/:*?"<>|]+/g, "_");
  return `${baseName}.${ext}`;
}

function shouldIgnoreCardPointerDown(e: PointerEvent, card: HTMLElement): boolean {
  if (e.button !== 0) return true;
  const targetEl = e.target as HTMLElement;
  if (targetEl.closest("button, input, textarea, select")) return true;
  return Boolean(card.querySelector("input.outline-map-inline-input"));
}

function applyCardAppearance(
  card: HTMLElement,
  titleEl: HTMLElement,
  style: OutlineNodeStyle | undefined,
  bgTintPct: number,
  applyLeftBorder: boolean,
): void {
  if (!style) return;
  if (style.border_color) {
    card.style.borderColor = style.border_color;
    if (applyLeftBorder) card.style.borderLeftColor = style.border_color;
  }
  if (style.bg_color) {
    card.style.background = `color-mix(in srgb, ${style.bg_color} ${bgTintPct}%, var(--surface-raised, var(--surface-bg)))`;
  }
  if (style.text_color) {
    titleEl.style.color = style.text_color;
  }
}

export function buildExportSvg(
  root: LayoutNode,
  doc: OutlineDocumentData,
  canvasWidth: number,
  canvasHeight: number,
  isFree = false,
): string {
  const isLight = document.documentElement.dataset.theme === "light";
  const bgCanvas = isLight ? "#f8fafc" : "#0f172a";
  const cardBgDefault = isLight ? "#ffffff" : "#1e293b";
  const cardBorderDefault = isLight ? "#cbd5e1" : "#334155";
  const textDefault = isLight ? "#0f172a" : "#f1f5f9";
  const mutedDefault = isLight ? "#64748b" : "#94a3b8";
  const edgeDefault = isLight ? "#94a3b8" : "#64748b";

  const edges: string[] = [];
  const cards: string[] = [];

  const walk = (node: LayoutNode) => {
    for (const child of node.children) {
      const stroke = child.item?.style?.border_color || edgeDefault;
      edges.push(
        `<path d="${edgePathData(node, child, isFree)}" fill="none" stroke="${escapeXml(stroke)}" stroke-width="2" stroke-linecap="round"/>`,
      );
    }

    if (node.isRoot) {
      const title = escapeXml(doc.title.trim() || "無題のマニュアル");
      const rs = doc.root_style;
      const rootBorder = rs?.border_color || "#3b82f6";
      const rootFill = rs?.bg_color ? `${rs.bg_color}33` : isLight ? "#eff6ff" : "#1e3a5f";
      const rootText = rs?.text_color || textDefault;
      const rootFontSize = rs?.font_size === "lg" ? 18 : rs?.font_size === "sm" ? 12 : 14;
      cards.push(
        `<g>` +
          `<rect x="${node.x}" y="${node.y}" width="${node.width}" height="${node.height}" rx="9" fill="${cardBgDefault}" stroke="${escapeXml(rootBorder)}" stroke-width="1.5"/>` +
          `<rect x="${node.x}" y="${node.y}" width="${node.width}" height="${node.height}" rx="9" fill="${escapeXml(rootFill)}"/>` +
          `<text x="${node.x + 14}" y="${node.y + 22}" fill="${escapeXml(rootBorder)}" font-size="10" font-weight="700" font-family="system-ui, sans-serif">中心テーマ</text>` +
          `<text x="${node.x + 14}" y="${node.y + 46}" fill="${escapeXml(rootText)}" font-size="${rootFontSize}" font-weight="700" font-family="system-ui, sans-serif">${title.slice(0, EXPORT_ROOT_TITLE_MAX_LEN)}</text>` +
          `</g>`,
      );
    } else if (node.item) {
      const item = node.item;
      const accent = item.style?.border_color || kindAccentHex(item.kind);
      const border = item.style?.border_color || cardBorderDefault;
      const fill = item.style?.bg_color ? `${item.style.bg_color}29` : cardBgDefault;
      const titleColor = item.style?.text_color || textDefault;
      const fontSize =
        item.style?.font_size === "lg" ? 15 : item.style?.font_size === "sm" ? 11 : 12.5;
      const badge = escapeXml(kindLabel(item));
      const title = escapeXml((item.title.trim() || "(無題)").slice(0, EXPORT_TITLE_MAX_LEN));
      const sub = escapeXml((item.note || "").slice(0, EXPORT_SUB_MAX_LEN));
      const tagText = (item.tags || [])
        .map((id) => OUTLINE_MAP_TAGS.find((t) => t.id === id))
        .filter(Boolean)
        .map((t) => `${t!.icon}${t!.label}`)
        .join(" ");

      cards.push(
        `<g>` +
          `<rect x="${node.x}" y="${node.y}" width="${node.width}" height="${node.height}" rx="9" fill="${cardBgDefault}" stroke="${escapeXml(border)}" stroke-width="1.2"/>` +
          (item.style?.bg_color
            ? `<rect x="${node.x}" y="${node.y}" width="${node.width}" height="${node.height}" rx="9" fill="${escapeXml(fill)}"/>`
            : "") +
          `<rect x="${node.x}" y="${node.y}" width="4" height="${node.height}" rx="2" fill="${escapeXml(accent)}"/>` +
          `<text x="${node.x + 12}" y="${node.y + 18}" fill="${escapeXml(accent)}" font-size="10" font-weight="700" font-family="system-ui, sans-serif">${badge}</text>` +
          (tagText
            ? `<text x="${node.x + 62}" y="${node.y + 18}" fill="${mutedDefault}" font-size="9.5" font-family="system-ui, sans-serif">${escapeXml(tagText)}</text>`
            : "") +
          `<text x="${node.x + 12}" y="${node.y + 38}" fill="${escapeXml(titleColor)}" font-size="${fontSize}" font-weight="600" font-family="system-ui, sans-serif">${title}</text>` +
          (sub
            ? `<text x="${node.x + 12}" y="${node.y + node.height - 10}" fill="${mutedDefault}" font-size="10.5" font-family="system-ui, sans-serif">${sub}</text>`
            : "") +
          `</g>`,
      );
    }

    for (const child of node.children) walk(child);
  };
  walk(root);

  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" width="${canvasWidth}" height="${canvasHeight}" viewBox="0 0 ${canvasWidth} ${canvasHeight}">` +
    `<rect width="100%" height="100%" fill="${bgCanvas}"/>` +
    edges.join("") +
    cards.join("") +
    `</svg>`
  );
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export interface OutlineMindMapController {
  render: (host: HTMLElement) => void;
  getSelectedId: () => string | null;
  selectNode: (id: string | null) => void;
  fitToView: () => void;
  getLayoutMode: () => OutlineMapLayoutMode;
  buildCurrentSvg: () => string;
}

export function createOutlineMindMap(callbacks: OutlineMapCallbacks): OutlineMindMapController {
  let selectedIds = new Set<string>();
  let primarySelectedId: string | null = null;
  let zoom = 1;
  let layoutMode: OutlineMapLayoutMode = (() => {
    if (typeof localStorage === "undefined") return "right";
    const saved = localStorage.getItem(STORAGE_KEY_MAP_LAYOUT);
    if (saved === "balanced" || saved === "free") return saved;
    return "right";
  })();
  let lastViewport: HTMLElement | null = null;
  let savedScrollLeft = 0;
  let savedScrollTop = 0;
  let savedInspectorScrollTop = 0;
  let lastCanvasSize = { width: 800, height: 480 };
  let lastRootLayout: LayoutNode | null = null;
  let lastHost: HTMLElement | null = null;
  let lastOrderedIds: string[] = [];

  function clampZoom(z: number): number {
    return Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z)) * 100) / 100;
  }

  function applyZoom(stage: HTMLElement, zoomLabel: HTMLElement, syncMinimap?: () => void): void {
    stage.style.transform = `scale(${zoom})`;
    stage.style.width = `${lastCanvasSize.width}px`;
    stage.style.height = `${lastCanvasSize.height}px`;
    const sizer = stage.parentElement;
    if (sizer) {
      sizer.style.width = `${Math.ceil(lastCanvasSize.width * zoom)}px`;
      sizer.style.height = `${Math.ceil(lastCanvasSize.height * zoom)}px`;
    }
    zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
    syncMinimap?.();
  }

  function fitToView(): void {
    if (!lastViewport) return;
    const vw = Math.max(lastViewport.clientWidth - FIT_VIEWPORT_PAD, FIT_MIN_WIDTH);
    const vh = Math.max(lastViewport.clientHeight - FIT_VIEWPORT_PAD, FIT_MIN_HEIGHT);
    const ratio = Math.min(vw / lastCanvasSize.width, vh / lastCanvasSize.height, 1);
    zoom = clampZoom(ratio);
    const stage = lastViewport.querySelector<HTMLElement>(".outline-map-stage");
    const label = lastHost?.querySelector<HTMLElement>(".outline-map-zoom-label");
    if (stage && label) applyZoom(stage, label);
    lastViewport.scrollTo({ left: 0, top: 0 });
    savedScrollLeft = 0;
    savedScrollTop = 0;
    lastViewport.dispatchEvent(new Event("scroll"));
  }

  function buildAppearanceSection(
    activeStyle: OutlineNodeStyle,
    hasAnyStyle: boolean,
    onPatch: (patch: Partial<OutlineNodeStyle>) => void,
    onReset: () => void,
    onApplySubtree?: () => void,
    onApplySameKind?: () => void,
  ): HTMLElement {
    const details = document.createElement("details");
    details.className = "outline-map-style-section";
    details.open = true;

    const summary = document.createElement("summary");
    summary.className = "outline-map-style-header";
    const titleSpan = document.createElement("span");
    titleSpan.textContent = "外観";
    const headerBtns = document.createElement("span");
    headerBtns.className = "outline-map-style-header-btns";

    if (onApplySameKind) {
      const kindBtn = document.createElement("button");
      kindBtn.type = "button";
      kindBtn.id = "outline-map-apply-kind-btn";
      kindBtn.className = "outline-map-style-reset";
      kindBtn.textContent = "同種別へ";
      kindBtn.title = "このノードの色・サイズを同じ種別の全ノードへ一括適用";
      kindBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        onApplySameKind();
      };
      headerBtns.append(kindBtn);
    }

    if (onApplySubtree) {
      const subtreeBtn = document.createElement("button");
      subtreeBtn.type = "button";
      subtreeBtn.id = "outline-map-apply-subtree-btn";
      subtreeBtn.className = "outline-map-style-reset";
      subtreeBtn.textContent = "配下へ";
      subtreeBtn.title = "このノードの色（枠・背景・文字）を配下の全ノードに一括適用";
      subtreeBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        onApplySubtree();
      };
      headerBtns.append(subtreeBtn);
    }

    if (hasAnyStyle) {
      const resetStyleBtn = document.createElement("button");
      resetStyleBtn.type = "button";
      resetStyleBtn.id = "outline-map-style-reset";
      resetStyleBtn.className = "outline-map-style-reset";
      resetStyleBtn.textContent = "リセット";
      resetStyleBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        onReset();
      };
      headerBtns.append(resetStyleBtn);
    }
    summary.append(titleSpan, headerBtns);

    const body = document.createElement("div");
    body.className = "outline-map-style-body";

    const buildColorRow = (
      labelText: string,
      key: "border_color" | "bg_color" | "text_color",
      swatches: Array<[string, string]>,
      pickerId: string,
    ): HTMLElement => {
      const group = document.createElement("div");
      group.className = "outline-map-style-group";
      const lbl = document.createElement("div");
      lbl.className = "outline-map-style-label";
      lbl.textContent = labelText;
      const bar = document.createElement("div");
      bar.className = "outline-map-swatch-bar";

      const currentVal = activeStyle[key] || "";

      const noneBtn = document.createElement("button");
      noneBtn.type = "button";
      noneBtn.className = `outline-map-swatch is-none${!currentVal ? " is-active" : ""}`;
      noneBtn.title = "デフォルト";
      noneBtn.textContent = "×";
      noneBtn.onclick = () => onPatch({ [key]: undefined });
      bar.append(noneBtn);

      for (const [hex, name] of swatches) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `outline-map-swatch${
          currentVal.toLowerCase() === hex.toLowerCase() ? " is-active" : ""
        }`;
        btn.style.backgroundColor = hex;
        btn.title = name;
        btn.dataset.color = hex;
        btn.setAttribute("aria-label", `${labelText}: ${name}`);
        btn.onclick = () => onPatch({ [key]: hex });
        bar.append(btn);
      }

      const picker = document.createElement("input");
      picker.type = "color";
      picker.id = pickerId;
      picker.className = "outline-map-color-picker";
      picker.value = currentVal || DEFAULT_PICKER_COLOR;
      picker.title = `${labelText}をカスタム指定`;
      picker.onchange = () => onPatch({ [key]: picker.value });
      bar.append(picker);

      group.append(lbl, bar);
      return group;
    };

    const buildSizeRow = (
      labelText: string,
      key: "font_size" | "card_size",
      groupId: string,
    ): HTMLElement => {
      const group = document.createElement("div");
      group.className = "outline-map-style-group";
      const lbl = document.createElement("div");
      lbl.className = "outline-map-style-label";
      lbl.textContent = labelText;
      const seg = document.createElement("div");
      seg.id = groupId;
      seg.className = "outline-map-size-segment";
      const activeSize: OutlineNodeSize = activeStyle[key] || "md";
      const opts: Array<[OutlineNodeSize, string]> = [
        ["sm", "小"],
        ["md", "標準"],
        ["lg", "大"],
      ];
      for (const [val, text] of opts) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `outline-map-size-btn${activeSize === val ? " is-active" : ""}`;
        btn.dataset.size = val;
        btn.textContent = text;
        btn.onclick = () => onPatch({ [key]: val });
        seg.append(btn);
      }
      group.append(lbl, seg);
      return group;
    };

    const sizeRow = document.createElement("div");
    sizeRow.className = "outline-map-field-row";
    sizeRow.append(
      buildSizeRow("文字サイズ", "font_size", "outline-map-font-size"),
      buildSizeRow("カードサイズ", "card_size", "outline-map-card-size"),
    );

    body.append(
      buildColorRow("枠・線の色", "border_color", BORDER_SWATCHES, "outline-map-border-color"),
      buildColorRow("背景の色", "bg_color", BG_SWATCHES, "outline-map-bg-color"),
      buildColorRow("文字の色", "text_color", TEXT_SWATCHES, "outline-map-text-color"),
      sizeRow,
    );
    details.append(summary, body);
    return details;
  }

  function buildTagPicker(activeTags: Set<string>, onToggle: (tagId: string) => void): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "outline-map-tag-section";
    const lbl = document.createElement("div");
    lbl.className = "outline-map-style-label";
    lbl.textContent = "ラベル・アイコン";
    const bar = document.createElement("div");
    bar.className = "outline-map-tag-bar";
    for (const def of OUTLINE_MAP_TAGS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `outline-map-tag-toggle is-tag-${def.id}${
        activeTags.has(def.id) ? " is-active" : ""
      }`;
      btn.dataset.tagId = def.id;
      btn.textContent = `${def.icon} ${def.label}`;
      btn.onclick = () => onToggle(def.id);
      bar.append(btn);
    }
    wrap.append(lbl, bar);
    return wrap;
  }

  function createInspectorHead(badgeText: string, badgeKind: string): HTMLElement {
    const head = document.createElement("div");
    head.className = "outline-map-inspector-head";
    const badge = document.createElement("span");
    badge.className = `outline-map-kind-badge is-${badgeKind}`;
    badge.textContent = badgeText;
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "outline-compact-icon-btn";
    closeBtn.textContent = "×";
    closeBtn.title = "選択を解除";
    closeBtn.onclick = () => {
      selectedIds.clear();
      primarySelectedId = null;
      if (lastHost) render(lastHost);
    };
    head.append(badge, closeBtn);
    return head;
  }

  function createTopNodeActionButtons(includeAiButtonId: boolean): HTMLElement[] {
    const addSection = document.createElement("button");
    addSection.type = "button";
    addSection.textContent = "＋ テーマ追加";
    addSection.onclick = () => callbacks.onAddTopNode("section");
    const addTopic = document.createElement("button");
    addTopic.type = "button";
    addTopic.textContent = "＋ トピック追加";
    addTopic.onclick = () => callbacks.onAddTopNode("page");
    const buttons: HTMLElement[] = [addSection, addTopic];
    if (callbacks.onAiCreatePages) {
      const aiBtn = document.createElement("button");
      aiBtn.type = "button";
      if (includeAiButtonId) aiBtn.id = "outline-map-ai-pages-btn";
      aiBtn.className = "primary";
      aiBtn.textContent = "AIでページ作成…";
      aiBtn.title = "マインドマップの思考整理を元にAIがページ構成・原稿を作成します";
      aiBtn.onclick = () => callbacks.onAiCreatePages?.();
      buttons.push(aiBtn);
    }
    return buttons;
  }

  function renderInspector(
    panel: HTMLElement,
    doc: OutlineDocumentData,
  ): void {
    panel.replaceChildren();

    // Multi-selection batch editor
    if (selectedIds.size > 1) {
      const ids = [...selectedIds];
      const head = document.createElement("div");
      head.className = "outline-map-inspector-head";
      const badge = document.createElement("span");
      badge.id = "outline-map-multi-badge";
      badge.className = "outline-map-kind-badge is-section";
      badge.textContent = `${ids.length}件を選択中`;
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "outline-map-style-reset";
      clearBtn.textContent = "選択解除";
      clearBtn.onclick = () => {
        selectedIds.clear();
        primarySelectedId = null;
        if (lastHost) render(lastHost);
      };
      head.append(badge, clearBtn);

      const batchActions = document.createElement("div");
      batchActions.className = "outline-map-top-actions";
      const delAllBtn = document.createElement("button");
      delAllBtn.type = "button";
      delAllBtn.id = "outline-map-delete-batch-btn";
      delAllBtn.className = "danger-btn";
      delAllBtn.textContent = `${ids.length}件を削除`;
      delAllBtn.onclick = () => callbacks.onDeleteNodes(ids);
      batchActions.append(delAllBtn);

      const commonTags = new Set<string>();
      const firstItem = findNodeInList(doc.nodes, ids[0]);
      for (const t of firstItem?.tags || []) commonTags.add(t);

      const tagPicker = buildTagPicker(commonTags, (tagId) => callbacks.onToggleTag(ids, tagId));
      const styleSection = buildAppearanceSection(
        firstItem?.style || {},
        true,
        (patch) => callbacks.onBatchStyleChange(ids, patch),
        () => callbacks.onBatchStyleChange(ids, null),
      );

      const hint = document.createElement("p");
      hint.className = "muted outline-map-multi-hint";
      hint.textContent = "選択中の全カードへ色・サイズ・ラベルを一括適用します。";

      panel.append(head, batchActions, hint, tagPicker, styleSection);
      return;
    }

    // Root node inspector
    if (primarySelectedId === ROOT_NODE_ID && selectedIds.size <= 1) {
      const head = createInspectorHead("中心テーマ", "page");
      const topActions = document.createElement("div");
      topActions.className = "outline-map-top-actions";
      topActions.append(...createTopNodeActionButtons(true));

      const titleLabel = document.createElement("label");
      titleLabel.className = "outline-map-field";
      titleLabel.textContent = "中心テーマ名";
      const titleInput = document.createElement("input");
      titleInput.id = "outline-map-inspector-title";
      titleInput.type = "text";
      titleInput.value = doc.title;
      titleInput.placeholder = "無題のマニュアル";
      titleInput.oninput = () => {
        callbacks.onRootTitleChange?.(titleInput.value);
        const rootTitleEl = lastHost?.querySelector<HTMLElement>(
          ".outline-map-card.is-root .outline-map-root-title",
        );
        if (rootTitleEl) rootTitleEl.textContent = titleInput.value.trim() || "無題のマニュアル";
      };
      titleLabel.append(titleInput);

      const currentStyle: OutlineNodeStyle = { ...(doc.root_style || {}) };
      const styleSection = buildAppearanceSection(
        currentStyle,
        hasOutlineAppearanceStyle(doc.root_style),
        (patch) => callbacks.onRootStyleChange?.(cleanOutlineNodeStyle({ ...currentStyle, ...patch })),
        () => callbacks.onRootStyleChange?.(resetAppearanceOnly(doc.root_style)),
      );

      panel.append(head, topActions, titleLabel, styleSection);
      return;
    }

    const item = primarySelectedId ? findNodeInList(doc.nodes, primarySelectedId) : null;
    if (!item) {
      const empty = document.createElement("div");
      empty.className = "outline-map-inspector-empty";
      empty.innerHTML =
        `<p><strong>思考整理マップ</strong></p>` +
        `<p class="muted">ノードはページと1対1である必要はありません。自由にアイデアや論点を並べ、AIでページ構成・本文を作成できます。</p>` +
        `<p class="muted">クリックで編集、ダブルクリックで直接入力、Ctrl+クリックで複数選択できます。</p>`;
      const quickActions = document.createElement("div");
      quickActions.className = "outline-map-inspector-actions";
      quickActions.append(...createTopNodeActionButtons(false));
      empty.append(quickActions);
      panel.append(empty);
      return;
    }

    const head = createInspectorHead(kindLabel(item), item.kind);

    // Top sticky action bar for immediate access without scrolling
    const topActions = document.createElement("div");
    topActions.className = "outline-map-top-actions";
    const addChildBtn = document.createElement("button");
    addChildBtn.type = "button";
    addChildBtn.id = "outline-map-add-child-btn";
    addChildBtn.textContent = "＋ 子ノード";
    addChildBtn.title = "子ノードを追加 (Tab)";
    addChildBtn.onclick = () => callbacks.onAddChild(item.id);

    const addSiblingBtn = document.createElement("button");
    addSiblingBtn.type = "button";
    addSiblingBtn.id = "outline-map-add-sibling-btn";
    addSiblingBtn.textContent = "＋ 兄弟ノード";
    addSiblingBtn.title = "兄弟ノードを追加 (Enter)";
    addSiblingBtn.onclick = () => callbacks.onAddSibling(item.id);
    topActions.append(addChildBtn, addSiblingBtn);

    if (callbacks.onAiExpandNode) {
      const expandBtn = document.createElement("button");
      expandBtn.type = "button";
      expandBtn.id = "outline-map-ai-expand-btn";
      expandBtn.textContent = "AI展開…";
      expandBtn.title = "このノードからAIで子トピック・アイデアを展開";
      expandBtn.onclick = () => callbacks.onAiExpandNode?.(item.id);
      topActions.append(expandBtn);
    }

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.id = "outline-map-delete-btn";
    delBtn.className = "danger-btn";
    delBtn.textContent = "削除";
    delBtn.title = "このノードを削除 (Delete)";
    delBtn.onclick = () => callbacks.onDeleteNodes([item.id]);
    topActions.append(delBtn);

    // Title
    const titleLabel = document.createElement("label");
    titleLabel.className = "outline-map-field";
    titleLabel.textContent = "ノード名";
    const titleInput = document.createElement("input");
    titleInput.id = "outline-map-inspector-title";
    titleInput.type = "text";
    titleInput.value = item.title;
    titleInput.placeholder = "トピックやアイデアを入力";
    titleInput.oninput = () => callbacks.onTitleChange(item.id, titleInput.value);
    titleLabel.append(titleInput);

    // Kind & Status row
    const row = document.createElement("div");
    row.className = "outline-map-field-row";

    const kindField = document.createElement("label");
    kindField.className = "outline-map-field";
    kindField.textContent = "種別";
    const kindSelect = document.createElement("select");
    kindSelect.id = "outline-map-inspector-kind";
    for (const k of ALL_KINDS) kindSelect.add(new Option(OUTLINE_KIND_LABELS[k], k));
    kindSelect.value = item.kind;
    kindSelect.onchange = () => callbacks.onKindChange(item.id, kindSelect.value as OutlineNodeKind);
    kindField.append(kindSelect);

    const statusField = document.createElement("label");
    statusField.className = "outline-map-field";
    statusField.textContent = "整理状態";
    const statusSelect = document.createElement("select");
    statusSelect.id = "outline-map-inspector-status";
    (Object.keys(OUTLINE_STATUS_LABELS) as OutlineNodeStatus[]).forEach((k) => {
      statusSelect.add(new Option(OUTLINE_STATUS_LABELS[k], k));
    });
    statusSelect.value = item.status || "";
    statusSelect.onchange = () =>
      callbacks.onStatusChange(item.id, statusSelect.value as OutlineNodeStatus);
    statusField.append(statusSelect);

    row.append(kindField, statusField);

    // Note
    const noteLabel = document.createElement("label");
    noteLabel.className = "outline-map-field";
    noteLabel.textContent = "メモ・補足";
    const noteArea = document.createElement("textarea");
    noteArea.id = "outline-map-inspector-note";
    noteArea.rows = 3;
    noteArea.value = item.note || "";
    noteArea.placeholder = "伝えたいポイント・背景・スクショ案などを自由にメモ";
    noteArea.oninput = () => callbacks.onNoteChange(item.id, noteArea.value);
    noteLabel.append(noteArea);

    // Tags
    const tagPicker = buildTagPicker(new Set(item.tags || []), (tagId) =>
      callbacks.onToggleTag([item.id], tagId),
    );

    // Appearance section
    const currentStyle: OutlineNodeStyle = { ...(item.style || {}) };
    const styleSection = buildAppearanceSection(
      currentStyle,
      hasOutlineAppearanceStyle(item.style),
      (patch) => callbacks.onStyleChange(item.id, cleanOutlineNodeStyle({ ...currentStyle, ...patch })),
      () => callbacks.onStyleChange(item.id, resetAppearanceOnly(item.style)),
      item.children.length > 0 ? () => callbacks.onApplySubtreeColors(item.id) : undefined,
      callbacks.onApplyKindStyle
        ? () => {
            const appearanceOnly = cleanOutlineNodeStyle({
              border_color: currentStyle.border_color,
              bg_color: currentStyle.bg_color,
              text_color: currentStyle.text_color,
              font_size: currentStyle.font_size,
              card_size: currentStyle.card_size,
            });
            callbacks.onApplyKindStyle?.(item.kind, appearanceOnly);
          }
        : undefined,
    );

    panel.append(head, topActions, titleLabel, row, noteLabel, tagPicker, styleSection);
  }

  function startInlineEdit(card: HTMLElement, item: OutlineNodeItem): void {
    const titleEl = card.querySelector<HTMLElement>(".outline-map-card-title");
    if (!titleEl || card.querySelector("input.outline-map-inline-input")) return;
    const original = item.title;
    const input = document.createElement("input");
    input.type = "text";
    input.className = "outline-map-inline-input";
    input.value = item.title;
    titleEl.hidden = true;
    titleEl.after(input);
    input.focus();
    input.select();

    let finished = false;
    const finish = (commit: boolean) => {
      if (finished) return;
      finished = true;
      const next = commit ? input.value : original;
      input.remove();
      titleEl.hidden = false;
      titleEl.textContent = next.trim() || "(無題)";
      if (commit && next !== original) {
        callbacks.onTitleChange(item.id, next);
        const inspInput = lastHost?.querySelector<HTMLInputElement>("#outline-map-inspector-title");
        if (inspInput && primarySelectedId === item.id) inspInput.value = next;
      }
    };

    input.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        e.preventDefault();
        finish(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        finish(false);
      }
    };
    input.onclick = (e) => e.stopPropagation();
    input.ondblclick = (e) => e.stopPropagation();
    input.onblur = () => finish(true);
  }

  function render(host: HTMLElement): void {
    lastHost = host;
    const doc = callbacks.getDoc();
    const visibleTopNodes = callbacks.getVisibleTopNodes();

    // Prune stale selection IDs
    for (const id of [...selectedIds]) {
      if (id !== ROOT_NODE_ID && !findNodeInList(doc.nodes, id)) selectedIds.delete(id);
    }
    if (primarySelectedId && !selectedIds.has(primarySelectedId)) {
      primarySelectedId = selectedIds.values().next().value ?? null;
    }

    const { root, canvasWidth, canvasHeight, allNodes } = buildLayoutTree(
      visibleTopNodes,
      layoutMode,
      doc.root_style,
    );
    lastRootLayout = root;
    lastCanvasSize = { width: canvasWidth, height: canvasHeight };
    lastOrderedIds = allNodes.filter((n) => !n.isRoot).map((n) => n.id);

    const shell = document.createElement("div");
    shell.id = "outline-map-view";
    shell.className = "outline-map-shell";
    shell.addEventListener("keydown", (e) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        return;
      }
      if ((e.key === "Delete" || e.key === "Backspace") && selectedIds.size > 0) {
        const deletable = [...selectedIds].filter((id) => id !== ROOT_NODE_ID);
        if (deletable.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        callbacks.onDeleteNodes(deletable);
      }
    });

    const canvasCol = document.createElement("div");
    canvasCol.className = "outline-map-canvas-col";

    // Toolbar: zoom, layout mode switch, export SVG/PNG
    const toolbar = document.createElement("div");
    toolbar.className = "outline-map-toolbar";

    const zoomOutBtn = document.createElement("button");
    zoomOutBtn.type = "button";
    zoomOutBtn.className = "outline-compact-icon-btn";
    zoomOutBtn.textContent = "−";
    zoomOutBtn.title = "縮小";

    const zoomLabel = document.createElement("span");
    zoomLabel.className = "outline-map-zoom-label";
    zoomLabel.textContent = `${Math.round(zoom * 100)}%`;

    const zoomInBtn = document.createElement("button");
    zoomInBtn.type = "button";
    zoomInBtn.className = "outline-compact-icon-btn";
    zoomInBtn.textContent = "＋";
    zoomInBtn.title = "拡大";

    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "outline-map-tool-btn";
    resetBtn.textContent = "100%";

    const fitBtn = document.createElement("button");
    fitBtn.type = "button";
    fitBtn.id = "outline-map-fit-btn";
    fitBtn.className = "outline-map-tool-btn";
    fitBtn.textContent = "全体表示";

    // Layout mode toggle: 右展開 | 左右展開 | フリー
    const layoutSwitch = document.createElement("div");
    layoutSwitch.id = "outline-map-layout-switch";
    layoutSwitch.className = "outline-map-mini-switch";
    const rightBtn = document.createElement("button");
    rightBtn.type = "button";
    rightBtn.id = "outline-map-layout-right";
    rightBtn.className = `outline-map-mini-switch-btn${layoutMode === "right" ? " is-active" : ""}`;
    rightBtn.textContent = "右展開";
    const balancedBtn = document.createElement("button");
    balancedBtn.type = "button";
    balancedBtn.id = "outline-map-layout-balanced";
    balancedBtn.className = `outline-map-mini-switch-btn${
      layoutMode === "balanced" ? " is-active" : ""
    }`;
    balancedBtn.textContent = "左右展開";
    const freeBtn = document.createElement("button");
    freeBtn.type = "button";
    freeBtn.id = "outline-map-layout-free";
    freeBtn.className = `outline-map-mini-switch-btn${layoutMode === "free" ? " is-active" : ""}`;
    freeBtn.textContent = "フリー";
    const switchLayout = (next: OutlineMapLayoutMode) => {
      if (layoutMode === next) return;
      layoutMode = next;
      try {
        localStorage.setItem("munin.outline.mapLayout", next);
      } catch {}
      render(host);
    };
    rightBtn.onclick = () => switchLayout("right");
    balancedBtn.onclick = () => switchLayout("balanced");
    freeBtn.onclick = () => switchLayout("free");
    layoutSwitch.append(rightBtn, balancedBtn, freeBtn);

    let freeResetBtn: HTMLButtonElement | null = null;
    if (layoutMode === "free" && callbacks.onResetFreePositions) {
      freeResetBtn = document.createElement("button");
      freeResetBtn.type = "button";
      freeResetBtn.id = "outline-map-free-reset";
      freeResetBtn.className = "outline-map-tool-btn";
      freeResetBtn.textContent = "整列";
      freeResetBtn.title = "フリー配置の座標をリセットして自動整列に戻す";
      freeResetBtn.onclick = () => callbacks.onResetFreePositions?.();
    }

    // Export buttons
    const exportSvgBtn = document.createElement("button");
    exportSvgBtn.type = "button";
    exportSvgBtn.id = "outline-map-export-svg";
    exportSvgBtn.className = "outline-map-tool-btn";
    exportSvgBtn.textContent = "SVG出力";
    exportSvgBtn.title = "現在のマップをSVGファイルとして保存";
    exportSvgBtn.onclick = () => {
      const svgText = buildExportSvg(root, doc, canvasWidth, canvasHeight, layoutMode === "free");
      triggerDownload(
        new Blob([svgText], { type: "image/svg+xml;charset=utf-8" }),
        safeExportFilename(doc.title, "svg"),
      );
      callbacks.onReportStatus?.("マインドマップを SVG として出力しました。");
    };

    const exportPngBtn = document.createElement("button");
    exportPngBtn.type = "button";
    exportPngBtn.id = "outline-map-export-png";
    exportPngBtn.className = "outline-map-tool-btn";
    exportPngBtn.textContent = "PNG出力";
    exportPngBtn.title = "現在のマップをPNG画像として保存";
    exportPngBtn.onclick = () => {
      const svgText = buildExportSvg(root, doc, canvasWidth, canvasHeight, layoutMode === "free");
      const filename = safeExportFilename(doc.title, "png");
      const svgBlob = new Blob([svgText], { type: "image/svg+xml;charset=utf-8" });
      const url = URL.createObjectURL(svgBlob);
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(canvasWidth * PNG_EXPORT_SCALE);
        canvas.height = Math.round(canvasHeight * PNG_EXPORT_SCALE);
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.scale(PNG_EXPORT_SCALE, PNG_EXPORT_SCALE);
          ctx.drawImage(img, 0, 0);
          canvas.toBlob((blob) => {
            if (blob) {
              triggerDownload(blob, filename);
              callbacks.onReportStatus?.("マインドマップを PNG 画像として出力しました。");
            }
          }, "image/png");
        }
        URL.revokeObjectURL(url);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        callbacks.onReportStatus?.("PNG 出力に失敗しました。", true);
      };
      img.src = url;
    };

    const openKindStylesDialog = () => {
      const existing = document.getElementById("outline-map-kind-styles-dialog");
      if (existing) existing.remove();

      const dialog = document.createElement("dialog");
      dialog.id = "outline-map-kind-styles-dialog";
      dialog.className = "outline-map-kind-dialog";

      const kindEntries: Array<{ key: OutlineNodeKind | "root"; label: string }> = [
        { key: "root", label: "中心テーマ" },
        { key: "section", label: "テーマ" },
        { key: "page", label: "トピック" },
        { key: "heading", label: "サブトピック" },
        { key: "point", label: "メモ" },
      ];

      // Seed initial values from existing nodes of each kind
      const findFirstStyle = (key: OutlineNodeKind | "root"): OutlineNodeStyle => {
        if (key === "root") return { ...(doc.root_style || {}) };
        let found: OutlineNodeStyle | undefined;
        const walk = (items: OutlineNodeItem[]) => {
          for (const it of items) {
            if (!found && it.kind === key && hasOutlineAppearanceStyle(it.style)) {
              found = { ...it.style };
              return;
            }
            walk(it.children);
          }
        };
        walk(doc.nodes);
        return found || {};
      };

      const draft: Record<OutlineNodeKind | "root", OutlineNodeStyle> = {
        root: findFirstStyle("root"),
        section: findFirstStyle("section"),
        page: findFirstStyle("page"),
        heading: findFirstStyle("heading"),
        point: findFirstStyle("point"),
      };

      const header = document.createElement("div");
      header.className = "outline-map-kind-dialog-header";
      const hTitle = document.createElement("strong");
      hTitle.textContent = "種別ごとの共通スタイルを一括設定";
      const closeX = document.createElement("button");
      closeX.type = "button";
      closeX.className = "outline-compact-icon-btn";
      closeX.textContent = "×";
      closeX.onclick = () => {
        dialog.close();
        dialog.remove();
      };
      header.append(hTitle, closeX);

      // Quick presets
      const presetsBar = document.createElement("div");
      presetsBar.className = "outline-map-kind-presets";
      const presets: Array<{
        id: string;
        label: string;
        styles: Record<OutlineNodeKind | "root", OutlineNodeStyle>;
      }> = [
        {
          id: "vivid",
          label: "カラー階層",
          styles: {
            root: { border_color: "#3b82f6", bg_color: "#3b82f6", font_size: "lg", card_size: "lg" },
            section: { border_color: "#6366f1", bg_color: "#6366f1", font_size: "lg", card_size: "md" },
            page: { border_color: "#3b82f6", bg_color: "#3b82f6", font_size: "md", card_size: "md" },
            heading: { border_color: "#14b8a6", bg_color: "#14b8a6", font_size: "md", card_size: "md" },
            point: { border_color: "#f59e0b", bg_color: "#f59e0b", font_size: "sm", card_size: "sm" },
          },
        },
        {
          id: "clean",
          label: "シンプル枠線",
          styles: {
            root: { border_color: "#3b82f6", font_size: "lg", card_size: "lg" },
            section: { border_color: "#6366f1", font_size: "md", card_size: "md" },
            page: { border_color: "#3b82f6", font_size: "md", card_size: "md" },
            heading: { border_color: "#14b8a6", font_size: "md", card_size: "md" },
            point: { border_color: "#f59e0b", font_size: "sm", card_size: "sm" },
          },
        },
        {
          id: "reset",
          label: "すべてデフォルト",
          styles: { root: {}, section: {}, page: {}, heading: {}, point: {} },
        },
      ];

      const rowsWrap = document.createElement("div");
      rowsWrap.className = "outline-map-kind-rows";

      const renderRows = () => {
        rowsWrap.replaceChildren();
        for (const entry of kindEntries) {
          const st = draft[entry.key];
          const row = document.createElement("div");
          row.className = "outline-map-kind-row";
          row.dataset.kindKey = entry.key;

          const nameCell = document.createElement("div");
          nameCell.className = "outline-map-kind-row-name";
          const badge = document.createElement("span");
          badge.className = `outline-map-kind-badge is-${entry.key === "root" ? "page" : entry.key}`;
          badge.textContent = entry.label;
          nameCell.append(badge);

          const makeColorInput = (
            field: "border_color" | "bg_color" | "text_color",
            label: string,
          ) => {
            const wrap = document.createElement("label");
            wrap.className = "outline-map-kind-cell";
            const cap = document.createElement("span");
            cap.textContent = label;
            const ctrl = document.createElement("div");
            ctrl.className = "outline-map-kind-color-ctrl";
            const clr = document.createElement("button");
            clr.type = "button";
            clr.className = `outline-map-swatch is-none${!st[field] ? " is-active" : ""}`;
            clr.textContent = "×";
            clr.title = "デフォルト";
            clr.onclick = () => {
              delete st[field];
              renderRows();
            };
            const inp = document.createElement("input");
            inp.type = "color";
            inp.className = "outline-map-color-picker";
            inp.value = st[field] || "#3b82f6";
            inp.dataset.field = field;
            inp.onchange = () => {
              st[field] = inp.value;
              renderRows();
            };
            ctrl.append(clr, inp);
            wrap.append(cap, ctrl);
            return wrap;
          };

          const makeSizeSelect = (field: "font_size" | "card_size", label: string) => {
            const wrap = document.createElement("label");
            wrap.className = "outline-map-kind-cell";
            const cap = document.createElement("span");
            cap.textContent = label;
            const sel = document.createElement("select");
            sel.dataset.field = field;
            sel.add(new Option("小", "sm"));
            sel.add(new Option("標準", "md"));
            sel.add(new Option("大", "lg"));
            sel.value = st[field] || "md";
            sel.onchange = () => {
              st[field] = sel.value as OutlineNodeSize;
            };
            wrap.append(cap, sel);
            return wrap;
          };

          row.append(
            nameCell,
            makeColorInput("border_color", "枠・線"),
            makeColorInput("bg_color", "背景"),
            makeColorInput("text_color", "文字"),
            makeSizeSelect("font_size", "文字サイズ"),
            makeSizeSelect("card_size", "カード幅"),
          );
          rowsWrap.append(row);
        }
      };

      const pLabel = document.createElement("span");
      pLabel.className = "muted";
      pLabel.textContent = "プリセット:";
      presetsBar.append(pLabel);
      for (const preset of presets) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "outline-map-tool-btn";
        btn.dataset.presetId = preset.id;
        btn.textContent = preset.label;
        btn.onclick = () => {
          for (const entry of kindEntries) {
            draft[entry.key] = { ...preset.styles[entry.key] };
          }
          renderRows();
        };
        presetsBar.append(btn);
      }

      const footer = document.createElement("div");
      footer.className = "outline-map-kind-dialog-footer";
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.textContent = "キャンセル";
      cancelBtn.onclick = () => {
        dialog.close();
        dialog.remove();
      };
      const applyBtn = document.createElement("button");
      applyBtn.type = "button";
      applyBtn.id = "outline-map-kind-styles-apply";
      applyBtn.className = "primary";
      applyBtn.textContent = "全ノードへ一括適用";
      applyBtn.onclick = () => {
        const cleaned: Partial<Record<OutlineNodeKind | "root", OutlineNodeStyle | undefined>> = {};
        for (const entry of kindEntries) {
          cleaned[entry.key] = cleanOutlineNodeStyle({
            border_color: draft[entry.key].border_color,
            bg_color: draft[entry.key].bg_color,
            text_color: draft[entry.key].text_color,
            font_size: draft[entry.key].font_size,
            card_size: draft[entry.key].card_size,
          });
        }
        callbacks.onApplyAllKindStyles?.(cleaned);
        dialog.close();
        dialog.remove();
      };
      footer.append(cancelBtn, applyBtn);

      renderRows();
      dialog.append(header, presetsBar, rowsWrap, footer);
      document.body.append(dialog);
      dialog.showModal();
    };

    const kindStylesBtn = document.createElement("button");
    kindStylesBtn.type = "button";
    kindStylesBtn.id = "outline-map-kind-styles-btn";
    kindStylesBtn.className = "outline-map-tool-btn";
    kindStylesBtn.textContent = "種別スタイル";
    kindStylesBtn.title = "テーマ・トピック・サブトピック・メモの共通スタイルを一括設定";
    kindStylesBtn.onclick = openKindStylesDialog;

    const hint = document.createElement("span");
    hint.className = "outline-map-toolbar-hint";
    hint.textContent =
      layoutMode === "free"
        ? "左ドラッグ: 範囲選択・自由移動 / 中クリックドラッグ: ハンド移動"
        : "左ドラッグ: 範囲選択・並替 / 中クリックドラッグ: ハンド移動";

    toolbar.append(zoomOutBtn, zoomLabel, zoomInBtn, resetBtn, fitBtn, layoutSwitch);
    if (freeResetBtn) toolbar.append(freeResetBtn);
    toolbar.append(kindStylesBtn, exportSvgBtn, exportPngBtn, hint);

    const viewportWrap = document.createElement("div");
    viewportWrap.className = "outline-map-viewport-wrap";

    const viewport = document.createElement("div");
    viewport.id = "outline-map-viewport";
    viewport.className = "outline-map-viewport";
    lastViewport = viewport;

    const sizer = document.createElement("div");
    sizer.className = "outline-map-sizer";

    const stage = document.createElement("div");
    stage.className = "outline-map-stage";

    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("class", "outline-map-edges");
    svg.setAttribute("width", String(canvasWidth));
    svg.setAttribute("height", String(canvasHeight));
    svg.setAttribute("viewBox", `0 0 ${canvasWidth} ${canvasHeight}`);

    const nodesLayer = document.createElement("div");
    nodesLayer.className = "outline-map-nodes";

    // Minimap overlay
    const minimap = document.createElement("div");
    minimap.id = "outline-map-minimap";
    minimap.className = "outline-map-minimap";
    const mmScale = Math.min(
      (MINIMAP_WIDTH - MINIMAP_PAD * 2) / canvasWidth,
      (MINIMAP_HEIGHT - MINIMAP_PAD * 2) / canvasHeight,
    );
    const mmSvg = document.createElementNS(svgNS, "svg");
    mmSvg.setAttribute("width", String(MINIMAP_WIDTH));
    mmSvg.setAttribute("height", String(MINIMAP_HEIGHT));
    mmSvg.setAttribute("viewBox", `0 0 ${MINIMAP_WIDTH} ${MINIMAP_HEIGHT}`);
    for (const n of allNodes) {
      const r = document.createElementNS(svgNS, "rect");
      r.setAttribute("x", String(MINIMAP_PAD + n.x * mmScale));
      r.setAttribute("y", String(MINIMAP_PAD + n.y * mmScale));
      r.setAttribute("width", String(Math.max(MINIMAP_PAD, n.width * mmScale)));
      r.setAttribute("height", String(Math.max(3, n.height * mmScale)));
      r.setAttribute("rx", "1.5");
      r.setAttribute(
        "fill",
        n.isRoot
          ? DEFAULT_PICKER_COLOR
          : n.item?.style?.border_color || (n.item ? kindAccentHex(n.item.kind) : "#64748b"),
      );
      r.setAttribute("opacity", selectedIds.has(n.id) ? "1" : "0.75");
      mmSvg.append(r);
    }
    const mmRect = document.createElementNS(svgNS, "rect");
    mmRect.setAttribute("class", "outline-map-minimap-viewport");
    mmSvg.append(mmRect);
    minimap.append(mmSvg);

    const syncMinimap = () => {
      const vx = viewport.scrollLeft / zoom;
      const vy = viewport.scrollTop / zoom;
      const vw = viewport.clientWidth / zoom;
      const vh = viewport.clientHeight / zoom;
      mmRect.setAttribute("x", String(MINIMAP_PAD + vx * mmScale));
      mmRect.setAttribute("y", String(MINIMAP_PAD + vy * mmScale));
      mmRect.setAttribute(
        "width",
        String(Math.min(MINIMAP_WIDTH - MINIMAP_PAD * 2, Math.max(MINIMAP_MIN_VIEW_W, vw * mmScale))),
      );
      mmRect.setAttribute(
        "height",
        String(Math.min(MINIMAP_HEIGHT - MINIMAP_PAD * 2, Math.max(MINIMAP_MIN_VIEW_H, vh * mmScale))),
      );
    };

    const jumpFromMinimap = (e: MouseEvent) => {
      const rect = mmSvg.getBoundingClientRect();
      const mx = (e.clientX - rect.left - MINIMAP_PAD) / mmScale;
      const my = (e.clientY - rect.top - MINIMAP_PAD) / mmScale;
      viewport.scrollLeft = Math.max(0, mx * zoom - viewport.clientWidth / 2);
      viewport.scrollTop = Math.max(0, my * zoom - viewport.clientHeight / 2);
      syncMinimap();
    };
    mmSvg.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      mmSvg.setPointerCapture(e.pointerId);
      jumpFromMinimap(e);
    });
    mmSvg.addEventListener("pointermove", (e) => {
      if (mmSvg.hasPointerCapture(e.pointerId)) jumpFromMinimap(e);
    });
    mmSvg.addEventListener("pointerup", (e) => {
      if (mmSvg.hasPointerCapture(e.pointerId)) mmSvg.releasePointerCapture(e.pointerId);
    });
    viewport.addEventListener("scroll", () => {
      savedScrollLeft = viewport.scrollLeft;
      savedScrollTop = viewport.scrollTop;
      syncMinimap();
    });

    // Middle-click drag (anywhere on viewport/cards) -> Hand pan mode
    // Left-click drag on empty canvas -> Marquee range selection
    let panning = false;
    let panStartX = 0;
    let panStartY = 0;
    let panScrollLeft = 0;
    let panScrollTop = 0;

    let marquee: {
      startClientX: number;
      startClientY: number;
      additive: boolean;
      baseSelected: Set<string>;
      boxEl: HTMLElement | null;
      started: boolean;
    } | null = null;

    // Prevent browser autoscroll on middle mouse down
    viewport.addEventListener("auxclick", (e) => {
      if (e.button === 1) e.preventDefault();
    });

    viewport.addEventListener("pointerdown", (e) => {
      // Middle mouse button (button === 1): Hand mode pan from anywhere
      if (e.button === 1) {
        e.preventDefault();
        panning = true;
        panStartX = e.clientX;
        panStartY = e.clientY;
        panScrollLeft = viewport.scrollLeft;
        panScrollTop = viewport.scrollTop;
        viewport.classList.add("is-panning");
        document.body.classList.add("outline-map-is-panning");
        viewport.setPointerCapture(e.pointerId);
        return;
      }
      // Left mouse button on empty canvas background: Marquee range select
      if (e.button === 0 && !(e.target as HTMLElement).closest(".outline-map-card")) {
        e.preventDefault();
        const additive = e.ctrlKey || e.metaKey || e.shiftKey;
        marquee = {
          startClientX: e.clientX,
          startClientY: e.clientY,
          additive,
          baseSelected: additive ? new Set(selectedIds) : new Set(),
          boxEl: null,
          started: false,
        };
        viewport.setPointerCapture(e.pointerId);
      }
    });

    viewport.addEventListener("pointermove", (e) => {
      if (panning) {
        viewport.scrollLeft = panScrollLeft - (e.clientX - panStartX);
        viewport.scrollTop = panScrollTop - (e.clientY - panStartY);
        return;
      }
      if (!marquee) return;
      const dx = e.clientX - marquee.startClientX;
      const dy = e.clientY - marquee.startClientY;
      if (!marquee.started) {
        if (Math.hypot(dx, dy) < 5) return;
        marquee.started = true;
        const box = document.createElement("div");
        box.id = "outline-map-marquee";
        box.className = "outline-map-marquee";
        document.body.append(box);
        marquee.boxEl = box;
      }
      const left = Math.min(marquee.startClientX, e.clientX);
      const top = Math.min(marquee.startClientY, e.clientY);
      const width = Math.abs(dx);
      const height = Math.abs(dy);
      if (marquee.boxEl) {
        marquee.boxEl.style.left = `${left}px`;
        marquee.boxEl.style.top = `${top}px`;
        marquee.boxEl.style.width = `${width}px`;
        marquee.boxEl.style.height = `${height}px`;
      }
      const right = left + width;
      const bottom = top + height;
      const nextSel = new Set(marquee.baseSelected);
      nodesLayer.querySelectorAll<HTMLElement>(".outline-map-card[data-node-id]").forEach((el) => {
        const r = el.getBoundingClientRect();
        const intersects = !(r.right < left || r.left > right || r.bottom < top || r.top > bottom);
        const id = el.dataset.nodeId;
        if (intersects && id) nextSel.add(id);
      });
      selectedIds = nextSel;
      primarySelectedId = selectedIds.values().next().value ?? null;
      syncSelectionClasses();
    });

    const endViewportPointer = (e: PointerEvent) => {
      if (viewport.hasPointerCapture(e.pointerId)) {
        viewport.releasePointerCapture(e.pointerId);
      }
      if (panning) {
        panning = false;
        viewport.classList.remove("is-panning");
        document.body.classList.remove("outline-map-is-panning");
        return;
      }
      if (marquee) {
        const wasStarted = marquee.started;
        marquee.boxEl?.remove();
        marquee = null;
        if (!wasStarted) {
          // Plain click on empty canvas clears selection
          selectedIds.clear();
          primarySelectedId = null;
          syncSelectionClasses();
        }
        updateInspector();
      }
    };
    viewport.addEventListener("pointerup", endViewportPointer);
    viewport.addEventListener("pointercancel", endViewportPointer);

    viewport.addEventListener(
      "wheel",
      (e) => {
        if (!e.ctrlKey && !e.metaKey) return;
        e.preventDefault();
        zoom = clampZoom(zoom + (e.deltaY < 0 ? ZOOM_STEP_WHEEL : -ZOOM_STEP_WHEEL));
        applyZoom(stage, zoomLabel, syncMinimap);
      },
      { passive: false },
    );

    zoomOutBtn.onclick = () => {
      zoom = clampZoom(zoom - ZOOM_STEP_BTN);
      applyZoom(stage, zoomLabel, syncMinimap);
    };
    zoomInBtn.onclick = () => {
      zoom = clampZoom(zoom + ZOOM_STEP_BTN);
      applyZoom(stage, zoomLabel, syncMinimap);
    };
    resetBtn.onclick = () => {
      zoom = 1;
      applyZoom(stage, zoomLabel, syncMinimap);
    };
    fitBtn.onclick = () => fitToView();

    const inspector = document.createElement("aside");
    inspector.id = "outline-map-inspector";
    inspector.className = "outline-map-inspector";
    inspector.addEventListener("scroll", () => {
      savedInspectorScrollTop = inspector.scrollTop;
    });
    const updateInspector = () => renderInspector(inspector, doc);

    const syncSelectionClasses = () => {
      nodesLayer.querySelectorAll<HTMLElement>(".outline-map-card").forEach((el) => {
        const id = el.classList.contains("is-root") ? ROOT_NODE_ID : el.dataset.nodeId || "";
        el.classList.toggle("is-selected", Boolean(id) && selectedIds.has(id));
      });
    };

    // Pointer-based drag & drop (reliable under CSS transform scale & WebView2)
    let activeDrag: {
      sourceIds: string[];
      sourceId: string;
      sourceCard: HTMLElement;
      startX: number;
      startY: number;
      started: boolean;
      ghost: HTMLElement | null;
      dropTargetId: string | null;
      dropToRoot: boolean;
      dropPos: "before" | "inside" | "after";
    } | null = null;
    let suppressNextClick = false;

    const clearDropHighlights = () => {
      nodesLayer
        .querySelectorAll(".is-dragging, .is-drop-before, .is-drop-inside, .is-drop-after")
        .forEach((el) =>
          el.classList.remove("is-dragging", "is-drop-before", "is-drop-inside", "is-drop-after"),
        );
    };

    const cleanupDrag = () => {
      if (activeDrag?.ghost) activeDrag.ghost.remove();
      clearDropHighlights();
      document.body.classList.remove("outline-map-is-dragging");
      activeDrag = null;
    };

    const updateDropTarget = (clientX: number, clientY: number) => {
      if (!activeDrag) return;
      clearDropHighlights();
      for (const id of activeDrag.sourceIds) {
        nodesLayer
          .querySelector<HTMLElement>(`.outline-map-card[data-node-id="${CSS.escape(id)}"]`)
          ?.classList.add("is-dragging");
      }
      activeDrag.dropTargetId = null;
      activeDrag.dropToRoot = false;

      const hitEls = document.elementsFromPoint(clientX, clientY);
      const targetCard = hitEls.find(
        (el): el is HTMLElement =>
          el instanceof HTMLElement &&
          el.classList.contains("outline-map-card") &&
          !activeDrag?.sourceIds.includes(el.dataset.nodeId || "") &&
          !el.classList.contains("outline-map-drag-ghost"),
      );
      if (!targetCard) return;

      if (targetCard.classList.contains("is-root")) {
        activeDrag.dropToRoot = true;
        targetCard.classList.add("is-drop-inside");
        return;
      }

      const targetId = targetCard.dataset.nodeId;
      if (!targetId || activeDrag.sourceIds.includes(targetId)) return;

      const rect = targetCard.getBoundingClientRect();
      const ratio = (clientY - rect.top) / Math.max(rect.height, 1);
      let pos: "before" | "inside" | "after" = "inside";
      if (ratio < DROP_ZONE_BEFORE_RATIO) pos = "before";
      else if (ratio > DROP_ZONE_AFTER_RATIO) pos = "after";

      activeDrag.dropTargetId = targetId;
      activeDrag.dropPos = pos;
      targetCard.classList.add(
        pos === "before"
          ? "is-drop-before"
          : pos === "after"
            ? "is-drop-after"
            : "is-drop-inside",
      );
    };

    const attachCardPointerDrag = (card: HTMLElement, item: OutlineNodeItem) => {
      card.addEventListener("pointerdown", (e) => {
        if (shouldIgnoreCardPointerDown(e, card)) return;
        e.stopPropagation();
        const movingIds =
          selectedIds.has(item.id) && selectedIds.size > 1
            ? [...selectedIds].filter((id) => id !== ROOT_NODE_ID)
            : [item.id];
        activeDrag = {
          sourceIds: movingIds,
          sourceId: item.id,
          sourceCard: card,
          startX: e.clientX,
          startY: e.clientY,
          started: false,
          ghost: null,
          dropTargetId: null,
          dropToRoot: false,
          dropPos: "inside",
        };
        card.setPointerCapture(e.pointerId);
      });

      card.addEventListener("pointermove", (e) => {
        if (!activeDrag || activeDrag.sourceCard !== card) return;
        const dx = e.clientX - activeDrag.startX;
        const dy = e.clientY - activeDrag.startY;
        if (!activeDrag.started) {
          if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
          activeDrag.started = true;
          suppressNextClick = true;
          document.body.classList.add("outline-map-is-dragging");
          const ghost = document.createElement("div");
          ghost.className = "outline-map-card outline-map-drag-ghost";
          ghost.textContent =
            activeDrag.sourceIds.length > 1
              ? `${activeDrag.sourceIds.length}件のノードを移動`
              : item.title.trim() || "(無題)";
          if (item.style?.border_color) {
            ghost.style.borderLeftColor = item.style.border_color;
            ghost.style.borderColor = item.style.border_color;
          }
          document.body.append(ghost);
          activeDrag.ghost = ghost;
        }
        if (activeDrag.ghost) {
          activeDrag.ghost.style.left = `${e.clientX + GHOST_OFFSET_PX}px`;
          activeDrag.ghost.style.top = `${e.clientY + GHOST_OFFSET_PX}px`;
        }
        updateDropTarget(e.clientX, e.clientY);
      });

      const finishPointerDrag = (e: PointerEvent, cancel: boolean) => {
        if (!activeDrag || activeDrag.sourceCard !== card) return;
        if (card.hasPointerCapture(e.pointerId)) {
          card.releasePointerCapture(e.pointerId);
        }
        const drag = activeDrag;
        cleanupDrag();
        if (!drag.started || cancel) return;

        if (drag.dropToRoot) {
          if (drag.sourceIds.length > 1 && callbacks.onMoveNodesToRoot) {
            callbacks.onMoveNodesToRoot(drag.sourceIds);
          } else {
            callbacks.onMoveToRoot?.(drag.sourceId);
          }
        } else if (drag.dropTargetId && !drag.sourceIds.includes(drag.dropTargetId)) {
          if (drag.sourceIds.length > 1 && callbacks.onMoveNodes) {
            callbacks.onMoveNodes(drag.sourceIds, drag.dropTargetId, drag.dropPos);
          } else {
            callbacks.onMoveNode(drag.sourceId, drag.dropTargetId, drag.dropPos);
          }
        }
        setTimeout(() => {
          suppressNextClick = false;
        }, 0);
      };

      card.addEventListener("pointerup", (e) => finishPointerDrag(e, false));
      card.addEventListener("pointercancel", (e) => finishPointerDrag(e, true));
    };

    // Track SVG edges & node cards so free-drag can live-update single or multi-selected nodes
    const edgeBindings: Array<{ path: SVGPathElement; parent: LayoutNode; child: LayoutNode }> = [];
    const nodeCardMap = new Map<string, { layoutNode: LayoutNode; card: HTMLElement }>();

    const attachFreePointerDrag = (card: HTMLElement, layoutNode: LayoutNode) => {
      let dragState: {
        startX: number;
        startY: number;
        items: Array<{ layoutNode: LayoutNode; card: HTMLElement; origX: number; origY: number }>;
        started: boolean;
      } | null = null;

      card.addEventListener("pointerdown", (e) => {
        if (shouldIgnoreCardPointerDown(e, card)) return;
        e.stopPropagation();

        // If dragging one of multiple selected nodes, move all selected nodes together
        const movingIds =
          !layoutNode.isRoot && selectedIds.has(layoutNode.id) && selectedIds.size > 1
            ? [...selectedIds].filter((id) => id !== ROOT_NODE_ID)
            : [layoutNode.id];
        const items: Array<{ layoutNode: LayoutNode; card: HTMLElement; origX: number; origY: number }> = [];
        for (const id of movingIds) {
          const entry = nodeCardMap.get(id);
          if (entry) {
            items.push({
              layoutNode: entry.layoutNode,
              card: entry.card,
              origX: entry.layoutNode.x,
              origY: entry.layoutNode.y,
            });
          }
        }
        if (items.length === 0) {
          items.push({ layoutNode, card, origX: layoutNode.x, origY: layoutNode.y });
        }

        dragState = {
          startX: e.clientX,
          startY: e.clientY,
          items,
          started: false,
        };
        card.setPointerCapture(e.pointerId);
      });

      card.addEventListener("pointermove", (e) => {
        if (!dragState) return;
        const dx = e.clientX - dragState.startX;
        const dy = e.clientY - dragState.startY;
        if (!dragState.started) {
          if (Math.hypot(dx, dy) < FREE_DRAG_THRESHOLD_PX) return;
          dragState.started = true;
          suppressNextClick = true;
          document.body.classList.add("outline-map-is-dragging");
        }
        const deltaX = dx / zoom;
        const deltaY = dy / zoom;
        const movedSet = new Set<LayoutNode>();
        for (const entry of dragState.items) {
          const nx = Math.max(MIN_FREE_COORD, Math.round(entry.origX + deltaX));
          const ny = Math.max(MIN_FREE_COORD, Math.round(entry.origY + deltaY));
          entry.layoutNode.x = nx;
          entry.layoutNode.y = ny;
          entry.card.style.left = `${nx}px`;
          entry.card.style.top = `${ny}px`;
          movedSet.add(entry.layoutNode);
        }
        for (const edge of edgeBindings) {
          if (movedSet.has(edge.parent) || movedSet.has(edge.child)) {
            edge.path.setAttribute("d", edgePathData(edge.parent, edge.child, true));
          }
        }
      });

      const endFreeDrag = (e: PointerEvent, cancel: boolean) => {
        if (!dragState) return;
        if (card.hasPointerCapture(e.pointerId)) card.releasePointerCapture(e.pointerId);
        const finished = dragState;
        dragState = null;
        document.body.classList.remove("outline-map-is-dragging");
        if (!finished.started || cancel) return;

        if (finished.items.length === 1 && finished.items[0].layoutNode.isRoot) {
          callbacks.onFreeMoveRoot?.(finished.items[0].layoutNode.x, finished.items[0].layoutNode.y);
        } else if (finished.items.length > 1 && callbacks.onFreeMoveNodes) {
          callbacks.onFreeMoveNodes(
            finished.items
              .filter((it) => !it.layoutNode.isRoot)
              .map((it) => ({ id: it.layoutNode.id, x: it.layoutNode.x, y: it.layoutNode.y })),
          );
        } else if (finished.items[0]?.layoutNode.item) {
          callbacks.onFreeMoveNode?.(
            finished.items[0].layoutNode.item.id,
            finished.items[0].layoutNode.x,
            finished.items[0].layoutNode.y,
          );
        }
        setTimeout(() => {
          suppressNextClick = false;
        }, 0);
      };

      card.addEventListener("pointerup", (e) => endFreeDrag(e, false));
      card.addEventListener("pointercancel", (e) => endFreeDrag(e, true));
    };

    const drawNode = (node: LayoutNode): void => {
      const isFree = layoutMode === "free";
      for (const child of node.children) {
        const path = document.createElementNS(svgNS, "path");
        path.setAttribute("d", edgePathData(node, child, isFree));
        path.setAttribute(
          "class",
          `outline-map-edge${
            selectedIds.has(child.id) || selectedIds.has(node.id) ? " is-active" : ""
          }`,
        );
        if (child.item?.style?.border_color) {
          path.style.stroke = child.item.style.border_color;
        }
        svg.append(path);
        edgeBindings.push({ path, parent: node, child });
      }

      const card = document.createElement("div");
      card.style.left = `${node.x}px`;
      card.style.top = `${node.y}px`;
      card.style.width = `${node.width}px`;
      card.style.minHeight = `${node.height}px`;

      if (node.isRoot) {
        const rs = doc.root_style;
        card.className = `outline-map-card is-root${
          rs?.font_size ? ` is-font-${rs.font_size}` : ""
        }${rs?.card_size ? ` is-card-${rs.card_size}` : ""}${
          selectedIds.has(ROOT_NODE_ID) ? " is-selected" : ""
        }`;
        card.tabIndex = 0;
        const rootLabel = document.createElement("div");
        rootLabel.className = "outline-map-root-label";
        rootLabel.textContent = "中心テーマ";
        if (rs?.border_color) rootLabel.style.color = rs.border_color;
        const rootTitle = document.createElement("div");
        rootTitle.className = "outline-map-root-title";
        rootTitle.textContent = doc.title.trim() || "無題のマニュアル";
        applyCardAppearance(card, rootTitle, rs, ROOT_BG_TINT_PCT, false);
        const rootAdd = document.createElement("button");
        rootAdd.type = "button";
        rootAdd.className = "outline-map-quick-add";
        rootAdd.textContent = "＋";
        rootAdd.title = "トップにトピックを追加";
        rootAdd.onclick = (e) => {
          e.stopPropagation();
          callbacks.onAddTopNode("section");
        };
        card.onclick = (e) => {
          e.stopPropagation();
          if (suppressNextClick) {
            suppressNextClick = false;
            return;
          }
          selectedIds = new Set([ROOT_NODE_ID]);
          primarySelectedId = ROOT_NODE_ID;
          syncSelectionClasses();
          updateInspector();
          card.focus({ preventScroll: true });
        };
        card.ondblclick = (e) => {
          e.stopPropagation();
          selectedIds = new Set([ROOT_NODE_ID]);
          primarySelectedId = ROOT_NODE_ID;
          syncSelectionClasses();
          updateInspector();
          const inspInput = lastHost?.querySelector<HTMLInputElement>("#outline-map-inspector-title");
          inspInput?.focus();
          inspInput?.select();
        };
        card.append(rootLabel, rootTitle, rootAdd);
        nodeCardMap.set(ROOT_NODE_ID, { layoutNode: node, card });
        if (layoutMode === "free") {
          attachFreePointerDrag(card, node);
        }
        nodesLayer.append(card);
        for (const child of node.children) drawNode(child);
        return;
      }

      const item = node.item!;
      const customStyle = item.style;
      card.className = `outline-map-card is-kind-${item.kind}${
        item.status ? ` is-status-${item.status}` : ""
      }${customStyle?.font_size ? ` is-font-${customStyle.font_size}` : ""}${
        customStyle?.card_size ? ` is-card-${customStyle.card_size}` : ""
      }${node.side === "left" ? " is-left-side" : ""}${
        selectedIds.has(item.id) ? " is-selected" : ""
      }`;
      card.dataset.nodeId = item.id;
      card.tabIndex = 0;

      const topLine = document.createElement("div");
      topLine.className = "outline-map-card-top";
      const kBadge = document.createElement("span");
      kBadge.className = `outline-map-kind-badge is-${item.kind}`;
      kBadge.textContent = kindLabel(item);
      topLine.append(kBadge);

      if (item.status) {
        const sBadge = document.createElement("span");
        sBadge.className = `outline-map-status-pill is-${item.status}`;
        sBadge.textContent = OUTLINE_STATUS_LABELS[item.status];
        topLine.append(sBadge);
      }

      const titleEl = document.createElement("div");
      titleEl.className = "outline-map-card-title";
      titleEl.textContent = item.title.trim() || "(無題)";
      applyCardAppearance(card, titleEl, customStyle, CARD_BG_TINT_PCT, true);

      card.append(topLine, titleEl);

      // Tag pills row
      if (Array.isArray(item.tags) && item.tags.length > 0) {
        const tagRow = document.createElement("div");
        tagRow.className = "outline-map-card-tags";
        for (const tagId of item.tags) {
          const def = OUTLINE_MAP_TAGS.find((t) => t.id === tagId);
          const pill = document.createElement("span");
          pill.className = `outline-map-card-tag is-tag-${tagId}`;
          pill.textContent = def ? `${def.icon} ${def.label}` : tagId;
          tagRow.append(pill);
        }
        card.append(tagRow);
      }

      if (item.note) {
        const sub = document.createElement("div");
        sub.className = "outline-map-card-sub";
        sub.textContent = item.note;
        card.append(sub);
      }

      const quickAdd = document.createElement("button");
      quickAdd.type = "button";
      quickAdd.className = "outline-map-quick-add";
      quickAdd.textContent = "＋";
      quickAdd.title = "子項目を追加";
      quickAdd.onclick = (e) => {
        e.stopPropagation();
        selectedIds = new Set([item.id]);
        primarySelectedId = item.id;
        callbacks.onAddChild(item.id);
      };
      card.append(quickAdd);

      if (item.children.length > 0) {
        const toggle = document.createElement("button");
        toggle.type = "button";
        toggle.className = `outline-map-collapse-btn${item.collapsed ? " is-collapsed" : ""}${
          node.side === "left" ? " is-left" : ""
        }`;
        toggle.textContent = item.collapsed ? `+${node.hiddenChildCount}` : "−";
        toggle.title = item.collapsed ? "子項目を展開" : "子項目を折りたたむ";
        toggle.onclick = (e) => {
          e.stopPropagation();
          callbacks.onToggleCollapse(item.id);
        };
        card.append(toggle);
      }

      // Click (single / Ctrl multi / Shift range)
      card.onclick = (e) => {
        e.stopPropagation();
        if (suppressNextClick) {
          suppressNextClick = false;
          return;
        }
        if (e.ctrlKey || e.metaKey) {
          if (selectedIds.has(item.id)) {
            selectedIds.delete(item.id);
            if (primarySelectedId === item.id) {
              primarySelectedId = selectedIds.values().next().value ?? null;
            }
          } else {
            selectedIds.add(item.id);
            primarySelectedId = item.id;
          }
        } else if (e.shiftKey && primarySelectedId) {
          const a = lastOrderedIds.indexOf(primarySelectedId);
          const b = lastOrderedIds.indexOf(item.id);
          if (a >= 0 && b >= 0) {
            const [lo, hi] = a <= b ? [a, b] : [b, a];
            for (let i = lo; i <= hi; i++) selectedIds.add(lastOrderedIds[i]);
          } else {
            selectedIds.add(item.id);
          }
        } else {
          selectedIds = new Set([item.id]);
          primarySelectedId = item.id;
        }
        syncSelectionClasses();
        updateInspector();
        card.focus({ preventScroll: true });
      };

      // Double-click for inline title editing directly on card
      card.ondblclick = (e) => {
        e.stopPropagation();
        selectedIds = new Set([item.id]);
        primarySelectedId = item.id;
        syncSelectionClasses();
        updateInspector();
        startInlineEdit(card, item);
      };

      card.onkeydown = (e) => {
        if ((e.target as HTMLElement).tagName === "INPUT") return;
        if (e.key === "Delete" || e.key === "Backspace") {
          e.preventDefault();
          e.stopPropagation();
          const ids = selectedIds.size > 0 ? [...selectedIds] : [item.id];
          callbacks.onDeleteNodes(ids);
        } else if (e.key === "F2") {
          e.preventDefault();
          startInlineEdit(card, item);
        } else if (e.key === "Enter") {
          e.preventDefault();
          callbacks.onAddSibling(item.id);
        } else if (e.key === "Tab") {
          e.preventDefault();
          callbacks.onAddChild(item.id);
        } else if (e.key === " " && item.children.length > 0) {
          e.preventDefault();
          callbacks.onToggleCollapse(item.id);
        }
      };

      // Pointer-based drag: free placement in "free" mode, tree reorder otherwise
      nodeCardMap.set(item.id, { layoutNode: node, card });
      if (layoutMode === "free") {
        attachFreePointerDrag(card, node);
      } else {
        attachCardPointerDrag(card, item);
      }

      nodesLayer.append(card);
      for (const child of node.children) drawNode(child);
    };

    drawNode(root);

    stage.append(svg, nodesLayer);
    sizer.append(stage);
    viewport.append(sizer);
    viewportWrap.append(viewport, minimap);
    applyZoom(stage, zoomLabel, syncMinimap);

    canvasCol.append(toolbar, viewportWrap);
    updateInspector();
    shell.append(canvasCol, inspector);
    host.replaceChildren(shell);
    viewport.scrollLeft = savedScrollLeft;
    viewport.scrollTop = savedScrollTop;
    inspector.scrollTop = savedInspectorScrollTop;
    syncMinimap();
    requestAnimationFrame(syncMinimap);
  }

  return {
    render,
    getSelectedId: () => primarySelectedId,
    selectNode: (id: string | null) => {
      if (id) {
        selectedIds = new Set([id]);
        primarySelectedId = id;
      } else {
        selectedIds.clear();
        primarySelectedId = null;
      }
    },
    fitToView,
    getLayoutMode: () => layoutMode,
    buildCurrentSvg: () => {
      if (!lastRootLayout) return "";
      return buildExportSvg(
        lastRootLayout,
        callbacks.getDoc(),
        lastCanvasSize.width,
        lastCanvasSize.height,
        layoutMode === "free",
      );
    },
  };
}
