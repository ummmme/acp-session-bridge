import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  PREVIEW_LIMITS,
  PreviewStore,
  PreviewStoreError,
} from "../src/mcp/preview_store.ts";

function previewError(operation: () => unknown, code: string) {
  assert.throws(operation, (error: unknown) => {
    assert.ok(error instanceof PreviewStoreError);
    assert.equal(error.code, code);
    return true;
  });
}

test("short preview preserves exact whitespace and Unicode text", () => {
  const store = new PreviewStore();
  const question = "  请总结 café 🧪\n第二段  ";
  const material = "\t原文 第一行\r\n\n补充说明：保留空格。  ";
  const prepared = store.prepare("conversation-a", question, material);
  const expected = `${question}\n\n${material}`;

  assert.equal(prepared.sent, false);
  assert.equal(prepared.question, question);
  assert.equal(prepared.previewId.length, 64);
  assert.match(prepared.previewId, /^[0-9a-f]{64}$/);
  assert.ok(prepared.complete);
  assert.equal(prepared.text, expected);
  assert.equal(prepared.materialCodePoints, Array.from(material).length);
  assert.deepEqual(store.show("conversation-a", prepared.previewId), {
    previewId: prepared.previewId,
    text: expected,
    nextOffset: null,
    totalCodePoints: Array.from(expected).length,
  });
});

test("a long question with short material retains the entire preview text", () => {
  const store = new PreviewStore();
  const question = "长问题🧭".repeat(500);
  const material = "\n短正文🧪  ";
  const expected = `${question}\n\n${material}`;
  const prepared = store.prepare(
    "long-question-short-material",
    question,
    material,
  );

  assert.ok(prepared.complete);
  assert.equal(prepared.question, question);
  assert.equal(prepared.materialCodePoints, Array.from(material).length);
  assert.equal(prepared.text, expected);
  assert.equal(
    store.show("long-question-short-material", prepared.previewId).text,
    expected,
  );
});

test("long material has exact material-only edges and show/take keep the full payload", () => {
  const store = new PreviewStore();
  const question = "一个很长的问题🧭".repeat(100);
  const material = `\n开头🧭 ${"甲🙂乙".repeat(1_000)}\n补充说明：结论须保留该限定。  `;
  const expected = `${question}\n\n${material}`;
  const materialCharacters = Array.from(material);
  const prepared = store.prepare("long", question, material);
  const edge = PREVIEW_LIMITS.previewEdgeCodePoints;

  assert.equal(prepared.complete, false);
  if (prepared.complete) assert.fail("Long material must use edge fields.");
  assert.equal(prepared.sent, false);
  assert.equal(prepared.question, question);
  assert.equal(prepared.materialCodePoints, materialCharacters.length);
  assert.equal(
    prepared.materialStart,
    materialCharacters.slice(0, edge).join(""),
  );
  assert.equal(prepared.materialEnd, materialCharacters.slice(-edge).join(""));
  assert.ok(!("text" in prepared));
  assert.equal(store.show("long", prepared.previewId).text, expected);
  assert.equal(store.take("long", prepared.previewId), expected);
});

test("show paginates by Unicode code points and pages reconstruct take content", () => {
  const store = new PreviewStore();
  const question = "页边界🧪";
  const material = "甲🙂乙🧭".repeat(1_400);
  const expected = `${question}\n\n${material}`;
  const prepared = store.prepare("paged", question, material);
  const pages: string[] = [];
  let offset = 0;

  while (true) {
    const page = store.show("paged", prepared.previewId, offset);
    assert.ok(
      Array.from(page.text).length <= PREVIEW_LIMITS.showPageCodePoints,
    );
    pages.push(page.text);
    if (page.nextOffset === null) break;
    assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
  }

  assert.equal(pages.join(""), expected);
  assert.equal(store.take("paged", prepared.previewId), pages.join(""));
});

test("inspect reports full Unicode code-point length without preview text", () => {
  const store = new PreviewStore();
  const question = "问题🧭";
  const material = " 原文🙂\n\t".repeat(1_500);
  const prepared = store.prepare("inspect", question, material);
  const expected = `${question}\n\n${material}`;

  assert.deepEqual(store.inspect("inspect", prepared.previewId), {
    previewId: prepared.previewId,
    totalCodePoints: Array.from(expected).length,
  });
  assert.deepEqual(Object.keys(store.inspect("inspect", prepared.previewId)), [
    "previewId",
    "totalCodePoints",
  ]);
});

