import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveConversationScope } from "../src/bookmarks/scope.ts";
import { BookmarkError, ScopeStore } from "../src/bookmarks/store.ts";
import { createMcpServer } from "../src/mcp/server.ts";
import { SessionManager } from "../src/sessions/manager.ts";
import { connectMcp, parseToolResult } from "./helpers/mcp_wire.ts";

const fixture = fileURLToPath(
  new URL("./fixtures/fake_scoped_session_agent.ts", import.meta.url),
);
const activeFixture = fileURLToPath(
  new URL("./fixtures/fake_acp_agent.ts", import.meta.url),
);

type Harness = {
  manager: SessionManager;
  server: ReturnType<typeof createMcpServer>;
  mcp: Awaited<ReturnType<typeof connectMcp>>;
  call(name: string, args?: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
};

function failed(response: unknown) {
  const envelope = response as {
    error?: { message?: string };
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  assert.ok(
    envelope.error || envelope.result?.isError,
    `Expected an MCP tool error, got ${JSON.stringify(response)}`,
  );
  return [
    envelope.error?.message,
    ...(envelope.result?.content?.map((part) => part.text ?? "") ?? []),
  ]
    .filter(Boolean)
    .join("\n");
}

function structuredError(
  response: unknown,
  expectedCode: string,
  privateText?: string,
) {
  const envelope = response as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  assert.equal(envelope.result?.isError, true, JSON.stringify(response));
  const text = envelope.result?.content?.find((part) => part.text)?.text;
  assert.ok(text, "Expected a JSON error payload");
  const payload = JSON.parse(text) as Record<string, unknown>;
  assert.equal(payload.errorCode, expectedCode);
  assert.equal(typeof payload.message, "string");
  assert.ok(String(payload.message).length > 0);
  if (privateText)
    assert.ok(!text.includes(privateText), "error leaked prompt body");
  return payload;
}

async function fileText(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return "";
    throw error;
  }
}

async function createHarness(
  temp: string,
  store: ScopeStore,
  promptPath: string,
  auditPath: string,
  agentFixture = fixture,
): Promise<Harness> {
  const scopedFixture = agentFixture === fixture;
  const agents = {
    fake: {
      command: process.execPath,
      args: scopedFixture
        ? [agentFixture]
        : [agentFixture, "--advertise-models"],
      env: {
        ACP_SCOPED_FIXTURE_STATE: join(temp, "agent-state.json"),
        ACP_SCOPED_FIXTURE_PROMPTS: promptPath,
        ACP_SCOPED_FIXTURE_AUDIT: auditPath,
      },
      ...(!scopedFixture
        ? {
            modelConfigId: "engine-selector",
            models: { allowedModels: ["opencode/fledge-alpha-free"] },
          }
        : {}),
    },
  };
  const manager = new SessionManager(agents);
  const server = createMcpServer(agents, manager, { bookmarkStore: store });
  const mcp = await connectMcp(server);
  return {
    manager,
    server,
    mcp,
    call: (name, args = {}) => mcp.callTool(name, args).response,
    async close() {
      await mcp.close();
      await manager.closeAll();
      await server.close();
    },
  };
}

function scopedArgs(
  cwd: string,
  clientConversationId: string,
  projectRoot = cwd,
) {
  return { cwd, clientConversationId, projectRoot };
}

async function prepare(
  harness: Harness,
  scope: ReturnType<typeof scopedArgs>,
  question: string,
  material: string,
  previewId?: string,
) {
  const result = parseToolResult(
    await harness.call("prompt_preview", {
      action: "prepare",
      ...scope,
      ...(previewId === undefined ? {} : { previewId }),
      question,
      material,
    }),
  );
  assert.equal(typeof result.previewId, "string");
  return result.previewId as string;
}

async function startScoped(
  harness: Harness,
  scope: ReturnType<typeof scopedArgs>,
) {
  return parseToolResult(
    await harness.call("start_session", { ...scope, agentId: "fake" }),
  ) as { sessionId: string; acpSessionId: string };
}

async function assertPromptFile(path: string, expected: string) {
  assert.equal(await fileText(path), expected);
}

test("large preview edits only the question, inspects metadata, pages exactly, and sends once", async () => {
  const temp = await mkdtemp(join(tmpdir(), "acp-prompt-preview-flow-"));
  const promptPath = join(temp, "prompts.log");
  const auditPath = join(temp, "agent-audit.log");
  const store = new ScopeStore(join(temp, "scopes"));
  const h = await createHarness(temp, store, promptPath, auditPath);
  const scope = scopedArgs(temp, "claude-preview-完整文本");
  const oldQuestion = "请校对第一稿。";
  const question = "请逐段比较第二稿，并指出版本差异。🚀".repeat(30);
  const middleMarker = "【中段标记：synthetic-v2-正文不可出现在inspect中】";
  const material = `${"前置材料：保留原始空白  \t与 Unicode 🚀。\r\n\r\n".repeat(700)}${middleMarker}\r\n${"后续材料：原文按字节顺序传递🧪。\r\n\r\n".repeat(700)}结尾：確認。`;
  const expected = `${question}\n\n${material}`;
  assert.ok(Array.from(material).length > 10_000);
  assert.ok(
    material.includes("\r\n\r\n"),
    "material must include CRLF and an empty paragraph",
  );
  try {
    const oldPreviewId = await prepare(h, scope, oldQuestion, material);

    const prepared = parseToolResult(
      await h.call("prompt_preview", {
        action: "prepare",
        ...scope,
        previewId: oldPreviewId,
        question,
      }),
    );
    const previewId = prepared.previewId as string;
    assert.notEqual(previewId, oldPreviewId);
    assert.equal(prepared.complete, false);

    const inspected = parseToolResult(
      await h.call("prompt_preview", {
        action: "inspect",
        ...scope,
        previewId,
      }),
    );
    assert.deepEqual(Object.keys(inspected).sort(), [
      "previewId",
      "totalCodePoints",
    ]);
    assert.equal(inspected.previewId, previewId);
    assert.equal(inspected.totalCodePoints, Array.from(expected).length);
    assert.ok(!JSON.stringify(inspected).includes(middleMarker));

    const pages: string[] = [];
    let offset = 0;
    while (true) {
      const page = parseToolResult(
        await h.call("prompt_preview", {
          action: "show",
          ...scope,
          previewId,
          offset,
          limit: 8_000,
        }),
      );
      assert.ok(Array.from(String(page.text)).length <= 8_000);
      pages.push(String(page.text));
      if (page.nextOffset === null) break;
      assert.ok(typeof page.nextOffset === "number");
      assert.ok(page.nextOffset > offset);
      offset = page.nextOffset;
    }
    assert.equal(pages.join(""), expected);

    for (const limit of [0, 8_001]) {
      failed(
        await h.call("prompt_preview", {
          action: "show",
          ...scope,
          previewId,
          limit,
        }),
      );
    }
    assert.equal(h.manager.sessionCount, 0);
    assert.equal(
      await fileText(auditPath),
      "",
      "prepare, inspect, and show started an ACP agent",
    );
    await assertPromptFile(promptPath, "");

    const session = await startScoped(h, scope);
    structuredError(
      await h.call("send_prompt_preview", {
        ...scope,
        sessionId: session.sessionId,
        previewId: oldPreviewId,
      }),
      "preview_not_found",
      middleMarker,
    );
    await assertPromptFile(promptPath, "");
    const sent = await h.call("send_prompt_preview", {
      ...scope,
      sessionId: session.sessionId,
      previewId,
      wait: true,
    });
    assert.equal(
      (sent as { result?: { isError?: boolean } }).result?.isError,
      undefined,
    );
    await assertPromptFile(
      promptPath,
      `${session.acpSessionId}\t${expected}\n`,
    );
    const summary = parseToolResult(await h.call("get_last_prompt", scope));
    assert.equal(summary.source, "preview");
    assert.equal(summary.questionCodePoints, Array.from(question).length);
    assert.equal(
      summary.textStart,
      Array.from(expected).slice(0, 360).join(""),
    );
    assert.ok(!JSON.stringify(summary).includes(middleMarker));
    let cursor: number | null = 0;
    let full = "";
    while (cursor !== null) {
      const page = parseToolResult(
        await h.call("get_last_prompt", {
          ...scope,
          promptId: summary.promptId,
          offset: cursor,
          limit: 8000,
        }),
      );
      full += page.text;
      cursor = page.nextOffset as number | null;
    }
    assert.equal(full, expected);
    assert.match(await fileText(auditPath), /^spawn \d+\n/);
    structuredError(
      await h.call("send_prompt_preview", {
        ...scope,
        sessionId: session.sessionId,
        previewId,
      }),
      "preview_not_found",
      middleMarker,
    );
    await assertPromptFile(
      promptPath,
      `${session.acpSessionId}\t${expected}\n`,
    );
  } finally {
    await h.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test("discarded, replaced, repeated, and concurrent previews never duplicate a prompt", async () => {
  const temp = await mkdtemp(join(tmpdir(), "acp-prompt-preview-once-"));
  const promptPath = join(temp, "prompts.log");
  const auditPath = join(temp, "agent-audit.log");
  const store = new ScopeStore(join(temp, "scopes"));
  const h = await createHarness(temp, store, promptPath, auditPath);
  const scope = scopedArgs(temp, "claude-preview-once");
  try {
    const discarded = await prepare(h, scope, "discard", "取消内容");
    parseToolResult(
      await h.call("prompt_preview", {
        action: "discard",
        ...scope,
        previewId: discarded,
      }),
    );
    assert.match(
      failed(
        await h.call("send_prompt_preview", {
          ...scope,
          sessionId: "not-started",
          previewId: discarded,
        }),
      ),
      /preview|draft|not found|unknown/i,
    );
    assert.equal(await fileText(auditPath), "");
    await assertPromptFile(promptPath, "");

    const session = await startScoped(h, scope);
    const oldId = await prepare(h, scope, "旧问题", "旧材料");
    const currentId = await prepare(h, scope, "确认这一稿", "新材料", oldId);
    assert.match(
      failed(
        await h.call("send_prompt_preview", {
          ...scope,
          sessionId: session.sessionId,
          previewId: oldId,
        }),
      ),
      /preview|draft|not found|unknown/i,
    );
    const confirm = () =>
      h.call("send_prompt_preview", {
        ...scope,
        sessionId: session.sessionId,
        previewId: currentId,
        wait: true,
      });
    const outcomes = await Promise.all([confirm(), confirm()]);
    const successfulResponses = outcomes
      .filter(
        (response) =>
          !(response as { result?: { isError?: boolean } }).result?.isError,
      )
      .map((response) => parseToolResult(response));
    assert.equal(
      successfulResponses.filter((response) => response.sent !== false).length,
      1,
      "exactly one concurrent confirmation should send the prompt",
    );
    await assertPromptFile(
      promptPath,
      `${session.acpSessionId}\t确认这一稿\n\n新材料\n`,
    );
    assert.match(
      failed(await confirm()),
      /preview|draft|consum|sent|not found|unknown/i,
    );
  } finally {
    await h.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test("preview protocol errors are structured and omit submitted prompt bodies", async () => {
  const temp = await mkdtemp(join(tmpdir(), "acp-prompt-preview-errors-"));
  const promptPath = join(temp, "prompts.log");
  const auditPath = join(temp, "agent-audit.log");
  const store = new ScopeStore(join(temp, "scopes"));
  const h = await createHarness(temp, store, promptPath, auditPath);
  const scope = scopedArgs(temp, "claude-preview-errors");
  const privateBody = "PAYLOAD-SECRET-DO-NOT-ECHO";
  try {
    const currentId = await prepare(h, scope, "现有问题", "当前保留材料");
    structuredError(
      await h.call("prompt_preview", {
        action: "prepare",
        ...scope,
        previewId: "stale-preview-id",
        question: "冲突问题",
        material: `冲突正文：${privateBody}`,
      }),
      "preview_conflict",
      privateBody,
    );
    const retained = parseToolResult(
      await h.call("prompt_preview", {
        action: "show",
        ...scope,
        previewId: currentId,
      }),
    );
    assert.equal(retained.text, "现有问题\n\n当前保留材料");

    structuredError(
      await h.call("prompt_preview", {
        action: "prepare",
        ...scope,
        question: "超限问题",
        material: `${privateBody}${"超大正文🧪\r\n".repeat(12_000)}`,
      }),
      "payload_too_large",
      privateBody,
    );
    assert.equal(
      parseToolResult(
        await h.call("prompt_preview", {
          action: "show",
          ...scope,
          previewId: currentId,
        }),
      ).text,
      "现有问题\n\n当前保留材料",
      "failed prepare must preserve the active draft",
    );
    assert.equal(h.manager.sessionCount, 0);
    assert.equal(await fileText(auditPath), "");
    await assertPromptFile(promptPath, "");
  } finally {
    await h.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test("previews and scoped session handles cannot cross conversations or projects", async () => {
  const temp = await mkdtemp(join(tmpdir(), "acp-prompt-preview-scope-"));
  const firstProject = join(temp, "project-one");
  const secondProject = join(temp, "project-two");
  await mkdir(firstProject);
  await mkdir(secondProject);
  const promptPath = join(temp, "prompts.log");
  const auditPath = join(temp, "agent-audit.log");
  const store = new ScopeStore(join(temp, "scopes"));
  const h = await createHarness(temp, store, promptPath, auditPath);
  const conversation = "same-claude-id-two-projects";
  const scopeOne = scopedArgs(firstProject, conversation, firstProject);
  const scopeTwo = scopedArgs(secondProject, conversation, secondProject);
  const otherConversation = scopedArgs(
    firstProject,
    "different-claude-id",
    firstProject,
  );
  try {
    const previewOne = await prepare(
      h,
      scopeOne,
      "第一项目问题",
      "第一项目材料",
    );
    const previewOtherConversation = await prepare(
      h,
      otherConversation,
      "另一对话问题",
      "另一对话材料",
    );
    const sessionOne = await startScoped(h, scopeOne);
    const sessionTwo = await startScoped(h, scopeTwo);

    assert.match(
      failed(
        await h.call("send_prompt_preview", {
          ...otherConversation,
          sessionId: sessionOne.sessionId,
          previewId: previewOne,
        }),
      ),
      /scope|conversation|preview|session|handle|identity/i,
    );
    assert.match(
      failed(
        await h.call("send_prompt_preview", {
          ...scopeTwo,
          sessionId: sessionOne.sessionId,
          previewId: previewOne,
        }),
      ),
      /scope|project|preview|session|handle|identity/i,
    );
    assert.match(
      failed(
        await h.call("send_prompt_preview", {
          ...scopeOne,
          sessionId: sessionTwo.sessionId,
          previewId: previewOne,
        }),
      ),
      /scope|project|preview|session|handle|identity/i,
    );
    assert.match(
      failed(
        await h.call("send_prompt_preview", {
          ...otherConversation,
          sessionId: sessionOne.sessionId,
          previewId: previewOtherConversation,
        }),
      ),
      /scope|conversation|preview|session|handle|identity/i,
    );
    await assertPromptFile(promptPath, "");
  } finally {
    await h.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test("replacing a preview during reservation marks the old send not_sent and preserves the replacement", async () => {
  const temp = await mkdtemp(
    join(tmpdir(), "acp-prompt-preview-reservation-race-"),
  );
  const promptPath = join(temp, "prompts.log");
  const auditPath = join(temp, "agent-audit.log");
  const store = new ScopeStore(join(temp, "scopes"));
  const h = await createHarness(temp, store, promptPath, auditPath);
  const scope = scopedArgs(temp, "claude-preview-reservation-race");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let pendingSend: Promise<unknown> | undefined;
  try {
    const session = await startScoped(h, scope);
    const oldId = await prepare(h, scope, "旧版问题", "旧版材料");
    const update = store.update.bind(store);
    let blockReservation = true;
    store.update = (key, mutate) =>
      update(key, async (book) => {
        const next = await mutate(book);
        const active = next.currentLabel
          ? next.sessions[next.currentLabel]
          : undefined;
        if (blockReservation && active?.lastPrompt?.state === "pending_send") {
          blockReservation = false;
          entered.resolve();
          await release.promise;
        }
        return next;
      });

    pendingSend = h.call("send_prompt_preview", {
      ...scope,
      sessionId: session.sessionId,
      previewId: oldId,
    });
    await entered.promise;
    const replacementId = await prepare(
      h,
      scope,
      "新版问题",
      "新版材料\n中段保留：synthetic-v3",
      oldId,
    );
    release.resolve();

    const oldResponse = await pendingSend;
    assert.equal(
      (oldResponse as { result?: { isError?: boolean } }).result?.isError,
      true,
      JSON.stringify(oldResponse),
    );
    structuredError(oldResponse, "preview_not_found", "旧版材料");
    const resolvedScope = await resolveConversationScope(scope);
    const book = await store.read(resolvedScope.scopeKey);
    assert.ok(book?.currentLabel);
    assert.equal(
      book.sessions[book.currentLabel].lastPrompt?.state,
      "not_sent",
    );
    await assertPromptFile(promptPath, "");

    const shownReplacement = parseToolResult(
      await h.call("prompt_preview", {
        action: "show",
        ...scope,
        previewId: replacementId,
      }),
    );
    assert.equal(
      shownReplacement.text,
      "新版问题\n\n新版材料\n中段保留：synthetic-v3",
    );
    assert.match(
      failed(
        await h.call("send_prompt_preview", {
          ...scope,
          sessionId: session.sessionId,
          previewId: oldId,
        }),
      ),
      /preview|draft|not found|unknown/i,
    );

    parseToolResult(
      await h.call("send_prompt_preview", {
        ...scope,
        sessionId: session.sessionId,
        previewId: replacementId,
      }),
    );
    await assertPromptFile(
      promptPath,
      `${session.acpSessionId}\t新版问题\n\n新版材料\n中段保留：synthetic-v3\n`,
    );
  } finally {
    release.resolve();
    await pendingSend?.catch(() => {});
    await h.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test("an active ACP round is reused rather than replaying a confirmed preview", async () => {
  const temp = await mkdtemp(join(tmpdir(), "acp-prompt-preview-active-"));
  const promptPath = join(temp, "prompts.log");
  const auditPath = join(temp, "agent-audit.log");
  const store = new ScopeStore(join(temp, "scopes"));
  const h = await createHarness(
    temp,
    store,
    promptPath,
    auditPath,
    activeFixture,
  );
  const scope = scopedArgs(temp, "claude-preview-active-round");
  try {
    const session = parseToolResult(
      await h.call("start_session", {
        ...scope,
        agentId: "fake",
        permissionPolicy: "operator",
      }),
    ) as { sessionId: string };
    const previewId = await prepare(h, scope, "不要插入活动轮次", "预览材料");
    const active = parseToolResult(
      await h.call("prompt", {
        sessionId: session.sessionId,
        clientConversationId: scope.clientConversationId,
        text: "active stream",
        wait: false,
      }),
    );
    assert.equal(active.state, "running");
    assert.equal(typeof active.promptId, "string");

    const confirmation = parseToolResult(
      await h.call("send_prompt_preview", {
        ...scope,
        sessionId: session.sessionId,
        previewId,
        wait: false,
      }),
    );
    assert.equal(confirmation.state, "running");
    assert.equal(confirmation.promptId, active.promptId);
    assert.equal(confirmation.sent, false);
    assert.equal(
      h.manager.getSessionSnapshot(session.sessionId).prompt?.id,
      active.promptId,
      "preview confirmation started a second downstream turn",
    );
    const ids = { sessionId: session.sessionId, promptId: active.promptId };
    assert.match(
      failed(await h.call("cancel_prompt", ids)),
      /bookmark_scope_required/,
    );
    const last = parseToolResult(await h.call("get_last_prompt", scope));
    assert.equal(last.text, "active stream");
    assert.equal(last.promptId, active.promptId);
    failed(
      await h.call("cancel_prompt", {
        ...scope,
        ...ids,
        clientConversationId: "other",
      }),
    );
    failed(
      await h.call("cancel_prompt", { ...scope, ...ids, promptId: "old" }),
    );
    assert.equal(
      h.manager.getSessionSnapshot(session.sessionId).promptActive,
      true,
    );
    const cancelled = parseToolResult(
      await h.call("cancel_prompt", { ...scope, ...ids }),
    );
    assert.equal(cancelled.state, "cancelled");
    assert.equal(cancelled.stopReason, "cancelled");
    assert.equal(
      parseToolResult(await h.call("get_last_prompt", scope)).state,
      "cancelled",
    );
    const next = parseToolResult(
      await h.call("prompt", {
        sessionId: session.sessionId,
        clientConversationId: scope.clientConversationId,
        text: "metrics permission",
        wait: true,
      }),
    );
    const status = async () =>
      parseToolResult(
        await h.call("get_session", { ...scope, includePromptText: false }),
      );
    const pending = (await status()).pendingPermissions as { id: string }[];
    assert.equal(pending.length, 1);
    failed(await h.call("cancel_prompt", { ...scope, ...ids }));
    parseToolResult(
      await h.call("resolve_permission", {
        sessionId: session.sessionId,
        permissionId: pending[0].id,
        optionId: "reject",
      }),
    );
    await h.manager.waitForPromptCompletion(
      session.sessionId,
      String(next.promptId),
    );
    const activity = (await status()).activity as {
      dispatchCount: number;
      lastDispatch: {
        toolCalls: number;
        rejectedPermissions: number;
        durationMs: number;
      };
    };
    assert.equal(activity.dispatchCount, 2);
    assert.equal(activity.lastDispatch.toolCalls, 1);
    assert.equal(activity.lastDispatch.rejectedPermissions, 1);
    assert.ok(activity.lastDispatch.durationMs >= 0);
  } finally {
    await h.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test("restart drops drafts, uncertain or active turns are not replayed, and ordinary prompt remains available", async () => {
  const temp = await mkdtemp(join(tmpdir(), "acp-prompt-preview-restart-"));
  const promptPath = join(temp, "prompts.log");
  const auditPath = join(temp, "agent-audit.log");
  const store = new ScopeStore(join(temp, "scopes"));
  let h = await createHarness(temp, store, promptPath, auditPath);
  const scope = scopedArgs(temp, "claude-preview-restart");
  try {
    const abandoned = await prepare(h, scope, "重启前", "不应恢复");
    await h.close();
    h = await createHarness(temp, store, promptPath, auditPath);
    structuredError(
      await h.call("prompt_preview", {
        action: "prepare",
        ...scope,
        previewId: abandoned,
        question: "重启后尝试仅改问题",
      }),
      "preview_not_found",
      "不应恢复",
    );
    const session = await startScoped(h, scope);
    assert.match(
      failed(
        await h.call("send_prompt_preview", {
          ...scope,
          sessionId: session.sessionId,
          previewId: abandoned,
        }),
      ),
      /preview|draft|not found|unknown/i,
    );
    await assertPromptFile(promptPath, "");

    const legacy = await h.call("prompt", {
      sessionId: session.sessionId,
      clientConversationId: scope.clientConversationId,
      text: "普通方式直接发题：原有兼容路径。",
    });
    parseToolResult(legacy);
    const legacyPrompt = `${session.acpSessionId}\t普通方式直接发题：原有兼容路径。\n`;
    await assertPromptFile(promptPath, legacyPrompt);

    for (const state of ["running", "outcome_unknown"] as const) {
      const question = `状态 ${state}`;
      const material = "不重放";
      const previewId = await prepare(h, scope, question, material);
      const promptId = `prior-${state}`;
      const resolvedScope = await resolveConversationScope(scope);
      await store.update(resolvedScope.scopeKey, (book) => {
        assert.ok(book.currentLabel);
        const current = book.sessions[book.currentLabel];
        assert.ok(current);
        return {
          ...book,
          sessions: {
            ...book.sessions,
            [book.currentLabel]: {
              ...current,
              lastPrompt: { promptId, state },
            },
          },
        };
      });
      const response = await h.call("send_prompt_preview", {
        ...scope,
        sessionId: session.sessionId,
        previewId,
      });
      const error = (response as { result?: { isError?: boolean } }).result
        ?.isError;
      if (error)
        assert.match(
          failed(response),
          /running|unknown|outcome|acknowledge|in.?flight|turn|prompt/i,
        );
      else {
        const notSent = parseToolResult(response);
        assert.equal(notSent.sent, false);
        assert.equal(notSent.status, "not_sent");
      }
      const stillPrepared = parseToolResult(
        await h.call("prompt_preview", { action: "show", ...scope, previewId }),
      );
      assert.equal(stillPrepared.text, `${question}\n\n${material}`);

      if (state === "outcome_unknown") {
        parseToolResult(
          await h.call("send_prompt_preview", {
            ...scope,
            sessionId: session.sessionId,
            previewId,
            acknowledgeUnknownOutcomeForPromptId: promptId,
          }),
        );
        await assertPromptFile(
          promptPath,
          `${legacyPrompt}${session.acpSessionId}\t${question}\n\n${material}\n`,
        );
      }
    }
  } finally {
    await h.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test("last input is scoped, pinned, bounded and absent from status, bookmarks and restarted bridge", async () => {
  const temp = await mkdtemp(join(tmpdir(), "acp-last-"));
  const store = new ScopeStore(join(temp, "scopes"));
  const open = () =>
    createHarness(temp, store, join(temp, "log"), join(temp, "audit"));
  let h = await open();
  const scope = scopedArgs(temp, "scope-a");
  const text = "private-marker\r\n🚀\n\nsecond paragraph";
  try {
    const { sessionId } = await startScoped(h, scope);
    const send = (text: string) =>
      h.call("prompt", {
        sessionId,
        clientConversationId: scope.clientConversationId,
        text,
      });
    const last = (args: Record<string, unknown> = {}) =>
      h.call("get_last_prompt", { ...scope, ...args });
    assert.match(failed(await last()), /last_input_unavailable/);
    const sent = parseToolResult(await send(text));
    const first = parseToolResult(await last());
    assert.equal(first.text, text);
    assert.equal(first.promptId, sent.promptId);
    assert.equal(first.source, "direct");
    const title = {
      ...scope,
      target: "A",
      name: "Review notes",
      ifUnnamedAfterPromptId: first.promptId,
    };
    assert.match(
      failed(
        await h.call("rename_session", {
          ...title,
          ifUnnamedAfterPromptId: "old",
        }),
      ),
      /auto_name_conflict/,
    );
    parseToolResult(await h.call("rename_session", title));
    parseToolResult(
      await h.call("rename_session", { ...scope, target: "A", name: "Manual" }),
    );
    assert.match(
      failed(await h.call("rename_session", title)),
      /auto_name_conflict/,
    );
    assert.equal(parseToolResult(await last()).name, "Manual");
    failed(await last({ clientConversationId: "foreign" }));
    const other = join(temp, "other");
    await mkdir(other);
    failed(await last({ cwd: other, projectRoot: other }));
    assert.match(failed(await last({ offset: 0 })), /prompt_id_required/);
    assert.match(failed(await last({ limit: 1 })), /prompt_id_required/);
    failed(await last({ offset: 1 }));
    failed(await last({ limit: 8001 }));
    const info = parseToolResult(
      await h.call("get_session", { ...scope, includePromptText: false }),
    );
    assert.equal((info.activity as { dispatchCount: number }).dispatchCount, 1);
    const list = parseToolResult(
      await h.call("list_sessions", { ...scope, includeCapacity: true }),
    );
    assert.deepEqual(list.capacity, { occupied: 1, limit: 20 });
    const book = await store.read(
      (await resolveConversationScope(scope)).scopeKey,
    );
    assert.ok(!JSON.stringify([info, list, book]).includes("private-marker"));
    await startScoped(h, scope);
    failed(await last());
    assert.equal(parseToolResult(await last({ target: "A" })).text, text);
    parseToolResult(await send("replacement"));
    assert.match(
      failed(await last({ target: "A", promptId: first.promptId })),
      /last_input_changed/,
    );
    parseToolResult(await send("x".repeat(65537)));
    const large = structuredError(
      await last({ target: "A" }),
      "last_input_too_large",
    );
    assert.equal(large.label, "A");
    assert.equal(large.source, "direct");
    assert.equal(large.state, "completed");
    assert.equal(typeof large.promptId, "string");
    assert.equal(typeof large.dispatchedAt, "number");
    assert.ok(!("text" in large));
    parseToolResult(await send(text));
    await h.close();
    h = await open();
    assert.match(failed(await last({ target: "A" })), /last_input_unavailable/);
  } finally {
    await h.close();
    await rm(temp, { recursive: true, force: true });
  }
});

async function controlsFixture() {
  const temp = await mkdtemp(join(tmpdir(), "acp-controls-"));
  const store = new ScopeStore(join(temp, "scopes"));
  const h = await createHarness(
    temp,
    store,
    join(temp, "log"),
    join(temp, "audit"),
    activeFixture,
  );
  const scope = scopedArgs(temp, "controls");
  const raw = (name: string, args: Record<string, unknown> = {}) =>
    h.call(name, { ...scope, ...args });
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    parseToolResult(await raw(name, args));
  const start = async (prompt?: string) =>
    (
      await call("start_session", {
        agentId: "fake",
        permissionPolicy: "deny_all",
        prompt,
      })
    ).sessionId as string;
  const send = async (sessionId: string, text: string, wait = true) =>
    parseToolResult(
      await h.call("prompt", {
        sessionId,
        text,
        wait,
        clientConversationId: scope.clientConversationId,
      }),
    );
  return {
    store,
    h,
    scope,
    raw,
    call,
    start,
    send,
    close: async () => {
      await h.close();
      await rm(temp, { recursive: true, force: true });
    },
  };
}

test("non-current cancellation survives write failure, timeout and concurrent requests with a single dispatch", async () => {
  const f = await controlsFixture();
  let release: (() => void) | undefined;
  try {
    const id = await f.start();
    const driver = f.h.manager["requireSession"](id).driver;
    const reply = Promise.withResolvers<string>();
    release = () => reply.resolve("cancelled");
    let count = 0;
    driver.prompt = () => reply.promise;
    driver.cancel = async () => {
      count++;
    };
    const active = await f.send(id, "wait", false);
    const args = { sessionId: id, promptId: active.promptId };
    await f.start();
    failed(await f.raw("cancel_prompt", args));
    assert.equal(count, 0);
    const update = f.store.update.bind(f.store);
    f.store.update = (key, mutate) =>
      update(key, async (b) => {
        const next = await mutate(b);
        if (next.sessions.A.lastPrompt?.state === "cancel_requested")
          throw new BookmarkError("bookmark_io");
        return next;
      });
    const cancel = () => f.call("cancel_prompt", { ...args, target: "A" });
    const [a, b] = await Promise.all([cancel(), cancel()]);
    assert.deepEqual(a, b);
    assert.equal(a.state, "running");
    assert.equal(a.cancelRequested, true);
    assert.equal(a.cancelDispatch, "submitted");
    assert.deepEqual(a.bookmarkPersistence, {
      saved: false,
      errorCode: "bookmark_io",
    });
    await cancel();
    assert.equal(count, 1);
    const status = await f.call("get_session", {
      target: "A",
      includePromptText: false,
    });
    assert.equal(status.status, "cancel_requested");
    assert.equal(
      (status.prompt as { cancelRequested: boolean }).cancelRequested,
      true,
    );
    const last = await f.call("get_last_prompt", { target: "A" });
    assert.equal(last.state, "cancel_requested");
    const rows = await f.call("list_sessions");
    assert.ok(Array.isArray(rows));
    assert.equal(rows[0].lastPrompt.state, "cancel_requested");
    assert.equal(rows[1].current, true);
    assert.equal(rows[1].status, "idle");
    release();
    await f.h.manager.waitForPromptCompletion(id, String(active.promptId));
    assert.equal(
      (await f.call("get_last_prompt", { target: "A" })).state,
      "cancelled",
    );
  } finally {
    release?.();
    await f.close();
  }
});

test("initial prompt, automatic rejection without reject option, and no auto naming on turn two or max_tokens", async () => {
  const f = await controlsFixture();
  try {
    const id = await f.start("allow only");
    const info = await f.call("get_last_prompt");
    assert.equal(info.text, "allow only");
    const activity = f.h.manager.liveActivity(id);
    assert.equal(activity.dispatchCount, 1);
    assert.equal(activity.lastDispatch?.rejectedPermissions, 1);
    const second = await f.send(id, "empty response");
    const title = (target: string, ifUnnamedAfterPromptId: unknown) =>
      f.raw("rename_session", {
        target,
        name: "generated",
        ifUnnamedAfterPromptId,
      });
    assert.match(
      failed(await title("A", second.promptId)),
      /auto_name_conflict/,
    );
    const other = await f.start();
    const truncated = await f.send(other, "truncated");
    assert.equal(truncated.stopReason, "max_tokens");
    assert.match(
      failed(await title("B", truncated.promptId)),
      /auto_name_conflict/,
    );
    await f.call("rename_session", { target: "A", name: "manual" });
    assert.match(
      failed(await f.raw("rename_session", { target: "B", name: "manual" })),
      /session_name_conflict/,
    );
    const third = await f.start();
    const first = await f.send(third, "empty response");
    await Promise.all([
      title("C", first.promptId),
      f.call("rename_session", { target: "C", name: "user choice" }),
    ]);
    assert.equal((await f.call("get_last_prompt")).name, "user choice");
  } finally {
    await f.close();
  }
});

test("closing and exited handles hide inputs and keep process capacity accurate", async () => {
  const f = await controlsFixture();
  const gate = Promise.withResolvers<void>();
  try {
    const id = await f.start("empty response");
    const other = await f.start();

    const finish = f.h.manager["finishClose"].bind(f.h.manager);
    f.h.manager["finishClose"] = async (...args) => {
      await gate.promise;
      return finish(...args);
    };
    const closing = f.h.manager.close(id);
    const err = failed(await f.raw("get_last_prompt", { target: "A" }));
    assert.match(err, /last_input_unavailable/);
    assert.ok(!err.includes(id));
    assert.deepEqual(
      (await f.call("list_sessions", { includeCapacity: true })).capacity,
      { occupied: 2, limit: 20 },
    );
    gate.resolve();
    await closing;
    assert.deepEqual(
      (await f.call("list_sessions", { includeCapacity: true })).capacity,
      { occupied: 1, limit: 20 },
    );
    await f.send(other, "process crash", false);
    const until = Date.now() + 5000;
    while (f.h.manager.hasSession(other) && Date.now() < until)
      await new Promise((r) => setTimeout(r, 10));
    assert.match(
      failed(await f.raw("get_last_prompt", { target: "B" })),
      /last_input_unavailable/,
    );
    assert.deepEqual(
      (await f.call("list_sessions", { includeCapacity: true })).capacity,
      { occupied: 0, limit: 20 },
    );
  } finally {
    gate.resolve();
    await f.close();
  }
});
