import path from 'node:path';
import fs from 'node:fs';
import { makeTask } from './contract.mjs';

export const MAX_TASKS = 4;

// 模型提出范围，主机校验范围；不把缺失路径默认为整个项目。
export function prepareTaskPlan(specs, { cwd, allowedAdapters, maxBudgetMs = 180000 } = {}) {
  if (!Array.isArray(specs) || !specs.length || specs.length > MAX_TASKS) throw new Error('任务计划必须包含 1–4 项任务');
  const root = path.resolve(cwd || process.cwd());
  const ids = new Set();
  const ranges = [];
  return specs.map(spec => {
    if (!spec || typeof spec !== 'object') throw new Error('任务契约必须是对象');
    const requestedBudget = Number(spec.budgetMs);
    const budget = Number.isFinite(requestedBudget) && requestedBudget > 0 ? Math.min(requestedBudget,maxBudgetMs) : maxBudgetMs;
    const task = makeTask({ ...spec, cwd:root, attempt:1, budgetMs:budget });
    if (/-r\d+$/.test(task.id)) throw new Error('原始任务 ID 不得使用自动重试后缀');
    if (task.id.length > 29) throw new Error('主控任务 ID 最多 29 个字符，为自动重试预留空间');
    if (ids.has(task.id)) throw new Error(`任务 ID 重复：${task.id}`);
    ids.add(task.id);
    const normalized=[];
    for (const value of task.allowedPaths) {
      const raw = value.replace(/\\/g,'/');
      if (path.posix.isAbsolute(raw) || path.win32.isAbsolute(value) || raw.split('/').includes('..') || raw.includes('\0') || /^[a-z]:/i.test(raw)) throw new Error(`任务路径必须在工作目录内：${value}`);
      const rel=path.posix.normalize(raw).replace(/\/$/,'') || '.';
      normalized.push(rel);
      // 已存在的路径（包括父目录）也不能通过符号链接指向项目外。
      let candidate = path.resolve(root,rel.split('*')[0] || '.');
      while (!fs.existsSync(candidate) && candidate !== path.dirname(candidate)) candidate = path.dirname(candidate);
      if (fs.existsSync(root) && fs.existsSync(candidate)) {
        const realRoot = fs.realpathSync(root);
        const relative = path.relative(realRoot,fs.realpathSync(candidate));
        if (relative === '..' || relative.startsWith('..'+path.sep) || path.isAbsolute(relative)) throw new Error(`任务路径通过链接越界：${value}`);
      }
      const prefix = rel.replace(/^\.\//,'').replace(/\/$/,'').split('*')[0].replace(/\/$/,'') || '.';
      for (const previous of ranges) {
        if (previous.id === task.id) continue;
        const a=prefix.toLowerCase(),b=previous.prefix.toLowerCase();
        if (a==='.'||b==='.'||a===b||a.startsWith(b+'/')||b.startsWith(a+'/')||((rel.includes('*')||previous.wildcard)&&(a.startsWith(b)||b.startsWith(a)))) throw new Error(`并行任务改动范围重叠：${previous.id} / ${task.id}，请合并任务`);
      }
      ranges.push({id:task.id,prefix,wildcard:rel.includes('*')});
    }
    task.allowedPaths=normalized;
    if (spec.adapterId) {
      if (typeof spec.adapterId !== 'string' || (allowedAdapters && !allowedAdapters.includes(spec.adapterId))) throw new Error(`不可用的执行器：${spec.adapterId}`);
      task.adapterId = spec.adapterId;
    }
    return task;
  });
}
