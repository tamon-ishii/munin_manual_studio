import { featureDialog } from "./imageDialogs";
import { reviewSelection } from "./selectionAi";

export type OutlineNodeKind = "section" | "page" | "heading" | "point";

export interface OutlineNodeItem {
  id: string;
  title: string;
  note: string;
  kind: OutlineNodeKind;
  page?: string;
  collapsed?: boolean;
  children: OutlineNodeItem[];
}

export interface OutlineDocumentData {
  version: number;
  title: string;
  updated_at: string;
  nodes: OutlineNodeItem[];
}

interface PageStateInfo {
  exists: boolean;
  char_count: number;
  title: string;
  headings?: string[];
}

interface GeneratedPageCandidate {
  node_id: string;
  page: string;
  title: string;
  section?: string;
  exists: boolean;
  existing_content: string;
  existing_revision?: string | null;
  section_markdown?: string;
  generated_content: string;
}

export interface OutlineEditorOptions {
  rpc: (action: string, options?: Record<string, unknown>, root?: string) => Promise<string>;
  getProjectRoot: () => string;
  getCurrentEditor: () => { page: string; content: string; dirty: boolean } | null;
  openFolderDialog: () => void;
  openAiSettings: () => void;
  openPageInEditor: (page: string) => Promise<void>;
  applyAdoptedContentToOpenEditor: (page: string, nextContent: string, beforeContent: string) => Promise<boolean>;
  refreshWorkspace: () => Promise<void>;
  reportStatus: (message: string, isError?: boolean) => void;
}

export interface OutlineEditorController {
  refresh: () => Promise<void>;
  focusFirstInput: () => void;
}

