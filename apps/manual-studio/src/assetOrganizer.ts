import { confirmAction, featureDialog } from './imageDialogs';
import { ThumbnailCache } from './thumbnailCache';
import { uiIcon } from './uiIcons';
import type { ResourceUsage } from './types';

export interface ProjectAssetItem {
  path: string;
  name?: string;
  kind?: 'screenshot' | 'generated' | 'imported' | string;
  bytes?: number;
  missing?: boolean;
  error?: string;
  usages: ResourceUsage[];
}

export interface AssetOrganizerOptions {
  root(): string;
  rpc(action: string, options: Record<string, unknown>, root: string): Promise<string>;
  hasUnsavedDocuments(): string[];
  openImage(path: string): Promise<void>;
  openUsage(usage: ResourceUsage): Promise<void>;
  onAssetsDeleted(paths: string[]): Promise<void>;
  status(message: string, error?: boolean): void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function kindLabel(kind?: string): string {
  switch (kind) {
    case 'screenshot':
      return '撮影';
    case 'generated':
      return 'AI生成';
    default:
      return '画像';
  }
}

export function openAssetOrganizerDialog(options: AssetOrganizerOptions): HTMLDialogElement | null {
  const root = options.root();
  if (!root) {
    options.status('先にプロジェクトフォルダーを開いてください。', true);
    return null;
  }

  const existing = document.getElementById('asset-organizer-dialog') as HTMLDialogElement | null;
  if (existing?.open) {
    existing.focus();
    return existing;
  }

  const { dialog, body } = featureDialog('画像の整理');
  dialog.id = 'asset-organizer-dialog';
  dialog.dataset.dialogInitialWidth = '760';
  dialog.dataset.dialogInitialHeight = '840';
  body.className = 'asset-organizer-body';

  const guide = document.createElement('p');
  guide.className = 'hub-guide-banner';
  guide.textContent =
    'プロジェクト内の画像ファイル（PNG/JPEG/WebP等）の使用状況を確認し、未使用画像をバックアップ（.munin/file-deletions/）のうえ削除できます。MarkItsの元画像や再撮影の管理は左パネルの「撮影リソース一覧」で行います。';

  const summary = document.createElement('p');
  summary.id = 'asset-organizer-summary';
  summary.className = 'asset-organizer-summary muted';
  summary.textContent = '画像一覧を読み込んでいます…';

  const toolbar = document.createElement('div');
  toolbar.className = 'asset-organizer-toolbar';

  const filterSelect = document.createElement('select');
  filterSelect.id = 'asset-organizer-filter';
  filterSelect.setAttribute('aria-label', 'アセットの使用状況');
  filterSelect.add(new Option('すべて', 'all'));
  filterSelect.add(new Option('未使用のみ', 'unused'));
  filterSelect.add(new Option('使用中のみ', 'used'));

  const sortSelect = document.createElement('select');
  sortSelect.id = 'asset-organizer-sort';
  sortSelect.setAttribute('aria-label', '並び替え');
  sortSelect.add(new Option('未使用優先', 'unused'));
  sortSelect.add(new Option('サイズが大きい順', 'size'));
  sortSelect.add(new Option('ファイル名順', 'name'));

  const searchInput = document.createElement('input');
  searchInput.id = 'asset-organizer-search';
  searchInput.type = 'search';
  searchInput.placeholder = 'ファイル名・パスで絞り込み';
  searchInput.setAttribute('aria-label', 'アセットを検索');

  const refreshButton = document.createElement('button');
  refreshButton.type = 'button';
  refreshButton.id = 'asset-organizer-refresh';
  refreshButton.innerHTML = `${uiIcon('refresh')}<span>再読込</span>`;

  const deleteUnusedButton = document.createElement('button');
  deleteUnusedButton.type = 'button';
  deleteUnusedButton.id = 'asset-organizer-delete-unused';
  deleteUnusedButton.className = 'primary asset-organizer-danger-btn';
  deleteUnusedButton.innerHTML = `${uiIcon('trash')}<span>未使用アセットを削除</span>`;
  deleteUnusedButton.disabled = true;

  toolbar.append(filterSelect, sortSelect, searchInput, refreshButton, deleteUnusedButton);

  const feedback = document.createElement('p');
  feedback.id = 'asset-organizer-feedback';
  feedback.className = 'asset-organizer-feedback';
  feedback.setAttribute('role', 'status');
  feedback.setAttribute('aria-live', 'polite');

  const list = document.createElement('div');
  list.id = 'asset-organizer-list';
  list.className = 'asset-organizer-list';

  body.append(guide, summary, toolbar, feedback, list);

  let items: ProjectAssetItem[] = [];
  let loading = false;
  let version = 0;
  let renderGeneration = 0;
  const selectedUnused = new Set<string>();
  const thumbnailCache = new ThumbnailCache(256);
  const thumbKey = (item: Pick<ProjectAssetItem, 'path' | 'bytes'>) => `${root}:${item.path}:${item.bytes ?? 0}`;

  async function loadThumbnails(queue: Array<{ img: HTMLImageElement; item: ProjectAssetItem }>, gen: number, currentVersion: number): Promise<void> {
    let cursor = 0;
    const worker = async () => {
      while (cursor < queue.length) {
        if (!dialog.open || gen !== renderGeneration || currentVersion !== version || options.root() !== root) return;
        const { img, item } = queue[cursor++];
        try {
          const src = await thumbnailCache.load(
            thumbKey(item),
            () => options.rpc('resources-thumbnail', { asset: item.path }, root),
          );
          if (!dialog.open || gen !== renderGeneration || currentVersion !== version || options.root() !== root) return;
          img.src = src;
          img.hidden = false;
        } catch {
          if (dialog.open && gen === renderGeneration && currentVersion === version) {
            img.hidden = true;
          }
        }
      }
    };
    const concurrency = Math.min(4, queue.length);
    await Promise.all(Array.from({ length: concurrency }, worker));
  }

  const isDeletableUnused = (item: ProjectAssetItem): boolean =>
    !item.missing && item.usages.length === 0;

  function syncBulkDeleteButton(): void {
    const unusedItems = items.filter(isDeletableUnused);
    const chosenCount = unusedItems.filter(item => selectedUnused.has(item.path)).length;
    const deleteLabel = deleteUnusedButton.querySelector('span');
    if (deleteLabel) {
      if (chosenCount > 0) deleteLabel.textContent = `選択した未使用を削除 (${chosenCount}件)`;
      else deleteLabel.textContent = unusedItems.length > 0 ? `未使用アセットを削除 (${unusedItems.length}件)` : '未使用アセットを削除';
    }
    deleteUnusedButton.disabled = loading || unusedItems.length === 0;
  }

  function setBusy(busy: boolean): void {
    loading = busy;
    refreshButton.disabled = busy;
    syncBulkDeleteButton();
  }

  function render(): void {
    const gen = ++renderGeneration;
    const currentVersion = version;
    list.replaceChildren();
    const pendingThumbnails: Array<{ img: HTMLImageElement; item: ProjectAssetItem }> = [];

    const filter = filterSelect.value;
    const sortBy = sortSelect.value;
    const query = searchInput.value.trim().toLowerCase();

    const validUnused = new Set(items.filter(isDeletableUnused).map(item => item.path));
    for (const key of [...selectedUnused]) {
      if (!validUnused.has(key)) selectedUnused.delete(key);
    }

    const usedItems = items.filter(item => item.usages.length > 0);
    const unusedItems = items.filter(isDeletableUnused);
    const totalBytes = items.reduce((acc, item) => acc + (item.bytes || 0), 0);
    const unusedBytes = unusedItems.reduce((acc, item) => acc + (item.bytes || 0), 0);

    summary.textContent =
      `全 ${items.length}件（使用中 ${usedItems.length}件・未使用 ${unusedItems.length}件 / 合計 ${formatBytes(totalBytes)}` +
      `${unusedItems.length > 0 ? `・未使用 ${formatBytes(unusedBytes)}` : ''}）`;

    syncBulkDeleteButton();

    const filtered = items.filter(item => {
      if (filter === 'unused' && item.usages.length > 0) return false;
      if (filter === 'used' && item.usages.length === 0) return false;
      if (query) {
        const haystack = `${item.path} ${item.name || ''}`.toLowerCase();
        if (!haystack.includes(query)) return false;
      }
      return true;
    }).sort((a, b) => {
      if (sortBy === 'size') return (b.bytes || 0) - (a.bytes || 0) || a.path.localeCompare(b.path);
      if (sortBy === 'name') return a.path.localeCompare(b.path);
      const aUnused = isDeletableUnused(a) ? 0 : 1;
      const bUnused = isDeletableUnused(b) ? 0 : 1;
      if (aUnused !== bUnused) return aUnused - bUnused;
      return a.path.localeCompare(b.path);
    });

    if (!filtered.length) {
      const empty = document.createElement('p');
      empty.className = 'asset-organizer-empty muted';
      empty.textContent =
        items.length === 0
          ? 'このプロジェクトに画像アセットはありません。'
          : '条件に一致するアセットがありません。';
      list.append(empty);
      return;
    }

    for (const item of filtered) {
      const row = document.createElement('article');
      row.className = 'asset-organizer-item';
      row.dataset.assetPath = item.path;
      row.dataset.assetState = item.missing ? 'missing' : item.usages.length === 0 ? 'unused' : 'used';

      const thumbWrap = document.createElement('div');
      thumbWrap.className = 'asset-organizer-thumb';
      if (!item.missing) {
        const img = document.createElement('img');
        img.alt = item.name || item.path;
        img.dataset.assetPath = item.path;
        img.width = 72;
        img.height = 48;
        img.hidden = true;
        pendingThumbnails.push({ img, item });
        thumbWrap.append(img);
      } else {
        const missingBadge = document.createElement('span');
        missingBadge.className = 'muted';
        missingBadge.textContent = '欠落';
        thumbWrap.append(missingBadge);
      }

      const info = document.createElement('div');
      info.className = 'asset-organizer-info';

      const pathLine = document.createElement('div');
      pathLine.className = 'asset-organizer-path-line';

      const pathCode = document.createElement('code');
      pathCode.className = 'asset-organizer-path';
      pathCode.textContent = item.path;
      pathCode.title = item.path;

      const statusBadge = document.createElement('span');
      statusBadge.className = `asset-organizer-badge is-${item.missing ? 'missing' : item.usages.length === 0 ? 'unused' : 'used'}`;
      statusBadge.textContent = item.missing
        ? 'ファイル欠落'
        : item.usages.length === 0
          ? '未使用'
          : `使用中 (${item.usages.length}箇所)`;

      pathLine.append(pathCode, statusBadge);

      const meta = document.createElement('div');
      meta.className = 'asset-organizer-meta muted';
      meta.textContent = `${kindLabel(item.kind)}${!item.missing ? ` · ${formatBytes(item.bytes || 0)}` : ''}`;

      info.append(pathLine, meta);

      if (item.usages.length > 0) {
        const usagesWrap = document.createElement('div');
        usagesWrap.className = 'asset-organizer-usages';
        for (const usage of item.usages) {
          const jump = document.createElement('button');
          jump.type = 'button';
          jump.className = 'asset-organizer-usage-link';
          jump.textContent = `${usage.page}:${usage.line}`;
          jump.title = `${usage.page} の ${usage.line} 行目を開く`;
          jump.onclick = () => {
            dialog.close();
            void options.openUsage(usage);
          };
          usagesWrap.append(jump);
        }
        info.append(usagesWrap);
      }

      const actions = document.createElement('div');
      actions.className = 'asset-organizer-item-actions';

      if (!item.missing) {
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.textContent = '表示';
        openBtn.title = `${item.path} を画像タブで開く`;
        openBtn.onclick = () => {
          dialog.close();
          void options.openImage(item.path);
        };
        actions.append(openBtn);
      }

      if (isDeletableUnused(item)) {
        const selectCheck = document.createElement('input');
        selectCheck.type = 'checkbox';
        selectCheck.className = 'asset-organizer-select';
        selectCheck.checked = selectedUnused.has(item.path);
        selectCheck.setAttribute('aria-label', `${item.path} を削除対象に選択`);
        selectCheck.title = 'まとめて削除する対象に選択';
        selectCheck.onchange = () => {
          if (selectCheck.checked) selectedUnused.add(item.path);
          else selectedUnused.delete(item.path);
          row.classList.toggle('is-selected', selectCheck.checked);
          syncBulkDeleteButton();
        };
        row.classList.toggle('is-selected', selectCheck.checked);
        actions.prepend(selectCheck);

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'asset-organizer-delete-one';
        delBtn.dataset.deleteAsset = item.path;
        delBtn.textContent = '削除';
        delBtn.title = `未使用アセット ${item.path} を削除`;
        delBtn.disabled = loading;
        delBtn.onclick = () => {
          void handleDelete([item]);
        };
        actions.append(delBtn);
      }

      row.append(thumbWrap, info, actions);
      list.append(row);
    }

    if (pendingThumbnails.length) {
      void loadThumbnails(pendingThumbnails, gen, currentVersion);
    }
  }

  async function load(clearThumbnails = false): Promise<void> {
    const currentVersion = ++version;
    if (clearThumbnails) thumbnailCache.retain([]);
    setBusy(true);
    feedback.textContent = '';
    feedback.classList.remove('is-error');
    try {
      const result = JSON.parse(await options.rpc('resources-list', {}, root)) as {
        items?: ProjectAssetItem[];
      };
      if (!dialog.open || currentVersion !== version || options.root() !== root) return;
      items = (result.items || []).sort((a, b) => {
        const aUnused = isDeletableUnused(a) ? 0 : 1;
        const bUnused = isDeletableUnused(b) ? 0 : 1;
        if (aUnused !== bUnused) return aUnused - bUnused;
        return a.path.localeCompare(b.path);
      });
      thumbnailCache.retain(items.filter(item => !item.missing).map(thumbKey));
    } catch (error) {
      if (!dialog.open || currentVersion !== version) return;
      feedback.textContent = `アセット一覧を読み込めませんでした: ${String(error)}`;
      feedback.classList.add('is-error');
    } finally {
      if (dialog.open && currentVersion === version) {
        setBusy(false);
        render();
      }
    }
  }

  async function handleDelete(targets: ProjectAssetItem[]): Promise<void> {
    if (loading || !targets.length) return;
    const dirtyPages = options.hasUnsavedDocuments();
    if (dirtyPages.length > 0) {
      feedback.textContent = `未保存の原稿（${dirtyPages.join(', ')}）があるため削除できません。先に保存してください。`;
      feedback.classList.add('is-error');
      return;
    }

    const totalSize = targets.reduce((acc, item) => acc + (item.bytes || 0), 0);
    const confirmMessage =
      targets.length === 1
        ? `未使用アセット「${targets[0].path}」（${formatBytes(totalSize)}）を削除しますか？\n削除前のファイルは .munin/file-deletions/ にバックアップされます。`
        : `未使用アセット ${targets.length}件（合計 ${formatBytes(totalSize)}）を削除しますか？\n原稿から参照されている画像は対象外です。\n削除前のファイルは .munin/file-deletions/ にバックアップされます。`;

    const confirmed = await confirmAction(confirmMessage, '削除する');
    if (!confirmed || !dialog.open || options.root() !== root) return;

    setBusy(true);
    feedback.textContent = '未使用アセットを削除しています…';
    feedback.classList.remove('is-error');
    try {
      const payload = targets.length === items.filter(isDeletableUnused).length
        ? {}
        : { paths: targets.map(item => item.path) };
      const report = JSON.parse(
        await options.rpc('resources-delete-unused', { json: payload }, root),
      ) as {
        deleted?: string[];
        skipped?: Array<{ path: string; reason: string }>;
        freed_bytes?: number;
        backup?: string | null;
      };
      if (options.root() !== root) return;
      const deleted = report.deleted || [];
      const skipped = report.skipped || [];
      if (deleted.length > 0) {
        await options.onAssetsDeleted(deleted);
      }
      await load();
      if (!dialog.open || options.root() !== root) return;
      if (deleted.length > 0) {
        const message =
          `未使用アセット ${deleted.length}件を削除しました（${formatBytes(report.freed_bytes || 0)}削減` +
          `${skipped.length ? `・対象外 ${skipped.length}件` : ''}）。`;
        feedback.textContent = report.backup ? `${message} バックアップ: ${report.backup}` : message;
        options.status(message);
      } else {
        feedback.textContent = '削除できる未使用アセットはありませんでした。';
      }
    } catch (error) {
      if (!dialog.open) return;
      feedback.textContent = `削除に失敗しました: ${String(error)}`;
      feedback.classList.add('is-error');
      options.status(`アセット削除エラー: ${String(error)}`, true);
    } finally {
      if (dialog.open) setBusy(false);
    }
  }

  filterSelect.onchange = render;
  sortSelect.onchange = render;
  searchInput.oninput = render;
  refreshButton.onclick = () => { void load(true); };
  deleteUnusedButton.onclick = () => {
    const unused = items.filter(isDeletableUnused);
    const chosen = unused.filter(item => selectedUnused.has(item.path));
    void handleDelete(chosen.length > 0 ? chosen : unused);
  };

  void load();
  return dialog;
}
