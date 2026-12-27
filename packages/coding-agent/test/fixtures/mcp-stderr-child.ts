/**
 * 子进程：用给定的 stderr 选项连接会往 stderr 写字的假 server，连上后退出。
 * mcp-client-smoke 收集这个子进程的 stderr，检查 "ignore" 时 server 的输出没有出现。
 *   tsx mcp-stderr-child.ts <inherit|ignore>
 */
import { fileURLToPath } from "node:url";
import { McpClient } from "../../src/mcp/client.ts";

const stderr = process.argv[2] === "ignore" ? "ignore" : "inherit";
const server = fileURLToPath(new URL("./fake-mcp-server.mjs", import.meta.url));
const client = new McpClient("noisy", { command: process.execPath, args: [server, "--stderr-noise"] }, { stderr });
await client.start();
await client.listTools();
await client.close();
