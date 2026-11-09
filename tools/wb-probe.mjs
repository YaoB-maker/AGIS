// WorkBuddy 本地 IPC 探针
// 目的：验证能否通过它的命名管道 + ticket 建立 Local RPC 握手。
// 只做握手和只读调用，绝不发 prompt——先确认通道通不通，再谈能不能派活。

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const ENDPOINT_FILE = path.join(os.homedir(), ".workbuddy", "wbipc", "endpoint.json");
const PROTOCOL_VERSION = "1.0";
const TIMEOUT_MS = 8000;

function log(...a) {
  console.log(...a);
}

function main() {
  if (!fs.existsSync(ENDPOINT_FILE)) {
    console.error("找不到 endpoint.json，WorkBuddy 可能没在运行");
    process.exit(1);
  }
  const ep = JSON.parse(fs.readFileSync(ENDPOINT_FILE, "utf8"));
  log("端点:", ep.endpoint);
  log("ticket 长度:", String(ep.ticket || "").length);

  const sock = net.connect(ep.endpoint);
  let buf = "";
  const pending = new Map();
  let seq = 0;

  const done = (code) => {
    try {
      sock.destroy();
    } catch {
      /* ignore */
    }
    process.exit(code);
  };

  const timer = setTimeout(() => {
    log("超时：没有收到任何响应");
    done(2);
  }, TIMEOUT_MS);

  const send = (msg) => {
    sock.write(JSON.stringify(msg));
  };

  const invoke = (channel, args = []) => {
    const requestId = `probe:${++seq}`;
    return new Promise((resolve, reject) => {
      pending.set(requestId, { resolve, reject });
      send({ type: "wb:invoke:request", requestId, channel, context: undefined, args });
      setTimeout(() => {
        if (pending.has(requestId)) {
          pending.delete(requestId);
          reject(new Error(`invoke 超时: ${channel}`));
        }
      }, 5000);
    });
  };

  sock.on("connect", () => {
    log("✓ 管道已连接");
    const requestId = `hs:${++seq}`;
    pending.set(requestId, {
      resolve: (v) => {
        log("✓ 握手成功:", JSON.stringify(v).slice(0, 300));
        clearTimeout(timer);
        probe();
      },
      reject: (e) => {
        log("✗ 握手被拒:", e.message);
        done(3);
      },
    });
    send({ type: "wb:handshake:request", requestId, protocolVersion: PROTOCOL_VERSION });
  });

  sock.on("data", (d) => {
    buf += d.toString("utf8");
    // 管道可能一次推多条 JSON，按换行或直接 parse 尝试
    let idx;
    while ((idx = buf.indexOf("}")) !== -1) {
      const candidate = buf.slice(0, idx + 1);
      let msg;
      try {
        msg = JSON.parse(candidate);
      } catch {
        break;
      }
      buf = buf.slice(idx + 1);
      handle(msg);
    }
  });

  function handle(msg) {
    if (msg.type === "wb:handshake:response" || msg.type === "wb:invoke:response") {
      const p = pending.get(msg.requestId);
      if (!p) return;
      pending.delete(msg.requestId);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result ?? msg);
    } else if (msg.type === "wb:event") {
      log("← 事件:", msg.event);
    }
  }

  sock.on("error", (e) => {
    log("✗ 连接错误:", e.message);
    done(4);
  });

  async function probe() {
    // 只读探测：先看 config / account 这类低风险命名空间
    const tries = [
      ["wb:config:get", []],
      ["wb:account:get", []],
      ["wb:conversations:list", []],
    ];
    for (const [channel, args] of tries) {
      try {
        const r = await invoke(channel, args);
        log(`✓ ${channel} ->`, JSON.stringify(r).slice(0, 200));
      } catch (e) {
        log(`✗ ${channel} -> ${e.message}`);
      }
    }
    done(0);
  }
}

main();
