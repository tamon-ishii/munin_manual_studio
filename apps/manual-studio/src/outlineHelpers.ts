export type OutlineNodeKind = "section" | "page" | "heading" | "point";
export type OutlineNodeStatus = "" | "todo" | "draft" | "review" | "done";
export type OutlineNodeSize = "sm" | "md" | "lg";

export interface OutlineNodeStyle {
  border_color?: string;
  bg_color?: string;
  text_color?: string;
  font_size?: OutlineNodeSize;
  card_size?: OutlineNodeSize;
  x?: number;
  y?: number;
}

export interface OutlineNodeItem {
  id: string;
  title: string;
  note: string;
  kind: OutlineNodeKind;
  page?: string;
  collapsed?: boolean;
  status?: OutlineNodeStatus;
  assets?: string[];
  tags?: string[];
  style?: OutlineNodeStyle;
  children: OutlineNodeItem[];
}

export interface OutlineDocumentData {
  version: number;
  title: string;
  updated_at: string;
  root_style?: OutlineNodeStyle;
  nodes: OutlineNodeItem[];
}

export interface HeadingPositionInfo {
  title: string;
  level: number;
  start: number;
  heading_end: number;
}

export interface PageStateInfo {
  exists: boolean;
  char_count: number;
  title: string;
  headings?: string[];
  heading_positions?: HeadingPositionInfo[];
}

export interface OutlineReviewResult {
  summary: string;
  strengths: string[];
  gaps: string[];
  duplicates: string[];
  flow_suggestions: string[];
}

export type OutlineFilterMode = "all" | "missing" | "drift" | "todo" | "draft" | "review" | "done";

export const OUTLINE_KIND_LABELS: Record<OutlineNodeKind, string> = {
  section: "テーマ",
  page: "トピック",
  heading: "サブトピック",
  point: "メモ",
};

export const OUTLINE_STATUS_LABELS: Record<OutlineNodeStatus, string> = {
  "": "状態なし",
  todo: "未着手",
  draft: "下書き",
  review: "レビュー中",
  done: "完了",
};

export function cleanOutlineNodeStyle(next?: OutlineNodeStyle | null): OutlineNodeStyle | undefined {
  if (!next) return undefined;
  const out: OutlineNodeStyle = {};
  if (next.border_color) out.border_color = next.border_color;
  if (next.bg_color) out.bg_color = next.bg_color;
  if (next.text_color) out.text_color = next.text_color;
  if (next.font_size && next.font_size !== "md") out.font_size = next.font_size;
  if (next.card_size && next.card_size !== "md") out.card_size = next.card_size;
  if (typeof next.x === "number" && Number.isFinite(next.x)) out.x = Math.round(next.x);
  if (typeof next.y === "number" && Number.isFinite(next.y)) out.y = Math.round(next.y);
  return Object.keys(out).length > 0 ? out : undefined;
}

export function hasOutlineAppearanceStyle(style?: OutlineNodeStyle): boolean {
  if (!style) return false;
  return Boolean(
    style.border_color ||
      style.bg_color ||
      style.text_color ||
      (style.font_size && style.font_size !== "md") ||
      (style.card_size && style.card_size !== "md"),
  );
}

/** Replace appearance fields (colors & sizes) while preserving free-layout (x, y) coordinates. */
export function mergeOutlineAppearanceKeepingPos(
  existing: OutlineNodeStyle | undefined,
  incoming: OutlineNodeStyle | undefined,
): OutlineNodeStyle | undefined {
  return cleanOutlineNodeStyle({
    border_color: incoming?.border_color,
    bg_color: incoming?.bg_color,
    text_color: incoming?.text_color,
    font_size: incoming?.font_size,
    card_size: incoming?.card_size,
    x: existing?.x,
    y: existing?.y,
  });
}

