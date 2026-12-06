import {
  changeHeadingLevel,
  moveSection,
  renameHeading,
  sameOwner,
  type ManuscriptOwner,
  type ManuscriptToolsOptions,
  type OutlineHeading,
} from './manuscriptTools';

function parseLocalOutline(content: string): OutlineHeading[] {
  const raw: Array<{ start: number; heading_end: number; level: number; label: string }> = [];
  let offset = 0;
  let fence = '';
  for (const line of content.split(/(?<=\n)/)) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1][0];
      else if (marker[1][0] === fence) fence = '';
    }
    if (!fence) {
      const match = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (match) {
        raw.push({
          start: offset,
          heading_end: offset + line.replace(/\r?\n$/, '').length,
          level: match[1].length,
          label: match[2].trim(),
        });
      }
    }
    offset += line.length;
  }
  return raw.map((item, idx) => {
    let parent: number | null = null;
    for (let j = idx - 1; j >= 0; j--) {
      if (raw[j].level < item.level) { parent = j; break; }
    }
    let end = content.length;
    for (let j = idx + 1; j < raw.length; j++) {
      if (raw[j].level <= item.level) { end = raw[j].start; break; }
    }
    return { ...item, end, parent };
  });
}

export function setupManuscriptOutline(
  options: ManuscriptToolsOptions,
): { refresh: () => void; updateActive: () => void } {
  const host = document.getElementById('manuscript-outline-list')!;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let version = 0;
  let source: ManuscriptOwner | null = null;
  let headings: OutlineHeading[] = [];
  let dragged: { index: number; version: number; owner: ManuscriptOwner } | null = null;
  let filterQuery = '';
  let collapsedStarts = new Set<number>();
  let editingIndex: number | null = null;

  const move = (from: number, to: number, after = false) => {
    if (options.busy() || !source || !sameOwner(options.current(), source)) return;
    try {
      const owner = source;
      const result = moveSection(owner.content, headings, from, to, after);
      options.applyContent(result.content, owner);
      options.report('節を移動しました。元に戻す操作で復元できます。');
    } catch (error) {
      options.report(String(error), true);
    }
  };

  const adjustLevel = (index: number, delta: -1 | 1) => {
    if (options.busy() || !source || !sameOwner(options.current(), source)) return;
    try {
      const owner = source;
      const result = changeHeadingLevel(owner.content, headings, index, delta);
      options.applyContent(result.content, owner);
      options.report(`見出しレベルを H${headings[index].level + delta} に変更しました。`);
    } catch (error) {
      options.report(String(error), true);
    }
  };

  const commitRename = (index: number, nextLabel: string) => {
    editingIndex = null;
    if (options.busy() || !source || !sameOwner(options.current(), source)) {
      render();
      return;
    }
    const clean = nextLabel.trim();
    if (!clean || clean === headings[index]?.label) {
      render();
      return;
    }
    try {
      const owner = source;
      const result = renameHeading(owner.content, headings, index, clean);
      options.applyContent(result.content, owner);
      options.report('見出し名を変更しました。');
    } catch (error) {
      options.report(String(error), true);
      render();
    }
  };

  const hasChildren = (index: number): boolean =>
    headings.some((h) => h.parent === index);

  const isHiddenByAncestor = (index: number): boolean => {
    let p = headings[index]?.parent ?? null;
    while (p !== null) {
      if (collapsedStarts.has(headings[p].start)) return true;
      p = headings[p].parent;
    }
    return false;
  };

  const findActiveIndex = (): number => {
    if (!options.cursorOffset || headings.length === 0) return -1;
    const pos = options.cursorOffset();
    let active = -1;
    for (let i = 0; i < headings.length; i++) {
      if (headings[i].start <= pos) active = i;
      else break;
    }
    return active;
  };

  const updateActive = () => {
    const activeIdx = findActiveIndex();
    host.querySelectorAll<HTMLElement>('.manuscript-outline-row').forEach((row) => {
      const isMatch = Number(row.dataset.outlineIndex) === activeIdx;
      row.classList.toggle('is-active', isMatch);
    });
  };

  const render = () => {
    host.replaceChildren();
    if (!source || !headings.length) {
      const empty = document.createElement('p');
      empty.className = 'muted';
      empty.textContent = source
        ? '見出しがありません。'
        : '原稿を選択すると見出しが表示されます。';
      host.append(empty);
      return;
    }

    // Compact filter bar
    const filterWrap = document.createElement('div');
    filterWrap.className = 'manuscript-outline-filter-wrap';
    const filterInput = document.createElement('input');
    filterInput.type = 'search';
    filterInput.className = 'manuscript-outline-filter';
    filterInput.placeholder = '見出しを絞り込み…';
    filterInput.setAttribute('aria-label', '見出しを絞り込み');
    filterInput.value = filterQuery;
    filterInput.oninput = () => {
      filterQuery = filterInput.value;
      renderRows();
    };
    filterWrap.append(filterInput);
    const listWrap = document.createElement('div');
    listWrap.className = 'manuscript-outline-rows';
    host.append(filterWrap, listWrap);

    const renderRows = () => {
      listWrap.replaceChildren();
      const q = filterQuery.trim().toLowerCase();
      const activeIdx = findActiveIndex();
      let renderedCount = 0;

      headings.forEach((heading, index) => {
        if (!q && isHiddenByAncestor(index)) return;
        if (q && !heading.label.toLowerCase().includes(q)) return;
        renderedCount += 1;

        const row = document.createElement('div');
        row.className = `manuscript-outline-row${index === activeIdx ? ' is-active' : ''}`;
        row.dataset.outlineIndex = String(index);
        row.style.paddingInlineStart = `${(heading.level - 1) * 12}px`;
        row.draggable = !options.busy() && editingIndex !== index;

        row.ondragstart = (event) => {
          if (!source || !sameOwner(options.current(), source)) return;
          dragged = { index, version, owner: source };
          row.classList.add('is-dragging');
          event.dataTransfer?.setData(
            'application/x-munin-heading',
            JSON.stringify({ index, version }),
          );
          if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
        };
        row.ondragover = (event) => {
          if (event.dataTransfer?.types.includes('application/x-munin-heading')) {
            event.preventDefault();
            row.classList.add('is-drop-target');
          }
        };
        row.ondragleave = () => {
          row.classList.remove('is-drop-target');
        };
        row.ondrop = (event) => {
          row.classList.remove('is-drop-target');
          const value = event.dataTransfer?.getData('application/x-munin-heading');
          if (!value) return;
          event.preventDefault();
          try {
            const data = JSON.parse(value);
            if (
              !dragged ||
              dragged.version !== version ||
              data.version !== version ||
              data.index !== dragged.index ||
              !sameOwner(options.current(), dragged.owner)
            ) {
              throw new Error('原稿が変更されました。ドラッグし直してください。');
            }
            move(dragged.index, index);
          } catch (error) {
            options.report(String(error), true);
          } finally {
            dragged = null;
          }
        };
        row.ondragend = () => {
          dragged = null;
          host
            .querySelectorAll('.is-dragging,.is-drop-target')
            .forEach((el) => el.classList.remove('is-dragging', 'is-drop-target'));
        };

        // Fold toggle for headings with children
        const fold = document.createElement('button');
        fold.type = 'button';
        fold.className = 'manuscript-outline-fold';
        if (hasChildren(index)) {
          const isCollapsed = collapsedStarts.has(heading.start);
          fold.textContent = isCollapsed ? '▸' : '▾';
          fold.title = isCollapsed ? '子見出しを展開' : '子見出しを折りたたむ';
          fold.setAttribute('aria-label', fold.title);
          fold.onclick = () => {
            if (collapsedStarts.has(heading.start)) collapsedStarts.delete(heading.start);
            else collapsedStarts.add(heading.start);
            renderRows();
          };
        } else {
          fold.textContent = '·';
          fold.disabled = true;
          fold.tabIndex = -1;
          fold.setAttribute('aria-hidden', 'true');
        }
        row.append(fold);

        if (editingIndex === index) {
          const editInput = document.createElement('input');
          editInput.type = 'text';
          editInput.className = 'manuscript-outline-rename-input';
          editInput.value = heading.label;
          editInput.setAttribute('aria-label', '見出し名を編集');
          let committed = false;
          const finish = (save: boolean) => {
            if (committed) return;
            committed = true;
            if (save) commitRename(index, editInput.value);
            else {
              editingIndex = null;
              renderRows();
            }
          };
          editInput.onkeydown = (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              finish(true);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              finish(false);
            }
          };
          editInput.onblur = () => finish(true);
          row.append(editInput);
          listWrap.append(row);
          requestAnimationFrame(() => {
            editInput.focus();
            editInput.select();
          });
          return;
        }

        const jump = document.createElement('button');
        jump.type = 'button';
        jump.className = 'manuscript-outline-jump';
        jump.disabled = options.busy();
        const levelBadge = document.createElement('span');
        levelBadge.className = 'manuscript-outline-level';
        levelBadge.textContent = `H${heading.level}`;
        const labelSpan = document.createElement('span');
        labelSpan.className = 'manuscript-outline-label';
        labelSpan.textContent = heading.label || '（無題）';
        jump.title = `${heading.label || '（無題）'}（ダブルクリックで名前変更）`;
        jump.append(levelBadge, labelSpan);
        jump.onclick = () => {
          const owner = source;
          if (!owner || !sameOwner(options.current(), owner)) return;
          void options.work(async () => {
            await options.navigate(owner.page, heading.start, heading.heading_end);
          });
        };
        jump.ondblclick = (e) => {
          e.preventDefault();
          if (options.busy()) return;
          editingIndex = index;
          renderRows();
        };

        const outdent = document.createElement('button');
        outdent.type = 'button';
        outdent.className = 'manuscript-outline-move';
        outdent.textContent = '‹';
        outdent.title = `${heading.label}のレベルを上げる`;
        outdent.setAttribute('aria-label', outdent.title);
        outdent.disabled = options.busy() || heading.level <= 1;
        outdent.onclick = () => adjustLevel(index, -1);

        const indent = document.createElement('button');
        indent.type = 'button';
        indent.className = 'manuscript-outline-move';
        indent.textContent = '›';
        indent.title = `${heading.label}のレベルを下げる`;
        indent.setAttribute('aria-label', indent.title);
        indent.disabled = options.busy() || heading.level >= 6;
        indent.onclick = () => adjustLevel(index, 1);

        const siblings = headings
          .map((h, i) => ({ h, i }))
          .filter(({ h }) => h.parent === heading.parent && h.level === heading.level);
        const position = siblings.findIndex(({ i }) => i === index);
        const up = document.createElement('button');
        up.type = 'button';
        up.className = 'manuscript-outline-move';
        up.textContent = '↑';
        up.title = `${heading.label}を上へ`;
        up.setAttribute('aria-label', `${heading.label}を上へ`);
        up.disabled = options.busy() || position === 0;
        up.onclick = () => move(index, siblings[position - 1].i);

        const down = document.createElement('button');
        down.type = 'button';
        down.className = 'manuscript-outline-move';
        down.textContent = '↓';
        down.title = `${heading.label}を下へ`;
        down.setAttribute('aria-label', `${heading.label}を下へ`);
        down.disabled = options.busy() || position === siblings.length - 1;
        down.onclick = () => move(index, siblings[position + 1].i, true);

        row.append(jump, outdent, indent, up, down);
        listWrap.append(row);
      });

      if (renderedCount === 0) {
        const noMatch = document.createElement('p');
        noMatch.className = 'muted';
        noMatch.textContent = '一致する見出しがありません。';
        listWrap.append(noMatch);
      }
    };

    renderRows();
  };

  const refresh = () => {
    const owner = options.current();
    if (source && owner && sameOwner(owner, source)) {
      updateActive();
      return;
    }
    clearTimeout(timer);
    const requestVersion = ++version;
    editingIndex = null;
    if (!owner) {
      source = null;
      headings = [];
      render();
      return;
    }
    source = owner;
    headings = parseLocalOutline(owner.content);
    render();
    timer = setTimeout(() => {
      void (async () => {
        try {
          const result = JSON.parse(
            await options.request('editor-outline', { json: { content: owner.content } }, owner.root),
          ) as { headings?: OutlineHeading[] };
          if (requestVersion !== version || !sameOwner(options.current(), owner)) return;
          if (Array.isArray(result.headings)) {
            source = owner;
            headings = result.headings;
            render();
          }
        } catch {
          /* Local outline remains active if backend outline RPC is unavailable. */
        }
      })();
    }, 180);
  };

  return { refresh, updateActive };
}
