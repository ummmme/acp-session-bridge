import { AcpDisconnectError } from "../src/acp/protocol.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { BookmarkError, ScopeStore } from "../src/bookmarks/store.ts";
import type { TurnBinding } from "../src/bookmarks/turn_journal.ts";
import { SessionManager } from "../src/sessions/manager.ts";

const scopeKey = "b".repeat(64);
const owner = { ownerId: "fixture-owner", ownerEpoch: 1 };

function fixturePath(protocol: "v1" | "v2") {
  const file = protocol === "v1" ? "fake_acp_agent.ts" : "fake_acp_v2_agent.ts";
  const path = new URL(`./fixtures/${file}`, import.meta.url).pathname;
  return process.platform === "win32"
    ? decodeURIComponent(path.replace(/^\//, ""))
    : path;
}

async function setup(protocol: "v1" | "v2", onRetired?: () => Promise<void>) {
  const temp = await mkdtemp(join(tmpdir(), "acp-bookmark-manager-"));
  const store = new ScopeStore(join(temp, "state"));
  const manager = new SessionManager({
    fake: {
      command: process.execPath,
      args: [fixturePath(protocol)],
      acpProtocol: protocol,
    },
  });
  const session = await manager.start("fake", process.cwd());
  await store.update(scopeKey, (book) => ({
    ...book,
    currentLabel: "A",
    sessions: {
      A: {
        agentId: "fake",
        sessionCwd: session.cwd,
        acpSessionId: session.acpSessionId,
        sessionId: session.id,
        owner,
        status: "live",
        model: null,
        thoughtLevel: null,
        name: null,
        afterSequence: 0,
        lastPrompt: null,
      },
    },
  }));
  const binding: TurnBinding = {
    scopeKey,
    label: "A",
    sessionId: session.id,
    owner,
  };
  manager.bindSessionJournal(session.id, store, binding, onRetired);
  return { temp, store, manager, session, binding };
}

async function cleanup(
  setupResult: Awaited<ReturnType<typeof setup>>,
): Promise<void> {
  await setupResult.manager.closeAll();
  await rm(setupResult.temp, { recursive: true, force: true });
}

test("managed prompt reserves once and settles its exact prompt ID", async () => {
  const state = await setup("v1");
  try {
    assert.throws(
      () => state.manager.beginPrompt(state.session.id, "empty response"),
      /sendManagedPrompt/,
    );
    await assert.rejects(
      state.manager.prompt(state.session.id, "empty response"),
      /sendManagedPrompt/,
    );
    const prompt = await state.manager.sendManagedPrompt(
      state.session.id,
      "empty response",
    );
    await prompt.done;
    const saved = await state.store.read(scopeKey);
    assert.deepEqual(saved?.sessions.A?.lastPrompt, {
      promptId: prompt.id,
      state: "completed",
    });
    assert.deepEqual(prompt.bookmarkPersistence, {
      saved: true,
      revision: 4,
    });
    assert.deepEqual(
      state.manager.getSessionSnapshot(state.session.id).prompt
        ?.bookmarkPersistence,
      prompt.bookmarkPersistence,
    );
  } finally {
    await cleanup(state);
  }
});

test("confirmed ACP terminal errors persist failed_confirmed", async () => {
  const state = await setup("v2");
  try {
    const prompt = await state.manager.sendManagedPrompt(
      state.session.id,
      "error",
    );
    await prompt.done;
    assert.equal(prompt.state, "failed");
    assert.equal(state.manager.liveActivity(state.session.id).dispatchCount, 1);
    const last = state.manager.liveActivity(state.session.id).lastDispatch;
    assert.ok(last && last.durationMs >= 0);
    assert.deepEqual(
      (await state.store.read(scopeKey))?.sessions.A?.lastPrompt,
      {
        promptId: prompt.id,
        state: "failed_confirmed",
      },
    );
  } finally {
    await cleanup(state);
  }
});

test("an acknowledged cancellation settles cancelled, not cancel_requested", async () => {
  const state = await setup("v2");
  try {
    const prompt = await state.manager.sendManagedPrompt(
      state.session.id,
      "wait",
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    await state.manager.cancelPrompt(state.session.id, prompt.id);
    await prompt.done;
    assert.equal(prompt.state, "cancelled");
    assert.deepEqual(
      (await state.store.read(scopeKey))?.sessions.A?.lastPrompt,
      {
        promptId: prompt.id,
        state: "cancelled",
      },
    );
  } finally {
    await cleanup(state);
  }
});

test("retirement callback failures do not mask reply text", async () => {
  let retired = false;
  const state = await setup("v2", async () => {
    retired = true;
    throw new Error("metadata write failed");
  });
  try {
    const prompt = await state.manager.sendManagedPrompt(
      state.session.id,
      "ordinary response",
    );
    await prompt.done;
    assert.equal(prompt.text, "v2 reply");
    await state.manager.close(state.session.id);
    assert.equal(retired, true);
    assert.deepEqual(prompt.bookmarkPersistence, {
      saved: false,
      errorCode: "retirement_callback_failed",
    });
  } finally {
    await cleanup(state);
  }
});

test("transport exit persists outcome_unknown", async () => {
  let retired = false;
  const state = await setup("v2", async () => {
    retired = true;
  });
  try {
    const prompt = await state.manager.sendManagedPrompt(
      state.session.id,
      "exit after ack",
    );
    await prompt.done;
    const deadline = Date.now() + 2000;
    while (state.manager.hasSession(state.session.id) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(retired, true);
    assert.equal(prompt.state, "failed");
    assert.deepEqual(
      (await state.store.read(scopeKey))?.sessions.A?.lastPrompt,
      {
        promptId: prompt.id,
        state: "outcome_unknown",
      },
    );
  } finally {
    await cleanup(state);
  }
});

test("a failed terminal save delivers the full answer and the next question repairs the same turn first", async () => {
  const s = await setup("v2");
  let injected = false;
  const update = s.store.update.bind(s.store);
  s.store.update = (key, mutate) =>
    update(key, async (b) => {
      const updated = await mutate(b);
      if (!injected && updated.sessions.A?.lastPrompt?.state === "completed") {
        injected = true;
        throw new BookmarkError("bookmark_io");
      }
      return updated;
    });
  try {
    const p = await s.manager.sendManagedPrompt(
      s.session.id,
      "ordinary response",
    );
    await p.done;
    assert.equal(p.text, "v2 reply");
    assert.deepEqual(p.bookmarkPersistence, {
      saved: false,
      errorCode: "bookmark_io",
    });
    assert.equal(
      (await s.store.read(scopeKey))?.sessions.A.lastPrompt?.state,
      "running",
    );
    const next = await s.manager.sendManagedPrompt(
      s.session.id,
      "second question",
    );
    await next.done;
    assert.notEqual(p.id, next.id);
    assert.equal(p.bookmarkPersistence?.saved, true);
    assert.equal(
      (await s.store.read(scopeKey))?.sessions.A.lastPrompt?.promptId,
      next.id,
    );
  } finally {
    await cleanup(s);
  }
});

// Control driver completion and transaction ordering independently of ACP timing.
async function controlledTurn() {
  const s = await setup("v1");
  const id = s.session.id,
    driver = s.manager["requireSession"](id).driver;
  const reply = Promise.withResolvers<string>();
  let cancels = 0;
  driver.prompt = () => reply.promise;
  driver.cancel = async () => {
    cancels++;
  };
  const running = Promise.withResolvers<void>();
  const update = s.store.update.bind(s.store);
  s.store.update = async (key, mutate) => {
    const result = await update(key, mutate);
    if (result.sessions.A.lastPrompt?.state === "running") running.resolve();
    return result;
  };
  const p = await s.manager.sendManagedPrompt(id, "controlled");
  await running.promise;
  return {
    ...s,
    id,
    p,
    driver,
    reply,
    update,
    cancels: () => cancels,
    cancel: () => s.manager.cancelPrompt(id, p.id),
    finish: async () => {
      reply.resolve("end_turn");
      await p.done;
      await cleanup(s);
    },
  };
}

test("late cancellation cannot replace successful completion persistence", async () => {
  const t = await controlledTurn();
  const gate = Promise.withResolvers<void>();
  try {
    t.store.update = async (key, mutate) => {
      t.store.update = t.update;
      await gate.promise;
      return t.update(key, mutate);
    };
    const pending = t.cancel();
    t.reply.resolve("end_turn");
    await t.p.done;
    assert.equal(t.p.bookmarkPersistence?.saved, true);
    gate.resolve();
    assert.equal((await pending).state, "completed");
    assert.equal(t.cancels(), 0);
    assert.equal(t.p.bookmarkPersistence?.saved, true);
  } finally {
    gate.resolve();
    await t.finish();
  }
});

test("concurrent cancels share one dispatch", async () => {
  const t = await controlledTurn();
  try {
    const sent = Promise.withResolvers<void>();
    let count = 0;
    t.driver.cancel = async () => {
      count++;
      sent.resolve();
    };
    const calls = Promise.all([t.cancel(), t.cancel()]);
    await sent.promise;
    await t.update(scopeKey, (b) => b);
    t.reply.resolve("cancelled");
    await calls;
    assert.equal(count, 1);
    assert.equal(t.p.state, "cancelled");
  } finally {
    await t.finish();
  }
});

for (const conflict of ["owner", "turn"]) {
  test(`cancel fails closed on stale ${conflict}`, async () => {
    const t = await controlledTurn();
    try {
      await t.update(scopeKey, (b) => {
        const e = b.sessions.A;
        if (conflict === "owner") e.owner.ownerEpoch++;
        else {
          assert.ok(e.lastPrompt);
          e.lastPrompt.promptId = "replacement";
        }
        return b;
      });
      await assert.rejects(
        t.cancel(),
        conflict === "owner" ? /stale_owner/ : /stale_turn_update/,
      );
      assert.equal(t.cancels(), 0);
      assert.equal(t.p.cancelRequested, false);
      assert.equal(t.p.cancelDispatch, "not_sent");
    } finally {
      await t.finish();
    }
  });
}

test("disconnect freezes elapsed time before process-exit diagnostics", async () => {
  const t = await controlledTurn();
  try {
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    t.manager["waitForProcessExitAfterDisconnect"] = async () => {
      entered.resolve();
      await gate.promise;
      return undefined;
    };
    t.reply.reject(new AcpDisconnectError());
    await entered.promise;
    const elapsed = t.manager.liveActivity(t.id).lastDispatch?.durationMs;
    await new Promise((r) => setTimeout(r, 25));
    gate.resolve();
    await t.p.done;
    assert.equal(
      t.manager.liveActivity(t.id).lastDispatch?.durationMs,
      elapsed,
    );
    assert.equal(t.manager.liveActivity(t.id).dispatchCount, 1);
  } finally {
    await t.finish();
  }
});

test("failed driver notification is ambiguous and is never retried", async () => {
  const t = await controlledTurn();
  let calls = 0;
  try {
    t.driver.cancel = async () => {
      calls++;
      throw new Error("transport error");
    };
    await assert.rejects(t.cancel(), /transport error/);
    await assert.rejects(t.cancel(), /transport error/);
    assert.equal(calls, 1);
    assert.equal(
      t.manager.getSessionSnapshot(t.id).prompt?.cancelDispatch,
      "unknown",
    );
    assert.equal(t.manager.lastInput(t.id).state, "cancel_requested");
    t.reply.resolve("end_turn");
    await t.p.done;
    assert.equal(t.p.state, "completed");
    assert.equal(t.p.bookmarkPersistence?.saved, true);
  } finally {
    await t.finish();
  }
});
