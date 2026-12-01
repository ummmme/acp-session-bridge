import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { VERSION } from "../src/version.ts";
import { bridge } from "./helpers/stdio_mcp.ts";

const old030 = process.env.ACP_TEST_030_MCP_ENTRYPOINT;
const old042 = process.env.ACP_TEST_042_MCP_ENTRYPOINT;
const current = process.env.ACP_TEST_NEW_MCP_ENTRYPOINT;
const fixture = fileURLToPath(
  new URL("./fixtures/fake_scoped_session_agent.ts", import.meta.url),
);
const testEnv = { PATH: process.env.PATH };

test(
  "0.3.0 host stays old beside new host; refresh reads shared scoped bookmark",
  {
    skip:
      !old030 || !old042 || !current
        ? "Set the 0.3.0, 0.4.2 and current MCP entrypoint environment variables"
        : false,
    timeout: 30000,
  },
  async () => {
    assert.ok(old030 && old042 && current);
    const home = await mkdtemp(join(tmpdir(), "acp-window-"));
    const project = join(home, "project");
    const config = join(home, "agents.json");
    const prompts = join(home, "prompts.log");
    const scope = {
      clientConversationId: randomUUID(),
      cwd: project,
      projectRoot: project,
    };
    const bookmarkName = "Synthetic acceptance bookmark";
    const fixtureConfig = {
      agents: {
        fake: {
          command: process.execPath,
          args: [fixture],
          env: {
            ACP_SCOPED_FIXTURE_STATE: join(home, "fake-agent-state.json"),
            ACP_SCOPED_FIXTURE_PROMPTS: prompts,
          },
        },
      },
    };
    let a: ReturnType<typeof bridge> | undefined;
    let b: ReturnType<typeof bridge> | undefined;
    let refreshedA: ReturnType<typeof bridge> | undefined;
    let baseline042: ReturnType<typeof bridge> | undefined;
    try {
      await mkdir(join(project, ".git"), { recursive: true });
      await writeFile(config, JSON.stringify(fixtureConfig));

      a = bridge(home, config, old030, testEnv);
      await a.init();
      const oldTools = await a.listTools();
      assert.ok(
        !oldTools.some(
          (tool: { name: string }) => tool.name === "get_bridge_info",
        ),
      );
      const oldListSchema = oldTools.find(
        (tool: { name: string }) => tool.name === "list_sessions",
      )?.inputSchema;
      assert.ok(
        !Object.hasOwn(oldListSchema?.properties ?? {}, "clientConversationId"),
      );
      assert.deepEqual(await a.call("list_sessions", {}), []);

      b = bridge(home, config, current, testEnv);
      await b.init();
      const newTools = await b.listTools();
      assert.ok(
        newTools.some(
          (tool: { name: string }) => tool.name === "get_bridge_info",
        ),
      );
      assert.deepEqual(await b.call("get_bridge_info", {}), {
        name: "acp-mcp",
        version: VERSION,
      });
      assert.deepEqual(await b.call("list_sessions", scope), []);

      const created = await b.call("start_session", {
        ...scope,
        agentId: "fake",
        sessionName: bookmarkName,
      });
      assert.ok(created.sessionId);
      assert.equal(
        created.result,
        undefined,
        "start_session must not send a prompt",
      );
      const listedByB = await b.call("list_sessions", scope);
      assert.equal(listedByB.length, 1);
      assert.equal(listedByB[0].name, bookmarkName);

      // A remains connected to the original 0.3.0 process while B serves new tools.
      const stillOldTools = await a.listTools();
      assert.ok(
        !stillOldTools.some(
          (tool: { name: string }) => tool.name === "get_bridge_info",
        ),
      );
      assert.ok(
        !Object.hasOwn(
          stillOldTools.find(
            (tool: { name: string }) => tool.name === "list_sessions",
          )?.inputSchema?.properties ?? {},
          "clientConversationId",
        ),
      );
      assert.deepEqual(await a.call("list_sessions", {}), []);

      await a.close();
      a = undefined;
      refreshedA = bridge(home, config, current, testEnv);
      await refreshedA.init();
      assert.ok(
        (await refreshedA.listTools()).some(
          (tool: { name: string }) => tool.name === "get_bridge_info",
        ),
      );
      const present = await refreshedA.call("list_sessions", scope);
      assert.equal(present.length, 1);
      assert.equal(present[0].name, bookmarkName);
      assert.deepEqual(
        await refreshedA.call("list_sessions", {
          ...scope,
          clientConversationId: `${scope.clientConversationId}-empty`,
        }),
        [],
      );
      const failedQuery = await refreshedA.callRaw("list_sessions", {
        ...scope,
        cwd: "relative-path",
      });
      assert.equal(
        failedQuery.isError,
        true,
        "list_sessions must report its query error",
      );

      baseline042 = bridge(home, config, old042, testEnv);
      await baseline042.init();
      const baselineTools = await baseline042.listTools();
      assert.ok(
        !baselineTools.some(
          (tool: { name: string }) => tool.name === "get_bridge_info",
        ),
      );
      assert.equal(
        (await baseline042.call("list_sessions", scope))[0].name,
        bookmarkName,
      );
      await assert.rejects(readFile(prompts, "utf8"), { code: "ENOENT" });
    } finally {
      await Promise.all([
        a?.close(),
        b?.close(),
        refreshedA?.close(),
        baseline042?.close(),
      ]);
      await rm(home, { recursive: true, force: true });
    }
  },
);
