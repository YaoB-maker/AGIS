import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('WebView2 client builds and validates its launch arguments', { skip: process.platform !== 'win32' }, t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-webview-client-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const output = path.join(temp, 'client');
  const checkFile = path.join(temp, 'launch-check.json');
  const userData = path.join(temp, 'profile');
  const build = spawnSync('powershell.exe', [
    '-NoLogo',
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', path.join(root, 'desktop', 'webview', 'build.ps1'),
    '-OutputDirectory', output,
  ], { cwd: root, encoding: 'utf8', timeout: 120_000 });

  assert.equal(build.status, 0, `${build.stdout}\n${build.stderr}`);
  assert.ok(fs.existsSync(path.join(output, 'AGIS.exe')));
  assert.ok(fs.existsSync(path.join(output, 'Microsoft.Web.WebView2.Core.dll')));
  assert.ok(fs.existsSync(path.join(output, 'Microsoft.Web.WebView2.WinForms.dll')));
  assert.ok(fs.existsSync(path.join(output, 'WebView2Loader.dll')));

  const check = spawnSync(path.join(output, 'AGIS.exe'), [
    '--check', checkFile,
    '--url', 'http://127.0.0.1:5180',
    '--agis-user-data', userData,
  ], { cwd: root, encoding: 'utf8', timeout: 15_000 });

  assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`);
  const report = JSON.parse(fs.readFileSync(checkFile, 'utf8'));
  assert.deepEqual(report, {
    url: 'http://127.0.0.1:5180',
    userData,
    smokeDirectory: null,
    ownedPid: null,
  });

  const ownedCheckFile = path.join(temp, 'owned-launch-check.json');
  const ownedCheck = spawnSync(path.join(output, 'AGIS.exe'), [
    '--check', ownedCheckFile,
    '--url', 'http://127.0.0.1:5180',
    '--agis-user-data', userData,
    '--owned-pid', '4242',
  ], { cwd: root, encoding: 'utf8', timeout: 15_000 });

  assert.equal(ownedCheck.status, 0, `${ownedCheck.stdout}\n${ownedCheck.stderr}`);
  assert.equal(JSON.parse(fs.readFileSync(ownedCheckFile, 'utf8')).ownedPid, 4242);
});
