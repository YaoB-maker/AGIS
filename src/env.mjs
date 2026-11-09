// 极简 .env 加载器：只读 .env.local，不覆盖已有环境变量。
// 存在的理由：API key 不能进源码、不能进报告，只能躺在本地一个被忽略的文件里。

import fs from "node:fs";
import path from "node:path";

export function loadEnv(file = path.resolve(".env.local")) {
  if (!fs.existsSync(file)) return {};
  const loaded = {};
  const text = fs.readFileSync(file, "utf8");
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    // 去掉可能的引号
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!key) continue;
    loaded[key] = val;
    if (!process.env[key]) process.env[key] = val;
  }
  return loaded;
}