test("show supports bounded limits, default offsets, and an empty end page", () => {
  const store = new PreviewStore();
  const question = "起🙂";
  const material = "甲🧪\n".repeat(2_100);
  const expected = `${question}\n\n${material}`;
  const prepared = store.prepare("page-limits", question, material);

  const first = store.show("page-limits", prepared.previewId, undefined, 8_000);
  assert.equal(first.text, expected);
  assert.equal(first.nextOffset, null);
  assert.equal(first.totalCodePoints, Array.from(expected).length);

  const startAtZero = store.show(
    "page-limits",
    prepared.previewId,
    undefined,
    7,
  );
  assert.equal(startAtZero.text, Array.from(expected).slice(0, 7).join(""));
  assert.equal(startAtZero.nextOffset, 7);
  const lastPage = store.show(
    "page-limits",
    prepared.previewId,
    startAtZero.totalCodePoints,
    1,
  );
  assert.equal(lastPage.text, "");
  assert.equal(lastPage.nextOffset, null);

  for (const limit of [
    0,
    -1,
    0.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    8_001,
  ]) {
    previewError(
      () => store.show("page-limits", prepared.previewId, undefined, limit),
      "invalid_input",
    );
  }
  previewError(
    () =>
      store.show("page-limits", prepared.previewId, first.totalCodePoints + 1),
    "invalid_input",
  );
});

test("show rejects invalid page offsets", () => {
  const store = new PreviewStore();
  const prepared = store.prepare("scope", "问题", "材料");

  for (const offset of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    previewError(
      () => store.show("scope", prepared.previewId, offset),
      "invalid_input",
    );
  }
});

test("prepare can replace without an ID; edits require matching compare-and-swap", () => {
  const store = new PreviewStore();
  const original = store.prepare("scope", "问题一", "材料一");

  previewError(
    () => store.prepare("scope", "问题二", "材料二", "not-the-current-id"),
    "preview_conflict",
  );
  assert.equal(
    store.show("scope", original.previewId).text,
    "问题一\n\n材料一",
  );

  const replacement = store.prepare("scope", "问题二", "材料二");
  assert.notEqual(replacement.previewId, original.previewId);
  previewError(
    () => store.show("scope", original.previewId),
    "preview_not_found",
  );

  const edited = store.prepare(
    "scope",
    "问题三",
    "材料三",
    replacement.previewId,
  );
  previewError(
    () => store.show("scope", replacement.previewId),
    "preview_not_found",
  );
  assert.equal(store.show("scope", edited.previewId).text, "问题三\n\n材料三");
});

test("CAS question edits reuse long raw material exactly and failures preserve drafts", () => {
  const store = new PreviewStore();
  const originalQuestion = "原问题";
  const material = ` \t原文开始🙂\n${"  段落甲🧭\r\n\n".repeat(1_800)}原文结尾 \n`;
  const original = store.prepare("raw-material", originalQuestion, material);
  const newQuestion = "仅更新问题  🧪\n第二行";

  previewError(
    () => store.prepare("raw-material", "新问题", undefined, "stale-id"),
    "preview_conflict",
  );
  assert.equal(
    store.take("raw-material", original.previewId),
    `${originalQuestion}\n\n${material}`,
  );

  const reusable = store.prepare("raw-material", originalQuestion, material);
  const edited = store.prepare(
    "raw-material",
    newQuestion,
    undefined,
    reusable.previewId,
  );
  assert.notEqual(edited.previewId, reusable.previewId);
  assert.equal(edited.question, newQuestion);
  assert.equal(edited.materialCodePoints, Array.from(material).length);
  assert.equal(
    store.inspect("raw-material", edited.previewId).totalCodePoints,
    Array.from(`${newQuestion}\n\n${material}`).length,
  );
  assert.equal(
    store.take("raw-material", edited.previewId),
    `${newQuestion}\n\n${material}`,
  );

  previewError(
    () =>
      store.prepare("raw-material", "再次更新", undefined, edited.previewId),
    "preview_not_found",
  );
});