/** Patch selected fields onto an existing style, or reset appearance when patch is null. */
export function patchOutlineNodeStyle(
  existing: OutlineNodeStyle | undefined,
  patch: Partial<OutlineNodeStyle> | null,
): OutlineNodeStyle | undefined {
  if (patch === null) {
    return mergeOutlineAppearanceKeepingPos(existing, undefined);
  }
  return cleanOutlineNodeStyle({ ...(existing || {}), ...patch });
}

/** Strip free-layout coordinates while preserving colors and sizes. */
export function clearOutlineFreePosition(style?: OutlineNodeStyle): OutlineNodeStyle | undefined {
  if (!style) return undefined;
  return cleanOutlineNodeStyle({
    border_color: style.border_color,
    bg_color: style.bg_color,
    text_color: style.text_color,
    font_size: style.font_size,
    card_size: style.card_size,
  });
}

let localIdSeq = 1;
export function createNodeId(): string {
  localIdSeq += 1;
  return `outline-${Date.now().toString(36)}-${localIdSeq}`;
}

export function cloneNodes(nodes?: OutlineNodeItem[]): OutlineNodeItem[] {
  if (!Array.isArray(nodes)) return [];
  return nodes.map((n) => ({
    id: n.id,
    title: n.title || "",
    note: n.note || "",
    kind: n.kind || "heading",
    ...(n.page ? { page: n.page } : {}),
    ...(n.collapsed ? { collapsed: true } : {}),
    ...(n.status ? { status: n.status } : {}),
    ...(Array.isArray(n.assets) && n.assets.length > 0 ? { assets: [...n.assets] } : {}),
    ...(Array.isArray(n.tags) && n.tags.length > 0 ? { tags: [...n.tags] } : {}),
    ...(n.style && Object.values(n.style).some(Boolean) ? { style: { ...n.style } } : {}),
    children: cloneNodes(n.children),
  }));
}

export function cloneDoc(doc: OutlineDocumentData): OutlineDocumentData {
  return {
    version: 1,
    title: doc?.title || "",
    updated_at: doc?.updated_at || "",
    ...(doc?.root_style && Object.values(doc.root_style).some(Boolean)
      ? { root_style: { ...doc.root_style } }
      : {}),
    nodes: cloneNodes(doc?.nodes),
  };
}

