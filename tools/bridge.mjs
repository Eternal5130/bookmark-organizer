import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TinyWsServer } from "./ws-server.mjs";

const DEFAULT_PORT = 3883;
const RPC_TIMEOUT_MS = 60000;

class BridgeServer {
  constructor(port = DEFAULT_PORT) {
    this.port = port;
    this.pending = new Map();
    this.nextId = 1;
    this.httpServer = null;
    this.wsServer = null;
    this.activeClient = null;
  }

  async start() {
    return new Promise((resolve, reject) => {
      this.httpServer = http.createServer((req, res) => this._handleHttp(req, res));
      this.wsServer = new TinyWsServer(this.httpServer);

      this.wsServer.on("connection", (client) => {
        this.activeClient = client;
        console.log("[Bridge] 插件已连接 🟢");

        client.on("message", (raw) => {
          try {
            const data = JSON.parse(raw);
            if (data && data.id && this.pending.has(data.id)) {
              const { resolve, reject, timer } = this.pending.get(data.id);
              clearTimeout(timer);
              this.pending.delete(data.id);
              if (data.error) {
                reject(new Error(data.error));
              } else {
                resolve(data.result);
              }
            }
          } catch (err) {
            console.error("[Bridge] 解析消息出错:", err);
          }
        });

        client.on("error", (err) => {
          if (this.activeClient === client) {
            this.activeClient = null;
          }
          console.log(`[Bridge] 插件连接异常 (${err.code || err.message}) ⚪`);
        });

        client.on("close", () => {
          if (this.activeClient === client) {
            this.activeClient = null;
          }
          console.log("[Bridge] 插件已断开 ⚪");
        });
      });

      this.httpServer.on("error", reject);
      this.httpServer.listen(this.port, "127.0.0.1", () => {
        console.log(`[Bridge] 服务已启动: http://127.0.0.1:${this.port}`);
        resolve();
      });
    });
  }

  async sendRpc(method, params = {}, timeoutMs = RPC_TIMEOUT_MS) {
    const client = this.activeClient;
    if (!client || !client.alive) {
      throw new Error("插件尚未连接。请确保在 Edge/Chrome 中打开了书签管理器扩展管理页面。");
    }

    const id = `req-${this.nextId++}-${Date.now()}`;
    const payload = JSON.stringify({ id, method, params });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC 调用超时 (${method})`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      client.send(payload);
    });
  }

  async _handleHttp(req, res) {
    // 允许跨域（本地工具访问）
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url, `http://127.0.0.1:${this.port}`);
    const pathname = url.pathname;

    const sendJson = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(data, null, 2));
    };

    try {
      if (req.method === "GET" && pathname === "/api/status") {
        return sendJson(200, {
          running: true,
          connected: Boolean(this.activeClient && this.activeClient.alive),
          clientCount: this.wsServer.clients.size,
          port: this.port
        });
      }

      if (req.method === "GET" && pathname === "/api/tree") {
        const result = await this.sendRpc("get_tree");
        return sendJson(200, { ok: true, data: result });
      }

      if (req.method === "GET" && pathname === "/api/duplicates") {
        const result = await this.sendRpc("get_duplicates");
        return sendJson(200, { ok: true, data: result });
      }

      if (req.method === "POST" && pathname === "/api/preview") {
        const body = await this._readBody(req);
        const result = await this.sendRpc("preview_plan", body);
        return sendJson(200, { ok: true, data: result });
      }

      if (req.method === "POST" && pathname === "/api/execute") {
        const body = await this._readBody(req);
        const result = await this.sendRpc("execute_plan", body);
        return sendJson(200, { ok: true, data: result });
      }

      if (req.method === "POST" && pathname === "/api/undo") {
        const body = await this._readBody(req);
        const result = await this.sendRpc("undo", body);
        return sendJson(200, { ok: true, data: result });
      }

      if (req.method === "POST" && pathname === "/api/backup") {
        const result = await this.sendRpc("backup");
        return sendJson(200, { ok: true, data: result });
      }

      sendJson(404, { error: `Not found: ${pathname}` });
    } catch (err) {
      sendJson(500, { error: err.message });
    }
  }

  async _readBody(req) {
    return new Promise((resolve, reject) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        if (!body.trim()) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(new Error("请求体 JSON 解析失败"));
        }
      });
      req.on("error", reject);
    });
  }
}

// ------------------------------------------------------------ CLI 逻辑

async function callApi(endpoint, options = {}, port = DEFAULT_PORT) {
  const url = `http://127.0.0.1:${port}${endpoint}`;
  try {
    const res = await fetch(url, options);
    const json = await res.json();
    return json;
  } catch (err) {
    throw new Error(`无法连接到本地桥梁服务 (${url}): ${err.message}`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0] || "--serve";

  if (command === "--serve" || command === "serve") {
    const server = new BridgeServer(DEFAULT_PORT);
    await server.start();
    // 保持进程运行
    return;
  }

  if (command === "status") {
    try {
      const res = await callApi("/api/status");
      console.log("【桥梁状态】", res);
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
    return;
  }

  if (command === "get-tree") {
    try {
      const res = await callApi("/api/tree");
      if (!res.ok) {
        throw new Error(res.error);
      }
      const outputFile = args[1] || "bookmarks.json";
      await fs.writeFile(outputFile, JSON.stringify(res.data, null, 2), "utf8");
      console.log(`书签数据已拉取并保存到: ${outputFile}`);
      console.log(`书签总数: ${res.data.stats?.bookmarks ?? 0}，目录总数: ${res.data.stats?.folders ?? 0}`);
    } catch (err) {
      console.error("拉取书签失败:", err.message);
      process.exit(1);
    }
    return;
  }

  if (command === "get-duplicates") {
    try {
      const res = await callApi("/api/duplicates");
      if (!res.ok) {
        throw new Error(res.error);
      }
      console.log("【重复书签组】", JSON.stringify(res.data, null, 2));
    } catch (err) {
      console.error("查询重复书签失败:", err.message);
      process.exit(1);
    }
    return;
  }

  if (command === "execute") {
    const planFile = args[1];
    if (!planFile) {
      console.error("用法: node tools/bridge.mjs execute <plan.json>");
      process.exit(1);
    }
    try {
      const raw = await fs.readFile(planFile, "utf8");
      const plan = JSON.parse(raw);
      const res = await callApi("/api/execute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(plan)
      });
      console.log("【执行结果】", res);
    } catch (err) {
      console.error("执行计划失败:", err.message);
      process.exit(1);
    }
    return;
  }

  if (command === "undo") {
    try {
      const res = await callApi("/api/undo", { method: "POST" });
      console.log("【撤销结果】", res);
    } catch (err) {
      console.error("撤销失败:", err.message);
      process.exit(1);
    }
    return;
  }

  if (command === "backup") {
    try {
      const res = await callApi("/api/backup", { method: "POST" });
      console.log("【备份触发结果】", res);
    } catch (err) {
      console.error("备份触发失败:", err.message);
      process.exit(1);
    }
    return;
  }

  console.log(`未知命令: ${command}`);
  console.log("可用命令: --serve, status, get-tree [file.json], get-duplicates, execute <plan.json>, undo, backup");
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