test("discard reports cancellation and invalidates the preview", () => {
  const store = new PreviewStore();
  const prepared = store.prepare("scope", "问题", "未发送材料");

  assert.deepEqual(store.discard("scope", prepared.previewId), {
    previewId: prepared.previewId,
    status: "discarded",
    sent: false,
  });
  previewError(
    () => store.show("scope", prepared.previewId),
    "preview_not_found",
  );
  previewError(
    () => store.discard("scope", prepared.previewId),
    "preview_not_found",
  );
});

test("scopes and store instances cannot access one another's previews", () => {
  const firstStore = new PreviewStore();
  const secondStore = new PreviewStore();
  const prepared = firstStore.prepare("scope-a", "问题", "秘密材料");

  previewError(
    () => firstStore.show("scope-b", prepared.previewId),
    "preview_not_found",
  );
  previewError(
    () => secondStore.show("scope-a", prepared.previewId),
    "preview_not_found",
  );
  previewError(
    () => firstStore.take("scope-b", prepared.previewId),
    "preview_not_found",
  );
});

test("take returns the exact content once and consumes the preview", () => {
  const store = new PreviewStore();
  const question = "\n  问题\t";
  const material = "材料\r\n\n补充说明  ";
  const prepared = store.prepare("scope", question, material);

  assert.equal(
    store.take("scope", prepared.previewId),
    `${question}\n\n${material}`,
  );
  previewError(
    () => store.take("scope", prepared.previewId),
    "preview_not_found",
  );
  previewError(
    () => store.show("scope", prepared.previewId),
    "preview_not_found",
  );
});

test("restarting the store expires all previous IDs", () => {
  const previousProcessStore = new PreviewStore();
  const prepared = previousProcessStore.prepare("scope", "问题", "材料");
  const restartedStore = new PreviewStore();

  previewError(
    () => restartedStore.show("scope", prepared.previewId),
    "preview_not_found",
  );
});

test("capacity is bounded and a full store never evicts another scope", () => {
  const store = new PreviewStore();
  const ids = new Map<string, string>();
  for (let index = 0; index < PREVIEW_LIMITS.maxScopes; index += 1) {
    const key = `scope-${index}`;
    ids.set(key, store.prepare(key, "问题", `材料-${index}`).previewId);
  }

  previewError(
    () => store.prepare("scope-over-capacity", "问题", "额外材料"),
    "capacity_exceeded",
  );
  const firstScopeId = ids.get("scope-0");
  const secondScopeId = ids.get("scope-1");
  assert.ok(firstScopeId);
  assert.ok(secondScopeId);
  assert.equal(store.show("scope-0", firstScopeId).text, "问题\n\n材料-0");

  const replaced = store.prepare("scope-0", "新问题", "新材料");
  assert.equal(
    store.show("scope-0", replaced.previewId).text,
    "新问题\n\n新材料",
  );
  previewError(() => store.show("scope-0", firstScopeId), "preview_not_found");
  assert.equal(store.show("scope-1", secondScopeId).text, "问题\n\n材料-1");
});

test("input, payload, and scope limits reject without leaking content", () => {
  const store = new PreviewStore();
  const privateText = "highly private payload";

  previewError(() => store.prepare("scope", "question"), "invalid_input");
  previewError(() => store.prepare("scope", "", privateText), "invalid_input");
  previewError(() => store.prepare("scope", "question", ""), "invalid_input");
  previewError(
    () => store.prepare("scope", "question", "x".repeat(70_000)),
    "payload_too_large",
  );
  previewError(
    () =>
      store.prepare(
        "x".repeat(PREVIEW_LIMITS.maxScopeKeyCodeUnits + 1),
        "q",
        "m",
      ),
    "invalid_scope",
  );
  assert.throws(
    () => store.prepare("scope", "", privateText),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!error.message.includes(privateText));
      return true;
    },
  );
});

test("a blank question or missing source cannot replace the reviewed version", () => {
  const store = new PreviewStore();
  const { previewId } = store.prepare("scope", "Q", "Original");
  for (const [question, material] of [
    [" \t", "Original"],
    ["Q", "\r\n"],
  ]) {
    previewError(
      () => store.prepare("scope", question, material, previewId),
      "invalid_input",
    );
  }
  assert.equal(store.take("scope", previewId), "Q\n\nOriginal");
});
