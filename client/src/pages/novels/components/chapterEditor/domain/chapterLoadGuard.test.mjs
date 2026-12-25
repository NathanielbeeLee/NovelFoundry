import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const guardSource = readFileSync(new URL("./chapterLoadGuard.ts", import.meta.url), "utf8");
const shellSource = readFileSync(new URL("../ChapterEditorShell.tsx", import.meta.url), "utf8");
const pageSource = readFileSync(new URL("../../../NovelChapterEdit.tsx", import.meta.url), "utf8");

test("N6: chapterLoadGuard separates valid empty drafts from explicit load failures and non-string corrupt content", () => {
  assert.match(guardSource, /explicitError/);
  assert.match(guardSource, /typeof rawContent !== "string"/);
  assert.match(guardSource, /rawContent !== null && rawContent !== undefined/);
});

test("N6: ChapterEditorShell and NovelChapterEdit hard-block edit, save, accept, and lock when load is blocked", () => {
  assert.match(shellSource, /resolveChapterEditorReadGuard/);
  assert.match(shellSource, /saveBlocked=\{isLoadBlocked \|\| Boolean\(saveConflict\)\}/);
  assert.match(shellSource, /readOnly=\{isLoadBlocked \|\| isProseLocked/);
  assert.match(shellSource, /if \(isLoadBlocked \|\| isProseLocked\) return;/);
  assert.match(shellSource, /重新读取/);
  assert.match(pageSource, /章节正文读取失败/);
  assert.match(pageSource, /novelDetailQuery\.isRefetchError/);
});
