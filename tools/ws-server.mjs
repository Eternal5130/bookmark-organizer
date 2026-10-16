import http from "node:http";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";

const WS_MAGIC_STRING = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export function encodeWsFrame(data, opcode = 0x01) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
  const len = payload.length;
  let header;

  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, payload]);
}

export class WsConnection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.alive = true;
    this.fragments = [];
    this.fragmentOpcode = null;

    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("close", () => {
      this.alive = false;
      this.emit("close");
    });
    socket.on("error", (err) => {
      this.alive = false;
      if (this.listenerCount("error") > 0) {
        this.emit("error", err);
      }
    });
  }

  send(data) {
    if (!this.alive || this.socket.destroyed) {
      return false;
    }
    try {
      this.socket.write(encodeWsFrame(data, 0x01));
      return true;
    } catch {
      return false;
    }
  }

  ping() {
    if (!this.alive || this.socket.destroyed) {
      return false;
    }
    try {
      this.socket.write(encodeWsFrame(Buffer.alloc(0), 0x09));
      return true;
    } catch {
      return false;
    }
  }

  close() {
    if (!this.alive || this.socket.destroyed) {
      return;
    }
    this.alive = false;
    try {
      this.socket.write(Buffer.from([0x88, 0x00]));
      this.socket.end();
    } catch {
      // ignore
    }
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    this._processBuffer();
  }

  _processBuffer() {
    while (this.buffer.length >= 2) {
      const firstByte = this.buffer[0];
      const secondByte = this.buffer[1];

      const fin = (firstByte & 0x80) !== 0;
      const opcode = firstByte & 0x0f;
      const masked = (secondByte & 0x80) !== 0;
      let payloadLen = secondByte & 0x7f;
      let headerLen = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) {
          return;
        }
        payloadLen = this.buffer.readUInt16BE(2);
        headerLen = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) {
          return;
        }
        payloadLen = Number(this.buffer.readBigUInt64BE(2));
        headerLen = 10;
      }

      const maskLen = masked ? 4 : 0;
      const totalFrameLen = headerLen + maskLen + payloadLen;

      if (this.buffer.length < totalFrameLen) {
        return;
      }

      const mask = masked ? this.buffer.subarray(headerLen, headerLen + 4) : null;
      const payload = Buffer.from(this.buffer.subarray(headerLen + maskLen, totalFrameLen));

      if (masked && mask) {
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] ^= mask[i % 4];
        }
      }

      // 截断已处理的缓冲区
      this.buffer = this.buffer.subarray(totalFrameLen);

      // 处理控制帧
      if (opcode === 0x08) {
        this.close();
        return;
      }

      if (opcode === 0x09) {
        // Ping -> 回复 Pong
        if (this.alive && !this.socket.destroyed) {
          this.socket.write(encodeWsFrame(payload, 0x0a));
        }
        continue;
      }

      if (opcode === 0x0a) {
        // Pong 忽略
        continue;
      }

      // 处理数据帧与分片重组 (0x01 文本, 0x02 二进制, 0x00 续帧)
      if (opcode !== 0x00) {
        this.fragmentOpcode = opcode;
        this.fragments = [payload];
      } else {
        this.fragments.push(payload);
      }

      if (fin) {
        const fullPayload = Buffer.concat(this.fragments);
        const msgOpcode = this.fragmentOpcode;
        this.fragments = [];
        this.fragmentOpcode = null;

        if (msgOpcode === 0x01) {
          const text = fullPayload.toString("utf8");
          this.emit("message", text);
        } else if (msgOpcode === 0x02) {
          this.emit("binary", fullPayload);
        }
      }
    }
  }
}

export class TinyWsServer extends EventEmitter {
  constructor(httpServer) {
    super();
    this.httpServer = httpServer;
    this.clients = new Set();

    httpServer.on("upgrade", (req, socket, head) => {
      this._handleUpgrade(req, socket, head);
    });
  }

  _handleUpgrade(req, socket, head) {
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }

    const acceptKey = crypto
      .createHash("sha1")
      .update(key + WS_MAGIC_STRING)
      .digest("base64");

    const responseHeaders = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${acceptKey}`,
      "\r\n"
    ];

    socket.write(responseHeaders.join("\r\n"));

    const client = new WsConnection(socket);
    this.clients.add(client);

    client.on("close", () => {
      this.clients.delete(client);
      this.emit("disconnection", client);
    });

    this.emit("connection", client);

    if (head && head.length > 0) {
      client._onData(head);
    }
  }

  broadcast(message) {
    for (const client of this.clients) {
      client.send(message);
    }
  }

  close() {
    for (const client of this.clients) {
      client.close();
    }
    this.clients.clear();
  }
}
