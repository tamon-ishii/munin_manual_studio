import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";

const argv = process.argv.slice(2);
const argVal = (flag) => {
  const idx = argv.indexOf(flag);
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : "";
};
const screenshotDir = argVal("--screenshots") || process.env.MUNIN_OUTLINE_SCREENSHOT_DIR || "";
const cargoTargetDir = argVal("--cargo-target") || process.env.CARGO_TARGET_DIR || "";
const childEnv = cargoTargetDir ? { ...process.env, CARGO_TARGET_DIR: cargoTargetDir } : process.env;
const root = await mkdtemp(path.join(os.tmpdir(), "munin-outline-editor-"));
const port = 5189;
const base = `http://127.0.0.1:${port}`;
let server;
let browser;

async function maybeShot(page, name) {
  if (!screenshotDir) return;
  await mkdir(screenshotDir, { recursive: true });
  await page.screenshot({ path: path.join(screenshotDir, name), fullPage: false });
}

try {
  // Subfolder docs root + Japanese & whitespace folder/file names + no .git/.venv required
  await mkdir(path.join(root, "sub/docs/ガイド 応用"), { recursive: true });
  await mkdir(path.join(root, "sub/docs/assets"), { recursive: true });
  await writeFile(
    path.join(root, "manual_setting.json"),
    JSON.stringify(
      {
        docs: "sub/docs",
        output: "published",
        assets: "sub/docs/assets",
        targets: ["sub/docs"],
        connection_type: "none",
        mkdocs: { site_name: "アウトライン検証スタジオ", exclude_unused_assets: false },
      },
      null,
      2,
    ),
  );
  await writeFile(
    path.join(root, "sub/docs/index.md"),
    "# はじめに\n\n既存のトップページ本文です。\n\n## 概要\n\n現行の概要説明です。\n\n## 導入準備\n\n準備手順の既存本文です。\n",
  );
  await writeFile(
    path.join(root, "sub/docs/ガイド 応用/詳細設定.md"),
    "# 詳細設定\n\n## 通知の設定\n\n通知ルールを設定します。\n",
  );

  server = spawn(
    process.execPath,
    [
      path.resolve("node_modules/vite/bin/vite.js"),
      "--config",
      "apps/manual-studio/vite.config.ts",
      "--configLoader",
      "native",
      "--port",
      String(port),
      "--strictPort",
    ],
    { stdio: "ignore", env: childEnv },
  );
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(base)).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }

  browser = await chromium.launch({
    channel: process.env.MUNIN_TEST_BROWSER || (process.platform === "win32" ? "msedge" : "chrome"),
    headless: true,
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 920 } });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  const idle = () => page.waitForFunction(() => document.body.getAttribute("aria-busy") === "false");

  await page.goto(`${base}/?root=${encodeURIComponent(root)}`);
  await idle();
  await page.locator("#outline-editor-open").waitFor({ state: "visible" });

  // Verify top bar stays single-row slim (<= 40px)
  const navHeight = await page.evaluate(() =>
    Math.round(document.querySelector(".workspace-tabs").getBoundingClientRect().height),
  );
  assert.ok(navHeight <= 40, `Workspace bar should stay slim (<=40px), got ${navHeight}`);

  // 1. Open Outline Editor dock panel in main area
  await page.locator("#outline-editor-open").click();
  await page.locator("#panel-outline-editor .outline-onboarding-card").waitFor({ state: "visible" });
  await maybeShot(page, "outline-01-onboarding.png");

  const openToolsItem = async (id) => {
    await page.locator("#outline-tools-menu-btn").click();
    await page.locator(id).click();
  };

  // 2. Test AI Suggest Dialog sizing & unconfigured AI recovery flow -> opens AI settings tab
  await openToolsItem("#outline-ai-suggest-btn");
  const suggestDialog = page.locator("#outline-ai-suggest-dialog");
  await suggestDialog.waitFor({ state: "visible" });
  const suggestMetrics = await suggestDialog.evaluate((el) => ({
    width: Math.round(el.getBoundingClientRect().width),
    hasExpandBtn: Boolean(el.querySelector("[data-dialog-expand]")),
  }));
  assert.ok(
    suggestMetrics.width >= 420 && suggestMetrics.width <= 620,
    `Suggest dialog should have form sizing, got ${suggestMetrics.width}px`,
  );
  assert.equal(suggestMetrics.hasExpandBtn, false, "Form dialog should not show maximize button");

  await suggestDialog.locator("#outline-ai-suggest-prompt").fill("運用担当者向けマニュアル");
  await suggestDialog.locator("#outline-ai-suggest-submit").click();
  await suggestDialog.locator(".outline-dialog-error-box").waitFor({ state: "visible" });
  assert.match(await suggestDialog.locator(".outline-dialog-error-box").textContent(), /AI接続が未設定です/);
  await maybeShot(page, "outline-03-ai-suggest-recovery.png");

  // Click recovery button -> opens Settings on Text AI tab
  await suggestDialog.getByRole("button", { name: "AI接続を設定する…" }).click();
  await page.locator("#panel-settings[open]").waitFor({ state: "visible" });
  assert.equal(await page.locator("#settings-tab-text-ai").getAttribute("aria-selected"), "true");
  await page.locator('[data-close-dialog="panel-settings"]').click();

  let cancelCalled = false;
  let progressStep = 0;
  let releaseSuggest = null;
  let holdSuggest = true;
  const mockSuggestion = async (route) => {
    const request = route.request().postDataJSON();
    if (request.action === "agent-progress-clear") {
      progressStep = 0;
      await route.fulfill({ json: { output: JSON.stringify({ cleared: true }) } });
      return;
    }
    if (request.action === "agent-progress") {
      progressStep += 1;
      const logs = [
        { time: "18:00:01", message: "Agyセッションを開始しました" },
        { time: "18:00:02", message: "プロジェクト情報を確認しています" },
      ];
      if (progressStep >= 2) {
        logs.push({ time: "18:00:03", message: "構成・内容を整理しています" });
      }
      await route.fulfill({ json: { output: JSON.stringify({ logs, total: logs.length }) } });
      return;
    }
    if (request.action === "agent-cancel") {
      cancelCalled = true;
      await route.fulfill({ json: { output: JSON.stringify({ cancelled: true }) } });
      if (releaseSuggest) {
        const fn = releaseSuggest;
        releaseSuggest = null;
        fn(true);
      }
      return;
    }
    if (request.action !== "outline-ai-suggest") {
      await route.continue();
      return;
    }
    assert.equal(request.options.prompt, "運用担当者向けマニュアル");
    if (holdSuggest) {
      const wasCancelled = await new Promise((resolve) => {
        releaseSuggest = resolve;
      });
      if (wasCancelled) {
        await route.fulfill({
          status: 500,
          json: { error: "AI生成を中断しました。原稿は変更していません。" },
        });
        return;
      }
    }
    await route.fulfill({
      json: { output: JSON.stringify({ outline: {
        version: 1, title: "運用ガイド", updated_at: "",
        nodes: [{
          id: "draft-page", kind: "page", title: "基本操作", page: "basic.md", note: "",
          children: [{ id: "draft-heading", kind: "heading", title: "初期設定", note: "準備する項目を説明", children: [] }],
        }],
      } }) },
    });
  };
  await page.route("**/__manual/rpc", mockSuggestion);

  // Verify live progress panel & cancel button during AI draft creation
  await openToolsItem("#outline-ai-suggest-btn");
  await suggestDialog.locator("#outline-ai-suggest-prompt").fill("運用担当者向けマニュアル");
  await suggestDialog.locator("#outline-ai-suggest-submit").click();
  const progressPanel = suggestDialog.locator(".outline-ai-progress-panel");
  await progressPanel.waitFor({ state: "visible" });
  await page.waitForFunction(() =>
    document.querySelector("#outline-ai-suggest-dialog .outline-ai-progress-log")?.textContent?.includes("プロジェクト情報を確認しています"),
  );
  await maybeShot(page, "outline-ai-draft-progress.png");
  await progressPanel.getByRole("button", { name: "中断" }).click();
  await suggestDialog.locator(".outline-dialog-error-box").waitFor({ state: "visible" });
  assert.equal(cancelCalled, true, "Cancel button should invoke agent-cancel RPC");
  assert.match(await suggestDialog.locator(".outline-dialog-error-box").textContent(), /中断しました/);
  await suggestDialog.getByRole("button", { name: "キャンセル" }).click();
  await suggestDialog.waitFor({ state: "hidden" });

  holdSuggest = false;
  async function generateDraftPreview() {
    await openToolsItem("#outline-ai-suggest-btn");
    await suggestDialog.locator("#outline-ai-suggest-prompt").fill("運用担当者向けマニュアル");
    await suggestDialog.locator("#outline-ai-suggest-submit").click();
    const preview = suggestDialog.getByRole("region", { name: "AIの構成案" });
    await preview.waitFor({ state: "visible" });
    assert.match(await preview.textContent(), /基本操作（basic\.md）.*初期設定.*準備する項目を説明/);
    await assert.rejects(readFile(path.join(root, ".munin/outline.json"), "utf8"), { code: "ENOENT" });
  }
  await generateDraftPreview();
  await maybeShot(page, "outline-ai-draft-preview.png");
  await suggestDialog.getByRole("button", { name: "キャンセル" }).click();
  await suggestDialog.waitFor({ state: "hidden" });
  await page.locator(".outline-onboarding-card").waitFor({ state: "visible" });
  await generateDraftPreview();
  await suggestDialog.getByRole("button", { name: "構成案を反映" }).click();
  await suggestDialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.querySelector("#outline-save-state")?.textContent === "自動保存済み");
  const appliedDraft = JSON.parse(await readFile(path.join(root, ".munin/outline.json"), "utf8"));
  assert.equal(appliedDraft.title, "運用ガイド");
  assert.equal(appliedDraft.nodes[0].children[0].title, "初期設定");
  await page.unroute("**/__manual/rpc", mockSuggestion);

  // 3. Import existing manuscripts (including subfolder & Japanese+space path) into Outline
  await openToolsItem("#outline-import-existing-btn");
  await page.waitForFunction(() =>
    [...document.querySelectorAll("#outline-tree-container input.outline-node-title-input")]
      .some((input) => input.value === "はじめに"),
  );
  const importedTitles = await page
    .locator("#outline-tree-container input.outline-node-title-input")
    .evaluateAll((els) => els.map((el) => el.value));
  assert.ok(importedTitles.includes("はじめに"), `Expected はじめに in ${importedTitles}`);
  assert.ok(importedTitles.includes("詳細設定"), `Expected 詳細設定 in ${importedTitles}`);

  // 4. Outliner keyboard interactions: Enter (new item), Tab (indent), Shift+Tab (outdent), Undo/Redo, Note
  const overviewInput = page
    .locator("#outline-tree-container input.outline-node-title-input")
    .nth(1); // "概要"
  const headingCheck = page.locator(".outline-heading-check").first();
  await headingCheck.waitFor({ state: "hidden" });
  await overviewInput.fill("概要（更新案）");
  await headingCheck.locator("summary").click();
  assert.deepEqual(await headingCheck.locator("li").allTextContents(), [
    "原稿にない見出し：概要（更新案）",
    "原稿にだけある見出し：概要",
  ]);
  await maybeShot(page, "outline-heading-check.png");
  await headingCheck.locator("summary").click();
  await overviewInput.fill("概要");
  await headingCheck.waitFor({ state: "hidden" });
  await overviewInput.focus();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("システム要件");
  await page.keyboard.press("Tab"); // Indent under "概要"
  await page.waitForTimeout(100);

  // Verify Undo & Redo work cleanly
  await page.locator("#outline-undo-btn").click();
  await page.locator("#outline-redo-btn").click();

  // Save explicitly with nav sync and verify .munin/outline.json + manual_setting.json on disk
  await page.locator("#outline-save-btn").click();
  await page.waitForFunction(() =>
    document.querySelector("#outline-save-state")?.textContent?.includes("保存済み"),
  );
  const savedOutlineJson = JSON.parse(await readFile(path.join(root, ".munin/outline.json"), "utf8"));
  assert.equal(savedOutlineJson.nodes.length, 2);
  const savedSettingsJson = JSON.parse(await readFile(path.join(root, "manual_setting.json"), "utf8"));
  assert.equal(savedSettingsJson.mkdocs.nav.length, 2);
  assert.equal(savedSettingsJson.mkdocs.nav[1].page, "sub/docs/ガイド 応用/詳細設定.md");

  await maybeShot(page, "outline-02-tree-editor.png");

  // 5. Skeleton output (no AI required) -> Batch Generation Review Dialog & Diff option
  await openToolsItem("#outline-generate-skeleton-btn");
  const reviewDialog = page.locator("#outline-generation-review-dialog");
  await reviewDialog.waitFor({ state: "visible" });
  assert.equal(await reviewDialog.locator(".outline-review-page-item").count(), 2);
  assert.match(await reviewDialog.locator(".outline-review-markdown-preview").inputValue(), /### システム要件/);
  await maybeShot(page, "outline-04-generation-review-dialog.png");
  await reviewDialog.getByRole("button", { name: "破棄して閉じる" }).click();
  await page.waitForFunction(() => !document.querySelector("#outline-generation-review-dialog"));

  // 6. AI Expand & AI Section Generation -> Diff Review -> Adopt into real file
  await page.route("**/__manual/rpc", async (route) => {
    const req = route.request().postDataJSON();
    if (req.action === "outline-ai-review") {
      await route.fulfill({
        json: {
          output: JSON.stringify({
            summary: "基本構成は明確ですが、トラブル対処の追加を推奨します。",
            strengths: ["導入から詳細設定まで順序が自然"],
            gaps: ["エラー発生時の復旧手順が不足"],
            duplicates: [],
            flow_suggestions: ["概要の次に前提条件を配置"],
          }),
        },
      });
      return;
    }
    if (req.action === "outline-ai-suggest" && req.options?.mode === "expand") {
      await route.fulfill({
        json: {
          output: JSON.stringify({
            mode: "expand",
            target_id: req.options.target_id,
            children: [
              {
                id: "ai-exp-1",
                title: "推奨スペックの確認",
                note: "メモリ8GB以上・空き容量2GB以上",
                kind: "point",
                children: [],
              },
            ],
          }),
        },
      });
      return;
    }
    if (req.action === "outline-generate-manuscript" && req.options?.scope === "section") {
      const existing = await readFile(path.join(root, "sub/docs/index.md"), "utf8");
      const generated = existing.replace(
        "## 概要\n\n現行の概要説明です。",
        "## 概要\n\nアウトラインからAIが自動生成した新しい概要セクションです。\n\n### システム要件\n\n- **推奨スペックの確認**: メモリ8GB以上・空き容量2GB以上を用意してください。",
      );
      await route.fulfill({
        json: {
          output: JSON.stringify({
            scope: "section",
            use_ai: true,
            items: [
              {
                node_id: req.options.target_id,
                page: "index.md",
                title: "はじめに — 概要",
                exists: true,
                existing_content: existing,
                section_markdown: "## 概要\n\n...",
                generated_content: generated,
              },
            ],
          }),
        },
      });
      return;
    }
    if (req.action === "outline-generate-manuscript" && req.options?.scope === "all") {
      const readOriginal = async (file) => {
        const response = await context.request.post(`${base}/__manual/rpc`, {
          data: { root, action: "editor-read", options: { page: file } },
        });
        assert.ok(response.ok());
        return JSON.parse((await response.json()).output);
      };
      const [indexOriginal, advancedOriginal] = await Promise.all([
        readOriginal("index.md"),
        readOriginal("ガイド 応用/詳細設定.md"),
      ]);
      await route.fulfill({
        json: {
          output: JSON.stringify({
            scope: "all",
            use_ai: true,
            items: [
              {
                node_id: "n1",
                page: "index.md",
                title: "はじめに",
                exists: true,
                existing_content: indexOriginal.content,
                existing_revision: indexOriginal.revision,
                generated_content: indexOriginal.content,
              },
              {
                node_id: "n2",
                page: "ガイド 応用/詳細設定.md",
                title: "詳細設定",
                exists: true,
                existing_content: advancedOriginal.content,
                existing_revision: advancedOriginal.revision,
                generated_content: advancedOriginal.content,
              },
              {
                node_id: "n3",
                page: "faq.md",
                title: "よくある質問",
                exists: false,
                existing_content: "",
                generated_content:
                  "# よくある質問\n\n## トラブル対処\n\nアウトラインからAIが一括自動生成した新規FAQページです。\n",
              },
            ],
          }),
        },
      });
      return;
    }
    await route.continue();
  });

  // Click "⋯" -> "AI展開（子項目を提案）…" on "概要" -> Preview & selective add dialog
  const moreButtons = page.locator("#outline-tree-container .outline-node-row button.outline-more-btn");
  await moreButtons.nth(1).click();
  await page.locator(".outline-popover-menu").getByRole("menuitem", { name: "AI展開（子項目を提案）…" }).click();
  const expandDialog = page.locator("#outline-ai-expand-dialog");
  await expandDialog.waitFor({ state: "visible" });
  await expandDialog.locator("#outline-ai-expand-prompt").fill("推奨スペックを含めて");
  await expandDialog.locator("#outline-ai-expand-submit").click();
  await expandDialog.locator("#outline-ai-expand-apply").waitFor({ state: "visible" });
  await maybeShot(page, "outline-07-ai-expand-preview.png");
  await expandDialog.locator("#outline-ai-expand-apply").click();
  await expandDialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() =>
    [...document.querySelectorAll("#outline-tree-container input.outline-node-title-input")].some(
      (el) => el.value === "推奨スペックの確認",
    ),
  );

  // Test AI Outline Review dialog via Tools menu
  await openToolsItem("#outline-ai-review-btn");
  const aiReviewDialog = page.locator("#outline-ai-review-dialog");
  await aiReviewDialog.waitFor({ state: "visible" });
  assert.match(await aiReviewDialog.textContent(), /エラー発生時の復旧手順が不足/);
  await maybeShot(page, "outline-08-ai-review-dialog.png");
  await aiReviewDialog.getByRole("button", { name: "確認を完了" }).click();
  await aiReviewDialog.waitFor({ state: "hidden" });

  // Test status update via row "⋯" menu & progress summary, search filter, Markdown I/O
  await moreButtons.first().click();
  await page.locator(".outline-popover-menu").getByRole("menuitem", { name: /状態：完了/ }).click();
  assert.match(await page.locator("#outline-progress-summary").textContent(), /1\/2 完了/);

  await page.locator("#outline-search-input").fill("通知の設定");
  assert.equal(await page.locator("#outline-tree-container input.outline-node-title-input").count(), 2);
  await page.locator("#outline-search-input").fill("");

  await openToolsItem("#outline-md-io-btn");
  const mdIoDialog = page.locator("#outline-md-io-dialog");
  await mdIoDialog.waitFor({ state: "visible" });
  assert.match(await mdIoDialog.locator("#outline-md-export-area").inputValue(), /はじめに/);
  await maybeShot(page, "outline-09-markdown-io.png");
  await mdIoDialog.getByRole("button", { name: "キャンセル" }).click();
  await mdIoDialog.waitFor({ state: "hidden" });

  // Click "⋯" -> "この節をAI生成" on "概要" heading -> verify Diff dialog opens & adopts cleanly!
  await moreButtons.nth(1).click();
  await page.locator(".outline-popover-menu").getByRole("menuitem", { name: "この節をAI生成" }).click();
  const diffDialog = page.locator("#selection-diff-dialog");
  await diffDialog.waitFor({ state: "visible" });
  assert.match(await diffDialog.textContent(), /アウトラインからAIが自動生成した新しい概要セクションです/);
  await maybeShot(page, "outline-05-section-diff-review.png");

  await diffDialog.locator('[data-diff-action="adopt"]').click();
  await page.waitForFunction(() => !document.querySelector("#selection-diff-dialog"));
  await idle();

  // Verify updated content persisted to disk in sub/docs/index.md and opened in editor!
  const updatedIndexMd = await readFile(path.join(root, "sub/docs/index.md"), "utf8");
  assert.match(updatedIndexMd, /アウトラインからAIが自動生成した新しい概要セクションです/);
  assert.match(updatedIndexMd, /準備手順の既存本文です/); // Unrelated section preserved!

  // 7. Add a new page node in Outline & run full AI batch generation -> save newly generated page
  await page.locator("#outline-editor-open").click();
  await page.locator("#outline-add-page-btn").click();
  await page.keyboard.type("よくある質問");
  const lastPathInput = page.locator("#outline-tree-container input.outline-page-path-input").last();
  await lastPathInput.fill("faq.md");
  await lastPathInput.dispatchEvent("change");
  await page.getByText("未作成", { exact: true }).waitFor({ state: "visible" });

  await page.locator("#outline-generate-all-btn").click();
  const genOptsDialog = page.locator("#outline-generate-options-dialog");
  await genOptsDialog.waitFor({ state: "visible" });
  await genOptsDialog.locator("#outline-generate-instruction").fill("簡潔で分かりやすい手順にする");
  await genOptsDialog.locator("#outline-generate-confirm-btn").click();

  const batchReview = page.locator("#outline-generation-review-dialog");
  await batchReview.waitFor({ state: "visible" });
  assert.equal(await batchReview.locator(".outline-review-page-item").count(), 3);
  await batchReview.locator("#outline-review-apply-btn").click();
  await page.waitForFunction(() => !document.querySelector("#outline-generation-review-dialog"));
  await idle();

  const createdFaq = await readFile(path.join(root, "sub/docs/faq.md"), "utf8");
  assert.match(createdFaq, /アウトラインからAIが一括自動生成した新規FAQページです/);

  // 8. Switch back to Outline Editor & verify dark theme visual integrity + no horizontal clipping
  await page.locator("#outline-editor-open").click();
  await page.locator("#application-settings").click();
  await page.locator("#settings-tab-appearance").click();
  await page.locator("#ui-theme").selectOption("midnight");
  await page.locator('[data-close-dialog="panel-settings"]').click();
  await page.locator("#panel-outline-editor .outline-tree-container").waitFor({ state: "visible" });
  await maybeShot(page, "outline-06-dark-theme.png");

  const layoutCheck = await page.evaluate(() => {
    const panel = document.getElementById("panel-outline-editor");
    const pr = panel.getBoundingClientRect();
    const titleInputs = [...panel.querySelectorAll("input.outline-node-title-input")];
    return {
      panelWidth: Math.round(pr.width),
      horizontalOverflow: panel.scrollWidth > panel.clientWidth + 2,
      minInputWidth: Math.min(...titleInputs.map((i) => Math.round(i.getBoundingClientRect().width))),
    };
  });
  assert.equal(layoutCheck.horizontalOverflow, false, "Outline panel must not overflow horizontally");
  assert.ok(
    layoutCheck.minInputWidth >= 150,
    `Outline title inputs must have comfortable width (>=150px), got ${layoutCheck.minInputWidth}px`,
  );

  // Also test View Menu checkbox toggle closes and reopens the Outline panel
  await page.locator("#view-menu-button").click();
  const viewMenuCheckbox = page
    .locator("#view-menu-dropdown label")
    .filter({ hasText: /^アウトライン$/ })
    .locator("input");
  assert.equal(await viewMenuCheckbox.isChecked(), true);
  await viewMenuCheckbox.uncheck();
  assert.equal(await page.locator("#flexlayout-tabbutton-outline-editor").count(), 0);
  await viewMenuCheckbox.check();
  assert.equal(await page.locator("#flexlayout-tabbutton-outline-editor").count(), 1);
  await page.locator("#view-menu-button").click();

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
  console.log("Outline editor E2E & visual layout checks passed!");
} catch (err) {
  if (browser) {
    try {
      const pages = browser.contexts().flatMap((c) => c.pages());
      if (pages[0]) {
        const diag = await pages[0].evaluate(() => ({
          status: document.querySelector("#status")?.textContent,
          saveState: document.querySelector("#outline-save-state")?.textContent,
          recovery: document.querySelector("#outline-recovery-bar")?.textContent,
          openDialogs: [...document.querySelectorAll("dialog[open]")].map((d) => d.id),
          activeTab: [...document.querySelectorAll(".flexlayout__tab_button--selected")].map((t) => t.textContent),
        }));
        console.error("Diagnostics at failure:", JSON.stringify(diag, null, 2));
        await maybeShot(pages[0], "outline-debug-fail.png");
      }
    } catch {}
  }
  throw err;
} finally {
  await browser?.close();
  server?.kill();
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
