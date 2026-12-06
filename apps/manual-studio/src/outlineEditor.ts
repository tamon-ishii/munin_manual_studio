import { confirmAction, featureDialog } from "./imageDialogs";
import { reviewSelection } from "./selectionAi";
import {
  cloneDoc,
  cloneNodes,
  collectDuplicatePages,
  collectOrphanPages,
  collectPageNodes,
  computeProgressSummary,
  countPages,
  createNodeId,
  duplicateSubtree,
  exportOutlineToMarkdown,
  locateNode,
  moveNodeRelative,
  nodeMatchesFilter,
  OUTLINE_STATUS_LABELS,
  parseMarkdownToOutlineNodes,
  plannedHeadings,
  sanitizeSubtreeInsidePage,
  suggestPagePath,
  unmatchedHeadings,
  type OutlineDocumentData,
  type OutlineFilterMode,
  type OutlineNodeItem,
  type OutlineNodeKind,
  type OutlineReviewResult,
  type PageStateInfo,
} from "./outlineHelpers";

export type {
  OutlineDocumentData,
  OutlineNodeItem,
  OutlineNodeKind,
  OutlineNodeStatus,
} from "./outlineHelpers";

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
  openPageHeadingInEditor?: (page: string, start: number, end: number) => Promise<void>;
  listProjectAssets?: () => string[];
  moveExistingPageFile?: (fromRelPage: string, toRelPage: string) => Promise<boolean>;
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

interface MenuItemSpec {
  id?: string;
  label: string;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
  onSelect: () => void;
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
  let selectedPageIds = new Set<string>();
  let searchQuery = "";
  let filterMode: OutlineFilterMode = "all";
  let undoStack: OutlineDocumentData[] = [];
  let redoStack: OutlineDocumentData[] = [];
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let busy = false;
  let cancelGenerationRequested = false;
  let loadVersion = 0;
  let draggedNodeId: string | null = null;
  let activePopover: HTMLElement | null = null;

  host.replaceChildren();
  host.classList.add("outline-editor-root");

  function closePopover(): void {
    if (activePopover) {
      activePopover.remove();
      activePopover = null;
    }
  }

  document.addEventListener("pointerdown", (event) => {
    if (!activePopover) return;
    const target = event.target as Node | null;
    if (target && !activePopover.contains(target)) {
      closePopover();
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && activePopover) closePopover();
  });

  function openActionPopover(
    anchor: HTMLElement,
    groups: Array<Array<MenuItemSpec>>,
    menuId?: string,
  ): void {
    const wasSame = activePopover && menuId && activePopover.id === menuId;
    closePopover();
    if (wasSame) return;

    const menu = document.createElement("div");
    menu.className = "outline-popover-menu";
    menu.setAttribute("role", "menu");
    if (menuId) menu.id = menuId;

    groups.forEach((group, gIdx) => {
      const visibleItems = group.filter(Boolean);
      if (visibleItems.length === 0) return;
      if (gIdx > 0 && menu.childElementCount > 0) {
        const sep = document.createElement("div");
        sep.className = "outline-popover-sep";
        menu.append(sep);
      }
      for (const spec of visibleItems) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `outline-popover-item${spec.danger ? " is-danger" : ""}`;
        btn.setAttribute("role", "menuitem");
        if (spec.id) btn.id = spec.id;
        btn.disabled = Boolean(spec.disabled);
        const prefix = spec.checked !== undefined ? (spec.checked ? "✓ " : "　 ") : "";
        btn.textContent = `${prefix}${spec.label}`;
        btn.onclick = () => {
          closePopover();
          spec.onSelect();
        };
        menu.append(btn);
      }
    });

    document.body.append(menu);
    activePopover = menu;

    const rect = anchor.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const left = Math.min(
      Math.max(8, rect.right - menuRect.width),
      window.innerWidth - menuRect.width - 8,
    );
    const spaceBelow = window.innerHeight - rect.bottom;
    const top =
      spaceBelow >= menuRect.height + 8 || spaceBelow >= rect.top
        ? rect.bottom + 4
        : Math.max(8, rect.top - menuRect.height - 4);
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  // Empty state (when no workspace folder is open)
  const emptyView = document.createElement("section");
  emptyView.className = "outline-empty-workspace";
  const emptyTitle = document.createElement("h2");
  emptyTitle.textContent = "プロジェクトを開いてアウトラインを始める";
  const emptyDesc = document.createElement("p");
  emptyDesc.className = "muted";
  emptyDesc.textContent =
    "章・ページ構成から見出し・要点までを整理し、AIでマニュアル原稿を生成できます。";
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

  // Compact 2-row Topbar
  const topBar = document.createElement("div");
  topBar.className = "outline-topbar";

  // Row 1: Title + Essential Primary Controls + Tools Menu
  const titleRow = document.createElement("div");
  titleRow.className = "outline-title-row";

  const titleInput = document.createElement("input");
  titleInput.id = "outline-doc-title";
  titleInput.type = "text";
  titleInput.className = "outline-doc-title-input";
  titleInput.placeholder = "マニュアル全体のタイトル";
  titleInput.setAttribute("aria-label", "マニュアル全体のタイトル");

  const metaCluster = document.createElement("div");
  metaCluster.className = "outline-meta-cluster";

  const saveStateBadge = document.createElement("span");
  saveStateBadge.id = "outline-save-state";
  saveStateBadge.className = "muted outline-save-state";
  saveStateBadge.setAttribute("role", "status");
  saveStateBadge.setAttribute("aria-live", "polite");
  saveStateBadge.textContent = "準備完了";

  const cancelGenBtn = document.createElement("button");
  cancelGenBtn.id = "outline-cancel-gen-btn";
  cancelGenBtn.type = "button";
  cancelGenBtn.className = "outline-cancel-gen-btn";
  cancelGenBtn.textContent = "生成を中断";
  cancelGenBtn.hidden = true;
  cancelGenBtn.onclick = () => {
    cancelGenerationRequested = true;
    cancelGenBtn.disabled = true;
    saveStateBadge.textContent = "現在のページ完了後に中断します…";
  };

  const retrySaveBtn = document.createElement("button");
  retrySaveBtn.type = "button";
  retrySaveBtn.textContent = "再試行";
  retrySaveBtn.hidden = true;

  const undoOutlineBtn = document.createElement("button");
  undoOutlineBtn.id = "outline-undo-btn";
  undoOutlineBtn.type = "button";
  undoOutlineBtn.className = "outline-compact-icon-btn";
  undoOutlineBtn.textContent = "↶";
  undoOutlineBtn.title = "元に戻す (Ctrl/Cmd+Z)";
  undoOutlineBtn.setAttribute("aria-label", "元に戻す");
  undoOutlineBtn.disabled = true;

  const redoOutlineBtn = document.createElement("button");
  redoOutlineBtn.id = "outline-redo-btn";
  redoOutlineBtn.type = "button";
  redoOutlineBtn.className = "outline-compact-icon-btn";
  redoOutlineBtn.textContent = "↷";
  redoOutlineBtn.title = "やり直す (Ctrl/Cmd+Shift+Z)";
  redoOutlineBtn.setAttribute("aria-label", "やり直す");
  redoOutlineBtn.disabled = true;

  const addPageBtn = document.createElement("button");
  addPageBtn.id = "outline-add-page-btn";
  addPageBtn.type = "button";
  addPageBtn.textContent = "＋ ページ";
  addPageBtn.title = "新しい原稿ページ項目を追加";

  const toolsMenuBtn = document.createElement("button");
  toolsMenuBtn.id = "outline-tools-menu-btn";
  toolsMenuBtn.type = "button";
  toolsMenuBtn.textContent = "ツール ▾";
  toolsMenuBtn.title = "章追加・AIたたき台・構成レビュー・テンプレート・原稿取込・Markdown入出力";

  const saveNowBtn = document.createElement("button");
  saveNowBtn.id = "outline-save-btn";
  saveNowBtn.type = "button";
  saveNowBtn.textContent = "保存";
  saveNowBtn.title = "アウトラインを保存（設定に応じて公開目次も同期）";

  const aiGenerateAllBtn = document.createElement("button");
  aiGenerateAllBtn.id = "outline-generate-all-btn";
  aiGenerateAllBtn.type = "button";
  aiGenerateAllBtn.className = "primary";
  aiGenerateAllBtn.textContent = "AIで生成…";
  aiGenerateAllBtn.title = "アウトラインを元にAIが各ページのMarkdown原稿を自動生成します";

  let syncNavEnabled = true;

  toolsMenuBtn.onclick = () => {
    openActionPopover(
      toolsMenuBtn,
      [
        [
          {
            id: "outline-add-section-btn",
            label: "＋ 章グループを追加",
            disabled: busy,
            onSelect: () => addTopNode("section"),
          },
          {
            id: "outline-ai-suggest-btn",
            label: "AIでたたき台を作成…",
            disabled: busy,
            onSelect: () => openAiSuggestDialog(),
          },
          {
            id: "outline-ai-review-btn",
            label: "AI構成レビュー…",
            disabled: busy || doc.nodes.length === 0,
            onSelect: () => void runAiOutlineReview(),
          },
        ],
        [
          {
            id: "outline-import-existing-btn",
            label: "既存原稿から取り込む",
            disabled: busy,
            onSelect: () => void handleImportExisting(),
          },
          {
            id: "outline-template-btn",
            label: "定番テンプレート…",
            disabled: busy,
            onSelect: () => openTemplateDialog(),
          },
          {
            id: "outline-generate-skeleton-btn",
            label: "見出し骨格を出力（AI不要）",
            disabled: busy || doc.nodes.length === 0,
            onSelect: () => void runManuscriptGeneration("all", undefined, false),
          },
          {
            id: "outline-md-io-btn",
            label: "Markdown 入出力…",
            disabled: busy,
            onSelect: () => openMarkdownIoDialog(),
          },
        ],
        [
          {
            label: "すべて折りたたむ",
            onSelect: () => setAllCollapsed(true),
          },
          {
            label: "すべて展開",
            onSelect: () => setAllCollapsed(false),
          },
          {
            id: "outline-sync-nav-toggle",
            label: "保存時に公開目次(nav)と同期",
            checked: syncNavEnabled,
            onSelect: () => {
              syncNavEnabled = !syncNavEnabled;
              options.reportStatus(
                syncNavEnabled
                  ? "保存時に公開目次(nav)と同期します。"
                  : "保存時の公開目次(nav)同期をオフにしました。",
              );
            },
          },
        ],
      ],
      "outline-tools-popover",
    );
  };