export function suggestPagePath(title: string, existingNodes: OutlineNodeItem[]): string {
  const used = new Set<string>();
  const walk = (items: OutlineNodeItem[]) => {
    for (const item of items) {
      if (item.page) used.add(item.page.toLowerCase());
      walk(item.children);
    }
  };
  walk(existingNodes);
  if (!used.has("index.md")) return "index.md";
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = slug.length >= 3 ? slug : `page-${String(used.size + 1).padStart(2, "0")}`;
  let candidate = `${base}.md`;
  let n = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${base}-${n}.md`;
    n += 1;
  }
  return candidate;
}

export interface NodeLocation {
  parentList: OutlineNodeItem[];
  index: number;
  parentNode: OutlineNodeItem | null;
  insidePage: boolean;
}

export function locateNode(
  nodes: OutlineNodeItem[],
  id: string,
  parentNode: OutlineNodeItem | null = null,
  insidePage = false,
): NodeLocation | null {
  for (let i = 0; i < nodes.length; i++) {
    const item = nodes[i];
    if (item.id === id) {
      return { parentList: nodes, index: i, parentNode, insidePage };
    }
    const nextInside = insidePage || item.kind === "page" || Boolean(item.page);
    const found = locateNode(item.children, id, item, nextInside);
    if (found) return found;
  }
  return null;
}

export function isDescendant(node: OutlineNodeItem, targetId: string): boolean {
  for (const child of node.children) {
    if (child.id === targetId || isDescendant(child, targetId)) return true;
  }
  return false;
}

export function sanitizeSubtreeInsidePage(node: OutlineNodeItem): void {
  delete node.page;
  if (node.kind === "page" || node.kind === "section") {
    node.kind = "heading";
  }
  for (const child of node.children) {
    sanitizeSubtreeInsidePage(child);
  }
}

export function moveNodeRelative(
  nodes: OutlineNodeItem[],
  sourceId: string,
  targetId: string,
  position: "before" | "inside" | "after",
): boolean {
  if (sourceId === targetId) return false;
  const sourceLoc = locateNode(nodes, sourceId);
  if (!sourceLoc) return false;
  const movingNode = sourceLoc.parentList[sourceLoc.index];
  if (isDescendant(movingNode, targetId)) return false;

  // Remove source first
  sourceLoc.parentList.splice(sourceLoc.index, 1);

  const targetLoc = locateNode(nodes, targetId);
  if (!targetLoc) {
    sourceLoc.parentList.splice(sourceLoc.index, 0, movingNode);
    return false;
  }

  const targetNode = targetLoc.parentList[targetLoc.index];
  const willBeInsidePage =
    position === "inside"
      ? targetLoc.insidePage || targetNode.kind === "page" || Boolean(targetNode.page)
      : targetLoc.insidePage;

  if (willBeInsidePage) {
    sanitizeSubtreeInsidePage(movingNode);
  } else if (movingNode.kind === "point") {
    movingNode.kind = "heading";
  }

  if (position === "inside") {
    targetNode.collapsed = false;
    targetNode.children.push(movingNode);
  } else if (position === "before") {
    targetLoc.parentList.splice(targetLoc.index, 0, movingNode);
  } else {
    targetLoc.parentList.splice(targetLoc.index + 1, 0, movingNode);
  }
  return true;
}

export function duplicateSubtree(
  node: OutlineNodeItem,
  allNodes: OutlineNodeItem[],
): OutlineNodeItem {
  const clone = cloneNodes([node])[0];
  const reassign = (item: OutlineNodeItem, isRoot: boolean) => {
    item.id = createNodeId();
    if (isRoot && item.title) {
      item.title = `${item.title}（コピー）`;
    }
    if (item.kind === "page" || item.page) {
      const base = (item.page || "").replace(/\.md$/i, "");
      item.page = suggestPagePath(base || item.title, [...allNodes, clone]);
    }
    for (const child of item.children) {
      reassign(child, false);
    }
  };
  reassign(clone, true);
  return clone;
}

export function countPages(nodes: OutlineNodeItem[]): number {
  let count = 0;
  for (const n of nodes) {
    if (n.kind === "page" || Boolean(n.page)) count += 1;
    count += countPages(n.children);
  }
  return count;
}

export function collectPageNodes(nodes: OutlineNodeItem[]): OutlineNodeItem[] {
  const result: OutlineNodeItem[] = [];
  const walk = (items: OutlineNodeItem[]) => {
    for (const item of items) {
      if (item.kind === "page" || Boolean(item.page)) {
        result.push(item);
      } else {
        walk(item.children);
      }
    }
  };
  walk(nodes);
  return result;
}

export function collectDuplicatePages(nodes: OutlineNodeItem[]): Set<string> {
  const counts = new Map<string, number>();
  for (const pageNode of collectPageNodes(nodes)) {
    const key = (pageNode.page || "").replace(/^\/+/, "").toLowerCase();
    if (!key) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const dupes = new Set<string>();
  for (const [key, count] of counts) {
    if (count > 1) dupes.add(key);
  }
  return dupes;
}

export function collectOrphanPages(
  nodes: OutlineNodeItem[],
  pageStates: Record<string, PageStateInfo>,
): Array<{ page: string; info: PageStateInfo }> {
  const registered = new Set<string>();
  for (const pageNode of collectPageNodes(nodes)) {
    const key = (pageNode.page || "").replace(/^\/+/, "").toLowerCase();
    if (key) registered.add(key);
  }
  return Object.entries(pageStates)
    .filter(([page, info]) => info.exists && !registered.has(page.replace(/^\/+/, "").toLowerCase()))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([page, info]) => ({ page, info }));
}

export function unmatchedHeadings(expected: string[], actual: string[]): string[] {
  const remaining = new Map<string, number>();
  for (const title of actual) remaining.set(title, (remaining.get(title) ?? 0) + 1);
  return expected.filter((title) => {
    const count = remaining.get(title) ?? 0;
    if (count === 0) return true;
    remaining.set(title, count - 1);
    return false;
  });
}

export function plannedHeadings(nodes: OutlineNodeItem[]): string[] {
  return nodes.flatMap((node) => [
    ...(node.kind === "heading" && node.title.trim() ? [node.title.trim()] : []),
    ...plannedHeadings(node.children),
  ]);
}

export function hasHeadingDrift(
  node: OutlineNodeItem,
  pageStates: Record<string, PageStateInfo>,
): boolean {
  if (node.kind !== "page" || !node.page) return false;
  const page = node.page.replace(/^\/+/, "");
  const actual = pageStates[page]?.headings;
  if (!actual) return false;
  const expected = plannedHeadings(node.children);
  return unmatchedHeadings(expected, actual).length + unmatchedHeadings(actual, expected).length > 0;
}

export interface ProgressSummary {
  totalPages: number;
  existingPages: number;
  missingPages: number;
  driftPages: number;
  donePages: number;
  reviewPages: number;
  draftPages: number;
  todoPages: number;
}

export function computeProgressSummary(
  nodes: OutlineNodeItem[],
  pageStates: Record<string, PageStateInfo>,
): ProgressSummary {
  const pages = collectPageNodes(nodes);
  let existingPages = 0;
  let missingPages = 0;
  let driftPages = 0;
  let donePages = 0;
  let reviewPages = 0;
  let draftPages = 0;
  let todoPages = 0;
  for (const node of pages) {
    const key = (node.page || "").replace(/^\/+/, "");
    const exists = Boolean(key && pageStates[key]?.exists);
    if (exists) existingPages += 1;
    else missingPages += 1;
    if (hasHeadingDrift(node, pageStates)) driftPages += 1;
    const status = node.status || (exists ? "draft" : "todo");
    if (status === "done") donePages += 1;
    else if (status === "review") reviewPages += 1;
    else if (status === "draft") draftPages += 1;
    else todoPages += 1;
  }
  return {
    totalPages: pages.length,
    existingPages,
    missingPages,
    driftPages,
    donePages,
    reviewPages,
    draftPages,
    todoPages,
  };
}

export function nodeMatchesFilter(
  node: OutlineNodeItem,
  query: string,
  filter: OutlineFilterMode,
  pageStates: Record<string, PageStateInfo>,
): boolean {
  const q = query.trim().toLowerCase();
  const selfTextMatch =
    !q ||
    node.title.toLowerCase().includes(q) ||
    node.note.toLowerCase().includes(q) ||
    (node.page || "").toLowerCase().includes(q) ||
    (node.assets || []).some((a) => a.toLowerCase().includes(q));

  const key = (node.page || "").replace(/^\/+/, "");
  const exists = Boolean(key && pageStates[key]?.exists);
  const effectiveStatus = node.status || (node.kind === "page" ? (exists ? "draft" : "todo") : "");

  let selfFilterMatch = true;
  if (filter === "missing") {
    selfFilterMatch = node.kind === "page" && !exists;
  } else if (filter === "drift") {
    selfFilterMatch = hasHeadingDrift(node, pageStates);
  } else if (filter !== "all") {
    selfFilterMatch = effectiveStatus === filter;
  }

  if (selfTextMatch && selfFilterMatch) return true;
  return node.children.some((child) => nodeMatchesFilter(child, query, filter, pageStates));
}

export function exportOutlineToMarkdown(doc: OutlineDocumentData): string {
  const lines: string[] = [`# ${doc.title || "マニュアル構成案"}`, ""];
  const walk = (nodes: OutlineNodeItem[], depth: number) => {
    const indent = "  ".repeat(depth);
    for (const node of nodes) {
      const tag =
        node.kind === "section"
          ? "[章] "
          : node.kind === "page"
            ? `[ページ: ${node.page || "未設定"}] `
            : node.kind === "point"
              ? "[要点] "
              : "";
      const statusTag = node.status ? ` (${OUTLINE_STATUS_LABELS[node.status]})` : "";
      lines.push(`${indent}- ${tag}${node.title || "無題"}${statusTag}`);
      if (node.note.trim()) {
        lines.push(`${indent}  - メモ: ${node.note.trim().replace(/\r?\n/g, " / ")}`);
      }
      if (node.assets && node.assets.length > 0) {
        lines.push(`${indent}  - 画像/図解: ${node.assets.join(", ")}`);
      }
      if (node.children.length > 0) {
        walk(node.children, depth + 1);
      }
    }
  };
  walk(doc.nodes, 0);
  return `${lines.join("\n").trimEnd()}\n`;
}

