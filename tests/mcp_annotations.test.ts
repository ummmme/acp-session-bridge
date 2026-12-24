import assert from "node:assert/strict";
import { test } from "node:test";
import { createMcpServer } from "../src/mcp/server.ts";
import { SessionManager } from "../src/sessions/manager.ts";
import { VERSION } from "../src/version.ts";
import { connectMcp } from "./helpers/mcp_wire.ts";

const expectedAnnotations: Record<
  string,
  {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  }
> = {
  get_bridge_info: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  list_agents: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  list_models: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  run_task: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  start_session: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  load_session: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  prompt_preview: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  send_prompt_preview: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  prompt: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  get_events: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  cancel_prompt: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  get_last_prompt: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  list_sessions: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_session: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  set_config_option: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  set_mode: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  resolve_permission: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  rename_session: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  close_session: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  list_stale_workspaces: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  cleanup_stale_workspaces: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
};

test("every public MCP tool explicitly advertises accurate annotations", async () => {
  const manager = new SessionManager({});
  const server = createMcpServer({}, manager);
  const mcp = await connectMcp(server);
  try {
    const wire = (await mcp.listTools().response) as {
      result?: { tools?: Array<Record<string, unknown>> };
    };
    const tools = wire.result?.tools ?? [];
    const actualNames = tools.map((tool) => String(tool.name)).sort();
    const expectedNames = Object.keys(expectedAnnotations).sort();
    if (JSON.stringify(actualNames) !== JSON.stringify(expectedNames)) {
      throw new Error(
        `MCP tool list changed; review annotation decisions: ${JSON.stringify(
          actualNames,
        )}`,
      );
    }

    for (const tool of tools) {
      const name = String(tool.name);
      const annotations = tool.annotations as
        | Record<string, unknown>
        | undefined;
      if (!annotations) {
        throw new Error(`${name} has no explicit tool annotations`);
      }
      const expected = expectedAnnotations[name];
      for (const key of [
        "readOnlyHint",
        "destructiveHint",
        "idempotentHint",
        "openWorldHint",
      ] as const) {
        if (typeof annotations[key] !== "boolean") {
          throw new Error(`${name}.${key} must be explicitly boolean`);
        }
        if (annotations[key] !== expected[key]) {
          throw new Error(
            `${name}.${key}: expected ${expected[key]}, got ${
              annotations[key]
            }`,
          );
        }
      }
    }
  } finally {
    await mcp.close();
    await manager.closeAll();
    await server.close();
  }
});

test("get_bridge_info returns the initialized identity without startup work", async () => {
  const manager = new SessionManager({});
  let resolveConfigurationCalls = 0;
  const server = createMcpServer({}, manager, {
    resolveConfiguration: async () => {
      resolveConfigurationCalls += 1;
      throw new Error("get_bridge_info must not resolve configuration");
    },
  });
  const mcp = await connectMcp(server);
  try {
    const listing = (await mcp.listTools().response) as {
      result?: {
        tools?: Array<{
          name: string;
          inputSchema?: { properties?: Record<string, unknown> };
        }>;
      };
    };
    const infoTool = listing.result?.tools?.find(
      (tool) => tool.name === "get_bridge_info",
    );
    assert.ok(infoTool, "get_bridge_info should be listed");
    assert.deepEqual(infoTool.inputSchema?.properties, {});

    const initialized = mcp.initializeResponse as {
      result?: { serverInfo?: unknown };
    };
    const response = (await mcp.callTool("get_bridge_info", {}).response) as {
      result?: { content?: Array<{ text?: string }> };
    };
    const text = response.result?.content?.find((item) => item.text)?.text;
    assert.ok(text, "get_bridge_info should return text content");
    const info = JSON.parse(text) as Record<string, unknown>;
    assert.deepEqual(info, { name: "acp-mcp", version: VERSION });
    assert.deepEqual(initialized.result?.serverInfo, info);
    const invalid = (await mcp.callTool("get_bridge_info", { cwd: "." })
      .response) as { result?: { isError?: boolean } };
    assert.equal(invalid.result?.isError, true);
    assert.equal(resolveConfigurationCalls, 0);
    assert.equal(manager.listSessionSnapshots().length, 0);
  } finally {
    await mcp.close();
    await manager.closeAll();
    await server.close();
  }
});