  metaCluster.append(
    saveStateBadge,
    cancelGenBtn,
    retrySaveBtn,
    undoOutlineBtn,
    redoOutlineBtn,
    addPageBtn,
    toolsMenuBtn,
    saveNowBtn,
    aiGenerateAllBtn,
  );
  titleRow.append(titleInput, metaCluster);

  // Row 2: Slim Search, Filter & Progress Bar
  const filterRow = document.createElement("div");
  filterRow.className = "outline-filter-row";

  const searchInput = document.createElement("input");
  searchInput.id = "outline-search-input";
  searchInput.type = "search";
  searchInput.className = "outline-search-input";
  searchInput.placeholder = "絞り込み検索…";
  searchInput.setAttribute("aria-label", "アウトライン項目を検索");
  searchInput.oninput = () => {
    searchQuery = searchInput.value;
    renderTree();
  };

  const filterSelect = document.createElement("select");
  filterSelect.id = "outline-filter-select";
  filterSelect.className = "outline-filter-select";
  filterSelect.setAttribute("aria-label", "アウトライン表示フィルター");
  const filterOptions: Array<[OutlineFilterMode, string]> = [
    ["all", "すべて"],
    ["missing", "原稿未作成"],
    ["drift", "見出しのずれ"],
    ["todo", "未着手"],
    ["draft", "下書き"],
    ["review", "レビュー中"],
    ["done", "完了"],
  ];
  for (const [val, label] of filterOptions) filterSelect.add(new Option(label, val));
  filterSelect.onchange = () => {
    filterMode = filterSelect.value as OutlineFilterMode;
    renderTree();
  };

  const progressSummaryEl = document.createElement("div");
  progressSummaryEl.id = "outline-progress-summary";
  progressSummaryEl.className = "outline-progress-summary";

  const helpBtn = document.createElement("button");
  helpBtn.type = "button";
  helpBtn.className = "outline-compact-icon-btn";
  helpBtn.textContent = "?";
  helpBtn.title =
    "操作ヒント: ドラッグ＆ドロップで移動 / Enter: 次項目追加 / Tab・Shift+Tab: 階層変更 / Alt+↑↓: 並び替え / ↑↓: 項目間移動";
  helpBtn.setAttribute("aria-label", "アウトラインのキーボード操作ヒント");
  helpBtn.onclick = () => {
    options.reportStatus(
      "Enter: 次項目追加 / Tab・Shift+Tab: 階層変更 / Alt+↑↓: 並び替え / ドラッグ＆ドロップ: 章・ページ跨ぎ移動",
    );
  };

  filterRow.append(searchInput, filterSelect, progressSummaryEl, helpBtn);

  // Orphan pages banner (only visible when unmanaged files exist)
  const orphanBanner = document.createElement("details");
  orphanBanner.id = "outline-orphan-banner";
  orphanBanner.className = "outline-orphan-banner";
  orphanBanner.hidden = true;

  // Recovery / Feedback Banner inside panel
  const recoveryBar = document.createElement("div");
  recoveryBar.id = "outline-recovery-bar";
  recoveryBar.className = "outline-recovery-bar";
  recoveryBar.hidden = true;
  recoveryBar.setAttribute("role", "alert");

  topBar.append(titleRow, filterRow, orphanBanner, recoveryBar);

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

  function setBusyState(nextBusy: boolean, progressText?: string, cancellable = false): void {
    busy = nextBusy;
    addPageBtn.disabled = nextBusy;
    toolsMenuBtn.disabled = nextBusy;
    aiGenerateAllBtn.disabled = nextBusy || doc.nodes.length === 0;
    saveNowBtn.disabled = nextBusy;
    undoOutlineBtn.disabled = nextBusy || undoStack.length === 0;
    redoOutlineBtn.disabled = nextBusy || redoStack.length === 0;
    cancelGenBtn.hidden = !(nextBusy && cancellable);
    cancelGenBtn.disabled = false;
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
    saveStateBadge.textContent = "未保存…";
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
          ? `保存済み（目次 ${parsed.synced_nav_count}頁同期）`
          : "自動保存済み";
      renderOrphanBanner();
      renderProgressSummary();
      return true;
    } catch (error) {
      if (targetRoot !== options.getProjectRoot()) return false;
      saveStateBadge.textContent = "保存失敗";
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

  function renderProgressSummary(): void {
    const s = computeProgressSummary(doc.nodes, pageStates);
    progressSummaryEl.replaceChildren();
    if (s.totalPages === 0) return;
    const pct = Math.round((s.donePages / s.totalPages) * 100);
    const barWrap = document.createElement("div");
    barWrap.className = "outline-progress-bar";
    barWrap.title = `完了率 ${pct}%（完了 ${s.donePages} / ${s.totalPages}頁）`;
    const fill = document.createElement("div");
    fill.className = "outline-progress-fill";
    fill.style.width = `${pct}%`;
    barWrap.append(fill);

    const text = document.createElement("span");
    text.className = "outline-progress-text";
    text.textContent = `${s.donePages}/${s.totalPages} 完了`;
    text.title = `全${s.totalPages}頁（完了:${s.donePages} / レビュー:${s.reviewPages} / 下書き:${s.draftPages} / 未着手:${s.todoPages}）`;
    progressSummaryEl.append(barWrap, text);
  }

  function renderOrphanBanner(): void {
    const orphans = collectOrphanPages(doc.nodes, pageStates);
    if (orphans.length === 0) {
      orphanBanner.hidden = true;
      orphanBanner.replaceChildren();
      return;
    }
    orphanBanner.hidden = false;
    orphanBanner.replaceChildren();
    const summary = document.createElement("summary");
    summary.textContent = `未登録の原稿が ${orphans.length} 件あります`;
    const list = document.createElement("div");
    list.className = "outline-orphan-list";
    for (const item of orphans) {
      const row = document.createElement("div");
      row.className = "outline-orphan-row";
      const label = document.createElement("span");
      label.textContent = `${item.info.title || item.page} (${item.page})`;
      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "outline-row-btn";
      addBtn.textContent = "＋ 追加";
      addBtn.onclick = () => void addOrphanPageToOutline(item.page, item.info.title);
      row.append(label, addBtn);
      list.append(row);
    }
    if (orphans.length > 1) {
      const addAllBtn = document.createElement("button");
      addAllBtn.type = "button";
      addAllBtn.className = "outline-row-btn primary";
      addAllBtn.textContent = `すべて追加（${orphans.length}件）`;
      addAllBtn.onclick = () => {
        void (async () => {
          for (const item of orphans) {
            await addOrphanPageToOutline(item.page, item.info.title);
          }
        })();
      };
      list.append(addAllBtn);
    }
    orphanBanner.append(summary, list);
  }

  async function addOrphanPageToOutline(pageRel: string, fallbackTitle: string): Promise<void> {
    const root = options.getProjectRoot();
    if (!root || busy) return;
    try {
      const raw = await options.rpc("outline-import-page", { page: pageRel }, root);
      if (root !== options.getProjectRoot()) return;
      const parsed = JSON.parse(raw) as {
        page: string;
        title: string;
        children: OutlineNodeItem[];
        page_states?: Record<string, PageStateInfo>;
      };
      pushUndoSnapshot();
      doc.nodes.push({
        id: createNodeId(),
        title: parsed.title || fallbackTitle || pageRel,
        note: "",
        kind: "page",
        page: parsed.page,
        status: "draft",
        children: cloneNodes(parsed.children),
      });
      if (parsed.page_states) pageStates = parsed.page_states;
      scheduleAutoSave();
      renderTree();
      options.reportStatus(`${pageRel} をアウトラインに追加しました。`);
    } catch (error) {
      options.reportStatus(formatErr(error), true);
    }
  }

  function updateToolbarCounts(): void {
    const pagesCount = countPages(doc.nodes);
    const selectedCount = collectPageNodes(doc.nodes).filter((n) => selectedPageIds.has(n.id)).length;
    aiGenerateAllBtn.disabled = busy || doc.nodes.length === 0;
    aiGenerateAllBtn.textContent =
      selectedCount > 0
        ? `AIで生成（選択${selectedCount}頁）…`
        : pagesCount > 0
          ? `AIで生成（${pagesCount}頁）…`
          : "AIで生成…";
    undoOutlineBtn.disabled = busy || undoStack.length === 0;
    redoOutlineBtn.disabled = busy || redoStack.length === 0;
    renderProgressSummary();
    renderOrphanBanner();
  }

  const headingChecks: Array<() => void> = [];

  function renderTree(): void {
    closePopover();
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
        "ページを追加して書き始めるか、AIたたき台・テンプレート・既存原稿の取り込みから始められます。";
      const btns = document.createElement("div");
      btns.className = "actions";

      const startBlank = document.createElement("button");
      startBlank.type = "button";
      startBlank.className = "primary";
      startBlank.textContent = "＋ 最初のページを追加";
      startBlank.onclick = () => addTopNode("page");

      const startTemplate = document.createElement("button");
      startTemplate.type = "button";
      startTemplate.textContent = "テンプレートで始める";
      startTemplate.onclick = () => openTemplateDialog();

      const startAi = document.createElement("button");
      startAi.type = "button";
      startAi.textContent = "AIでたたき台を作成…";
      startAi.onclick = () => openAiSuggestDialog();

      btns.append(startBlank, startTemplate, startAi);

      if (existingPageCount > 0) {
        const startImport = document.createElement("button");
        startImport.type = "button";
        startImport.textContent = `既存原稿（${existingPageCount}件）から取り込む`;
        startImport.onclick = () => void handleImportExisting();
        btns.append(startImport);
      }

      onboarding.append(h, p, btns);
      treeContainer.append(onboarding);
      return;
    }

    const duplicatePages = collectDuplicatePages(doc.nodes);
    const hasActiveFilter = Boolean(searchQuery.trim()) || filterMode !== "all";
    const visibleTopNodes = hasActiveFilter
      ? doc.nodes.filter((node) => nodeMatchesFilter(node, searchQuery, filterMode, pageStates))
      : doc.nodes;

    if (visibleTopNodes.length === 0) {
      const emptyFilter = document.createElement("p");
      emptyFilter.className = "muted outline-filter-empty";
      emptyFilter.textContent = "条件に一致する項目がありません。";
      treeContainer.append(emptyFilter);
      return;
    }

    const rootList = document.createElement("div");
    rootList.className = "outline-node-list outline-root-list";
    visibleTopNodes.forEach((node) => {
      rootList.append(renderNodeElement(node, 0, false, null, duplicatePages));
    });
    treeContainer.append(rootList);
  }

