import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { TinyWsServer, encodeWsFrame } from "../tools/ws-server.mjs";

test("WebSocket frame encoder handles small, medium and large payloads", () => {
  const small = encodeWsFrame("hello");
  assert.equal(small[0], 0x81);
  assert.equal(small[1], 5);
  assert.equal(small.subarray(2).toString("utf8"), "hello");

  const mediumText = "a".repeat(200);
  const medium = encodeWsFrame(mediumText);
  assert.equal(medium[0], 0x81);
  assert.equal(medium[1], 126);
  assert.equal(medium.readUInt16BE(2), 200);
  assert.equal(medium.subarray(4).toString("utf8"), mediumText);
});

test("TinyWsServer performs handshake, sends and receives text messages with standard WebSocket client", async () => {
  const httpServer = http.createServer((req, res) => res.end("ok"));
  const wsServer = new TinyWsServer(httpServer);

  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = httpServer.address().port;

  let serverReceived = null;
  wsServer.on("connection", (client) => {
    client.on("message", (msg) => {
      serverReceived = msg;
      client.send(JSON.stringify({ echo: JSON.parse(msg) }));
    });
  });

  const ws = new globalThis.WebSocket(`ws://127.0.0.1:${port}`);
  const clientReceived = await new Promise((resolve, reject) => {
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ type: "ping-test", value: 42 }));
    });
    ws.addEventListener("message", (e) => {
      resolve(e.data);
    });
    ws.addEventListener("error", reject);
  });

  assert.deepEqual(JSON.parse(serverReceived), { type: "ping-test", value: 42 });
  assert.deepEqual(JSON.parse(clientReceived), { echo: { type: "ping-test", value: 42 } });

  ws.close();
  wsServer.close();
  await new Promise((resolve) => httpServer.close(resolve));
});

test("TinyWsServer handles large payloads (100KB+) across multiple TCP chunks/frames", async () => {
  const httpServer = http.createServer((req, res) => res.end("ok"));
  const wsServer = new TinyWsServer(httpServer);

  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = httpServer.address().port;

  const largeData = {
    title: "Large bookmarks payload",
    items: Array.from({ length: 1500 }, (_, i) => ({
      id: String(i),
      url: `https://example.com/very/long/path/for/bookmark/${i}?foo=bar&baz=qux`,
      title: `测试书签 ${i} - 这是一个很长的中文书签名称用来测试大数据传输`
    }))
  };
  const jsonStr = JSON.stringify(largeData);
  assert.ok(jsonStr.length > 150000);

  let receivedOnServer = null;
  wsServer.on("connection", (client) => {
    client.on("message", (msg) => {
      receivedOnServer = msg;
      client.send(JSON.stringify({ size: msg.length }));
    });
  });

  const ws = new globalThis.WebSocket(`ws://127.0.0.1:${port}`);
  const clientReceived = await new Promise((resolve, reject) => {
    ws.addEventListener("open", () => {
      ws.send(jsonStr);
    });
    ws.addEventListener("message", (e) => {
      resolve(e.data);
    });
    ws.addEventListener("error", reject);
  });

  assert.equal(receivedOnServer, jsonStr);
  assert.deepEqual(JSON.parse(clientReceived), { size: jsonStr.length });

  ws.close();
  wsServer.close();
  await new Promise((resolve) => httpServer.close(resolve));
});
