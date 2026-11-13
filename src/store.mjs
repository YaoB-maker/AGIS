// 运行状态的落地方式：一个 run 一个目录，一棵 JSON 树。
// 不用数据库——坏了直接删目录，人也能看懂，出事时能手工回滚。

import fs from "node:fs";
import path from "node:path";

export const RUNS_DIR = path.resolve(process.cwd(), "runs");

/** 建一个 run 目录，返回上下文。 */
export function createRun({ goal, adapter, concurrency, cwd = process.cwd() }) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const id = `${stamp}-${Math.random().toString(36).slice(2, 6)}`;
  const dir = path.join(path.resolve(cwd, 'runs'), id);
  fs.mkdirSync(path.join(dir, "tasks"), { recursive: true });
  const meta = {
    runId: id,
    goal,
    adapter,
    concurrency,
    cwd: path.resolve(cwd),
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };
  writeJson(path.join(dir, "meta.json"), meta);
  return { id, dir, meta };
}

export function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + ".tmp-" + process.pid;
  try {
    fs.writeFileSync(temp, JSON.stringify(obj, null, 2), "utf8");
    for(let attempt=0;;attempt++){
      try { fs.renameSync(temp,file);break; }
      catch(error){
        if(!['EPERM','EACCES','EBUSY'].includes(error.code)||attempt>=5)throw error;
        // Windows readers / scanners can briefly deny replacing a shared file.
        // Keep the old record intact, retry for at most 155ms, then report failure.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5*2**attempt);
      }
    }
  } catch(error) {
    try{fs.rmSync(temp,{force:true});}catch{}
    throw error;
  }
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** 把计划的原始文本也留一份，方便事后查规划是不是跑偏了。 */
export function writeRaw(run, name, text) {
  fs.writeFileSync(path.join(run.dir, name), text, "utf8");
}

export function listRuns() {
  if (!fs.existsSync(RUNS_DIR)) return [];
  return fs
    .readdirSync(RUNS_DIR)
    .filter((n) => fs.statSync(path.join(RUNS_DIR, n)).isDirectory())
    .sort()
    .reverse();
}