  function clearDropIndicators(): void {
    treeContainer
      .querySelectorAll(".is-drop-before, .is-drop-inside, .is-drop-after, .is-dragging")
      .forEach((el) =>
        el.classList.remove("is-drop-before", "is-drop-inside", "is-drop-after", "is-dragging"),
      );
  }

  function kindBadgeLabel(node: OutlineNodeItem, depth: number, insidePage: boolean): string {
    if (node.kind === "page") return "ページ";
    if (node.kind === "section") return "章";
    if (node.kind === "point") return "要点";
    return insidePage ? `H${Math.min(depth + 1, 6)}` : "見出し";
  }

  function renderNodeElement(
    node: OutlineNodeItem,
    depth: number,
    insidePage: boolean,
    ownerPagePath: string | null,
    duplicatePages: Set<string>,
  ): HTMLElement {
    const wrapper = document.createElement("div");
    wrapper.className = `outline-node-item kind-${node.kind}${selectedPageIds.has(node.id) ? " is-selected" : ""}`;
    wrapper.dataset.nodeId = node.id;
    wrapper.dataset.depth = String(depth);

    const row = document.createElement("div");
    row.className = "outline-node-row";
    row.draggable = !busy;

    // Drag & Drop handlers
    row.ondragstart = (event) => {
      if (busy) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "SELECT" || target.tagName === "TEXTAREA")) {
        event.preventDefault();
        return;
      }
      draggedNodeId = node.id;
      row.classList.add("is-dragging");
      event.dataTransfer?.setData("application/x-munin-outline-node", node.id);
      if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
    };
    row.ondragover = (event) => {
      if (!draggedNodeId || draggedNodeId === node.id) return;
      event.preventDefault();
      const rect = row.getBoundingClientRect();
      const ratio = (event.clientY - rect.top) / Math.max(rect.height, 1);
      row.classList.remove("is-drop-before", "is-drop-inside", "is-drop-after");
      if (ratio < 0.28) row.classList.add("is-drop-before");
      else if (ratio > 0.72) row.classList.add("is-drop-after");
      else row.classList.add("is-drop-inside");
    };
    row.ondragleave = () => {
      row.classList.remove("is-drop-before", "is-drop-inside", "is-drop-after");
    };
    row.ondrop = (event) => {
      event.preventDefault();
      const sourceId =
        event.dataTransfer?.getData("application/x-munin-outline-node") || draggedNodeId;
      const pos: "before" | "inside" | "after" = row.classList.contains("is-drop-before")
        ? "before"
        : row.classList.contains("is-drop-after")
          ? "after"
          : "inside";
      clearDropIndicators();
      draggedNodeId = null;
      if (!sourceId || sourceId === node.id) return;
      pushUndoSnapshot();
      const moved = moveNodeRelative(doc.nodes, sourceId, node.id, pos);
      if (!moved) {
        undoStack.pop();
        return;
      }
      scheduleAutoSave();
      renderTree();
      focusNodeInput(sourceId);
      options.reportStatus("アウトライン項目を移動しました。");
    };
    row.ondragend = () => {
      draggedNodeId = null;
      clearDropIndicators();
    };

    // Subtle drag handle
    const dragHandle = document.createElement("span");
    dragHandle.className = "outline-drag-handle";
    dragHandle.textContent = "⋮⋮";
    dragHandle.title = "ドラッグして移動";
    dragHandle.setAttribute("aria-hidden", "true");

    // Collapse toggle
    const foldBtn = document.createElement("button");
    foldBtn.type = "button";
    foldBtn.className = "outline-fold-btn";
    if (node.children.length > 0) {
      foldBtn.textContent = node.collapsed ? "▸" : "▾";
      foldBtn.title = node.collapsed ? "展開" : "折りたたむ";
      foldBtn.setAttribute("aria-label", foldBtn.title);
      foldBtn.onclick = () => {
        node.collapsed = !node.collapsed;
        scheduleAutoSave();
        renderTree();
      };
    } else {
      foldBtn.textContent = node.kind === "point" ? "•" : "·";
      foldBtn.disabled = true;
      foldBtn.tabIndex = -1;
      foldBtn.setAttribute("aria-hidden", "true");
    }

    // Compact clickable Kind Pill (click cycles or opens quick kind menu)
    const kindPill = document.createElement("button");
    kindPill.type = "button";
    kindPill.className = `outline-kind-pill kind-${node.kind}`;
    kindPill.textContent = kindBadgeLabel(node, depth, insidePage);
    kindPill.title = "クリックして項目の種類を変更";
    kindPill.onclick = () => {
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
      openActionPopover(kindPill, [
        allowedKinds.map(([val, label]) => ({
          label,
          checked: node.kind === val,
          onSelect: () => {
            if (node.kind === val) return;
            pushUndoSnapshot();
            node.kind = val;
            if (val === "page") {
              if (!node.page) node.page = suggestPagePath(node.title, doc.nodes);
              for (const child of node.children) sanitizeSubtreeInsidePage(child);
            } else {
              delete node.page;
              selectedPageIds.delete(node.id);
            }
            scheduleAutoSave();
            renderTree();
            focusNodeInput(node.id);
          },
        })),
      ]);
    };

    // Title Input
    const titleField = document.createElement("input");
    titleField.type = "text";
    titleField.className = "outline-node-title-input";
    titleField.dataset.nodeId = node.id;
    titleField.value = node.title;
    titleField.placeholder =
      node.kind === "page"
        ? "ページタイトル"
        : node.kind === "section"
          ? "章グループ名"
          : node.kind === "point"
            ? "要点・注意事項"
            : "見出しタイトル";
    titleField.setAttribute("aria-label", `${node.kind}のタイトル`);
    titleField.oninput = () => {
      node.title = titleField.value;
      headingChecks.forEach((update) => update());
      scheduleAutoSave();
    };
    titleField.onkeydown = (event) => handleNodeTitleKeydown(event, node);

    row.append(dragHandle, foldBtn, kindPill, titleField);

    // Page-specific compact metadata (path + status pill + existing badge)
    const cleanPageKey = node.kind === "page" ? (node.page || "").replace(/^\/+/, "") : "";
    if (node.kind === "page") {
      const pagePathInput = document.createElement("input");
      pagePathInput.type = "text";
      pagePathInput.className = "outline-page-path-input";
      pagePathInput.value = node.page || "";
      pagePathInput.placeholder = "index.md";
      pagePathInput.title = "ファイルパス（docs相対）";
      pagePathInput.setAttribute("aria-label", `${node.title || "ページ"}のファイルパス`);
      pagePathInput.onchange = () => {
        void (async () => {
          const prevPath = (node.page || "").replace(/^\/+/, "");
          const val = pagePathInput.value.trim().replace(/\\/g, "/");
          const nextPath = val
            ? val.toLowerCase().endsWith(".md")
              ? val
              : `${val}.md`
            : suggestPagePath(node.title, doc.nodes);
          if (prevPath === nextPath) return;

          if (prevPath && pageStates[prevPath]?.exists && options.moveExistingPageFile) {
            const shouldMove = await confirmAction(
              `既存の原稿ファイル「${prevPath}」を「${nextPath}」へ移動し、関連するMarkdownリンクも自動更新しますか？\n（「キャンセル」を選ぶとファイルは移動せず、アウトラインのパスのみ変更します）`,
              "ファイルも移動する",
            );
            if (shouldMove) {
              try {
                const moved = await options.moveExistingPageFile(prevPath, nextPath);
                if (!moved) {
                  pagePathInput.value = prevPath;
                  return;
                }
              } catch (error) {
                options.reportStatus(`ファイル移動に失敗しました: ${formatErr(error)}`, true);
                pagePathInput.value = prevPath;
                return;
              }
            }
          }

          pushUndoSnapshot();
          node.page = nextPath;
          scheduleAutoSave();
          renderTree();
        })();
      };
      row.append(pagePathInput);

      if (cleanPageKey && duplicatePages.has(cleanPageKey.toLowerCase())) {
        const dupBadge = document.createElement("span");
        dupBadge.className = "outline-page-status-badge is-duplicate";
        dupBadge.textContent = "重複";
        dupBadge.title = "別のページ項目と同じファイルパスが設定されています。";
        row.append(dupBadge);
      }

      if (node.status) {
        const statusPill = document.createElement("span");
        statusPill.className = `outline-status-pill status-${node.status}`;
        statusPill.textContent = OUTLINE_STATUS_LABELS[node.status];
        row.append(statusPill);
      }

      const stateInfo = cleanPageKey ? pageStates[cleanPageKey] : undefined;
      if (stateInfo?.exists) {
        const openExistingBtn = document.createElement("button");
        openExistingBtn.type = "button";
        openExistingBtn.className = "outline-page-status-badge is-existing";
        openExistingBtn.textContent = `${stateInfo.char_count}字`;
        openExistingBtn.title = `原稿あり（${stateInfo.char_count}文字）— クリックしてエディタで開く`;
        openExistingBtn.onclick = () => {
          if (cleanPageKey) void options.openPageInEditor(cleanPageKey);
        };
        row.append(openExistingBtn);
      } else {
        const newBadge = document.createElement("span");
        newBadge.className = "outline-page-status-badge is-new";
        newBadge.textContent = "未作成";
        row.append(newBadge);
      }
    }

    // Minimal inline indicators (note / asset count) + Hover-reveal "+" & "⋯" menu
    const rowActions = document.createElement("div");
    rowActions.className = "outline-row-actions";

    const hasNote = Boolean(node.note && node.note.trim());
    const isNoteEditing = expandedNotes.has(node.id);
    if (hasNote || isNoteEditing) {
      const noteToggle = document.createElement("button");
      noteToggle.type = "button";
      noteToggle.className = `outline-row-btn outline-subtle-pill${isNoteEditing ? " is-active" : ""}`;
      noteToggle.textContent = "メモ";
      noteToggle.title = isNoteEditing ? "メモ編集を閉じる" : "メモを編集";
      noteToggle.onclick = () => {
        if (expandedNotes.has(node.id)) expandedNotes.delete(node.id);
        else expandedNotes.add(node.id);
        renderTree();
      };
      rowActions.append(noteToggle);
    }

    const assetCount = node.assets?.length ?? 0;
    if (assetCount > 0) {
      const assetPill = document.createElement("button");
      assetPill.type = "button";
      assetPill.className = "outline-row-btn outline-subtle-pill";
      assetPill.textContent = `🖼 ${assetCount}`;
      assetPill.title = "紐づけ済みの画像・撮影予定を編集";
      assetPill.onclick = () => openAssetLinkDialog(node);
      rowActions.append(assetPill);
    }

    const addChildBtn = document.createElement("button");
    addChildBtn.type = "button";
    addChildBtn.className = "outline-row-btn outline-hover-btn";
    addChildBtn.textContent = "＋";
    addChildBtn.title = "子項目を追加";
    addChildBtn.setAttribute("aria-label", `「${node.title || "項目"}」に子項目を追加`);
    addChildBtn.disabled = busy;
    addChildBtn.onclick = () => addChildToNode(node, insidePage || node.kind === "page");

    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = "outline-row-btn outline-more-btn";
    moreBtn.textContent = "⋯";
    moreBtn.title = "詳細操作（生成・AI展開・メモ・画像・ステータス・複製・削除）";
    moreBtn.setAttribute("aria-label", `「${node.title || "項目"}」の操作メニュー`);
    moreBtn.disabled = busy;
    moreBtn.onclick = () => {
      const primaryGroup: MenuItemSpec[] = [];
      if (insidePage && node.kind === "heading" && ownerPagePath) {
        const positions = pageStates[ownerPagePath]?.heading_positions || [];
        const matchPos = positions.find((p) => p.title === node.title.trim());
        if (matchPos && options.openPageHeadingInEditor) {
          primaryGroup.push({
            label: "原稿の該当箇所へ移動",
            onSelect: () =>
              void options.openPageHeadingInEditor!(ownerPagePath, matchPos.start, matchPos.heading_end),
          });
        }
      }
      if (node.kind === "section") {
        primaryGroup.push({
          label: "この章をAI生成",
          disabled: collectPageNodes(node.children).length === 0,
          onSelect: () => void runSectionGroupGeneration(node),
        });
      } else if (node.kind === "page") {
        primaryGroup.push({
          label: "このページをAI生成",
          onSelect: () => void runManuscriptGeneration("page", node.id, true),
        });
      } else if (insidePage && node.kind === "heading") {
        primaryGroup.push({
          label: "この節をAI生成",
          onSelect: () => void runManuscriptGeneration("section", node.id, true),
        });
      }
      primaryGroup.push({
        label: "AI展開（子項目を提案）…",
        onSelect: () => openAiExpandDialog(node),
      });

      const editGroup: MenuItemSpec[] = [
        {
          label: isNoteEditing ? "メモ編集を閉じる" : "メモを編集",
          onSelect: () => {
            if (expandedNotes.has(node.id)) expandedNotes.delete(node.id);
            else expandedNotes.add(node.id);
            renderTree();
          },
        },
        {
          label: assetCount > 0 ? `画像・撮影予定（${assetCount}件）…` : "画像・撮影予定を紐づけ…",
          onSelect: () => openAssetLinkDialog(node),
        },
        {
          label: "複製",
          onSelect: () => duplicateNode(node.id),
        },
        {
          label: "階層を1段上げる (Shift+Tab)",
          disabled: depth === 0,
          onSelect: () => outdentNode(node.id),
        },
        {
          label: "階層を1段下げる (Tab)",
          onSelect: () => indentNode(node.id),
        },
      ];

      const pageMetaGroup: MenuItemSpec[] = [];
      if (node.kind === "page") {
        pageMetaGroup.push({
          label: "一括生成の対象に選択",
          checked: selectedPageIds.has(node.id),
          onSelect: () => {
            if (selectedPageIds.has(node.id)) selectedPageIds.delete(node.id);
            else selectedPageIds.add(node.id);
            renderTree();
          },
        });
        for (const st of ["todo", "draft", "review", "done"] as const) {
          pageMetaGroup.push({
            label: `状態：${OUTLINE_STATUS_LABELS[st]}`,
            checked: node.status === st,
            onSelect: () => {
              pushUndoSnapshot();
              if (node.status === st) delete node.status;
              else node.status = st;
              scheduleAutoSave();
              renderTree();
            },
          });
        }
      }

      const dangerGroup: MenuItemSpec[] = [
        {
          label: "この項目を削除",
          danger: true,
          onSelect: () => void confirmAndRemoveNode(node),
        },
      ];

      openActionPopover(moreBtn, [primaryGroup, editGroup, pageMetaGroup, dangerGroup]);
    };

    rowActions.append(addChildBtn, moreBtn);
    row.append(rowActions);
    wrapper.append(row);

    // Subtle 1-line note preview when note exists and editor is collapsed
    if (hasNote && !isNoteEditing) {
      const notePreview = document.createElement("button");
      notePreview.type = "button";
      notePreview.className = "outline-note-preview";
      notePreview.textContent = node.note.trim().replace(/\s+/g, " ");
      notePreview.title = "クリックしてメモを編集";
      notePreview.onclick = () => {
        expandedNotes.add(node.id);
        renderTree();
      };
      wrapper.append(notePreview);
    }

    // Heading drift check + repair actions
    if (node.kind === "page" && node.page) {
      const page = node.page.replace(/^\/+/, "");
      const details = document.createElement("details");
      details.className = "outline-heading-check";
      const summary = document.createElement("summary");
      const differences = document.createElement("ul");
      const repairBar = document.createElement("div");
      repairBar.className = "outline-drift-actions";
      details.append(summary, differences, repairBar);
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
        repairBar.replaceChildren();
        for (const [label, titles] of [["原稿にない見出し", missing], ["原稿にだけある見出し", extra]] as const) {
          for (const title of titles) {
            const item = document.createElement("li");
            item.textContent = `${label}：${title}`;
            differences.append(item);
          }
        }
        if (extra.length > 0) {
          const pullBtn = document.createElement("button");
          pullBtn.type = "button";
          pullBtn.className = "outline-row-btn";
          pullBtn.textContent = `原稿の見出し ${extra.length}件を追加`;
          pullBtn.onclick = () => {
            pushUndoSnapshot();
            node.collapsed = false;
            for (const title of extra) {
              node.children.push({
                id: createNodeId(),
                title,
                note: "",
                kind: "heading",
                children: [],
              });
            }
            scheduleAutoSave();
            renderTree();
            options.reportStatus(`${extra.length} 件の見出しをアウトラインへ追加しました。`);
          };
          repairBar.append(pullBtn);
        }
        if (missing.length > 0) {
          const pushSkelBtn = document.createElement("button");
          pushSkelBtn.type = "button";
          pushSkelBtn.className = "outline-row-btn";
          pushSkelBtn.textContent = "不足見出しを骨格追記";
          pushSkelBtn.onclick = () => void runManuscriptGeneration("page", node.id, false);
          repairBar.append(pushSkelBtn);
        }
        const reimportBtn = document.createElement("button");
        reimportBtn.type = "button";
        reimportBtn.className = "outline-row-btn";
        reimportBtn.textContent = "このページを再取り込み";
        reimportBtn.onclick = () => void handleReimportSinglePage(node);
        repairBar.append(reimportBtn);
      };
      headingChecks.push(update);
      update();
    }

    // Expandable Note Editor (only when explicitly opened)
    if (isNoteEditing) {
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
        scheduleAutoSave();
      };
      noteWrap.append(noteInput);
      wrapper.append(noteWrap);
    }

    // Children
    if (!node.collapsed && node.children.length > 0) {
      const hasActiveFilter = Boolean(searchQuery.trim()) || filterMode !== "all";
      const visibleChildren = hasActiveFilter
        ? node.children.filter((c) => nodeMatchesFilter(c, searchQuery, filterMode, pageStates))
        : node.children;
      if (visibleChildren.length > 0) {
        const childrenWrap = document.createElement("div");
        childrenWrap.className = "outline-node-children";
        const nextInsidePage = insidePage || node.kind === "page" || Boolean(node.page);
        const nextOwnerPage = node.kind === "page" ? cleanPageKey || null : ownerPagePath;
        visibleChildren.forEach((child) => {
          childrenWrap.append(
            renderNodeElement(child, depth + 1, nextInsidePage, nextOwnerPage, duplicatePages),
          );
        });
        wrapper.append(childrenWrap);
      }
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
      ...(kind === "page" ? { page: suggestPagePath("page", doc.nodes), status: "todo" as const } : {}),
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
      ...(childKind === "page" ? { page: suggestPagePath("page", doc.nodes), status: "todo" as const } : {}),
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
      ...(nextKind === "page" ? { page: suggestPagePath("page", doc.nodes), status: "todo" as const } : {}),
      children: [],
    };
    loc.parentList.splice(loc.index + 1, 0, created);
    scheduleAutoSave();
    renderTree();
    focusNodeInput(id);
  }

  function duplicateNode(nodeId: string): void {
    const loc = locateNode(doc.nodes, nodeId);
    if (!loc) return;
    pushUndoSnapshot();
    const copy = duplicateSubtree(loc.parentList[loc.index], doc.nodes);
    loc.parentList.splice(loc.index + 1, 0, copy);
    scheduleAutoSave();
    renderTree();
    focusNodeInput(copy.id);
    options.reportStatus("アウトライン項目を複製しました。");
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

  async function confirmAndRemoveNode(node: OutlineNodeItem): Promise<void> {
    if (node.children.length > 0 || node.kind === "page" || node.kind === "section") {
      const extraNote =
        node.kind === "page"
          ? "\n（※アウトライン上の項目のみ削除され、原稿ファイル自体は削除されません）"
          : "";
      const ok = await confirmAction(
        `「${node.title || "無題の項目"}」${node.children.length > 0 ? `と子項目 ${node.children.length} 件` : ""}をアウトラインから削除しますか？${extraNote}`,
        "削除する",
      );
      if (!ok) return;
    }
    removeNode(node.id);
  }

  function removeNode(nodeId: string, focusAfterId?: string): void {
    const loc = locateNode(doc.nodes, nodeId);
    if (!loc) return;
    pushUndoSnapshot();
    loc.parentList.splice(loc.index, 1);
    expandedNotes.delete(nodeId);
    selectedPageIds.delete(nodeId);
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

  function openTemplateDialog(): void {
    const root = options.getProjectRoot();
    if (!root || busy) return;
    const { dialog, body } = featureDialog("テンプレートからアウトラインを作成");
    dialog.id = "outline-template-dialog";
    dialog.dataset.dialogInitialWidth = "520";

    const desc = document.createElement("p");
    desc.className = "muted";
    desc.textContent = "マニュアルの用途に合う構成テンプレートを選択してください（AI設定なしですぐに使えます）。";

    const presetLabel = document.createElement("label");
    presetLabel.textContent = "テンプレートの種類";
    const presetSelect = document.createElement("select");
    presetSelect.id = "outline-template-preset-select";
    presetSelect.add(new Option("標準マニュアル（はじめに・導入・主要機能・FAQ の4ページ）", "standard"));
    presetSelect.add(new Option("業務・操作手順書（対象業務・事前準備・日常操作・例外対応）", "procedure"));
    presetSelect.add(new Option("管理者・運用ガイド（構成要件・初期構築・権限管理・保守運用）", "admin"));
    presetSelect.add(new Option("FAQ・リファレンス集（早見表・FAQ・設定一覧・トラブル対処）", "faq"));
    presetLabel.append(presetSelect);

    const actions = document.createElement("div");
    actions.className = "actions dialog-actions";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = "キャンセル";
    cancelBtn.onclick = () => dialog.close();
    const applyBtn = document.createElement("button");
    applyBtn.id = "outline-template-apply-btn";
    applyBtn.type = "button";
    applyBtn.className = "primary";
    applyBtn.textContent = "このテンプレートを適用";
    applyBtn.onclick = () => {
      const preset = presetSelect.value;
      dialog.close();
      void applyStarterTemplate(preset);
    };
    actions.append(cancelBtn, applyBtn);
    body.append(desc, presetLabel, actions);
  }

  async function applyStarterTemplate(preset = "standard"): Promise<void> {
    const root = options.getProjectRoot();
    if (!root || busy) return;
    clearRecovery();
    setBusyState(true, "テンプレートを準備しています…");
    try {
      const raw = await options.rpc("outline-template", { topic: doc.title, preset }, root);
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
      options.reportStatus("テンプレートからアウトラインを作成しました。");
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
    setBusyState(true, "既存の原稿を取り込んでいます…");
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
        { label: "定番テンプレートを作成", primary: true, run: () => openTemplateDialog() },
      ]);
    } finally {
      setBusyState(false);
      updateToolbarCounts();
    }
  }

  async function handleReimportSinglePage(pageNode: OutlineNodeItem): Promise<void> {
    const root = options.getProjectRoot();
    if (!root || busy || !pageNode.page) return;
    clearRecovery();
    setBusyState(true, `${pageNode.page} を再取り込みしています…`);
    try {
      const raw = await options.rpc("outline-import-page", { page: pageNode.page }, root);
      if (root !== options.getProjectRoot()) return;
      const parsed = JSON.parse(raw) as {
        title: string;
        children: OutlineNodeItem[];
        page_states?: Record<string, PageStateInfo>;
      };
      pushUndoSnapshot();
      const loc = locateNode(doc.nodes, pageNode.id);
      if (loc) {
        const target = loc.parentList[loc.index];
        target.children = cloneNodes(parsed.children);
        if (parsed.title) target.title = parsed.title;
      }
      if (parsed.page_states) pageStates = parsed.page_states;
      await persistOutline(root, cloneDoc(doc), false);
      renderTree();
      options.reportStatus(`${pageNode.page} の見出し構成を原稿から再取り込みしました。`);
    } catch (error) {
      options.reportStatus(formatErr(error), true);
    } finally {
      setBusyState(false);
      updateToolbarCounts();
    }
  }

  function openAssetLinkDialog(node: OutlineNodeItem): void {
    const { dialog, body } = featureDialog(`画像・撮影予定の紐づけ：${node.title || "項目"}`);
    dialog.id = "outline-asset-dialog";
    dialog.dataset.dialogInitialWidth = "560";

    const currentAssets = [...(node.assets || [])];
    const availableAssets = options.listProjectAssets ? options.listProjectAssets() : [];

    const desc = document.createElement("p");
    desc.className = "muted";
    desc.textContent =
      "プロジェクト内の画像ファイル、または撮影予定の画面メモを紐づけると、AI原稿生成や骨格出力に反映されます。";

    const listEl = document.createElement("div");
    listEl.className = "outline-asset-dialog-list";

    const renderList = () => {
      listEl.replaceChildren();
      if (currentAssets.length === 0) {
        const empty = document.createElement("p");
        empty.className = "muted";
        empty.textContent = "紐づけられた画像・撮影予定はありません。";
        listEl.append(empty);
        return;
      }
      currentAssets.forEach((entry, idx) => {
        const row = document.createElement("div");
        row.className = "outline-asset-dialog-row";
        const span = document.createElement("span");
        span.textContent = entry;
        const rm = document.createElement("button");
        rm.type = "button";
        rm.className = "outline-row-btn outline-delete-btn";
        rm.textContent = "削除";
        rm.onclick = () => {
          currentAssets.splice(idx, 1);
          renderList();
        };
        row.append(span, rm);
        listEl.append(row);
      });
    };

    const addControls = document.createElement("div");
    addControls.className = "outline-asset-add-row";
    const memoInput = document.createElement("input");
    memoInput.type = "text";
    memoInput.placeholder = "画像パス（例: assets/top.png）または撮影予定メモ";
    const addMemoBtn = document.createElement("button");
    addMemoBtn.type = "button";
    addMemoBtn.textContent = "追加";
    addMemoBtn.onclick = () => {
      const val = memoInput.value.trim();
      if (!val || currentAssets.includes(val)) return;
      currentAssets.push(val);
      memoInput.value = "";
      renderList();
    };
    addControls.append(memoInput, addMemoBtn);

    if (availableAssets.length > 0) {
      const pickWrap = document.createElement("div");
      pickWrap.className = "outline-asset-add-row";
      const pickSelect = document.createElement("select");
      for (const a of availableAssets) pickSelect.add(new Option(a, a));
      const pickBtn = document.createElement("button");
      pickBtn.type = "button";
      pickBtn.textContent = "既存画像を追加";
      pickBtn.onclick = () => {
        const val = pickSelect.value;
        if (!val || currentAssets.includes(val)) return;
        currentAssets.push(val);
        renderList();
      };
      pickWrap.append(pickSelect, pickBtn);
      body.append(desc, listEl, pickWrap, addControls);
    } else {
      body.append(desc, listEl, addControls);
    }

    const actions = document.createElement("div");
    actions.className = "actions dialog-actions";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = "キャンセル";
    cancelBtn.onclick = () => dialog.close();
    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "primary";
    saveBtn.textContent = "反映する";
    saveBtn.onclick = () => {
      pushUndoSnapshot();
      if (currentAssets.length > 0) node.assets = currentAssets;
      else delete node.assets;
      scheduleAutoSave();
      renderTree();
      dialog.close();
    };
    actions.append(cancelBtn, saveBtn);
    body.append(actions);
    renderList();
    memoInput.focus();
  }

  function openMarkdownIoDialog(): void {
    const { dialog, body } = featureDialog("Markdown 箇条書きの入出力");
    dialog.id = "outline-md-io-dialog";
    dialog.dataset.dialogInitialWidth = "640";

    const exportSec = document.createElement("section");
    exportSec.className = "outline-md-io-section";
    const expH = document.createElement("h3");
    expH.textContent = "現在のアウトラインを Markdown で書き出す";
    const expArea = document.createElement("textarea");
    expArea.id = "outline-md-export-area";
    expArea.rows = 6;
    expArea.readOnly = true;
    expArea.value = exportOutlineToMarkdown(doc);
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.textContent = "クリップボードにコピー";
    copyBtn.onclick = () => {
      void navigator.clipboard?.writeText(expArea.value).then(() => {
        options.reportStatus("アウトラインのMarkdown目次をコピーしました。");
      });
    };
    exportSec.append(expH, expArea, copyBtn);

    const importSec = document.createElement("section");
    importSec.className = "outline-md-io-section";
    const impH = document.createElement("h3");
    impH.textContent = "Markdown 箇条書き・見出しを貼り付けて取り込む";
    const impArea = document.createElement("textarea");
    impArea.id = "outline-md-import-area";
    impArea.rows = 6;
    impArea.placeholder = "- はじめに\n  - 概要\n  - 主な特徴\n- 基本操作\n  - 保存手順";
    const impMode = document.createElement("select");
    impMode.add(new Option("現在のアウトラインの末尾に追加", "append"));
    impMode.add(new Option("現在のアウトラインを置き換える（Undo可）", "replace"));
    const impActions = document.createElement("div");
    impActions.className = "actions dialog-actions";
    const cancelImpBtn = document.createElement("button");
    cancelImpBtn.type = "button";
    cancelImpBtn.textContent = "キャンセル";
    cancelImpBtn.onclick = () => dialog.close();
    const applyImpBtn = document.createElement("button");
    applyImpBtn.id = "outline-md-import-apply-btn";
    applyImpBtn.type = "button";
    applyImpBtn.className = "primary";
    applyImpBtn.textContent = "アウトラインへ取り込む";
    applyImpBtn.onclick = () => {
      const parsed = parseMarkdownToOutlineNodes(impArea.value, impMode.value === "append" ? doc.nodes : []);
      if (parsed.length === 0) {
        options.reportStatus("取り込める項目がありません。", true);
        return;
      }
      pushUndoSnapshot();
      if (impMode.value === "replace") doc.nodes = parsed;
      else doc.nodes.push(...parsed);
      scheduleAutoSave();
      renderTree();
      dialog.close();
      options.reportStatus(`${parsed.length} 件のトップ項目を取り込みました。`);
    };
    impActions.append(cancelImpBtn, applyImpBtn);
    importSec.append(impH, impArea, impMode, impActions);
    body.append(exportSec, importSec);
  }

  function createAiProgressPanel(
    dialog: HTMLDialogElement,
    root: string,
    initialMessage: string,
  ): {
    el: HTMLElement;
    start: () => Promise<void>;
    stop: (keepVisible?: boolean) => void;
    isRunning: () => boolean;
  } {
    const panel = document.createElement("section");
    panel.className = "outline-ai-progress-panel";
    panel.setAttribute("role", "status");
    panel.setAttribute("aria-live", "polite");
    panel.hidden = true;

    const header = document.createElement("div");
    header.className = "outline-ai-progress-header";

    const statusWrap = document.createElement("div");
    statusWrap.className = "outline-ai-progress-status";
    const dot = document.createElement("span");
    dot.className = "outline-ai-progress-dot";
    dot.setAttribute("aria-hidden", "true");
    const latestEl = document.createElement("strong");
    latestEl.className = "outline-ai-progress-latest";
    latestEl.textContent = initialMessage;
    statusWrap.append(dot, latestEl);

    const metaWrap = document.createElement("div");
    metaWrap.className = "outline-ai-progress-meta";
    const elapsedEl = document.createElement("span");
    elapsedEl.className = "outline-ai-progress-elapsed muted";
    elapsedEl.textContent = "0秒";
    const abortBtn = document.createElement("button");
    abortBtn.type = "button";
    abortBtn.className = "outline-ai-progress-cancel progress-control";
    abortBtn.textContent = "中断";
    metaWrap.append(elapsedEl, abortBtn);

    header.append(statusWrap, metaWrap);

    const logList = document.createElement("ul");
    logList.className = "outline-ai-progress-log";
    panel.append(header, logList);

    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let elapsedTimer: ReturnType<typeof setInterval> | null = null;
    let running = false;
    let startedAt = 0;
    let lastCount = -1;
    let lastSignature = "";

    const renderLogs = (logs: Array<{ time?: string; message?: string }>) => {
      const visible = logs.filter((entry) => Boolean(entry.message?.trim()));
      const signature = `${visible.length}:${visible.at(-1)?.time || ""}:${visible.at(-1)?.message || ""}`;
      if (signature === lastSignature && visible.length === lastCount) return;
      lastCount = visible.length;
      lastSignature = signature;

      if (visible.length === 0) {
        latestEl.textContent = initialMessage;
        const li = document.createElement("li");
        li.className = "outline-ai-progress-item muted";
        li.textContent = initialMessage;
        logList.replaceChildren(li);
        return;
      }
      latestEl.textContent = visible.at(-1)!.message!.trim();
      const frag = document.createDocumentFragment();
      for (const entry of visible.slice(-30)) {
        const li = document.createElement("li");
        li.className = "outline-ai-progress-item";
        if (entry.time) {
          const t = document.createElement("time");
          t.textContent = entry.time;
          li.append(t);
        }
        const span = document.createElement("span");
        span.textContent = entry.message!.trim();
        li.append(span);
        frag.append(li);
      }
      logList.replaceChildren(frag);
      logList.scrollTop = logList.scrollHeight;
    };

    const pollOnce = () => {
      if (!running || !dialog.open || root !== options.getProjectRoot()) return;
      void options
        .rpc("agent-progress", {}, root)
        .then((raw) => {
          if (!running || !dialog.open) return;
          const parsed = JSON.parse(raw) as {
            logs?: Array<{ time?: string; message?: string }>;
          };
          renderLogs(parsed.logs || []);
        })
        .catch(() => {});
    };

    const requestCancel = () => {
      if (!running) return;
      abortBtn.disabled = true;
      abortBtn.textContent = "中断中…";
      latestEl.textContent = "AI処理の中断を要求しています…";
      void options.rpc("agent-cancel", {}, root).catch(() => {});
    };

    abortBtn.onclick = requestCancel;

    dialog.addEventListener("close", () => {
      if (running) {
        void options.rpc("agent-cancel", {}, root).catch(() => {});
      }
      stop(false);
    });

    function stop(keepVisible = false): void {
      running = false;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (elapsedTimer) {
        clearInterval(elapsedTimer);
        elapsedTimer = null;
      }
      panel.classList.remove("is-running");
      abortBtn.hidden = true;
      if (!keepVisible) {
        panel.hidden = true;
      }
    }

    async function start(): Promise<void> {
      stop(false);
      running = true;
      startedAt = Date.now();
      lastCount = -1;
      lastSignature = "";
      panel.hidden = false;
      panel.classList.add("is-running");
      abortBtn.hidden = false;
      abortBtn.disabled = false;
      abortBtn.textContent = "中断";
      elapsedEl.textContent = "0秒";
      renderLogs([]);
      try {
        await options.rpc("agent-progress-clear", {}, root);
      } catch {
        // Ignore clear failure and continue polling.
      }
      if (!running || !dialog.open) return;
      elapsedTimer = setInterval(() => {
        if (!running) return;
        const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
        elapsedEl.textContent = `${sec}秒`;
      }, 1000);
      pollOnce();
      pollTimer = setInterval(pollOnce, 800);
    }

    return { el: panel, start, stop, isRunning: () => running };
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
    submitBtn.textContent = "構成案を生成";

    const progressPanel = createAiProgressPanel(
      dialog,
      root,
      "AIへアウトライン構成案の作成を依頼しています…",
    );
    const preview = document.createElement("section");
    preview.className = "outline-suggestion-preview";
    preview.setAttribute("aria-label", "AIの構成案");
    preview.hidden = true;
    const applyBtn = document.createElement("button");
    applyBtn.type = "button";
    applyBtn.className = "primary";
    applyBtn.textContent = "構成案を反映";
    applyBtn.hidden = true;
    actions.append(cancelBtn, submitBtn, applyBtn);
    body.append(intro, promptLabel, progressPanel.el, preview, mergeLabel, errorBox, actions);
    promptArea.focus();

    function renderSuggestionNodes(nodes: OutlineNodeItem[]): HTMLUListElement {
      const list = document.createElement("ul");
      for (const node of nodes) {
        const item = document.createElement("li");
        item.textContent = node.page ? `${node.title}（${node.page}）` : node.title;
        if (node.note) {
          const note = document.createElement("div");
          note.className = "muted";
          note.textContent = node.note;
          item.append(note);
        }
        if (node.children.length) item.append(renderSuggestionNodes(node.children));
        list.append(item);
      }
      return list;
    }

    promptArea.oninput = () => {
      preview.hidden = true;
      applyBtn.hidden = true;
      submitBtn.hidden = false;
    };

    submitBtn.onclick = () => {
      void (async () => {
        errorBox.hidden = true;
        errorBox.replaceChildren();
        preview.hidden = true;
        submitBtn.disabled = true;
        promptArea.disabled = true;
        const originalLabel = submitBtn.textContent;
        submitBtn.textContent = "AIで構成案を作成中…";
        await progressPanel.start();
        if (!dialog.open || root !== options.getProjectRoot()) {
          progressPanel.stop(false);
          return;
        }
        try {
          const raw = await options.rpc(
            "outline-ai-suggest",
            { mode: "full", prompt: promptArea.value.trim() },
            root,
          );
          if (!dialog.open || root !== options.getProjectRoot()) return;
          const parsed = JSON.parse(raw) as {
            outline: OutlineDocumentData;
            page_states?: Record<string, PageStateInfo>;
          };
          const suggestedDoc = cloneDoc(parsed.outline);
          const title = document.createElement("h2");
          title.textContent = suggestedDoc.title;
          preview.replaceChildren(title, renderSuggestionNodes(suggestedDoc.nodes));
          preview.hidden = false;
          submitBtn.hidden = true;
          applyBtn.hidden = false;
          applyBtn.onclick = () => {
            if (root !== options.getProjectRoot() || applyBtn.hidden) return;
            pushUndoSnapshot();
            if (doc.nodes.length > 0 && mergeSelect.value === "append") {
              doc.nodes.push(...suggestedDoc.nodes);
            } else {
              doc = suggestedDoc;
              titleInput.value = doc.title;
            }
            if (parsed.page_states) pageStates = parsed.page_states;
            renderTree();
            dialog.close();
            void persistOutline(root, cloneDoc(doc), false).then((saved) => {
              if (saved && root === options.getProjectRoot()) {
                options.reportStatus("アウトラインにAIの構成案を反映しました。");
              }
            });
          };
          applyBtn.focus();
        } catch (error) {
          if (!dialog.open || root !== options.getProjectRoot()) return;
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
            openTemplateDialog();
          };
          recActions.append(openSettingsBtn, fallbackTplBtn);
          errorBox.append(p, recActions);
          errorBox.hidden = false;
        } finally {
          progressPanel.stop(false);
          submitBtn.disabled = false;
          promptArea.disabled = false;
          submitBtn.textContent = originalLabel;
        }
      })();
    };
  }

  function openAiExpandDialog(node: OutlineNodeItem): void {
    const root = options.getProjectRoot();
    if (!root || busy) return;

    const { dialog, body } = featureDialog(`「${node.title || "項目"}」をAI展開`);
    dialog.id = "outline-ai-expand-dialog";
    dialog.dataset.dialogInitialWidth = "560";

    const instLabel = document.createElement("label");
    instLabel.textContent = "展開時の追加指示（任意）";
    const instInput = document.createElement("textarea");
    instInput.id = "outline-ai-expand-prompt";
    instInput.rows = 3;
    instInput.placeholder = "例：初心者向けに前提条件と注意点を含めて3〜4項目に分解して";
    instLabel.append(instInput);

    const progressPanel = createAiProgressPanel(
      dialog,
      root,
      `「${node.title || "項目"}」の展開候補を作成しています…`,
    );
    const previewBox = document.createElement("div");
    previewBox.className = "outline-suggestion-preview";
    previewBox.hidden = true;

    const errorBox = document.createElement("div");
    errorBox.className = "outline-dialog-error-box";
    errorBox.hidden = true;

    const actions = document.createElement("div");
    actions.className = "actions dialog-actions";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = "キャンセル";
    cancelBtn.onclick = () => dialog.close();
    const runBtn = document.createElement("button");
    runBtn.id = "outline-ai-expand-submit";
    runBtn.type = "button";
    runBtn.className = "primary";
    runBtn.textContent = "展開候補を作成";
    const applyBtn = document.createElement("button");
    applyBtn.id = "outline-ai-expand-apply";
    applyBtn.type = "button";
    applyBtn.className = "primary";
    applyBtn.textContent = "選択した候補を追加";
    applyBtn.hidden = true;
    actions.append(cancelBtn, runBtn, applyBtn);
    body.append(instLabel, progressPanel.el, previewBox, errorBox, actions);
    instInput.focus();

    let proposedChildren: OutlineNodeItem[] = [];
    const selectedIndices = new Set<number>();

    runBtn.onclick = () => {
      void (async () => {
        errorBox.hidden = true;
        errorBox.replaceChildren();
        previewBox.hidden = true;
        runBtn.disabled = true;
        instInput.disabled = true;
        runBtn.textContent = "AIで展開候補を作成中…";
        await progressPanel.start();
        if (!dialog.open || root !== options.getProjectRoot()) {
          progressPanel.stop(false);
          return;
        }
        try {
          const raw = await options.rpc(
            "outline-ai-suggest",
            {
              mode: "expand",
              outline: cloneDoc(doc),
              target_id: node.id,
              prompt: instInput.value.trim(),
            },
            root,
          );
          if (!dialog.open || root !== options.getProjectRoot()) return;
          const parsed = JSON.parse(raw) as { children?: OutlineNodeItem[] };
          proposedChildren = cloneNodes(parsed.children || []);
          if (proposedChildren.length === 0) {
            errorBox.textContent = "追加する展開候補がありませんでした。";
            errorBox.hidden = false;
            return;
          }
          selectedIndices.clear();
          previewBox.replaceChildren();
          proposedChildren.forEach((child, idx) => {
            selectedIndices.add(idx);
            const lbl = document.createElement("label");
            lbl.className = "setting-checkbox outline-expand-candidate";
            const cb = document.createElement("input");
            cb.type = "checkbox";
            cb.checked = true;
            cb.onchange = () => {
              if (cb.checked) selectedIndices.add(idx);
              else selectedIndices.delete(idx);
              applyBtn.disabled = selectedIndices.size === 0;
            };
            const textWrap = document.createElement("span");
            textWrap.textContent = child.note ? `${child.title} — ${child.note}` : child.title;
            lbl.append(cb, textWrap);
            previewBox.append(lbl);
          });
          previewBox.hidden = false;
          runBtn.hidden = true;
          applyBtn.hidden = false;
          applyBtn.disabled = false;
          applyBtn.focus();
        } catch (error) {
          if (!dialog.open || root !== options.getProjectRoot()) return;
          const p = document.createElement("p");
          p.className = "dialog-error";
          p.textContent = formatErr(error);
          const settingsBtn = document.createElement("button");
          settingsBtn.type = "button";
          settingsBtn.textContent = "AI接続を設定する…";
          settingsBtn.onclick = () => {
            dialog.close();
            options.openAiSettings();
          };
          errorBox.append(p, settingsBtn);
          errorBox.hidden = false;
        } finally {
          progressPanel.stop(false);
          runBtn.disabled = false;
          instInput.disabled = false;
          runBtn.textContent = "展開候補を作成";
        }
      })();
    };

    applyBtn.onclick = () => {
      const chosen = proposedChildren.filter((_, idx) => selectedIndices.has(idx));
      if (chosen.length === 0) return;
      pushUndoSnapshot();
      const loc = locateNode(doc.nodes, node.id);
      if (loc) {
        const target = loc.parentList[loc.index];
        target.collapsed = false;
        target.children.push(...cloneNodes(chosen));
      }
      dialog.close();
      renderTree();
      void persistOutline(root, cloneDoc(doc), false).then(() => {
        options.reportStatus(`「${node.title}」に ${chosen.length} 件の子項目を追加しました。`);
      });
    };
  }

  async function runAiOutlineReview(): Promise<void> {
    const root = options.getProjectRoot();
    if (!root || busy || doc.nodes.length === 0) return;
    clearRecovery();
    setBusyState(true, "AIが構成を診断中…");
    try {
      await options.rpc("agent-progress-clear", {}, root);
    } catch {
      // Ignore clear failure.
    }
    const progressTimer = setInterval(() => {
      void options
        .rpc("agent-progress", {}, root)
        .then((raw) => {
          const p = JSON.parse(raw) as { logs?: Array<{ message?: string }> };
          const latest = p.logs?.at(-1)?.message;
          if (latest && busy) saveStateBadge.textContent = latest;
        })
        .catch(() => {});
    }, 900);
    try {
      const raw = await options.rpc("outline-ai-review", { outline: cloneDoc(doc) }, root);
      if (root !== options.getProjectRoot()) return;
      const review = JSON.parse(raw) as OutlineReviewResult;
      setBusyState(false, "構成レビュー完了");
      openAiReviewResultDialog(review);
    } catch (error) {
      const msg = formatErr(error);
      options.reportStatus(msg, true);
      showRecovery(msg, [
        { label: "AI接続を設定する…", primary: true, run: () => options.openAiSettings() },
      ]);
    } finally {
      clearInterval(progressTimer);
      setBusyState(false);
      updateToolbarCounts();
    }
  }

  function openAiReviewResultDialog(review: OutlineReviewResult): void {
    const { dialog, body } = featureDialog("AI構成レビュー結果");
    dialog.id = "outline-ai-review-dialog";
    dialog.dataset.dialogInitialWidth = "640";

    const summary = document.createElement("p");
    summary.textContent = review.summary || "診断が完了しました。";
    body.append(summary);

    const sections: Array<[string, string[]]> = [
      ["良い点", review.strengths || []],
      ["抜け漏れ・不足の指摘", review.gaps || []],
      ["重複・整理候補", review.duplicates || []],
      ["読者導線・順序の改善案", review.flow_suggestions || []],
    ];
    for (const [heading, items] of sections) {
      const sec = document.createElement("section");
      sec.className = "outline-review-result-section";
      const h = document.createElement("h3");
      h.textContent = `${heading}（${items.length}件）`;
      sec.append(h);
      if (items.length === 0) {
        const none = document.createElement("p");
        none.className = "muted";
        none.textContent = "特に指摘はありません。";
        sec.append(none);
      } else {
        const ul = document.createElement("ul");
        for (const text of items) {
          const li = document.createElement("li");
          li.textContent = text;
          ul.append(li);
        }
        sec.append(ul);
      }
      body.append(sec);
    }

    const actions = document.createElement("div");
    actions.className = "actions dialog-actions";
    const okBtn = document.createElement("button");
    okBtn.type = "button";
    okBtn.className = "primary";
    okBtn.textContent = "確認を完了";
    okBtn.onclick = () => dialog.close();
    actions.append(okBtn);
    body.append(actions);
  }

  async function runSectionGroupGeneration(sectionNode: OutlineNodeItem): Promise<void> {
    const targets = collectPageNodes(sectionNode.children);
    if (targets.length === 0) return;
    await runSelectedPagesGeneration(targets, true, "");
  }

  async function runSelectedPagesGeneration(
    targetPages: OutlineNodeItem[],
    useAi: boolean,
    instruction: string,
  ): Promise<void> {
    const root = options.getProjectRoot();
    if (!root || busy || targetPages.length === 0) return;
    clearRecovery();
    cancelGenerationRequested = false;
    setBusyState(
      true,
      useAi ? `AI生成開始（${targetPages.length}頁）…` : "見出し骨格を作成中…",
      useAi && targetPages.length > 1,
    );

    const openEditor = options.getCurrentEditor();
    const collected: GeneratedPageCandidate[] = [];
    let failedError = "";

    try {
      for (let i = 0; i < targetPages.length; i++) {
        if (cancelGenerationRequested || root !== options.getProjectRoot()) break;
        const pageNode = targetPages[i];
        saveStateBadge.textContent = useAi
          ? `(${i + 1}/${targetPages.length}) 「${pageNode.title || pageNode.page}」を生成中…`
          : `(${i + 1}/${targetPages.length}) 「${pageNode.title || pageNode.page}」の骨格を作成中…`;
        try {
          const raw = await options.rpc(
            "outline-generate-manuscript",
            {
              outline: cloneDoc(doc),
              scope: "page",
              target_id: pageNode.id,
              instruction,
              use_ai: useAi,
              ...(openEditor
                ? { editor_page: openEditor.page, editor_content: openEditor.content }
                : {}),
            },
            root,
          );
          if (root !== options.getProjectRoot()) return;
          const parsed = JSON.parse(raw) as { items?: GeneratedPageCandidate[] };
          if (parsed.items?.length) collected.push(...parsed.items);
        } catch (error) {
          failedError = formatErr(error);
          break;
        }
      }
    } finally {
      setBusyState(false);
      updateToolbarCounts();
    }

    if (root !== options.getProjectRoot()) return;

    if (collected.length === 0) {
      if (failedError) {
        options.reportStatus(failedError, true);
        showRecovery(failedError, [
          { label: "AI接続を設定する…", primary: true, run: () => options.openAiSettings() },
          {
            label: "見出し骨格として出力する（AI不要）",
            run: () => void runSelectedPagesGeneration(targetPages, false, ""),
          },
        ]);
      } else {
        saveStateBadge.textContent = "生成を中断しました";
      }
      return;
    }

    if (cancelGenerationRequested) {
      options.reportStatus(`生成を中断しました。生成済みの ${collected.length} ページを確認できます。`);
    } else if (failedError) {
      options.reportStatus(
        `途中でエラーが発生しました（${failedError}）。生成済みの ${collected.length} ページを確認・保存できます。`,
        true,
      );
    }

    if (collected.length === 1 && collected[0].exists && !cancelGenerationRequested && !failedError) {
      const single = collected[0];
      const decision = await reviewSelection(
        `${single.page}（アウトラインから生成）`,
        single.existing_content,
        single.generated_content,
        undefined,
        "",
        useAi,
      );
      if (decision.action === "retry") {
        await runSelectedPagesGeneration(targetPages, useAi, decision.feedback);
        return;
      }
      if (decision.action !== "adopt") {
        saveStateBadge.textContent = "反映をキャンセルしました";
        return;
      }
      await saveAdoptedSinglePage(root, single, decision.content);
      return;
    }

    await openBatchGenerationReviewDialog(root, collected, useAi);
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
    if (scope === "all") {
      const allPages = collectPageNodes(doc.nodes);
      const missingPages = allPages.filter((n) => {
        const key = (n.page || "").replace(/^\/+/, "");
        return !key || !pageStates[key]?.exists;
      });
      const checkedPages = allPages.filter((n) => selectedPageIds.has(n.id));

      if (useAi && !retryFeedback) {
        const confirmed = await askGenerationOptionsDialog(
          allPages.length || 1,
          missingPages.length,
          checkedPages.length,
        );
        if (!confirmed) return;
        instruction = confirmed.instruction;
        syncNavEnabled = confirmed.syncNav;
        if (confirmed.targetMode === "missing") {
          await runSelectedPagesGeneration(missingPages, true, instruction);
          return;
        }
        if (confirmed.targetMode === "selected") {
          await runSelectedPagesGeneration(checkedPages, true, instruction);
          return;
        }
        if (allPages.length > 12) {
          await runSelectedPagesGeneration(allPages, true, instruction);
          return;
        }
      } else if (!useAi && allPages.length > 12) {
        await runSelectedPagesGeneration(allPages, false, "");
        return;
      }
    }

    setBusyState(
      true,
      useAi ? "AIで原稿を生成しています…" : "見出し骨格を作成しています…",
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
          saveStateBadge.textContent = "反映をキャンセルしました";
          return;
        }
        await saveAdoptedSinglePage(root, single, decision.content);
        return;
      }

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
    missingCount: number,
    selectedCount: number,
  ): Promise<{ instruction: string; syncNav: boolean; targetMode: "all" | "missing" | "selected" } | null> {
    const { dialog, body } = featureDialog("アウトラインからマニュアルをAI生成");
    dialog.id = "outline-generate-options-dialog";
    dialog.dataset.dialogInitialWidth = "540";

    const desc = document.createElement("p");
    desc.className = "muted";
    desc.textContent = `現在のアウトライン（全 ${pageCount} ページ）を元にAIがMarkdown原稿を作成します。保存前にプレビューと既存原稿との差分（Diff）を確認できます。`;

    const scopeLabel = document.createElement("label");
    scopeLabel.textContent = "生成対象のページ";
    const scopeSelect = document.createElement("select");
    scopeSelect.id = "outline-generate-target-mode";
    scopeSelect.add(new Option(`すべてのページ（${pageCount}ページ）`, "all"));
    if (missingCount > 0) {
      scopeSelect.add(new Option(`原稿未作成のページのみ（${missingCount}ページ）`, "missing"));
    }
    if (selectedCount > 0) {
      scopeSelect.add(new Option(`選択したページのみ（${selectedCount}ページ）`, "selected"));
      scopeSelect.value = "selected";
    }
    scopeLabel.append(scopeSelect);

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
    navCb.checked = syncNavEnabled;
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

    body.append(desc, scopeLabel, instLabel, navLabel, actions);
    instInput.focus();

    return new Promise((resolve) => {
      let result: { instruction: string; syncNav: boolean; targetMode: "all" | "missing" | "selected" } | null = null;
      cancelBtn.onclick = () => dialog.close();
      runBtn.onclick = () => {
        result = {
          instruction: instInput.value.trim(),
          syncNav: navCb.checked,
          targetMode: scopeSelect.value as "all" | "missing" | "selected",
        };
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
      await persistOutline(root, cloneDoc(doc), syncNavEnabled);
    } else {
      const applyRaw = await options.rpc(
        "outline-apply-pages",
        {
          pages: [{ page: pageRel, content: adoptedContent, revision: candidate.existing_revision }],
          outline: cloneDoc(doc),
          sync_nav: syncNavEnabled,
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
    saveStateBadge.textContent = `${pageRel} に反映済み`;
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
    syncCb.checked = syncNavEnabled;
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
            syncNavEnabled = syncCb.checked;
            await options.refreshWorkspace();
            const firstSaved = toSave[0].page;
            if (firstSaved !== handledOpenPage) {
              await options.openPageInEditor(firstSaved);
            }
            renderTree();
            saveStateBadge.textContent = `${toSave.length} 頁保存済み`;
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
    if (root) void persistOutline(root, cloneDoc(doc), syncNavEnabled);
  };
  addPageBtn.onclick = () => addTopNode("page");
  undoOutlineBtn.onclick = performUndo;
  redoOutlineBtn.onclick = performRedo;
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
        selectedPageIds = new Set();
        clearRecovery();
        doc = cloneDoc(parsed.outline);
        titleInput.value = doc.title;
        saveStateBadge.textContent = parsed.exists ? "保存済み" : "新規";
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
