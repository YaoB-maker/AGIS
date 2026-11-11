import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { spawnManaged } from './process.mjs';

function safePath(value) {
  if (typeof value !== 'string' || !value || /[\x00-\x1f]/.test(value)) throw new Error('Invalid preview path 路径');
  const full = path.resolve(value), root = path.parse(full).root;
  if (full.startsWith('\\\\') || full.slice(root.length).includes(':')) throw new Error('Invalid path / ADS 路径');
  let cursor = root;
  for (const part of full.slice(root.length).split(path.sep).filter(Boolean)) {
    if (/[. ]$/.test(part)) throw new Error('Invalid path alias');
    cursor = path.join(cursor, part);
    const stat = fs.lstatSync(cursor);
    if (stat.isSymbolicLink() || stat.isFile() && stat.nlink !== 1) throw new Error('Preview entry 禁止 link 链接');
  }
  return fs.realpathSync.native(full);
}

function localEntry(cwd, filename) {
  if (typeof filename !== 'string' || filename.split(/[\\/]/).includes('..')) throw new Error('Preview entry 入口路径越界');
  const lexical = path.resolve(cwd, filename), rel = path.relative(cwd, lexical);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) || rel.split(path.sep).some(p => /^\.(?:git|agis)$/i.test(p))) throw new Error('Preview command entry outside workspace 入口路径越界');
  const full = safePath(lexical);
  if (!fs.statSync(full).isFile()) throw new Error('Preview entry 必须是文件');
  return full;
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
  return port;
}

function ready(port) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: 200, agent: false }, res => {
      res.resume(); resolve(res.statusCode >= 200 && res.statusCode < 300);
    });
    req.once('timeout', () => req.destroy()); req.once('error', () => resolve(false));
  });
}

/** Owns child lifetimes; no shell, eval, external entrypoint, or running-before-HTTP state. */
export function createPreviewManager() {
  const entries = new Map(); let closing = false;
  const view = item => ({ key: item.key, url: item.url, status: item.status, pid: item.child?.pid ?? null });
  async function terminate(item) {
    if (!item.child) return;
    await item.child.stop();
    const end = await item.child.managedClose;
    if (end.stopError) throw new Error(end.stopError);
  }
  async function boot(item, cwd, command, args, env) {
    try {
      const port = await freePort(); item.url = `http://127.0.0.1:${port}`;
      if (item.cancelled || closing) throw new Error('Preview stopped / 已关闭');
      item.child = spawnManaged(command, args, {
        cwd, shell: false, windowsHide: true, stdio: 'ignore',
        env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:NODE_OPTIONS|NODE_PATH)$/i.test(k))), ...env, PORT: String(port), HOST: '127.0.0.1' },
      });
      let ended = null;
      item.child.managedClose.then(end => { ended = end; if (item.status === 'running') item.status = 'failed'; });
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (item.cancelled || closing) throw new Error('Preview stopped / 已关闭');
        if (ended) throw new Error(`Preview exited before readiness 退出: ${ended.error || ended.code}`);
        if (await ready(port)) {
          if (item.cancelled || closing) throw new Error('Preview stopped / 已关闭');
          if (ended || item.child.exitCode !== null || item.child.signalCode !== null) throw new Error('Preview exited before readiness 退出');
          item.status = 'running'; return view(item);
        }
        await delay(40);
      }
      throw new Error('Preview HTTP readiness timeout 未就绪');
    } catch (e) {
      await terminate(item);
      item.status = item.cancelled ? 'stopped' : 'failed';
      throw e;
    }
  }
  return {
    async start({ key, cwd, command, args, env = {} }) {
      if (closing) throw new Error('Preview manager 已关闭');
      if (typeof key !== 'string' || !key.trim()) throw new Error('Invalid preview key');
      if (entries.has(key) && ['starting', 'running', 'stopping'].includes(entries.get(key).status)) throw new Error('Preview key already active 重复');
      if (!Array.isArray(args) || args.some(a => typeof a !== 'string' || a.includes('\0'))) throw new Error('Invalid preview args');
      cwd = safePath(cwd);
      if (!fs.statSync(cwd).isDirectory()) throw new Error('Preview cwd 必须是工作区目录');
      if (!env || typeof env !== 'object' || Array.isArray(env) || Object.entries(env).some(([k,v]) => /^(?:NODE_OPTIONS|NODE_PATH)$/i.test(k) || typeof v !== 'string' || /[=\0]/.test(k) || v.includes('\0'))) throw new Error('Invalid preview env / NODE_OPTIONS');
      if (command === 'node' || command === process.execPath) {
        if (!args[0] || args[0].startsWith('-')) throw new Error('Node preview requires a local entry 入口; options/eval 禁止');
        command = process.execPath; args = [localEntry(cwd, args[0]), ...args.slice(1)];
      } else {
        if (typeof command !== 'string' || !command || /\.(?:cmd|bat|ps1)$/i.test(command)) throw new Error('Invalid preview command 程序');
        command = localEntry(cwd, command);
      }
      const item = { key, status: 'starting', url: null, cancelled: false, child: null, promise: null };
      entries.set(key, item);
      item.promise = boot(item, cwd, command, args, env);
      return await item.promise;
    },
    async stop(key) {
      const item = entries.get(key);
      if (!item) return null;
      item.cancelled = true;
      if (['starting', 'running'].includes(item.status)) item.status = 'stopping';
      await terminate(item);
      await item.promise.catch(() => {});
      item.status = 'stopped'; return view(item);
    },
    async close() {
      closing = true;
      const results = await Promise.allSettled([...entries.keys()].map(key => this.stop(key)));
      const errors = results.filter(r => r.status === 'rejected').map(r => r.reason);
      if (errors.length) throw new AggregateError(errors, 'Preview cleanup failed');
    },
    list() { return [...entries.values()].map(view); },
  };
}