export function parseMarkdownToOutlineNodes(
  rawText: string,
  existingNodes: OutlineNodeItem[],
): OutlineNodeItem[] {
  const lines = rawText.replace(/\r\n/g, "\n").split("\n");
  const roots: OutlineNodeItem[] = [];
  const stack: Array<{ depth: number; node: OutlineNodeItem; insidePage: boolean }> = [];
  const allKnown = [...existingNodes];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    let depth = 0;
    let text = trimmed;

    const headingMatch = rawLine.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    const bulletMatch = rawLine.match(/^(\s*)(?:[-*+]|\d+\.)\s+(.+)$/);

    if (headingMatch) {
      depth = Math.max(0, headingMatch[1].length - 1);
      text = headingMatch[2].trim();
    } else if (bulletMatch) {
      const spaces = bulletMatch[1].replace(/\t/g, "  ").length;
      depth = Math.floor(spaces / 2);
      text = bulletMatch[2].trim();
    } else {
      depth = 0;
      text = trimmed;
    }

    while (stack.length > 0 && stack[stack.length - 1].depth >= depth) {
      stack.pop();
    }

    const parentEntry = stack[stack.length - 1];
    const insidePage = parentEntry ? parentEntry.insidePage : false;

    let kind: OutlineNodeKind = insidePage ? (depth >= 2 ? "point" : "heading") : "page";
    let pagePath: string | undefined;

    const sectionTag = text.match(/^\[章\]\s*(.+)$/);
    const pageTag = text.match(/^\[ページ:\s*([^\]]+)\]\s*(.+)$/);
    const pointTag = text.match(/^\[要点\]\s*(.+)$/);

    if (sectionTag && !insidePage) {
      kind = "section";
      text = sectionTag[1].trim();
    } else if (pageTag && !insidePage) {
      kind = "page";
      pagePath = pageTag[1].trim();
      text = pageTag[2].trim();
    } else if (pointTag) {
      kind = insidePage ? "point" : "heading";
      text = pointTag[1].trim();
    }

    if (kind === "page") {
      if (!pagePath || pagePath === "未設定") {
        pagePath = suggestPagePath(text, allKnown);
      } else if (!pagePath.toLowerCase().endsWith(".md")) {
        pagePath = `${pagePath}.md`;
      }
    }

    const node: OutlineNodeItem = {
      id: createNodeId(),
      title: text,
      note: "",
      kind,
      ...(kind === "page" && pagePath ? { page: pagePath } : {}),
      children: [],
    };
    allKnown.push(node);

    if (parentEntry) {
      parentEntry.node.children.push(node);
    } else {
      roots.push(node);
    }
    stack.push({ depth, node, insidePage: insidePage || kind === "page" });
  }

  return roots;
}
