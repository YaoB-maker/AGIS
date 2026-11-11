import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

import { getLoginStartup, setLoginStartup } from '../src/project-startup.mjs';

function fixture(t, name = 'project') {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-login-startup-'));
  t.after(() => {
    const target = path.resolve(temp);
    assert.equal(path.dirname(target), path.resolve(os.tmpdir()));
    assert.ok(path.basename(target).startsWith('agis-login-startup-'));
    fs.rmSync(target, { recursive: true, force: true });
  });
  const cwd = path.join(temp, name), startupDirectory = path.join(temp, 'Startup');
  fs.mkdirSync(cwd); fs.mkdirSync(startupDirectory);
  const launcher = path.join(cwd, 'launch-agis.ps1'); fs.writeFileSync(launcher, '# fixture only; never execute\n');
  return { temp, cwd, launcher, startupDirectory, options: { cwd, startupDirectory, platform: 'win32' } };
}
// File symlinks require an OS privilege on some Windows machines; directory
// junctions and hard links below remain real. Simulate only lstat at that boundary.
function fileLink(t, target, link) {
  try { fs.symlinkSync(target, link, 'file'); }
  catch (error) {
    if (error.code !== 'EPERM') throw error;
    fs.copyFileSync(target, link);
    const original = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', function(file, ...args) {
      const stat = original.call(this, file, ...args);
      if (path.resolve(String(file)) === path.resolve(link)) stat.isSymbolicLink = () => true;
      return stat;
    });
  }
}

function decodeVbs(file) {
  const bytes = fs.readFileSync(file);
  assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe]);
  return bytes.subarray(2).toString('utf16le');
}

// No filesystem or process work is supported outside Windows.
test('non-Windows returns a synchronous unsupported result without touching paths', () => {
  const options = { cwd: 'must-not-touch', startupDirectory: 'must-not-touch', platform: 'linux' };
  assert.deepEqual(getLoginStartup(options), { supported: false, enabled: false });
  assert.deepEqual(setLoginStartup({ ...options, enabled: true }), { supported: false, enabled: false });
});

test('status is disabled by default, read only, and identifies only this cwd hash', t => {
  const f = fixture(t), before = fs.readdirSync(f.startupDirectory);
  const result = getLoginStartup(f.options);
  assert.equal(result.supported, true); assert.equal(result.enabled, false);
  assert.equal(path.dirname(result.path), f.startupDirectory);
  assert.match(path.basename(result.path), /^AGIS-[a-f0-9]+\.vbs$/);
  assert.deepEqual(fs.readdirSync(f.startupDirectory), before);
  assert.equal(getLoginStartup(f.options).path, result.path);
  const other = path.join(f.temp, 'other'); fs.mkdirSync(other);
  assert.notEqual(getLoginStartup({ ...f.options, cwd: other }).path, result.path);
});

test('enabling writes only a Unicode background PowerShell launcher with safe quoting', t => {
  const f = fixture(t, "中文 空间 O'Brien & (dev) $value `safe` !semi;");
  const result = setLoginStartup({ ...f.options, enabled: true });
  assert.deepEqual(result, { supported: true, enabled: true, path: getLoginStartup(f.options).path });
  const script = decodeVbs(result.path);
  const canonicalLauncher = path.join(fs.realpathSync.native(f.cwd), 'launch-agis.ps1');
  const runLine = script.split(/\r?\n/).find(line => /\.Run /.test(line));
  assert.equal(runLine, 'shell.Run "powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""' + canonicalLauncher + '"" -NoOpen", 0, False');
  assert.match(script, /Set shell = CreateObject\("WScript\.Shell"\)/);
  assert.ok(!/cmd\.exe|-Command|Invoke-Expression|Start-Process/.test(script));
  assert.deepEqual(fs.readdirSync(f.startupDirectory), [path.basename(result.path)]);
});

test('enable and disable are idempotent and leave every other startup entry intact', t => {
  const f = fixture(t), foreign = path.join(f.startupDirectory, 'AGIS-other.vbs'); fs.writeFileSync(foreign, 'foreign');
  const a = setLoginStartup({ ...f.options, enabled: true }), bytes = fs.readFileSync(a.path);
  const stamp = fs.statSync(a.path).mtimeMs;
  assert.deepEqual(setLoginStartup({ ...f.options, enabled: true }), a);
  assert.deepEqual(fs.readFileSync(a.path), bytes); assert.equal(fs.statSync(a.path).mtimeMs, stamp);
  assert.deepEqual(setLoginStartup({ ...f.options, enabled: false }), { ...a, enabled: false });
  assert.deepEqual(setLoginStartup({ ...f.options, enabled: false }), { ...a, enabled: false });
  assert.equal(getLoginStartup(f.options).enabled, false);
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'foreign');
});

