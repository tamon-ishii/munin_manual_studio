import { confirmAction } from "./imageDialogs";

export interface VariableEntry {
  key: string;
  value: string;
  description?: string;
}

export interface SnippetEntry {
  id: string;
  title: string;
  content: string;
}

export interface PageTemplateEntry {
  id: string;
  name: string;
  description: string;
  content: string;
  builtin: boolean;
  overridden: boolean;
}

export interface SnippetSettingsOptions {
  rpc: (action: string, options?: Record<string, unknown>, root?: string) => Promise<string>;
  getProjectRoot: () => string;
  insertTextAtCursor: (text: string) => void;
  reportStatus: (message: string, isError?: boolean) => void;
}

export interface SnippetSettingsController {
  element: HTMLElement;
  reload: (root?: string) => Promise<void>;
  getTemplates: () => PageTemplateEntry[];
}

export function setupSnippetSettings(options: SnippetSettingsOptions): SnippetSettingsController {
  const section = document.createElement("section");
  section.id = "snippet-settings";
  section.className = "card snippet-settings-card";
  section.innerHTML = `
    <div class="snippet-subtabs" role="tablist" aria-label="スニペット・変数・テンプレート切替">
      <button type="button" role="tab" id="snippet-subtab-vars" aria-selected="true">変数 ({{var:...}})</button>
      <button type="button" role="tab" id="snippet-subtab-snippets" aria-selected="false">スニペット ({{include:...}})</button>
      <button type="button" role="tab" id="snippet-subtab-templates" aria-selected="false">ページテンプレート</button>
    </div>

    <div id="snippet-pane-vars" class="snippet-pane">
      <h2>プロジェクト変数</h2>
      <p class="muted">原稿内で <code>{{var:キー}}</code> と書くと、プレビュー・HTML出力時に自動で値へ展開されます（コードブロック内は展開されません）。</p>
      <form id="var-entry-form" class="snippet-form-grid">
        <label>キー（半角英数字・_-・.）
          <input type="text" id="var-key-input" placeholder="例: product_name" required />
        </label>
        <label>展開される値
          <input type="text" id="var-value-input" placeholder="例: Munin Manual Studio" required />
        </label>
        <label class="snippet-span-2">説明（任意）
          <input type="text" id="var-desc-input" placeholder="例: 製品名（ヘッダーや手順で共通利用）" />
        </label>
        <div class="actions snippet-span-2">
          <button type="submit" class="primary" id="var-submit-btn">変数を追加</button>
          <button type="button" id="var-cancel-btn" hidden>編集をキャンセル</button>
        </div>
      </form>
      <div id="var-list" class="snippet-item-list" aria-live="polite"></div>
    </div>

    <div id="snippet-pane-snippets" class="snippet-pane" hidden>
      <h2>共通スニペット</h2>
      <p class="muted">よく使う注意事項や定型手順を <code>.munin/snippets/</code> に保存し、原稿内で <code>{{include:ID}}</code> として再利用できます。</p>
      <form id="snippet-entry-form" class="snippet-form-grid">
        <label>スニペットID（半角英数字・_-）
          <input type="text" id="snippet-id-input" placeholder="例: admin-required" required />
        </label>
        <label>表示名（任意）
          <input type="text" id="snippet-title-input" placeholder="例: 管理者権限の注意書き" />
        </label>
        <label class="snippet-span-2">Markdown本文
          <textarea id="snippet-content-input" rows="5" placeholder="> [!NOTE]\n> この操作には管理者権限が必要です。" required></textarea>
        </label>
        <div class="actions snippet-span-2">
          <button type="submit" class="primary" id="snippet-submit-btn">スニペットを保存</button>
          <button type="button" id="snippet-cancel-btn" hidden>編集をキャンセル</button>
        </div>
      </form>
      <div id="snippet-list" class="snippet-item-list" aria-live="polite"></div>
    </div>

    <div id="snippet-pane-templates" class="snippet-pane" hidden>
      <h2>ページテンプレート</h2>
      <p class="muted">「＋ 作成 → 新しい原稿」で選べるページ雛形を管理します。<code>{{title}}</code> と <code>{{date}}</code> が作成時に展開されます。</p>
      <form id="template-entry-form" class="snippet-form-grid">
        <label>テンプレートID（半角英数字・_-）
          <input type="text" id="template-id-input" placeholder="例: api-reference" required />
        </label>
        <label>テンプレート名
          <input type="text" id="template-name-input" placeholder="例: APIリファレンス" required />
        </label>
        <label class="snippet-span-2">説明（任意）
          <input type="text" id="template-desc-input" placeholder="例: エンドポイントとパラメータ表を含む雛形" />
        </label>
        <label class="snippet-span-2">テンプレート本文
          <textarea id="template-content-input" rows="6" placeholder="# {{title}}\n\n## 概要\n" required></textarea>
        </label>
        <div class="actions snippet-span-2">
          <button type="submit" class="primary" id="template-submit-btn">テンプレートを保存</button>
          <button type="button" id="template-cancel-btn" hidden>編集をキャンセル</button>
        </div>
      </form>
      <div id="template-list" class="snippet-item-list" aria-live="polite"></div>
    </div>
  `;

  let variables: VariableEntry[] = [];
  let snippets: SnippetEntry[] = [];
  let templates: PageTemplateEntry[] = [];
  let editingVarKey: string | null = null;
  let editingSnippetId: string | null = null;
  let editingTemplateId: string | null = null;

  const q = <T extends HTMLElement>(sel: string) => section.querySelector(sel) as T;

  const subtabs: Array<{ btn: HTMLButtonElement; pane: HTMLElement }> = [
    { btn: q("#snippet-subtab-vars"), pane: q("#snippet-pane-vars") },
    { btn: q("#snippet-subtab-snippets"), pane: q("#snippet-pane-snippets") },
    { btn: q("#snippet-subtab-templates"), pane: q("#snippet-pane-templates") },
  ];
  for (const item of subtabs) {
    item.btn.addEventListener("click", () => {
      for (const other of subtabs) {
        const active = other === item;
        other.btn.setAttribute("aria-selected", String(active));
        other.pane.hidden = !active;
      }
    });
  }

  const varKeyInput = q<HTMLInputElement>("#var-key-input");
  const varValueInput = q<HTMLInputElement>("#var-value-input");
  const varDescInput = q<HTMLInputElement>("#var-desc-input");
  const varSubmitBtn = q<HTMLButtonElement>("#var-submit-btn");
  const varCancelBtn = q<HTMLButtonElement>("#var-cancel-btn");
  const varList = q<HTMLElement>("#var-list");

  const snippetIdInput = q<HTMLInputElement>("#snippet-id-input");
  const snippetTitleInput = q<HTMLInputElement>("#snippet-title-input");
  const snippetContentInput = q<HTMLTextAreaElement>("#snippet-content-input");
  const snippetSubmitBtn = q<HTMLButtonElement>("#snippet-submit-btn");
  const snippetCancelBtn = q<HTMLButtonElement>("#snippet-cancel-btn");
  const snippetList = q<HTMLElement>("#snippet-list");

  const tplIdInput = q<HTMLInputElement>("#template-id-input");
  const tplNameInput = q<HTMLInputElement>("#template-name-input");
  const tplDescInput = q<HTMLInputElement>("#template-desc-input");
  const tplContentInput = q<HTMLTextAreaElement>("#template-content-input");
  const tplSubmitBtn = q<HTMLButtonElement>("#template-submit-btn");
  const tplCancelBtn = q<HTMLButtonElement>("#template-cancel-btn");
  const tplList = q<HTMLElement>("#template-list");

  function resetVarForm() {
    editingVarKey = null;
    varKeyInput.value = "";
    varKeyInput.readOnly = false;
    varValueInput.value = "";
    varDescInput.value = "";
    varSubmitBtn.textContent = "変数を追加";
    varCancelBtn.hidden = true;
  }

  function resetSnippetForm() {
    editingSnippetId = null;
    snippetIdInput.value = "";
    snippetIdInput.readOnly = false;
    snippetTitleInput.value = "";
    snippetContentInput.value = "";
    snippetSubmitBtn.textContent = "スニペットを保存";
    snippetCancelBtn.hidden = true;
  }

  function resetTemplateForm() {
    editingTemplateId = null;
    tplIdInput.value = "";
    tplIdInput.readOnly = false;
    tplNameInput.value = "";
    tplDescInput.value = "";
    tplContentInput.value = "";
    tplSubmitBtn.textContent = "テンプレートを保存";
    tplCancelBtn.hidden = true;
  }

  function renderVariables() {
    varList.innerHTML = "";
    if (!variables.length) {
      varList.innerHTML = '<p class="muted">登録されている変数はありません。</p>';
      return;
    }
    for (const v of variables) {
      const row = document.createElement("div");
      row.className = "snippet-item-row";
      const info = document.createElement("div");
      info.className = "snippet-item-info";
      const code = document.createElement("code");
      code.textContent = `{{var:${v.key}}}`;
      const val = document.createElement("span");
      val.className = "snippet-item-value";
      val.textContent = ` = ${v.value}`;
      info.append(code, val);
      if (v.description) {
        const desc = document.createElement("div");
        desc.className = "muted";
        desc.textContent = v.description;
        info.append(desc);
      }
      const actions = document.createElement("div");
      actions.className = "actions";
      const insertBtn = document.createElement("button");
      insertBtn.type = "button";
      insertBtn.textContent = "挿入";
      insertBtn.onclick = () => {
        options.insertTextAtCursor(`{{var:${v.key}}}`);
        options.reportStatus(`変数 {{var:${v.key}}} を原稿へ挿入しました。`);
      };
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.textContent = "編集";
      editBtn.onclick = () => {
        editingVarKey = v.key;
        varKeyInput.value = v.key;
        varKeyInput.readOnly = true;
        varValueInput.value = v.value;
        varDescInput.value = v.description || "";
        varSubmitBtn.textContent = "変数を更新";
        varCancelBtn.hidden = false;
        varValueInput.focus();
      };
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.textContent = "削除";
      delBtn.onclick = async () => {
        const ok = await confirmAction(`変数「${v.key}」を削除しますか？`, "削除する");
        if (!ok) return;
        const next = variables.filter((item) => item.key !== v.key);
        try {
          const raw = await options.rpc("snippets-save-variables", { json: { variables: next } });
          variables = JSON.parse(raw).variables || [];
          if (editingVarKey === v.key) resetVarForm();
          renderVariables();
          options.reportStatus(`変数「${v.key}」を削除しました。`);
        } catch (err) {
          options.reportStatus(String(err), true);
        }
      };
      actions.append(insertBtn, editBtn, delBtn);
      row.append(info, actions);
      varList.append(row);
    }
  }

  function renderSnippets() {
    snippetList.innerHTML = "";
    if (!snippets.length) {
      snippetList.innerHTML = '<p class="muted">登録されているスニペットはありません。</p>';
      return;
    }
    for (const s of snippets) {
      const row = document.createElement("div");
      row.className = "snippet-item-row";
      const info = document.createElement("div");
      info.className = "snippet-item-info";
      const title = document.createElement("strong");
      title.textContent = s.title;
      const code = document.createElement("code");
      code.textContent = ` {{include:${s.id}}}`;
      const preview = document.createElement("div");
      preview.className = "muted snippet-item-preview";
      preview.textContent = s.content.replace(/^<!--\s*title:.*?-->\s*/i, "").slice(0, 120);
      info.append(title, code, preview);

      const actions = document.createElement("div");
      actions.className = "actions";
      const insertBtn = document.createElement("button");
      insertBtn.type = "button";
      insertBtn.textContent = "挿入";
      insertBtn.onclick = () => {
        options.insertTextAtCursor(`{{include:${s.id}}}`);
        options.reportStatus(`スニペット {{include:${s.id}}} を原稿へ挿入しました。`);
      };
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.textContent = "編集";
      editBtn.onclick = () => {
        editingSnippetId = s.id;
        snippetIdInput.value = s.id;
        snippetIdInput.readOnly = true;
        snippetTitleInput.value = s.title;
        snippetContentInput.value = s.content.replace(/^<!--\s*title:.*?-->\r?\n?/i, "");
        snippetSubmitBtn.textContent = "スニペットを更新";
        snippetCancelBtn.hidden = false;
        snippetContentInput.focus();
      };
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.textContent = "削除";
      delBtn.onclick = async () => {
        const ok = await confirmAction(`スニペット「${s.id}」を削除しますか？`, "削除する");
        if (!ok) return;
        try {
          const raw = await options.rpc("snippets-delete", { json: { id: s.id } });
          snippets = JSON.parse(raw).snippets || [];
          if (editingSnippetId === s.id) resetSnippetForm();
          renderSnippets();
          options.reportStatus(`スニペット「${s.id}」を削除しました。`);
        } catch (err) {
          options.reportStatus(String(err), true);
        }
      };
      actions.append(insertBtn, editBtn, delBtn);
      row.append(info, actions);
      snippetList.append(row);
    }
  }

  function renderTemplates() {
    tplList.innerHTML = "";
    for (const t of templates) {
      const row = document.createElement("div");
      row.className = "snippet-item-row";
      const info = document.createElement("div");
      info.className = "snippet-item-info";
      const title = document.createElement("strong");
      title.textContent = t.name;
      const badge = document.createElement("span");
      badge.className = "snippet-badge";
      badge.textContent = t.overridden ? "標準（上書き）" : t.builtin ? "標準" : "独自";
      const idCode = document.createElement("code");
      idCode.textContent = t.id;
      const desc = document.createElement("div");
      desc.className = "muted";
      desc.textContent = t.description || "説明なし";
      info.append(title, " ", badge, " ", idCode, desc);

      const actions = document.createElement("div");
      actions.className = "actions";
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.textContent = t.builtin && !t.overridden ? "カスタマイズ" : "編集";
      editBtn.onclick = () => {
        editingTemplateId = t.id;
        tplIdInput.value = t.id;
        tplIdInput.readOnly = true;
        tplNameInput.value = t.name;
        tplDescInput.value = t.description;
        tplContentInput.value = t.content;
        tplSubmitBtn.textContent = "テンプレートを更新";
        tplCancelBtn.hidden = false;
        tplNameInput.focus();
      };
      actions.append(editBtn);

      if (!t.builtin || t.overridden) {
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.textContent = t.overridden ? "標準に戻す" : "削除";
        delBtn.onclick = async () => {
          const msg = t.overridden
            ? `テンプレート「${t.name}」のカスタマイズを解除し、標準に戻しますか？`
            : `テンプレート「${t.name}」を削除しますか？`;
          const ok = await confirmAction(msg, t.overridden ? "標準に戻す" : "削除する");
          if (!ok) return;
          try {
            const raw = await options.rpc("templates-delete", { json: { id: t.id } });
            templates = JSON.parse(raw).templates || [];
            if (editingTemplateId === t.id) resetTemplateForm();
            renderTemplates();
            options.reportStatus(`テンプレート「${t.name}」を${t.overridden ? "標準に戻しました" : "削除しました"}。`);
          } catch (err) {
            options.reportStatus(String(err), true);
          }
        };
        actions.append(delBtn);
      }

      row.append(info, actions);
      tplList.append(row);
    }
  }

  q<HTMLFormElement>("#var-entry-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!options.getProjectRoot()) {
      options.reportStatus("先にプロジェクトを開いてください。", true);
      return;
    }
    const key = varKeyInput.value.trim();
    const value = varValueInput.value;
    const description = varDescInput.value.trim();
    const next = editingVarKey
      ? variables.map((item) => (item.key === editingVarKey ? { key, value, description } : item))
      : [...variables.filter((item) => item.key !== key), { key, value, description }];
    try {
      const raw = await options.rpc("snippets-save-variables", { json: { variables: next } });
      variables = JSON.parse(raw).variables || [];
      resetVarForm();
      renderVariables();
      options.reportStatus(`変数「${key}」を保存しました。`);
    } catch (err) {
      options.reportStatus(String(err), true);
    }
  });
  varCancelBtn.addEventListener("click", resetVarForm);

  q<HTMLFormElement>("#snippet-entry-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!options.getProjectRoot()) {
      options.reportStatus("先にプロジェクトを開いてください。", true);
      return;
    }
    const id = snippetIdInput.value.trim();
    const title = snippetTitleInput.value.trim();
    const content = snippetContentInput.value;
    try {
      const raw = await options.rpc("snippets-save", { json: { id, title, content } });
      snippets = JSON.parse(raw).snippets || [];
      resetSnippetForm();
      renderSnippets();
      options.reportStatus(`スニペット「${id}」を保存しました。`);
    } catch (err) {
      options.reportStatus(String(err), true);
    }
  });
  snippetCancelBtn.addEventListener("click", resetSnippetForm);

  q<HTMLFormElement>("#template-entry-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!options.getProjectRoot()) {
      options.reportStatus("先にプロジェクトを開いてください。", true);
      return;
    }
    const id = tplIdInput.value.trim();
    const name = tplNameInput.value.trim();
    const description = tplDescInput.value.trim();
    const content = tplContentInput.value;
    try {
      const raw = await options.rpc("templates-save", { json: { id, name, description, content } });
      templates = JSON.parse(raw).templates || [];
      resetTemplateForm();
      renderTemplates();
      options.reportStatus(`テンプレート「${name}」を保存しました。`);
    } catch (err) {
      options.reportStatus(String(err), true);
    }
  });
  tplCancelBtn.addEventListener("click", resetTemplateForm);

  async function reload(root?: string) {
    const targetRoot = root || options.getProjectRoot();
    if (!targetRoot) return;
    try {
      const [snipRaw, tplRaw] = await Promise.all([
        options.rpc("snippets-list", {}, targetRoot),
        options.rpc("templates-list", {}, targetRoot),
      ]);
      const snipData = JSON.parse(snipRaw);
      variables = snipData.variables || [];
      snippets = snipData.snippets || [];
      templates = JSON.parse(tplRaw).templates || [];
      renderVariables();
      renderSnippets();
      renderTemplates();
    } catch (err) {
      options.reportStatus(`スニペット・テンプレートの読み込みに失敗しました: ${String(err)}`, true);
    }
  }

  return {
    element: section,
    reload,
    getTemplates: () => templates,
  };
}