function formatErr(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function unmatchedHeadings(expected: string[], actual: string[]): string[] {
  const remaining = new Map<string, number>();
  for (const title of actual) remaining.set(title, (remaining.get(title) ?? 0) + 1);
  return expected.filter((title) => {
    const count = remaining.get(title) ?? 0;
    if (count === 0) return true;
    remaining.set(title, count - 1);
    return false;
  });
}

function plannedHeadings(nodes: OutlineNodeItem[]): string[] {
  return nodes.flatMap((node) => [
    ...(node.kind === "heading" && node.title.trim() ? [node.title.trim()] : []),
    ...plannedHeadings(node.children),
  ]);
}

let localIdSeq = 1;
function createNodeId(): string {
  localIdSeq += 1;
  return `outline-${Date.now().toString(36)}-${localIdSeq}`;
}

function cloneNodes(nodes?: OutlineNodeItem[]): OutlineNodeItem[] {
  if (!Array.isArray(nodes)) return [];
  return nodes.map((n) => ({
    id: n.id,
    title: n.title || "",
    note: n.note || "",
    kind: n.kind || "heading",
    ...(n.page ? { page: n.page } : {}),
    ...(n.collapsed ? { collapsed: true } : {}),
    children: cloneNodes(n.children),
  }));
}

function cloneDoc(doc: OutlineDocumentData): OutlineDocumentData {
  return {
    version: 1,
    title: doc?.title || "",
    updated_at: doc?.updated_at || "",
    nodes: cloneNodes(doc?.nodes),
  };
}

function suggestPagePath(title: string, existingNodes: OutlineNodeItem[]): string {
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

interface NodeLocation {
  parentList: OutlineNodeItem[];
  index: number;
  parentNode: OutlineNodeItem | null;
  insidePage: boolean;
}

function locateNode(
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

function sanitizeSubtreeInsidePage(node: OutlineNodeItem): void {
  delete node.page;
  if (node.kind === "page" || node.kind === "section") {
    node.kind = "heading";
  }
  for (const child of node.children) {
    sanitizeSubtreeInsidePage(child);
  }
}

function countPages(nodes: OutlineNodeItem[]): number {
  let count = 0;
  for (const n of nodes) {
    if (n.kind === "page" || Boolean(n.page)) count += 1;
    count += countPages(n.children);
  }
  return count;
}

export function setupOutlineEditor(
  host: HTMLElement,
  options: OutlineEditorOptions,
): OutlineEditorController {
  let loadedRoot = "";
  let doc: OutlineDocumentData = { version: 1, title: "", updated_at: "", nodes: [] };
  let pageStates: Record<string, PageStateInfo> = {};
  let existingPageCount = 0;
  let expandedNotes = new Set<string>();
  let undoStack: OutlineDocumentData[] = [];
  let redoStack: OutlineDocumentData[] = [];
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let busy = false;
  let loadVersion = 0;

  host.replaceChildren();
  host.classList.add("outline-editor-root");

  // Empty state (when no workspace folder is open)
  const emptyView = document.createElement("section");
  emptyView.className = "outline-empty-workspace";
  const emptyTitle = document.createElement("h2");
  emptyTitle.textContent = "プロジェクトを開いてアウトラインを始める";
  const emptyDesc = document.createElement("p");
  emptyDesc.className = "muted";
  emptyDesc.textContent =
    "プロジェクト全体の章・ページ構成から、各ページの見出し・書くべき要点までを階層構造で整理し、AIでマニュアル原稿を自動生成できます。";
  const emptyOpenBtn = document.createElement("button");
  emptyOpenBtn.type = "button";
  emptyOpenBtn.className = "primary";
  emptyOpenBtn.textContent = "フォルダーを開く";
  emptyOpenBtn.onclick = () => options.openFolderDialog();
  emptyView.append(emptyTitle, emptyDesc, emptyOpenBtn);

  // Active workspace container
  const workspaceView = document.createElement("div");
  workspaceView.className = "outline-workspace-view";
  workspaceView.hidden = true;

  // Header & Top Toolbar
  const topBar = document.createElement("div");
  topBar.className = "outline-topbar";

  const titleRow = document.createElement("div");
  titleRow.className = "outline-title-row";

  const titleLabel = document.createElement("label");
  titleLabel.className = "outline-doc-title-field";
  const titleSpan = document.createElement("span");
  titleSpan.className = "outline-field-caption";
  titleSpan.textContent = "マニュアル名";
  const titleInput = document.createElement("input");
  titleInput.id = "outline-doc-title";
  titleInput.type = "text";
  titleInput.placeholder = "マニュアル全体のタイトル";
  titleInput.setAttribute("aria-label", "マニュアル全体のタイトル");
  titleLabel.append(titleSpan, titleInput);

  const metaCluster = document.createElement("div");
  metaCluster.className = "outline-meta-cluster";

  const saveStateBadge = document.createElement("span");
  saveStateBadge.id = "outline-save-state";
  saveStateBadge.className = "muted outline-save-state";
  saveStateBadge.setAttribute("role", "status");
  saveStateBadge.setAttribute("aria-live", "polite");
  saveStateBadge.textContent = "準備完了";

  const retrySaveBtn = document.createElement("button");
  retrySaveBtn.type = "button";
  retrySaveBtn.textContent = "再試行";
  retrySaveBtn.hidden = true;

  const syncNavLabel = document.createElement("label");
  syncNavLabel.className = "setting-checkbox outline-sync-nav-toggle";
  const syncNavCheck = document.createElement("input");
  syncNavCheck.id = "outline-sync-nav-check";
  syncNavCheck.type = "checkbox";
  syncNavCheck.checked = true;
  const syncNavText = document.createElement("span");
  syncNavText.textContent = "公開目次(nav)と同期";
  syncNavLabel.append(syncNavCheck, syncNavText);

  const saveNowBtn = document.createElement("button");
  saveNowBtn.id = "outline-save-btn";
  saveNowBtn.type = "button";
  saveNowBtn.textContent = "アウトラインを保存";

  metaCluster.append(saveStateBadge, retrySaveBtn, syncNavLabel, saveNowBtn);
  titleRow.append(titleLabel, metaCluster);

  // Action Toolbar
  const actionRow = document.createElement("div");
  actionRow.className = "outline-action-row";

  const buildGroup = document.createElement("div");
  buildGroup.className = "outline-btn-group";

  const addPageBtn = document.createElement("button");
  addPageBtn.id = "outline-add-page-btn";
  addPageBtn.type = "button";
  addPageBtn.textContent = "＋ ページ追加";
  addPageBtn.title = "新しい原稿ページ項目を追加します";

  const addSectionBtn = document.createElement("button");
  addSectionBtn.id = "outline-add-section-btn";
  addSectionBtn.type = "button";
  addSectionBtn.textContent = "＋ 章グループ";
  addSectionBtn.title = "複数ページを束ねる章（セクション）を追加します";

  const undoOutlineBtn = document.createElement("button");
  undoOutlineBtn.id = "outline-undo-btn";
  undoOutlineBtn.type = "button";
  undoOutlineBtn.textContent = "↶ 戻す";
  undoOutlineBtn.title = "アウトライン操作を元に戻す (Ctrl/Cmd+Z)";
  undoOutlineBtn.disabled = true;

  const redoOutlineBtn = document.createElement("button");
  redoOutlineBtn.id = "outline-redo-btn";
  redoOutlineBtn.type = "button";
  redoOutlineBtn.textContent = "↷ やり直す";
  redoOutlineBtn.title = "アウトライン操作をやり直す (Ctrl/Cmd+Shift+Z)";
  redoOutlineBtn.disabled = true;

  const foldAllBtn = document.createElement("button");
  foldAllBtn.type = "button";
  foldAllBtn.textContent = "すべて折りたたむ";

  const expandAllBtn = document.createElement("button");
  expandAllBtn.type = "button";
  expandAllBtn.textContent = "すべて展開";

  buildGroup.append(addPageBtn, addSectionBtn, undoOutlineBtn, redoOutlineBtn, foldAllBtn, expandAllBtn);

  const generateGroup = document.createElement("div");
  generateGroup.className = "outline-btn-group outline-generate-group";

  const aiSuggestBtn = document.createElement("button");
  aiSuggestBtn.id = "outline-ai-suggest-btn";
  aiSuggestBtn.type = "button";
  aiSuggestBtn.textContent = "AIでアウトライン作成…";
  aiSuggestBtn.title = "プロジェクト情報と要望からAIが章・ページ・見出し構成を提案します";

  const importExistingBtn = document.createElement("button");
  importExistingBtn.id = "outline-import-existing-btn";
  importExistingBtn.type = "button";
  importExistingBtn.textContent = "既存原稿から取り込む";
  importExistingBtn.title = "現在のMarkdown原稿の見出し階層をアウトラインへ取り込みます";

  const starterTemplateBtn = document.createElement("button");
  starterTemplateBtn.id = "outline-template-btn";
  starterTemplateBtn.type = "button";
  starterTemplateBtn.textContent = "定番テンプレート";
  starterTemplateBtn.title = "AI設定なしですぐ使える標準的な4ページ構成を作成します";

  const skeletonGenerateBtn = document.createElement("button");
  skeletonGenerateBtn.id = "outline-generate-skeleton-btn";
  skeletonGenerateBtn.type = "button";
  skeletonGenerateBtn.textContent = "見出し骨格を出力";
  skeletonGenerateBtn.title = "AIを使わず、現在のアウトラインからMarkdown見出しと要点を出力します";

  const aiGenerateAllBtn = document.createElement("button");
  aiGenerateAllBtn.id = "outline-generate-all-btn";
  aiGenerateAllBtn.type = "button";
  aiGenerateAllBtn.className = "primary";
  aiGenerateAllBtn.textContent = "AIでマニュアルを生成…";
  aiGenerateAllBtn.title = "アウトラインを元にAIが各ページのMarkdown原稿を自動生成します";

  generateGroup.append(
    aiSuggestBtn,
    importExistingBtn,
    starterTemplateBtn,
    skeletonGenerateBtn,
    aiGenerateAllBtn,
  );

  actionRow.append(buildGroup, generateGroup);

  const shortcutHint = document.createElement("p");
  shortcutHint.className = "muted outline-shortcut-hint";
  shortcutHint.textContent =
    "Enter: 次の項目を追加 / Tab: 1段下げる（インデント） / Shift+Tab: 1段上げる / Alt+↑↓: 並び替え / ↑↓: 項目間移動";

  // Recovery / Feedback Banner inside panel
  const recoveryBar = document.createElement("div");
  recoveryBar.id = "outline-recovery-bar";
  recoveryBar.className = "outline-recovery-bar";
  recoveryBar.hidden = true;
  recoveryBar.setAttribute("role", "alert");

  topBar.append(titleRow, actionRow, shortcutHint, recoveryBar);

  // Tree Canvas
  const treeContainer = document.createElement("div");
  treeContainer.id = "outline-tree-container";
  treeContainer.className = "outline-tree-container";

  workspaceView.append(topBar, treeContainer);
  host.append(emptyView, workspaceView);

  function clearRecovery(): void {
    recoveryBar.hidden = true;
    recoveryBar.replaceChildren();
  }

  function showRecovery(
    message: string,
    actions: Array<{ label: string; primary?: boolean; run: () => void }>,
  ): void {
    recoveryBar.replaceChildren();
    const msg = document.createElement("span");
    msg.className = "outline-recovery-message";
    msg.textContent = message;
    const btnWrap = document.createElement("div");
    btnWrap.className = "actions outline-recovery-actions";
    for (const act of actions) {
      const btn = document.createElement("button");
      btn.type = "button";
      if (act.primary) btn.className = "primary";
      btn.textContent = act.label;
      btn.onclick = () => {
        clearRecovery();
        act.run();
      };
      btnWrap.append(btn);
    }
    const dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.textContent = "閉じる";
    dismiss.onclick = clearRecovery;
    btnWrap.append(dismiss);
    recoveryBar.append(msg, btnWrap);
    recoveryBar.hidden = false;
  }

  function setBusyState(nextBusy: boolean, progressText?: string): void {
    busy = nextBusy;
    addPageBtn.disabled = nextBusy;
    addSectionBtn.disabled = nextBusy;
    aiSuggestBtn.disabled = nextBusy;
    importExistingBtn.disabled = nextBusy;
    starterTemplateBtn.disabled = nextBusy;
    skeletonGenerateBtn.disabled = nextBusy || doc.nodes.length === 0;
    aiGenerateAllBtn.disabled = nextBusy || doc.nodes.length === 0;
    saveNowBtn.disabled = nextBusy;
    undoOutlineBtn.disabled = nextBusy || undoStack.length === 0;
    redoOutlineBtn.disabled = nextBusy || redoStack.length === 0;
    treeContainer.querySelectorAll<HTMLButtonElement>("button.outline-row-btn").forEach((btn) => {
      if (btn.getAttribute("aria-label") === "階層を1段上げる") {
        const item = btn.closest<HTMLElement>(".outline-node-item");
        btn.disabled = nextBusy || item?.dataset.depth === "0";
      } else if (!btn.hasAttribute("aria-expanded")) {
        btn.disabled = nextBusy;
      }
    });
    if (progressText) {
      saveStateBadge.textContent = progressText;
    }
  }

  function pushUndoSnapshot(): void {
    undoStack.push(cloneDoc(doc));
    if (undoStack.length > 50) undoStack.shift();
    redoStack = [];
    undoOutlineBtn.disabled = busy || undoStack.length === 0;
    redoOutlineBtn.disabled = true;
  }

  function scheduleAutoSave(): void {
    if (saveTimer) clearTimeout(saveTimer);
    retrySaveBtn.hidden = true;
    saveStateBadge.textContent = "未保存の変更あり…";
    const targetRoot = options.getProjectRoot();
    const snapshot = cloneDoc(doc);
    saveTimer = setTimeout(() => {
      void persistOutline(targetRoot, snapshot, false);
    }, 550);
  }

  async function persistOutline(
    targetRoot: string,
    snapshot: OutlineDocumentData,
    syncNav: boolean,
  ): Promise<boolean> {
    if (!targetRoot || targetRoot !== options.getProjectRoot()) return false;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    saveStateBadge.textContent = "保存中…";
    retrySaveBtn.hidden = true;
    try {
      const raw = await options.rpc(
        "outline-save",
        { outline: snapshot, sync_nav: syncNav },
        targetRoot,
      );
      if (targetRoot !== options.getProjectRoot()) return false;
      const parsed = JSON.parse(raw) as {
        outline: OutlineDocumentData;
        synced_nav_count?: number;
        page_states?: Record<string, PageStateInfo>;
      };
      if (parsed.page_states) pageStates = parsed.page_states;
      saveStateBadge.textContent =
        syncNav && parsed.synced_nav_count
          ? `保存済み（公開目次 ${parsed.synced_nav_count} ページ同期）`
          : "自動保存済み";
      return true;
    } catch (error) {
      if (targetRoot !== options.getProjectRoot()) return false;
      saveStateBadge.textContent = "保存に失敗しました";
      retrySaveBtn.hidden = false;
      retrySaveBtn.onclick = () => {
        void persistOutline(targetRoot, cloneDoc(doc), syncNav);
      };
      options.reportStatus(`アウトラインの保存に失敗しました: ${String(error)}`, true);
      return false;
    }
  }

  function focusNodeInput(nodeId: string, cursorAtEnd = true): void {
    const applyFocus = (): boolean => {
      const input = treeContainer.querySelector<HTMLInputElement>(
        `input.outline-node-title-input[data-node-id="${CSS.escape(nodeId)}"]`,
      );
      if (!input) return false;
      input.focus();
      if (cursorAtEnd) {
        const len = input.value.length;
        input.setSelectionRange(len, len);
      }
      return true;
    };
    if (!applyFocus()) {
      requestAnimationFrame(() => {
        applyFocus();
      });
    }
  }

  function updateToolbarCounts(): void {
    const pagesCount = countPages(doc.nodes);
    skeletonGenerateBtn.disabled = busy || doc.nodes.length === 0;
    aiGenerateAllBtn.disabled = busy || doc.nodes.length === 0;
    aiGenerateAllBtn.textContent =
      pagesCount > 0 ? `AIでマニュアルを生成（${pagesCount}ページ）…` : "AIでマニュアルを生成…";
    undoOutlineBtn.disabled = busy || undoStack.length === 0;
    redoOutlineBtn.disabled = busy || redoStack.length === 0;
  }

  const headingChecks: Array<() => void> = [];

  function renderTree(): void {
    updateToolbarCounts();
    headingChecks.length = 0;
    treeContainer.replaceChildren();

    if (doc.nodes.length === 0) {
      const onboarding = document.createElement("div");
      onboarding.className = "outline-onboarding-card";
      const h = document.createElement("h3");
      h.textContent = "アウトラインはまだ空です";
      const p = document.createElement("p");
      p.className = "muted";
      p.textContent =
        "白紙から項目を追加して考えを組み立てるか、AIによるたたき台作成・定番テンプレート・既存原稿からの取り込みで始められます。";
      const btns = document.createElement("div");
      btns.className = "actions";

      const startBlank = document.createElement("button");
      startBlank.type = "button";
      startBlank.className = "primary";
      startBlank.textContent = "＋ 最初のページ項目を追加";
      startBlank.onclick = () => addTopNode("page");

      const startTemplate = document.createElement("button");
      startTemplate.type = "button";
      startTemplate.textContent = "定番テンプレートで始める（AI不要）";
      startTemplate.onclick = () => void applyStarterTemplate();

      const startAi = document.createElement("button");
      startAi.type = "button";
      startAi.textContent = "AIでアウトラインたたき台を作成…";
      startAi.onclick = () => openAiSuggestDialog();

      btns.append(startBlank, startTemplate, startAi);

      if (existingPageCount > 0) {
        const startImport = document.createElement("button");
        startImport.type = "button";
        startImport.textContent = `既存の原稿（${existingPageCount}件）から取り込む`;
        startImport.onclick = () => void handleImportExisting();
        btns.append(startImport);
      }

      onboarding.append(h, p, btns);
      treeContainer.append(onboarding);
      return;
    }

    const rootList = document.createElement("div");
    rootList.className = "outline-node-list outline-root-list";
    doc.nodes.forEach((node) => {
      rootList.append(renderNodeElement(node, 0, false));
    });
    treeContainer.append(rootList);
  }

  function renderNodeElement(
    node: OutlineNodeItem,
    depth: number,
    insidePage: boolean,
  ): HTMLElement {
    const wrapper = document.createElement("div");
    wrapper.className = `outline-node-item kind-${node.kind}`;
    wrapper.dataset.nodeId = node.id;
    wrapper.dataset.depth = String(depth);

    const row = document.createElement("div");
    row.className = "outline-node-row";

    // Collapse / Bullet toggle
    const foldBtn = document.createElement("button");
    foldBtn.type = "button";
    foldBtn.className = "outline-fold-btn";
    if (node.children.length > 0) {
      foldBtn.textContent = node.collapsed ? "▸" : "▾";
      foldBtn.title = node.collapsed ? "子項目を展開" : "子項目を折りたたむ";
      foldBtn.setAttribute("aria-label", foldBtn.title);
      foldBtn.onclick = () => {
        node.collapsed = !node.collapsed;
        scheduleAutoSave();
        renderTree();
      };
    } else {
      foldBtn.textContent = node.kind === "point" ? "•" : "◦";
      foldBtn.disabled = true;
      foldBtn.tabIndex = -1;
      foldBtn.setAttribute("aria-hidden", "true");
    }

    // Kind selector
    const kindSelect = document.createElement("select");
    kindSelect.className = `outline-kind-select kind-${node.kind}`;
    kindSelect.setAttribute("aria-label", "項目の種類");
    const allowedKinds: Array<[OutlineNodeKind, string]> = insidePage
      ? [
          ["heading", `見出し (H${Math.min(depth + 1, 6)})`],
          ["point", "要点メモ"],
        ]
      : [
          ["page", "ページ"],
          ["section", "章グループ"],
          ["heading", "見出し"],
        ];
    for (const [val, label] of allowedKinds) {
      kindSelect.add(new Option(label, val));
    }
    if (!allowedKinds.some(([k]) => k === node.kind)) {
      kindSelect.add(new Option(node.kind, node.kind));
    }
    kindSelect.value = node.kind;
    kindSelect.onchange = () => {
      pushUndoSnapshot();
      const nextKind = kindSelect.value as OutlineNodeKind;
      node.kind = nextKind;
      if (nextKind === "page") {
        if (!node.page) node.page = suggestPagePath(node.title, doc.nodes);
        for (const child of node.children) sanitizeSubtreeInsidePage(child);
      } else {
        delete node.page;
      }
      scheduleAutoSave();
      renderTree();
      focusNodeInput(node.id);
    };

    // Title Input
    const titleField = document.createElement("input");
    titleField.type = "text";
    titleField.className = "outline-node-title-input";
    titleField.dataset.nodeId = node.id;
    titleField.value = node.title;
    titleField.placeholder =
      node.kind === "page"
        ? "ページのタイトル（例：導入とクイックスタート）"
        : node.kind === "section"
          ? "章グループ名"
          : node.kind === "point"
            ? "書くべき要点・手順・注意事項"
            : "見出しタイトル";
    titleField.setAttribute("aria-label", `${node.kind}のタイトル`);
    titleField.oninput = () => {
      node.title = titleField.value;
      headingChecks.forEach((update) => update());
      scheduleAutoSave();
    };
    titleField.onkeydown = (event) => handleNodeTitleKeydown(event, node);

    row.append(foldBtn, kindSelect, titleField);

    // Page path input & existing file status badge when kind === "page"
    if (node.kind === "page") {
      const pagePathInput = document.createElement("input");
      pagePathInput.type = "text";
      pagePathInput.className = "outline-page-path-input";
      pagePathInput.value = node.page || "";
      pagePathInput.placeholder = "index.md";
      pagePathInput.title = "出力先のMarkdownファイルパス（docs相対）";
      pagePathInput.setAttribute("aria-label", `${node.title || "ページ"}のファイルパス`);
      pagePathInput.onchange = () => {
        pushUndoSnapshot();
        const val = pagePathInput.value.trim().replace(/\\/g, "/");
        node.page = val
          ? val.toLowerCase().endsWith(".md")
            ? val
            : `${val}.md`
          : suggestPagePath(node.title, doc.nodes);
        scheduleAutoSave();
        renderTree();
      };

      const cleanPageKey = (node.page || "").replace(/^\/+/, "");
      const stateInfo = cleanPageKey ? pageStates[cleanPageKey] : undefined;
      if (stateInfo?.exists) {
        const openExistingBtn = document.createElement("button");
        openExistingBtn.type = "button";
        openExistingBtn.className = "outline-page-status-badge is-existing";
        openExistingBtn.textContent = `原稿あり (${stateInfo.char_count}文字)`;
        openExistingBtn.title = "クリックして既存の原稿をエディタで開く";
        openExistingBtn.onclick = () => {
          if (cleanPageKey) void options.openPageInEditor(cleanPageKey);
        };
        row.append(pagePathInput, openExistingBtn);
      } else {
        const newBadge = document.createElement("span");
        newBadge.className = "outline-page-status-badge is-new";
        newBadge.textContent = "原稿未作成";
        row.append(pagePathInput, newBadge);
      }
    }

    // Row Actions
    const rowActions = document.createElement("div");
    rowActions.className = "outline-row-actions";

    const addChildBtn = document.createElement("button");
    addChildBtn.type = "button";
    addChildBtn.className = "outline-row-btn";
    addChildBtn.textContent = "＋子";
    addChildBtn.title = "子項目（見出しまたは要点）を追加";
    addChildBtn.disabled = busy;
    addChildBtn.onclick = () => addChildToNode(node, insidePage || node.kind === "page");

    const hasNote = Boolean(node.note && node.note.trim());
    const isNoteOpen = hasNote || expandedNotes.has(node.id);
    const noteBtn = document.createElement("button");
    noteBtn.type = "button";
    noteBtn.className = `outline-row-btn${hasNote ? " has-note" : ""}`;
    noteBtn.textContent = "メモ";
    noteBtn.title = "書くべき要点やAIへの執筆指示メモを編集";
    noteBtn.setAttribute("aria-expanded", String(isNoteOpen));
    noteBtn.onclick = () => {
      if (expandedNotes.has(node.id)) {
        expandedNotes.delete(node.id);
      } else {
        expandedNotes.add(node.id);
      }
      renderTree();
    };

    const aiExpandBtn = document.createElement("button");
    aiExpandBtn.type = "button";
    aiExpandBtn.className = "outline-row-btn";
    aiExpandBtn.textContent = "AI展開";
    aiExpandBtn.title = `「${node.title || "この項目"}」の配下に小見出し・要点をAI提案して追加`;
    aiExpandBtn.disabled = busy;
    aiExpandBtn.onclick = () => void expandNodeWithAi(node);

    rowActions.append(addChildBtn, noteBtn, aiExpandBtn);

    if (node.kind === "page" || (insidePage && node.kind === "heading")) {
      const genItemBtn = document.createElement("button");
      genItemBtn.type = "button";
      genItemBtn.className = "outline-row-btn outline-row-generate-btn";
      genItemBtn.textContent = node.kind === "page" ? "ページ生成" : "節を生成";
      genItemBtn.title =
        node.kind === "page"
          ? `「${node.title}」の原稿をAI生成します（既存原稿がある場合はDiff確認）`
          : `「${node.title}」セクションだけをAI生成して原稿へDiff反映します`;
      genItemBtn.disabled = busy;
      genItemBtn.onclick = () =>
        void runManuscriptGeneration(
          node.kind === "page" ? "page" : "section",
          node.id,
          true,
        );
      rowActions.append(genItemBtn);
    }

    const indentOutBtn = document.createElement("button");
    indentOutBtn.type = "button";
    indentOutBtn.className = "outline-row-btn outline-icon-btn";
    indentOutBtn.textContent = "←";
    indentOutBtn.title = "階層を1段上げる (Shift+Tab)";
    indentOutBtn.setAttribute("aria-label", "階層を1段上げる");
    indentOutBtn.disabled = busy || depth === 0;
    indentOutBtn.onclick = () => outdentNode(node.id);

    const indentInBtn = document.createElement("button");
    indentInBtn.type = "button";
    indentInBtn.className = "outline-row-btn outline-icon-btn";
    indentInBtn.textContent = "→";
    indentInBtn.title = "階層を1段下げる (Tab)";
    indentInBtn.setAttribute("aria-label", "階層を1段下げる");
    indentInBtn.disabled = busy;
    indentInBtn.onclick = () => indentNode(node.id);

    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "outline-row-btn outline-icon-btn outline-delete-btn";
    deleteBtn.textContent = "×";
    deleteBtn.title = "この項目を削除";
    deleteBtn.setAttribute("aria-label", `「${node.title || "項目"}」を削除`);
    deleteBtn.disabled = busy;
    deleteBtn.onclick = () => removeNode(node.id);

    rowActions.append(indentOutBtn, indentInBtn, deleteBtn);
    row.append(rowActions);
    wrapper.append(row);

    if (node.kind === "page" && node.page) {
      const page = node.page.replace(/^\/+/, "");
      const details = document.createElement("details");
      details.className = "outline-heading-check";
      const summary = document.createElement("summary");
      const differences = document.createElement("ul");
      details.append(summary, differences);
      wrapper.append(details);
      const update = () => {
        const actual = pageStates[page]?.headings;
        const expected = plannedHeadings(node.children);
        const missing = actual ? unmatchedHeadings(expected, actual) : [];
        const extra = actual ? unmatchedHeadings(actual, expected) : [];
        details.hidden = missing.length + extra.length === 0;
        if (details.hidden) return;
        summary.textContent = `見出しのずれ（${missing.length + extra.length}件）`;
        differences.replaceChildren();
        for (const [label, titles] of [["原稿にない見出し", missing], ["原稿にだけある見出し", extra]] as const) {
          for (const title of titles) {
            const item = document.createElement("li");
            item.textContent = `${label}：${title}`;
            differences.append(item);
          }
        }
      };
      headingChecks.push(update);
      update();
    }

    // Expandable Note Editor
    if (isNoteOpen) {
      const noteWrap = document.createElement("div");
      noteWrap.className = "outline-node-note-wrap";
      const noteInput = document.createElement("textarea");
      noteInput.className = "outline-node-note-input";
      noteInput.rows = Math.min(5, Math.max(2, (node.note.match(/\n/g)?.length ?? 0) + 1));
      noteInput.placeholder = "この項目で説明する要点・前提・注意点・AIへの指示メモ…";
      noteInput.setAttribute("aria-label", `${node.title || "項目"}の要点メモ`);
      noteInput.value = node.note || "";
      noteInput.oninput = () => {
        node.note = noteInput.value;
        if (node.note.trim()) expandedNotes.add(node.id);
        scheduleAutoSave();
      };
      noteWrap.append(noteInput);
      wrapper.append(noteWrap);
    }

    // Children
    if (!node.collapsed && node.children.length > 0) {
      const childrenWrap = document.createElement("div");
      childrenWrap.className = "outline-node-children";
      const nextInsidePage = insidePage || node.kind === "page" || Boolean(node.page);
      node.children.forEach((child) => {
        childrenWrap.append(renderNodeElement(child, depth + 1, nextInsidePage));
      });
      wrapper.append(childrenWrap);
    }

    return wrapper;
  }

  function handleNodeTitleKeydown(event: KeyboardEvent, node: OutlineNodeItem): void {
    if (event.isComposing || event.keyCode === 229 || busy) return;

    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
      event.preventDefault();
      if (event.shiftKey) performRedo();
      else performUndo();
      return;
    }

    if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      insertSiblingAfter(node.id);
      return;
    }

    if (event.key === "Tab") {
      event.preventDefault();
      if (event.shiftKey) outdentNode(node.id);
      else indentNode(node.id);
      return;
    }

    if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      event.preventDefault();
      moveNodeVertical(node.id, event.key === "ArrowUp" ? -1 : 1);
      return;
    }

    if (!event.altKey && !event.ctrlKey && !event.metaKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      const allInputs = [...treeContainer.querySelectorAll<HTMLInputElement>("input.outline-node-title-input")];
      const idx = allInputs.findIndex((el) => el.dataset.nodeId === node.id);
      const target = event.key === "ArrowUp" ? allInputs[idx - 1] : allInputs[idx + 1];
      if (target) {
        event.preventDefault();
        target.focus();
      }
      return;
    }

    if (
      event.key === "Backspace" &&
      node.title === "" &&
      !node.note.trim() &&
      node.children.length === 0
    ) {
      const allInputs = [...treeContainer.querySelectorAll<HTMLInputElement>("input.outline-node-title-input")];
      if (allInputs.length > 1) {
        event.preventDefault();
        const idx = allInputs.findIndex((el) => el.dataset.nodeId === node.id);
        const prevId = allInputs[Math.max(0, idx - 1)]?.dataset.nodeId;
        removeNode(node.id, prevId);
      }
    }
  }

  function addTopNode(kind: "page" | "section"): void {
    pushUndoSnapshot();
    const id = createNodeId();
    const defaultTitle = kind === "page" ? "" : "新しい章";
    const newNode: OutlineNodeItem = {
      id,
      title: defaultTitle,
      note: "",
      kind,
      ...(kind === "page" ? { page: suggestPagePath("page", doc.nodes) } : {}),
      children: [],
    };
    doc.nodes.push(newNode);
    scheduleAutoSave();
    renderTree();
    focusNodeInput(id);
  }

  function addChildToNode(parent: OutlineNodeItem, childInsidePage: boolean): void {
    pushUndoSnapshot();
    parent.collapsed = false;
    const id = createNodeId();
    const childKind: OutlineNodeKind = childInsidePage
      ? parent.kind === "heading"
        ? "point"
        : "heading"
      : "page";
    const child: OutlineNodeItem = {
      id,
      title: "",
      note: "",
      kind: childKind,
      ...(childKind === "page" ? { page: suggestPagePath("page", doc.nodes) } : {}),
      children: [],
    };
    parent.children.push(child);
    scheduleAutoSave();
    renderTree();
    focusNodeInput(id);
  }

  function insertSiblingAfter(nodeId: string): void {
    const loc = locateNode(doc.nodes, nodeId);
    if (!loc) return;
    pushUndoSnapshot();
    const current = loc.parentList[loc.index];
    // If Enter is pressed on a page or section that already has expanded children, still add sibling at same level
    // so Tab immediately nests it inside if desired.
    const nextKind: OutlineNodeKind = loc.insidePage
      ? current.kind === "point"
        ? "point"
        : "heading"
      : current.kind === "section"
        ? "section"
        : "page";
    const id = createNodeId();
    const created: OutlineNodeItem = {
      id,
      title: "",
      note: "",
      kind: nextKind,
      ...(nextKind === "page" ? { page: suggestPagePath("page", doc.nodes) } : {}),
      children: [],
    };
    loc.parentList.splice(loc.index + 1, 0, created);
    scheduleAutoSave();
    renderTree();
    focusNodeInput(id);
  }

  function indentNode(nodeId: string): void {
    const loc = locateNode(doc.nodes, nodeId);
    if (!loc || loc.index === 0) return;
    pushUndoSnapshot();
    const prevSibling = loc.parentList[loc.index - 1];
    const [moving] = loc.parentList.splice(loc.index, 1);
    prevSibling.collapsed = false;
    const targetInsidePage =
      loc.insidePage || prevSibling.kind === "page" || Boolean(prevSibling.page);
    if (targetInsidePage) {
      sanitizeSubtreeInsidePage(moving);
    }
    prevSibling.children.push(moving);
    scheduleAutoSave();
    renderTree();
    focusNodeInput(nodeId);
  }

  function outdentNode(nodeId: string): void {
    const loc = locateNode(doc.nodes, nodeId);
    if (!loc || !loc.parentNode) return;
    const parentLoc = locateNode(doc.nodes, loc.parentNode.id);
    if (!parentLoc) return;
    pushUndoSnapshot();
    const [moving] = loc.parentList.splice(loc.index, 1);
    if (!parentLoc.insidePage && moving.kind === "point") {
      moving.kind = "heading";
    }
    parentLoc.parentList.splice(parentLoc.index + 1, 0, moving);
    scheduleAutoSave();
    renderTree();
    focusNodeInput(nodeId);
  }

  function moveNodeVertical(nodeId: string, delta: -1 | 1): void {
    const loc = locateNode(doc.nodes, nodeId);
    if (!loc) return;
    const targetIdx = loc.index + delta;
    if (targetIdx < 0 || targetIdx >= loc.parentList.length) return;
    pushUndoSnapshot();
    const [moving] = loc.parentList.splice(loc.index, 1);
    loc.parentList.splice(targetIdx, 0, moving);
    scheduleAutoSave();
    renderTree();
    focusNodeInput(nodeId);
  }

  function removeNode(nodeId: string, focusAfterId?: string): void {
    const loc = locateNode(doc.nodes, nodeId);
    if (!loc) return;
    pushUndoSnapshot();
    loc.parentList.splice(loc.index, 1);
    expandedNotes.delete(nodeId);
    scheduleAutoSave();
    renderTree();
    if (focusAfterId) focusNodeInput(focusAfterId);
  }

  function performUndo(): void {
    const prev = undoStack.pop();
    if (!prev) return;
    redoStack.push(cloneDoc(doc));
    doc = prev;
    titleInput.value = doc.title;
    scheduleAutoSave();
    renderTree();
  }

  function performRedo(): void {
    const next = redoStack.pop();
    if (!next) return;
    undoStack.push(cloneDoc(doc));
    doc = next;
    titleInput.value = doc.title;
    scheduleAutoSave();
    renderTree();
  }

  function setAllCollapsed(collapsed: boolean): void {
    const walk = (items: OutlineNodeItem[]) => {
      for (const item of items) {
        if (item.children.length > 0) item.collapsed = collapsed;
        walk(item.children);
      }
    };
    walk(doc.nodes);
    scheduleAutoSave();
    renderTree();
  }

  async function applyStarterTemplate(): Promise<void> {
    const root = options.getProjectRoot();
    if (!root || busy) return;
    clearRecovery();
    setBusyState(true, "テンプレートを準備しています…");
    try {
      const raw = await options.rpc("outline-template", { topic: doc.title }, root);
      if (root !== options.getProjectRoot()) return;
      const parsed = JSON.parse(raw) as {
        outline: OutlineDocumentData;
        page_states?: Record<string, PageStateInfo>;
      };
      pushUndoSnapshot();
      doc = cloneDoc(parsed.outline);
      if (parsed.page_states) pageStates = parsed.page_states;
      titleInput.value = doc.title;
      await persistOutline(root, cloneDoc(doc), false);
      renderTree();
      options.reportStatus("定番構成のアウトラインを作成しました。");
    } catch (error) {
      options.reportStatus(formatErr(error), true);
    } finally {
      setBusyState(false);
      updateToolbarCounts();
    }
  }

  async function handleImportExisting(): Promise<void> {
    const root = options.getProjectRoot();
    if (!root || busy) return;
    clearRecovery();
    setBusyState(true, "既存の原稿から見出し構造を取り込んでいます…");
    try {
      const raw = await options.rpc("outline-import-existing", {}, root);
      if (root !== options.getProjectRoot()) return;
      const parsed = JSON.parse(raw) as {
        outline: OutlineDocumentData;
        imported_pages: number;
        page_states?: Record<string, PageStateInfo>;
      };
      pushUndoSnapshot();
      doc = cloneDoc(parsed.outline);
      if (parsed.page_states) pageStates = parsed.page_states;
      titleInput.value = doc.title;
      await persistOutline(root, cloneDoc(doc), false);
      renderTree();
      options.reportStatus(`${parsed.imported_pages} ページの原稿からアウトラインを取り込みました。`);
    } catch (error) {
      const msg = formatErr(error);
      options.reportStatus(msg, true);
      showRecovery(msg, [
        { label: "定番テンプレートを作成", primary: true, run: () => void applyStarterTemplate() },
      ]);
    } finally {
      setBusyState(false);
      updateToolbarCounts();
    }
  }

  function openAiSuggestDialog(): void {
    const root = options.getProjectRoot();
    if (!root || busy) return;

    const { dialog, body } = featureDialog("AIでアウトラインたたき台を作成");
    dialog.id = "outline-ai-suggest-dialog";
    dialog.dataset.dialogInitialWidth = "560";

    const intro = document.createElement("p");
    intro.className = "muted";
    intro.textContent =
      "プロジェクトの執筆方針・対象アプリ情報・用語集を踏まえ、AIがマニュアル全体の章・ページ構成と各ページの見出し・要点を提案します。";

    const promptLabel = document.createElement("label");
    promptLabel.textContent = "マニュアルのテーマ・含めたい内容（任意）";
    const promptArea = document.createElement("textarea");
    promptArea.id = "outline-ai-suggest-prompt";
    promptArea.rows = 4;
    promptArea.placeholder =
      "例：初めて使う担当者向けに、初期設定・日々の基本操作・画面撮影手順・よくあるトラブル対処をまとめたマニュアルにしたい";
    promptLabel.append(promptArea);

    const mergeLabel = document.createElement("label");
    mergeLabel.textContent = "現在のアウトラインへの反映方法";
    const mergeSelect = document.createElement("select");
    mergeSelect.id = "outline-ai-suggest-merge";
    mergeSelect.add(new Option("現在のアウトラインを置き換える（元に戻す操作で復元可）", "replace"));
    mergeSelect.add(new Option("現在のアウトラインの末尾に追加する", "append"));
    mergeLabel.append(mergeSelect);
    mergeLabel.hidden = doc.nodes.length === 0;

    const errorBox = document.createElement("div");
    errorBox.className = "outline-dialog-error-box";
    errorBox.hidden = true;
    errorBox.setAttribute("role", "alert");

    const actions = document.createElement("div");
    actions.className = "actions dialog-actions";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = "キャンセル";
    cancelBtn.onclick = () => dialog.close();

    const submitBtn = document.createElement("button");
    submitBtn.id = "outline-ai-suggest-submit";
    submitBtn.type = "button";
    submitBtn.className = "primary";
    submitBtn.textContent = "AIでたたき台を作成";

    actions.append(cancelBtn, submitBtn);
    body.append(intro, promptLabel, mergeLabel, errorBox, actions);
    promptArea.focus();

    submitBtn.onclick = () => {
      void (async () => {
        errorBox.hidden = true;
        errorBox.replaceChildren();
        submitBtn.disabled = true;
        cancelBtn.disabled = true;
        const originalLabel = submitBtn.textContent;
        submitBtn.textContent = "AIで構成案を作成中…";
        try {
          const raw = await options.rpc(
            "outline-ai-suggest",
            { mode: "full", prompt: promptArea.value.trim() },
            root,
          );
          if (root !== options.getProjectRoot()) return;
          const parsed = JSON.parse(raw) as {
            outline: OutlineDocumentData;
            page_states?: Record<string, PageStateInfo>;
          };
          pushUndoSnapshot();
          const suggestedDoc = cloneDoc(parsed.outline);
          if (doc.nodes.length > 0 && mergeSelect.value === "append") {
            doc.nodes.push(...suggestedDoc.nodes);
          } else {
            doc = suggestedDoc;
            titleInput.value = doc.title;
          }
          if (parsed.page_states) pageStates = parsed.page_states;
          await persistOutline(root, cloneDoc(doc), false);
          renderTree();
          dialog.close();
          options.reportStatus("AIがアウトラインのたたき台を作成しました。");
        } catch (error) {
          const msg = formatErr(error);
          const p = document.createElement("p");
          p.className = "dialog-error";
          p.textContent = msg;
          const recActions = document.createElement("div");
          recActions.className = "actions";
          const openSettingsBtn = document.createElement("button");
          openSettingsBtn.type = "button";
          openSettingsBtn.textContent = "AI接続を設定する…";
          openSettingsBtn.onclick = () => {
            dialog.close();
            options.openAiSettings();
          };
          const fallbackTplBtn = document.createElement("button");
          fallbackTplBtn.type = "button";
          fallbackTplBtn.textContent = "定番テンプレートで始める（AI不要）";
          fallbackTplBtn.onclick = () => {
            dialog.close();
            void applyStarterTemplate();
          };
          recActions.append(openSettingsBtn, fallbackTplBtn);
          errorBox.append(p, recActions);
          errorBox.hidden = false;
        } finally {
          submitBtn.disabled = false;
          cancelBtn.disabled = false;
          submitBtn.textContent = originalLabel;
        }
      })();
    };
  }

  async function expandNodeWithAi(node: OutlineNodeItem): Promise<void> {
    const root = options.getProjectRoot();
    if (!root || busy) return;
    clearRecovery();
    setBusyState(true, `「${node.title || "項目"}」をAI展開中…`);
    try {
      const raw = await options.rpc(
        "outline-ai-suggest",
        { mode: "expand", outline: cloneDoc(doc), target_id: node.id },
        root,
      );
      if (root !== options.getProjectRoot()) return;
      const parsed = JSON.parse(raw) as { children: OutlineNodeItem[] };
      if (!parsed.children?.length) {
        options.reportStatus("追加する展開項目がありませんでした。");
        return;
      }
      pushUndoSnapshot();
      const loc = locateNode(doc.nodes, node.id);
      if (loc) {
        const target = loc.parentList[loc.index];
        target.collapsed = false;
        target.children.push(...cloneNodes(parsed.children));
      }
      await persistOutline(root, cloneDoc(doc), false);
      renderTree();
      options.reportStatus(`「${node.title}」に ${parsed.children.length} 件の子項目を追加しました。`);
    } catch (error) {
      const msg = String(error);
      options.reportStatus(msg, true);
      showRecovery(msg, [
        { label: "AI接続を設定する…", primary: true, run: () => options.openAiSettings() },
      ]);
    } finally {
      setBusyState(false);
      updateToolbarCounts();
    }
  }

  async function runManuscriptGeneration(
    scope: "all" | "page" | "section",
    targetId: string | undefined,
    useAi: boolean,
    retryFeedback = "",
  ): Promise<void> {
    const root = options.getProjectRoot();
    if (!root || busy) return;
    clearRecovery();

    let instruction = retryFeedback;
    if (useAi && scope === "all" && !retryFeedback) {
      const confirmed = await askGenerationOptionsDialog(countPages(doc.nodes) || 1);
      if (!confirmed) return;
      instruction = confirmed.instruction;
      syncNavCheck.checked = confirmed.syncNav;
    }

    setBusyState(
      true,
      useAi ? "アウトラインからマニュアル原稿をAI生成しています…" : "見出し骨格を作成しています…",
    );

    const progressTimer = useAi
      ? setInterval(() => {
          void options
            .rpc("agent-progress", {}, root)
            .then((raw) => {
              const p = JSON.parse(raw) as { logs?: Array<{ message?: string }> };
              const latest = p.logs?.at(-1)?.message;
              if (latest && busy) saveStateBadge.textContent = latest;
            })
            .catch(() => {});
        }, 900)
      : null;

    try {
      const openEditor = options.getCurrentEditor();
      const raw = await options.rpc(
        "outline-generate-manuscript",
        {
          outline: cloneDoc(doc),
          scope,
          target_id: targetId,
          instruction,
          use_ai: useAi,
          ...(openEditor
            ? { editor_page: openEditor.page, editor_content: openEditor.content }
            : {}),
        },
        root,
      );
      if (root !== options.getProjectRoot()) return;
      const parsed = JSON.parse(raw) as {
        scope: string;
        use_ai: boolean;
        items: GeneratedPageCandidate[];
      };
      const items = parsed.items || [];
      if (items.length === 0) {
        options.reportStatus("生成されたページがありません。", true);
        return;
      }

      setBusyState(false, "生成結果を確認してください");
      updateToolbarCounts();

      // Single existing page or single section -> go straight into Studio's hunk-by-hunk Diff Review!
      if (items.length === 1 && items[0].exists) {
        const single = items[0];
        const decision = await reviewSelection(
          `${single.page}（アウトラインから生成）`,
          single.existing_content,
          single.generated_content,
          undefined,
          "",
          useAi,
        );
        if (decision.action === "retry") {
          await runManuscriptGeneration(scope, targetId, useAi, decision.feedback);
          return;
        }
        if (decision.action !== "adopt") {
          saveStateBadge.textContent = "生成結果の反映をキャンセルしました";
          return;
        }
        await saveAdoptedSinglePage(root, single, decision.content);
        return;
      }

      // Multi-page or new page -> open dedicated Generation Review & Diff Selection Dialog
      await openBatchGenerationReviewDialog(root, items, useAi);
    } catch (error) {
      const msg = formatErr(error);
      options.reportStatus(msg, true);
      showRecovery(msg, [
        { label: "AI接続を設定する…", primary: true, run: () => options.openAiSettings() },
        {
          label: "見出し骨格として出力する（AI不要）",
          run: () => void runManuscriptGeneration(scope, targetId, false),
        },
      ]);
    } finally {
      if (progressTimer) clearInterval(progressTimer);
      setBusyState(false);
      updateToolbarCounts();
    }
  }

  function askGenerationOptionsDialog(
    pageCount: number,
  ): Promise<{ instruction: string; syncNav: boolean } | null> {
    const { dialog, body } = featureDialog("アウトラインからマニュアルをAI生成");
    dialog.id = "outline-generate-options-dialog";
    dialog.dataset.dialogInitialWidth = "540";

    const desc = document.createElement("p");
    desc.className = "muted";
    desc.textContent = `現在のアウトライン（対象 ${pageCount} ページ）を元にAIがMarkdown原稿を作成します。保存前にプレビューと既存原稿との差分（Diff）を確認できます。`;

    const instLabel = document.createElement("label");
    instLabel.textContent = "AIへの追加執筆指示（任意）";
    const instInput = document.createElement("textarea");
    instInput.id = "outline-generate-instruction";
    instInput.rows = 3;
    instInput.placeholder =
      "例：専門用語をかみ砕いて初心者向けに説明し、手順の後に確認ポイントを入れてください";
    instLabel.append(instInput);

    const navLabel = document.createElement("label");
    navLabel.className = "setting-checkbox";
    const navCb = document.createElement("input");
    navCb.type = "checkbox";
    navCb.checked = syncNavCheck.checked;
    const navSpan = document.createElement("span");
    navSpan.textContent = "公開サイト目次（nav）にもアウトラインの章・ページ順を反映する";
    navLabel.append(navCb, navSpan);

    const actions = document.createElement("div");
    actions.className = "actions dialog-actions";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = "キャンセル";
    const runBtn = document.createElement("button");
    runBtn.id = "outline-generate-confirm-btn";
    runBtn.type = "button";
    runBtn.className = "primary";
    runBtn.textContent = "原稿案を生成する";
    actions.append(cancelBtn, runBtn);

    body.append(desc, instLabel, navLabel, actions);
    instInput.focus();

    return new Promise((resolve) => {
      let result: { instruction: string; syncNav: boolean } | null = null;
      cancelBtn.onclick = () => dialog.close();
      runBtn.onclick = () => {
        result = { instruction: instInput.value.trim(), syncNav: navCb.checked };
        dialog.close();
      };
      dialog.addEventListener("close", () => resolve(result), { once: true });
    });
  }

  async function saveAdoptedSinglePage(
    root: string,
    candidate: GeneratedPageCandidate,
    adoptedContent: string,
  ): Promise<void> {
    const pageRel = candidate.page;
    const appliedInOpenEditor = await options.applyAdoptedContentToOpenEditor(
      pageRel,
      adoptedContent,
      candidate.existing_content,
    );
    if (appliedInOpenEditor) {
      await persistOutline(root, cloneDoc(doc), syncNavCheck.checked);
    } else {
      const applyRaw = await options.rpc(
        "outline-apply-pages",
        {
          pages: [{ page: pageRel, content: adoptedContent, revision: candidate.existing_revision }],
          outline: cloneDoc(doc),
          sync_nav: syncNavCheck.checked,
        },
        root,
      );
      const applyRes = JSON.parse(applyRaw) as {
        page_states?: Record<string, PageStateInfo>;
      };
      if (applyRes.page_states) pageStates = applyRes.page_states;
    }
    await options.refreshWorkspace();
    if (!appliedInOpenEditor) {
      await options.openPageInEditor(pageRel);
    }
    renderTree();
    saveStateBadge.textContent = `${pageRel} に反映しました`;
    options.reportStatus(`${pageRel} にアウトライン生成原稿を反映しました。`);
  }

  async function openBatchGenerationReviewDialog(
    root: string,
    candidates: GeneratedPageCandidate[],
    usedAi: boolean,
  ): Promise<void> {
    const { dialog, body } = featureDialog(
      usedAi ? "AI生成されたマニュアル原稿の確認・反映" : "見出し骨格原稿の確認・反映",
    );
    dialog.id = "outline-generation-review-dialog";
    dialog.dataset.dialogExpandable = "true";
    dialog.dataset.dialogInitialWidth = "1020";

    const selectedPages = new Set<string>(candidates.map((c) => c.page));
    const workingContents = new Map<string, string>(
      candidates.map((c) => [c.page, c.generated_content]),
    );
    let activePage = candidates[0].page;

    const topNote = document.createElement("p");
    topNote.className = "muted";
    topNote.textContent =
      "保存するページを選択し、内容を確認してください。既存の原稿があるページは「既存原稿とDiff比較・部分採用…」から変更箇所ごとに取捨選択できます。";

    const layout = document.createElement("div");
    layout.className = "outline-review-split";

    const leftPane = document.createElement("div");
    leftPane.className = "outline-review-page-list";

    const rightPane = document.createElement("div");
    rightPane.className = "outline-review-detail";

    layout.append(leftPane, rightPane);

    const footer = document.createElement("div");
    footer.className = "outline-review-footer";

    const syncLabel = document.createElement("label");
    syncLabel.className = "setting-checkbox";
    const syncCb = document.createElement("input");
    syncCb.type = "checkbox";
    syncCb.checked = syncNavCheck.checked;
    const syncText = document.createElement("span");
    syncText.textContent = "公開目次（nav）も更新する";
    syncLabel.append(syncCb, syncText);

    const footerBtns = document.createElement("div");
    footerBtns.className = "actions";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = "破棄して閉じる";
    cancelBtn.onclick = () => dialog.close();

    const applyBtn = document.createElement("button");
    applyBtn.id = "outline-review-apply-btn";
    applyBtn.type = "button";
    applyBtn.className = "primary";

    footerBtns.append(cancelBtn, applyBtn);
    footer.append(syncLabel, footerBtns);

    const errorEl = document.createElement("p");
    errorEl.className = "dialog-error";
    errorEl.hidden = true;
    errorEl.setAttribute("role", "alert");

    body.append(topNote, layout, errorEl, footer);

    function updateApplyButton(): void {
      applyBtn.disabled = selectedPages.size === 0;
      applyBtn.textContent = `選択した ${selectedPages.size} ページを保存`;
    }

    function renderLeftList(): void {
      leftPane.replaceChildren();
      for (const item of candidates) {
        const card = document.createElement("div");
        card.className = `outline-review-page-item${item.page === activePage ? " is-active" : ""}`;

        const check = document.createElement("input");
        check.type = "checkbox";
        check.checked = selectedPages.has(item.page);
        check.setAttribute("aria-label", `${item.page} を保存対象に含める`);
        check.onchange = () => {
          if (check.checked) selectedPages.add(item.page);
          else selectedPages.delete(item.page);
          updateApplyButton();
        };

        const selectBtn = document.createElement("button");
        selectBtn.type = "button";
        selectBtn.className = "outline-review-select-btn";
        const nameStrong = document.createElement("strong");
        nameStrong.textContent = item.title;
        const pathSmall = document.createElement("small");
        pathSmall.textContent = item.page;
        selectBtn.append(nameStrong, pathSmall);
        selectBtn.onclick = () => {
          activePage = item.page;
          renderLeftList();
          renderRightDetail();
        };

        const badge = document.createElement("span");
        badge.className = `outline-page-status-badge ${item.exists ? "is-existing" : "is-new"}`;
        badge.textContent = item.exists ? "既存あり" : "新規";

        card.append(check, selectBtn, badge);
        leftPane.append(card);
      }
      updateApplyButton();
    }

    function renderRightDetail(): void {
      rightPane.replaceChildren();
      const current = candidates.find((c) => c.page === activePage) ?? candidates[0];
      const head = document.createElement("div");
      head.className = "outline-review-detail-header";
      const titleGroup = document.createElement("div");
      const h3 = document.createElement("h3");
      h3.textContent = `${current.title} (${current.page})`;
      titleGroup.append(h3);
      head.append(titleGroup);

      if (current.exists) {
        const diffBtn = document.createElement("button");
        diffBtn.type = "button";
        diffBtn.className = "outline-open-diff-btn";
        diffBtn.textContent = "既存原稿とDiff比較・部分採用…";
        diffBtn.onclick = () => {
          void (async () => {
            const latestDraft = workingContents.get(current.page) ?? current.generated_content;
            const decision = await reviewSelection(
              `${current.page} の差分確認`,
              current.existing_content,
              latestDraft,
              undefined,
              "",
              false,
            );
            if (decision.action === "adopt") {
              workingContents.set(current.page, decision.content);
              selectedPages.add(current.page);
              renderLeftList();
              renderRightDetail();
            }
          })();
        };
        head.append(diffBtn);
      }

      const editorArea = document.createElement("textarea");
      editorArea.className = "outline-review-markdown-preview";
      editorArea.setAttribute("aria-label", `${current.page} の生成Markdown内容`);
      editorArea.value = workingContents.get(current.page) ?? current.generated_content;
      editorArea.oninput = () => {
        workingContents.set(current.page, editorArea.value);
      };

      rightPane.append(head, editorArea);
    }

    renderLeftList();
    renderRightDetail();

    await new Promise<void>((resolve) => {
      dialog.addEventListener("close", () => resolve(), { once: true });
      applyBtn.onclick = () => {
        void (async () => {
          const toSave = candidates
            .filter((c) => selectedPages.has(c.page))
            .map((c) => ({
              page: c.page,
              content: workingContents.get(c.page) ?? c.generated_content,
              existing: c.existing_content,
              revision: c.existing_revision,
            }));
          if (toSave.length === 0) return;
          applyBtn.disabled = true;
          cancelBtn.disabled = true;
          errorEl.hidden = true;
          try {
            const openEditor = options.getCurrentEditor();
            let handledOpenPage = "";
            if (openEditor) {
              const matching = toSave.find((item) => item.page === openEditor.page);
              if (matching) {
                const ok = await options.applyAdoptedContentToOpenEditor(
                  matching.page,
                  matching.content,
                  openEditor.content,
                );
                if (ok) handledOpenPage = matching.page;
              }
            }
            const remainingPages = toSave.filter((item) => item.page !== handledOpenPage);
            if (remainingPages.length > 0) {
              const raw = await options.rpc(
                "outline-apply-pages",
                {
                  pages: remainingPages.map(({ page, content, revision }) => ({ page, content, revision })),
                  outline: cloneDoc(doc),
                  sync_nav: syncCb.checked,
                },
                root,
              );
              const res = JSON.parse(raw) as {
                saved_pages: string[];
                page_states?: Record<string, PageStateInfo>;
              };
              if (res.page_states) pageStates = res.page_states;
            } else {
              await persistOutline(root, cloneDoc(doc), syncCb.checked);
            }
            syncNavCheck.checked = syncCb.checked;
            await options.refreshWorkspace();
            const firstSaved = toSave[0].page;
            if (firstSaved !== handledOpenPage) {
              await options.openPageInEditor(firstSaved);
            }
            renderTree();
            saveStateBadge.textContent = `${toSave.length} ページを保存しました`;
            options.reportStatus(`${toSave.length} ページの原稿を保存して開きました。`);
            dialog.close();
          } catch (error) {
            errorEl.textContent = String(error);
            errorEl.hidden = false;
            applyBtn.disabled = false;
            cancelBtn.disabled = false;
          }
        })();
      };
    });
  }

  // Wire top controls
  titleInput.oninput = () => {
    doc.title = titleInput.value;
    scheduleAutoSave();
  };
  saveNowBtn.onclick = () => {
    const root = options.getProjectRoot();
    if (root) void persistOutline(root, cloneDoc(doc), syncNavCheck.checked);
  };
  addPageBtn.onclick = () => addTopNode("page");
  addSectionBtn.onclick = () => addTopNode("section");
  undoOutlineBtn.onclick = performUndo;
  redoOutlineBtn.onclick = performRedo;
  foldAllBtn.onclick = () => setAllCollapsed(true);
  expandAllBtn.onclick = () => setAllCollapsed(false);
  aiSuggestBtn.onclick = openAiSuggestDialog;
  importExistingBtn.onclick = () => void handleImportExisting();
  starterTemplateBtn.onclick = () => void applyStarterTemplate();
  skeletonGenerateBtn.onclick = () => void runManuscriptGeneration("all", undefined, false);
  aiGenerateAllBtn.onclick = () => void runManuscriptGeneration("all", undefined, true);

  async function refresh(): Promise<void> {
    const root = options.getProjectRoot();
    if (!root) {
      loadedRoot = "";
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      emptyView.hidden = false;
      workspaceView.hidden = true;
      return;
    }

    emptyView.hidden = true;
    workspaceView.hidden = false;

    const isSameRoot = root === loadedRoot;
    const myVersion = ++loadVersion;
    try {
      const raw = await options.rpc("outline-read", {}, root);
      if (myVersion !== loadVersion || root !== options.getProjectRoot()) return;
      const parsed = JSON.parse(raw) as {
        exists: boolean;
        outline: OutlineDocumentData;
        existing_page_count: number;
        page_states: Record<string, PageStateInfo>;
      };
      existingPageCount = parsed.existing_page_count || 0;
      pageStates = parsed.page_states || {};
      if (!isSameRoot) {
        loadedRoot = root;
        undoStack = [];
        redoStack = [];
        expandedNotes = new Set();
        clearRecovery();
        doc = cloneDoc(parsed.outline);
        titleInput.value = doc.title;
        saveStateBadge.textContent = parsed.exists ? "保存済み" : "新規アウトライン";
      }
      renderTree();
    } catch (error) {
      if (myVersion !== loadVersion) return;
      options.reportStatus(`アウトラインを読み込めませんでした: ${String(error)}`, true);
    }
  }

  return {
    refresh,
    focusFirstInput: () => {
      const first = treeContainer.querySelector<HTMLInputElement>("input.outline-node-title-input");
      if (first) first.focus();
      else titleInput.focus();
    },
  };
}
