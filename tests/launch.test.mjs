import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = path.join(root, 'agis.mjs');
function run(args, options = {}) {
  return new Promise((resolve, reject) => {
    const { bin = process.execPath, ...spawnOptions } = options;
    const child = spawn(bin, args, { cwd: root, windowsHide: true, ...spawnOptions });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`launcher timed out: ${stdout} ${stderr}`)); }, 30000);
    child.stdout.on('data', x => stdout += x);
    child.stderr.on('data', x => stderr += x);
    child.on('error', reject);
    child.stdin.end();
    // A detached Windows service can retain inherited pipe handles after PowerShell exits.
    // Observe the launcher's exit, then release our own pipes rather than wait for the service.
    child.on('exit', code => {
      clearTimeout(timer);
      setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); resolve({ code, stdout, stderr }); }, 50);
    });
  });
}
async function fixture(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return server.address().port;
}
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-launch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function identityFixture(overrides = {}) {
  return {
    app: 'agis',
    version: 1,
    protocolVersion: 1,
    appVersion: '0.1.0',
    buildId: 'source-test',
    workspace: root,
    workbenchRoot: root,
    startupInstance: 'startup-test',
    ...overrides,
  };
}

test('web reuses only a GET identity response identifying agis, then exits', async t => {
  let requests = 0;
  const port = await fixture(t, (req, res) => {
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/api/identity');
    requests++;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(identityFixture()));
  });
  const result = await run([cli, 'web', '--port', String(port), '--no-open']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(requests, 1);
  assert.match(result.stdout, /AGIS/);
});

test('Windows launcher starts hidden service in a spaced path, reuses it, and rejects other identities', { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
  const dir = path.join(temp(t), 'AGIS 中文 workspace');
  fs.mkdirSync(dir);
  fs.copyFileSync(path.join(root, 'launch-agis.ps1'), path.join(dir, 'launch-agis.ps1'));
  fs.copyFileSync(cli, path.join(dir, 'agis.mjs'));
  fs.cpSync(path.join(root, 'src'), path.join(dir, 'src'), { recursive: true });
  const hermesRoot = path.join(dir, 'hermes');
  fs.mkdirSync(path.join(hermesRoot, 'hermes-agent'), { recursive: true });
  fs.writeFileSync(path.join(hermesRoot, 'hermes-agent', 'run_agent.py'), '# test fixture');
  const env = { ...process.env, AGIS_HERMES_ROOT: hermesRoot, AGIS_HERMES_PYTHON: process.execPath, AGIS_MAIN_AGENT: 'hermes' };
  const reserve = http.createServer();
  await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  const args = ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'launch-agis.ps1'), '-NoOpen', '-Port', String(port)];
  const pidFile = path.join(dir, '.agis', `web-${port}.pid`);
  try {
    const first = await run(args, { bin: 'powershell.exe', env });
    assert.equal(first.code, 0, first.stdout + first.stderr);
    const identity = await (await fetch(`http://127.0.0.1:${port}/api/identity`)).json();
    assert.equal(identity.app, 'agis');
    const pid = fs.readFileSync(pidFile, 'utf8').trim();
    const second = await run(args, { bin: 'powershell.exe', env });
    assert.equal(second.code, 0, second.stdout + second.stderr);
    assert.match(second.stdout, /Reusing AGIS/);
    assert.equal(fs.readFileSync(pidFile, 'utf8').trim(), pid);
    const otherPort = await fixture(t, (req, res) => res.end('{"app":"other"}'));
    const conflict = await run([...args.slice(0, -1), String(otherPort)], { bin: 'powershell.exe', env });
    assert.notEqual(conflict.code, 0);
    assert.match(conflict.stderr, /occupied.*app=agis/);
    const wrongWorkspacePort = await fixture(t, (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(identityFixture({workspace:path.join(dir, 'other-workspace'),workbenchRoot:dir})));
    });
    const wrongWorkspace = await run([...args.slice(0, -1), String(wrongWorkspacePort)], { bin: 'powershell.exe', env });
    assert.notEqual(wrongWorkspace.code, 0);
    assert.match(wrongWorkspace.stderr, /occupied.*workspace=/);
  } finally {
    if (fs.existsSync(pidFile)) {
      try { process.kill(Number(fs.readFileSync(pidFile, 'utf8').trim())); } catch { /* already stopped */ }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
});

for (const [name, status, body] of [
  ['other app', 200, '{"app":"other"}'],
  ['HTML', 200, '<html>AGIS</html>'],
  ['failed identity', 404, '{"app":"agis"}'],
  ['redirect', 302, '{"app":"agis"}'],
  ['legacy identity', 200, JSON.stringify({app:'agis',version:1,workspace:root,workbenchRoot:root})],
]) {
  test(`web rejects occupied port: ${name}`, async t => {
    const port = await fixture(t, (req, res) => { res.writeHead(status); res.end(body); });
    const result = await run([cli, 'web', '--port', String(port), '--no-open']);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /端口.*app=agis/);
  });
}

