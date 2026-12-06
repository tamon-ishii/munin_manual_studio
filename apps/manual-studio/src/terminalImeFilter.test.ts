import assert from "node:assert/strict";
import { createImeDuplicateFilter } from "./terminalImeFilter";

// 1. Standard duplicate emission after compositionend -> 1st allowed, 2nd suppressed
{
  const filter = createImeDuplicateFilter(120);
  filter.onCompositionStart();
  filter.onCompositionEnd("日本語", 1000);
  assert.equal(filter.shouldSuppress("日本語", 1005), false);
  assert.equal(filter.shouldSuppress("日本語", 1020), true);
  // 3rd genuine entry after suppression is allowed
  assert.equal(filter.shouldSuppress("日本語", 1040), false);
}

// 2. keydown(229) flushes before compositionend, then compositionend setTimeout flushes again
{
  const filter = createImeDuplicateFilter(120);
  filter.onCompositionStart();
  assert.equal(filter.shouldSuppress("確認", 2000), false);
  filter.onCompositionEnd("確認", 2005);
  assert.equal(filter.shouldSuppress("確認", 2010), true);
}

// 3. Empty compositionend event.data fallback for non-ASCII duplicate
{
  const filter = createImeDuplicateFilter(120);
  filter.onCompositionStart();
  filter.onCompositionEnd("", 3000);
  assert.equal(filter.shouldSuppress("テスト", 3005), false);
  assert.equal(filter.shouldSuppress("テスト", 3020), true);
}

// 4. Rapid ASCII key repeats and control keys are never suppressed
{
  const filter = createImeDuplicateFilter(120);
  assert.equal(filter.shouldSuppress("a", 4000), false);
  assert.equal(filter.shouldSuppress("a", 4010), false);
  assert.equal(filter.shouldSuppress("\r", 4015), false);
  assert.equal(filter.shouldSuppress("\r", 4020), false);
  assert.equal(filter.shouldSuppress("\x1b[A", 4025), false);
  assert.equal(filter.shouldSuppress("\x1b[A", 4030), false);
}

// 5. Same Japanese word entered twice across separate compositions is allowed
{
  const filter = createImeDuplicateFilter(120);
  filter.onCompositionStart();
  filter.onCompositionEnd("設定", 5000);
  assert.equal(filter.shouldSuppress("設定", 5005), false);
  filter.onCompositionStart();
  filter.onCompositionEnd("設定", 5050);
  assert.equal(filter.shouldSuppress("設定", 5055), false);
}

// 6. Outside the time window, identical text is allowed
{
  const filter = createImeDuplicateFilter(120);
  filter.onCompositionStart();
  filter.onCompositionEnd("設定", 6000);
  assert.equal(filter.shouldSuppress("設定", 6005), false);
  assert.equal(filter.shouldSuppress("設定", 6200), false);
}

console.log("terminalImeFilter unit tests passed!");
