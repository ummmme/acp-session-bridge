import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export function bridge(
  home: string,
  config: string,
  entrypoint = fileURLToPath(new URL("../../src/main.ts", import.meta.url)),
  env: NodeJS.ProcessEnv = process.env,
) {
  const child = spawn(process.execPath, [entrypoint, "--config", config], {
    cwd: home,
    env: { ...env, HOME: home, USERPROFILE: home },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const done = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  let id = 0;
  async function request(method: string, params: Record<string, unknown>) {
    const requestId = ++id;
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n",
    );
    for (;;) {
      const line = await lines.next();
      if (line.done) throw new Error("early bridge exit");
      const response = JSON.parse(line.value);
      if (response.id === requestId) {
        assertNoRpcError(response.error);
        return response.result;
      }
    }
  }
  return {
    child,
    done,
    init: async () => {
      await request("initialize", {
        protocolVersion: "2025-06-18",
        clientInfo: { name: "scoped-test", version: "1" },
        capabilities: {},
      });
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }) + "\n",
      );
    },
    listTools: async () => {
      const result = await request("tools/list", {});
      return result.tools;
    },
    callRaw: (name: string, args: Record<string, unknown>) =>
      request("tools/call", { name, arguments: args }),
    call: async (name: string, args: Record<string, unknown>) => {
      const result = await request("tools/call", { name, arguments: args });
      const text = result.content[0].text;
      if (result.isError) throw new Error(text);
      return JSON.parse(text);
    },
    close: async () => {
      child.stdin.end();
      await done;
    },
  };
}

function assertNoRpcError(error: unknown) {
  if (error) throw new Error(JSON.stringify(error));
}