test('web rejects invalid port instead of silently opening the default', async () => {
  const result = await run([cli, 'web', '--port', '0', '--no-open']);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /端口/);
});

test('web rejects an identity endpoint that never answers within the timeout', async t => {
  const port = await fixture(t, () => {});
  const result = await run([cli, 'web', '--port', String(port), '--no-open']);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /端口.*app=agis/);
});

test('launch-check checks configured Hermes runtime paths without running it', async t => {
  const dir = temp(t);
  const source = path.join(dir, 'hermes-agent');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'run_agent.py'), '# test fixture');
  const env = { ...process.env, AGIS_HERMES_ROOT: dir, AGIS_HERMES_PYTHON: process.execPath, AGIS_MAIN_AGENT: 'hermes' };
  const good = await run([cli, 'launch-check'], { env });
  assert.equal(good.code, 0, good.stderr);
  assert.equal(JSON.parse(good.stdout).ok, true);
  const bad = await run([cli, 'launch-check'], { env: { ...env, AGIS_HERMES_PYTHON: path.join(dir, 'missing.exe') } });
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /AGIS_HERMES_PYTHON/);
  const missingSource = await run([cli, 'launch-check'], { env: { ...env, AGIS_HERMES_ROOT: path.join(dir, 'missing') } });
  assert.notEqual(missingSource.code, 0);
  assert.match(missingSource.stderr, /AGIS_HERMES_ROOT/);
});

test('doctor includes routing inventory without claiming an actual model call', async t => {
  const requests=[];
  const port=await fixture(t,(req,res)=>{
    requests.push({method:req.method,url:req.url});
    res.setHeader('Content-Type','application/json');
    if(req.url==='/v1/models'){
      res.end(JSON.stringify({data:[{
        id:'auto/writer-b',owned_by:'writer-provider',tool_call:true,structured_output:true,
      }]}));
      return;
    }
    if(req.url==='/v1/magpie/quotas'){
      res.end(JSON.stringify({data:[{
        provider:'writer-provider',kind:'credits',accountId:'raw-account-must-not-print',
        windows:[{name:'credits',unit:'credits',remaining:12}],
      }]}));
      return;
    }
    res.statusCode=404;
    res.end('{"error":"not found"}');
  });
  const result=await run([cli,'doctor'],{
    env:{...process.env,MAGPIE_URL:`http://127.0.0.1:${port}`,MAGPIE_KEY:'private-key'},
  });
  assert.equal(result.code,0,result.stderr);
  assert.match(result.stdout,/Agent 接力/);
  assert.match(result.stdout,/积分优先/);
  assert.match(result.stdout,/实际调用.*另行/);
  assert.doesNotMatch(result.stdout,/raw-account-must-not-print|private-key/);
  assert.ok(requests.length>=2);
  assert.ok(requests.every(request=>request.method==='GET'));
  assert.deepEqual(requests.map(request=>request.url).sort(),['/v1/magpie/quotas','/v1/models']);
});

test('demo closes metadata and persists simulated verdicts with no network or model subprocess', async t => {
  const dir = temp(t);
  const guard = path.join(dir, 'guard.mjs');
  fs.writeFileSync(guard, `import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { ADAPTERS } from ${JSON.stringify(new URL('../src/adapters/registry.mjs', import.meta.url).href)};
const deny = () => { throw new Error('REAL MODEL OR NETWORK CALLED'); };
globalThis.fetch = deny;
for (const key of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']) cp[key] = deny;
syncBuiltinESMExports();
for (const adapter of ADAPTERS) if (adapter.id !== 'mock') adapter.run = deny;
`);
  for (const args of [['demo'], ['run', '模拟测试目标', '--adapter', 'mock'], ['plan', '模拟测试目标', '--adapter', 'mock']]) {
    const result = await run(['--import', pathToFileURL(guard).href, cli, ...args], { cwd: dir, env: { ...process.env, AGIS_PLANNER: 'claude', AGIS_VERIFIER: 'claude' } });
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /REAL MODEL OR NETWORK CALLED/);
  }
  const runs = fs.readdirSync(path.join(dir, 'runs'));
  assert.equal(runs.length, 2);
  for (const id of runs) {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'runs', id, 'meta.json')));
    assert.ok(meta.finishedAt);
    assert.equal(meta.simulated, true);
  }
  const demoDir = runs.map(id => path.join(dir, 'runs', id)).find(dir => JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'))).goal.includes('演示'));
  const meta = JSON.parse(fs.readFileSync(path.join(demoDir, 'meta.json')));
  assert.ok(meta.finishedAt);
  assert.equal(meta.simulated, true);
  for (const id of ['t1', 't2', 't2-r1']) {
    const verdict = JSON.parse(fs.readFileSync(path.join(demoDir, 'tasks', `${id}.verify.json`)));
    assert.equal(verdict.by, 'mock');
    assert.equal(verdict.simulated, true);
  }
  assert.match(fs.readFileSync(path.join(demoDir, 'report.md'), 'utf8'), /模拟/);
  assert.equal(fs.existsSync(path.join(dir, 'demo-workspace', 'notes.md')), false);
});