test('default Startup uses only the supplied temporary APPDATA and get never creates directories', t => {
  const f = fixture(t), old = process.env.APPDATA, appdata = path.join(f.temp, 'appdata');
  process.env.APPDATA = appdata;
  t.after(() => { if (old === undefined) delete process.env.APPDATA; else process.env.APPDATA = old; });
  const options = { cwd: f.cwd, platform: 'win32' };
  const status = getLoginStartup(options);
  assert.equal(path.dirname(status.path), path.join(appdata, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'));
  assert.equal(fs.existsSync(appdata), false);
  assert.equal(setLoginStartup({ ...options, enabled: false }).enabled, false);
  assert.equal(fs.existsSync(appdata), false);
  assert.equal(setLoginStartup({ ...options, enabled: true }).enabled, true);
  assert.equal(getLoginStartup(options).enabled, true);
});

for (const content of ['unrelated application', '\uFEFF\' AGIS login startup v1\r\nmalicious.Run "other.exe"']) {
  test('conflicting file is never treated as enabled, replaced or deleted: ' + JSON.stringify(content.slice(0, 16)), t => {
    const f = fixture(t), file = getLoginStartup(f.options).path;
    fs.writeFileSync(file, content);
    assert.equal(getLoginStartup(f.options).enabled, false);
    for (const enabled of [true, false]) {
      assert.throws(() => setLoginStartup({ ...f.options, enabled }), /conflict|冲突|own|本程序/i);
      assert.equal(fs.readFileSync(file, 'utf8'), content);
    }
  });
}

test('even a modified own script cannot be overwritten or deleted', t => {
  const f = fixture(t), file = setLoginStartup({ ...f.options, enabled: true }).path;
  fs.appendFileSync(file, Buffer.from('\r\n\' changed\r\n', 'utf16le'));
  const changed = fs.readFileSync(file);
  assert.equal(getLoginStartup(f.options).enabled, false);
  for (const enabled of [true, false]) assert.throws(() => setLoginStartup({ ...f.options, enabled }), /conflict|冲突|own|本程序/i);
  assert.deepEqual(fs.readFileSync(file), changed);
});

test('a valid script copied from another project is a conflict at this hash', t => {
  const f = fixture(t), other = path.join(f.temp, 'other'); fs.mkdirSync(other); fs.writeFileSync(path.join(other, 'launch-agis.ps1'), '# local');
  const own = getLoginStartup(f.options).path;
  const otherFile = setLoginStartup({ ...f.options, cwd: other, enabled: true }).path;
  fs.copyFileSync(otherFile, own);
  assert.equal(getLoginStartup(f.options).enabled, false);
  assert.throws(() => setLoginStartup({ ...f.options, enabled: false }), /conflict|冲突|own|本程序/i);
  assert.equal(fs.existsSync(otherFile), true); assert.equal(fs.existsSync(own), true);
});

for (const kind of ['cwd', 'cwd ancestor', 'launcher', 'Startup', 'Startup ancestor', 'startup file']) {
  test('all entry points refuse linked ' + kind, t => {
    const f = fixture(t), options = { ...f.options }, directoryType = process.platform === 'win32' ? 'junction' : 'dir';
    if (kind === 'cwd') { const alias = path.join(f.temp, 'alias'); fs.symlinkSync(f.cwd, alias, directoryType); options.cwd = alias; }
    if (kind === 'cwd ancestor') { const alias = path.join(f.temp, 'alias'); fs.symlinkSync(f.temp, alias, directoryType); options.cwd = path.join(alias, 'project'); }
    if (kind === 'launcher') { const real = path.join(f.temp, 'real.ps1'); fs.renameSync(f.launcher, real); fileLink(t, real, f.launcher); }
    if (kind === 'Startup') { const alias = path.join(f.temp, 'alias'); fs.symlinkSync(f.startupDirectory, alias, directoryType); options.startupDirectory = alias; }
    if (kind === 'Startup ancestor') { const alias = path.join(f.temp, 'alias'); fs.symlinkSync(f.temp, alias, directoryType); options.startupDirectory = path.join(alias, 'Startup'); }
    if (kind === 'startup file') { const file = getLoginStartup(f.options).path; fileLink(t, f.launcher, file); }
    assert.throws(() => getLoginStartup(options), /link|链接/i);
    for (const enabled of [true, false]) assert.throws(() => setLoginStartup({ ...options, enabled }), /link|链接/i);
    assert.equal(fs.readFileSync(f.launcher, 'utf8'), '# fixture only; never execute\n');
  });
}

test('hard-linked launcher and startup files are refused without changing shared content', t => {
  const f = fixture(t), duplicate = path.join(f.temp, 'launcher-hardlink'); fs.linkSync(f.launcher, duplicate);
  assert.throws(() => setLoginStartup({ ...f.options, enabled: true }), /link|链接/i);
  fs.unlinkSync(duplicate);
  const file = getLoginStartup(f.options).path, foreign = path.join(f.temp, 'foreign.vbs'); fs.writeFileSync(foreign, 'foreign'); fs.linkSync(foreign, file);
  assert.throws(() => getLoginStartup(f.options), /link|链接/i);
  assert.throws(() => setLoginStartup({ ...f.options, enabled: false }), /link|链接/i);
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'foreign');
});

for (const suffix of ['" : CreateObject("WScript.Shell").Run "evil', '\r\nmalicious', '%COMSPEC%', ':stream', 'trailing.', 'trailing ']) {
  test('rejects unsafe Windows path syntax before configuration: ' + JSON.stringify(suffix), t => {
    const f = fixture(t);
    for (const field of ['cwd', 'startupDirectory']) {
      const options = { ...f.options, [field]: path.join(f.temp, suffix) };
      assert.throws(() => getLoginStartup(options), /path|路径|alias|字符/i);
      assert.throws(() => setLoginStartup({ ...options, enabled: true }), /path|路径|alias|字符/i);
    }
    assert.deepEqual(fs.readdirSync(f.startupDirectory), []);
  });
}

test('missing launcher prevents enabling but does not prevent status or cleanup', t => {
  const f = fixture(t), file = setLoginStartup({ ...f.options, enabled: true }).path;
  fs.unlinkSync(f.launcher);
  assert.equal(getLoginStartup(f.options).enabled, true);
  assert.throws(() => setLoginStartup({ ...f.options, enabled: true }), /launch|启动|文件/i);
  assert.equal(setLoginStartup({ ...f.options, enabled: false }).enabled, false);
  assert.equal(fs.existsSync(file), false);
});

test('configuration never starts a process and rejects non-boolean enabled values', t => {
  const f = fixture(t), calls = [];
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']) t.mock.method(childProcess, name, () => { calls.push(name); throw new Error('must not execute'); });
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  for (const enabled of [undefined, null, 0, 1, 'false', {}]) assert.throws(() => setLoginStartup({ ...f.options, enabled }), /enabled|boolean|布尔/i);
  assert.equal(getLoginStartup(f.options).enabled, false);
  assert.equal(setLoginStartup({ ...f.options, enabled: true }).enabled, true);
  assert.equal(setLoginStartup({ ...f.options, enabled: false }).enabled, false);
  assert.deepEqual(calls, []);
});

for (const separator of ['\u0085', '\u2028', '\u2029']) {
  test('Unicode line separators cannot enter generated VBS: ' + separator.charCodeAt(0).toString(16), t => {
    const f = fixture(t, 'unsafe' + separator + 'line');
    assert.throws(() => getLoginStartup(f.options), /path|路径|字符/i);
    assert.throws(() => setLoginStartup({ ...f.options, enabled: true }), /path|路径|字符/i);
    assert.deepEqual(fs.readdirSync(f.startupDirectory), []);
  });
}

test('exclusive enable preserves a conflicting file inserted after the status check', t => {
  const f = fixture(t), file = getLoginStartup(f.options).path, original = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', function(target, data, options) {
    if (path.resolve(String(target)) === file) original.call(this, file, 'concurrent foreign entry');
    return original.call(this, target, data, options);
  });
  assert.throws(() => setLoginStartup({ ...f.options, enabled: true }), /conflict|冲突|own|本程序/i);
  assert.equal(fs.readFileSync(file, 'utf8'), 'concurrent foreign entry');
});

test('path normalization cannot erase an unchecked linked or parent component', t => {
  const f = fixture(t);
  for (const field of ['cwd', 'startupDirectory']) {
    const base = f.options[field], aliased = base + path.sep + '..' + path.sep + path.basename(base);
    assert.throws(() => getLoginStartup({ ...f.options, [field]: aliased }), /path|路径|alias/i);
    assert.throws(() => setLoginStartup({ ...f.options, [field]: aliased, enabled: true }), /path|路径|alias/i);
  }
});
