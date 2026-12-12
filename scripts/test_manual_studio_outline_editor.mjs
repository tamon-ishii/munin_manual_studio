import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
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
const root = await mkdtemp(path.join(os.tmpdir(), "munin-mindmap-editor-"));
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
        mkdocs: { site_name: "マインドマップ検証スタジオ", exclude_unused_assets: false },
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

  // 1. Open Mind Map panel via top toolbar button
  const openBtn = page.locator("#outline-editor-open");
  await openBtn.waitFor({ state: "visible" });
  assert.equal((await openBtn.textContent()).trim(), "マインドマップ");
  await openBtn.click();
  await page.locator("#panel-outline-editor .outline-onboarding-card").waitFor({ state: "visible" });

  // Verify legacy list-view switch & orphan banner are completely gone
  assert.equal(await page.locator("#outline-view-mode-switch").count(), 0);
  assert.equal(await page.locator("#outline-orphan-banner").count(), 0);

  // 2. Import existing docs into Mind Map
  await page.locator(".outline-onboarding-card button", { hasText: /既存原稿/ }).click();
  await page.locator("#outline-map-view").waitFor({ state: "visible" });

  // Verify mind map terminology (テーマ / トピック / サブトピック / メモ & 中心テーマ)
  assert.equal(
    await page.locator("#outline-map-view .outline-map-root-label").textContent(),
    "中心テーマ",
  );
  const mapCards = page.locator("#outline-map-view .outline-map-card[data-node-id]");
  const initialCount = await mapCards.count();
  assert.ok(initialCount >= 4, `Expected >=4 mind map nodes, got ${initialCount}`);
  assert.equal(
    await page.locator("#outline-map-view .outline-map-kind-badge", { hasText: /^ページ$|^H2$/ }).count(),
    0,
    "Old document-bound labels (ページ/H2) must not appear on mind map cards",
  );

  // 3. Select first node, verify inspector has no page-file binding input, verify new kind options
  const firstCard = mapCards.first();
  const firstNodeId = await firstCard.getAttribute("data-node-id");
  await firstCard.click();
  await page.locator("#outline-map-inspector-title").waitFor({ state: "visible" });
  assert.equal(await page.locator("#outline-map-inspector-page").count(), 0, "Page path input must be removed");
  const kindLabels = await page.locator("#outline-map-inspector-kind option").allTextContents();
  assert.deepEqual(kindLabels, ["テーマ", "トピック", "サブトピック", "メモ"]);

  // 4. Inline double-click editing on card
  const originalTitle = await page.locator("#outline-map-inspector-title").inputValue();
  await firstCard.dblclick();
  const inlineInput = firstCard.locator("input.outline-map-inline-input");
  await inlineInput.waitFor({ state: "visible" });
  await inlineInput.fill(`${originalTitle}（整理中）`);
  await inlineInput.press("Enter");
  assert.equal(await firstCard.locator(".outline-map-card-title").textContent(), `${originalTitle}（整理中）`);

  // 5. Color coding, tags, font/card sizes, and subtree color inheritance
  await page.locator('#outline-map-inspector .outline-map-swatch[aria-label="枠・線の色: レッド"]').click();
  await page.locator('#outline-map-inspector .outline-map-swatch[aria-label="背景の色: レッド系"]').click();
  await page.locator('#outline-map-inspector .outline-map-swatch[aria-label="文字の色: アンバー"]').click();
  await page.locator('#outline-map-font-size button[data-size="lg"]').click();
  await page.locator('#outline-map-card-size button[data-size="lg"]').click();
  await page.locator('#outline-map-inspector .outline-map-tag-toggle[data-tag-id="important"]').click();
  await page.locator('#outline-map-inspector .outline-map-tag-toggle[data-tag-id="screenshot"]').click();
  await page.locator("#outline-map-apply-subtree-btn").click();

  const styledCard = page.locator(`#outline-map-view .outline-map-card[data-node-id="${firstNodeId}"]`);
  assert.equal(await styledCard.locator(".outline-map-card-tag").count(), 2);
  assert.equal(await styledCard.evaluate((el) => el.classList.contains("is-card-lg")), true);

  // Override child card with teal
  const secondCard = page.locator("#outline-map-view .outline-map-card[data-node-id]").nth(1);
  await secondCard.click();
  await page.locator('#outline-map-inspector .outline-map-swatch[aria-label="枠・線の色: ティール"]').click();
  await page.locator('#outline-map-inspector .outline-map-swatch[aria-label="背景の色: ティール系"]').click();
  await styledCard.click();
  await page.locator("#outline-map-fit-btn").click();
  await maybeShot(page, "mindmap-01-right-dark.png");

  // 6. Pointer drag reorder in right layout + Undo
  const dragSrc = page.locator("#outline-map-view .outline-map-card[data-node-id]").nth(2);
  const dragTgt = page.locator("#outline-map-view .outline-map-card[data-node-id]").nth(1);
  const srcId = await dragSrc.getAttribute("data-node-id");
  const tgtId = await dragTgt.getAttribute("data-node-id");
  const srcBox = await dragSrc.boundingBox();
  const tgtBox = await dragTgt.boundingBox();
  await page.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y + srcBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(tgtBox.x + tgtBox.width / 2, tgtBox.y + 4, { steps: 8 });
  assert.equal(await page.locator(".outline-map-drag-ghost").count(), 1);
  await page.mouse.up();
  await page.waitForTimeout(80);
  const afterOrder = await page.evaluate(() =>
    [...document.querySelectorAll("#outline-map-view .outline-map-card[data-node-id]")].map((el) =>
      el.getAttribute("data-node-id"),
    ),
  );
  assert.ok(afterOrder.indexOf(srcId) < afterOrder.indexOf(tgtId), "Pointer drag should reorder nodes");
  await page.locator("#outline-undo-btn").click();

  // 7. Delete via button & Delete key + Undo
  const beforeDel = await page.locator("#outline-map-view .outline-map-card[data-node-id]").count();
  await page.locator("#outline-map-view .outline-map-card[data-node-id]").last().click();
  await page.locator("#outline-map-delete-btn").click();
  assert.equal(await page.locator("#outline-map-view .outline-map-card[data-node-id]").count(), beforeDel - 1);
  await page.locator("#outline-undo-btn").click();
  await page.locator("#outline-map-view .outline-map-card[data-node-id]").last().click();
  await page.keyboard.press("Delete");
  assert.equal(await page.locator("#outline-map-view .outline-map-card[data-node-id]").count(), beforeDel - 1);
  await page.locator("#outline-undo-btn").click();

  // 8. Root node customization (font/card size + color)
  const rootCard = page.locator("#outline-map-view .outline-map-card.is-root");
  await rootCard.click();
  await page.locator('#outline-map-font-size button[data-size="lg"]').click();
  await page.locator('#outline-map-card-size button[data-size="lg"]').click();
  assert.equal(await rootCard.evaluate((el) => el.classList.contains("is-font-lg")), true);

  // 9. Layout modes: 右展開 / 左右展開 / フリー + free drag + scroll preservation
  assert.equal(await page.locator("#outline-map-layout-switch button").count(), 3);
  await page.locator("#outline-map-layout-balanced").click();
  await page.locator("#outline-map-fit-btn").click();
  assert.ok((await page.locator("#outline-map-view .outline-map-card.is-left-side").count()) >= 1);
  await maybeShot(page, "mindmap-02-balanced.png");

  // Scroll preservation on color change
  await page.locator("#outline-map-view .outline-map-toolbar button", { hasText: "100%" }).click();
  await page.evaluate(() => {
    const vp = document.getElementById("outline-map-viewport");
    if (vp) {
      vp.scrollLeft = 160;
      vp.scrollTop = 50;
    }
  });
  const scrollBefore = await page.evaluate(() => {
    const vp = document.getElementById("outline-map-viewport");
    return { left: Math.round(vp.scrollLeft), top: Math.round(vp.scrollTop) };
  });
  await page.locator('#outline-map-inspector .outline-map-swatch[aria-label="枠・線の色: ブルー"]').click();
  const scrollAfter = await page.evaluate(() => {
    const vp = document.getElementById("outline-map-viewport");
    return { left: Math.round(vp.scrollLeft), top: Math.round(vp.scrollTop) };
  });
  assert.equal(scrollAfter.left, scrollBefore.left);
  assert.equal(scrollAfter.top, scrollBefore.top);

  // Free layout dragging
  await page.locator("#outline-map-layout-free").click();
  await page.locator("#outline-map-fit-btn").click();
  const freeNode = page.locator("#outline-map-view .outline-map-card[data-node-id]").first();
  const posBefore = await freeNode.evaluate((el) => ({
    left: Math.round(parseFloat(el.style.left)),
    top: Math.round(parseFloat(el.style.top)),
  }));
  const fBox = await freeNode.boundingBox();
  await page.mouse.move(fBox.x + fBox.width / 2, fBox.y + fBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(fBox.x + fBox.width / 2 + 80, fBox.y + fBox.height / 2 + 60, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(80);
  const posAfter = await freeNode.evaluate((el) => ({
    left: Math.round(parseFloat(el.style.left)),
    top: Math.round(parseFloat(el.style.top)),
  }));
  assert.ok(posAfter.left > posBefore.left + 30 && posAfter.top > posBefore.top + 25);
  await maybeShot(page, "mindmap-03-free.png");

  // 9b. Marquee range selection on empty canvas -> batch free move of all selected nodes
  const vpBox = await page.locator("#outline-map-viewport").boundingBox();
  assert.ok(vpBox, "Viewport must have bounding box");
  await page.mouse.move(vpBox.x + 12, vpBox.y + 12);
  await page.mouse.down({ button: "left" });
  await page.mouse.move(vpBox.x + vpBox.width - 20, vpBox.y + vpBox.height - 20, { steps: 8 });
  assert.equal(await page.locator("#outline-map-marquee").count(), 1, "Marquee box must appear on left drag");
  await page.mouse.up({ button: "left" });
  assert.match(
    await page.locator("#outline-map-multi-badge").textContent(),
    /[2-9]\d*件を選択中/,
    "Marquee selection should select multiple nodes",
  );
  // Drag first selected node and verify BOTH node 0 and node 1 move together
  const batchBefore = await page.evaluate(() =>
    [...document.querySelectorAll("#outline-map-view .outline-map-card[data-node-id]")]
      .slice(0, 2)
      .map((el) => ({ left: Math.round(parseFloat(el.style.left)), top: Math.round(parseFloat(el.style.top)) })),
  );
  const bBox = await page.locator("#outline-map-view .outline-map-card[data-node-id]").first().boundingBox();
  await page.mouse.move(bBox.x + bBox.width / 2, bBox.y + bBox.height / 2);
  await page.mouse.down({ button: "left" });
  await page.mouse.move(bBox.x + bBox.width / 2 + 60, bBox.y + bBox.height / 2 + 45, { steps: 6 });
  await page.mouse.up({ button: "left" });
  await page.waitForTimeout(80);
  const batchAfter = await page.evaluate(() =>
    [...document.querySelectorAll("#outline-map-view .outline-map-card[data-node-id]")]
      .slice(0, 2)
      .map((el) => ({ left: Math.round(parseFloat(el.style.left)), top: Math.round(parseFloat(el.style.top)) })),
  );
  assert.ok(
    batchAfter[0].left > batchBefore[0].left + 20 && batchAfter[1].left > batchBefore[1].left + 20,
    `Both selected nodes must move together, before=${JSON.stringify(batchBefore)}, after=${JSON.stringify(batchAfter)}`,
  );

  // 9c. Middle-click drag -> Hand mode pan
  await page.locator("#outline-map-view .outline-map-toolbar button", { hasText: "100%" }).click();
  await page.evaluate(() => {
    const vp = document.getElementById("outline-map-viewport");
    if (vp) {
      vp.scrollLeft = 180;
      vp.scrollTop = 80;
    }
  });
  const panBefore = await page.evaluate(() => {
    const vp = document.getElementById("outline-map-viewport");
    return { left: Math.round(vp.scrollLeft), top: Math.round(vp.scrollTop) };
  });
  await page.mouse.move(vpBox.x + vpBox.width / 2, vpBox.y + vpBox.height / 2);
  await page.mouse.down({ button: "middle" });
  await page.mouse.move(vpBox.x + vpBox.width / 2 - 90, vpBox.y + vpBox.height / 2 - 40, { steps: 6 });
  await page.mouse.up({ button: "middle" });
  const panAfter = await page.evaluate(() => {
    const vp = document.getElementById("outline-map-viewport");
    return { left: Math.round(vp.scrollLeft), top: Math.round(vp.scrollTop) };
  });
  assert.ok(
    panAfter.left > panBefore.left + 40,
    `Middle-click drag must pan viewport, before=${JSON.stringify(panBefore)}, after=${JSON.stringify(panAfter)}`,
  );

  // 10. Kind-wide batch style: "同種別へ" button & "種別スタイル" dialog with preset
  await page.locator("#outline-map-layout-right").click();
  const topicCards = page.locator("#outline-map-view .outline-map-card.is-kind-page");
  assert.ok((await topicCards.count()) >= 2, "Need >=2 topic cards to verify kind-wide apply");
  await topicCards.first().click();
  await page.locator("#outline-map-apply-kind-btn").click();
  const secondTopicHasCardLg = await topicCards.nth(1).evaluate((el) => el.classList.contains("is-card-lg"));
  assert.equal(secondTopicHasCardLg, true, "Apply-to-same-kind must apply style to all nodes of that kind");

  // Open Kind Styles dialog, take screenshot, apply "カラー階層" preset to all kinds
  await page.locator("#outline-map-kind-styles-btn").click();
  const kindDialog = page.locator("#outline-map-kind-styles-dialog");
  await kindDialog.waitFor({ state: "visible" });
  await maybeShot(page, "mindmap-04-kind-styles-dialog.png");
  await kindDialog.locator('button[data-preset-id="vivid"]').click();
  await page.locator("#outline-map-kind-styles-apply").click();
  assert.equal(await page.locator("#outline-map-kind-styles-dialog").count(), 0);
  assert.match(await page.locator("#status").textContent(), /全種別/);

  // 11. Multi-select & SVG export
  const c0 = page.locator("#outline-map-view .outline-map-card[data-node-id]").nth(0);
  const c1 = page.locator("#outline-map-view .outline-map-card[data-node-id]").nth(1);
  await c0.click();
  await c1.click({ modifiers: ["Control"] });
  assert.match(await page.locator("#outline-map-multi-badge").textContent(), /2件を選択中/);
  await page.locator("#outline-map-export-svg").click();
  assert.match(await page.locator("#status").textContent(), /SVG/);

  // 11. View menu toggle uses "マインドマップ"
  await page.locator("#view-menu-button").click();
  const viewMenuCheckbox = page
    .locator("#view-menu-dropdown label")
    .filter({ hasText: /^マインドマップ$/ })
    .locator("input");
  assert.equal(await viewMenuCheckbox.isChecked(), true);
  await viewMenuCheckbox.uncheck();
  assert.equal(await page.locator("#flexlayout-tabbutton-outline-editor").count(), 0);
  await viewMenuCheckbox.check();
  assert.equal(await page.locator("#flexlayout-tabbutton-outline-editor").count(), 1);
  await page.locator("#view-menu-button").click();

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
  console.log("Mind Map editor E2E & visual layout checks passed!");
} catch (err) {
  if (browser) {
    try {
      const pages = browser.contexts().flatMap((c) => c.pages());
      if (pages[0]) {
        await maybeShot(pages[0], "mindmap-debug-fail.png");
      }
    } catch {}
  }
  throw err;
} finally {
  await browser?.close();
  server?.kill();
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
