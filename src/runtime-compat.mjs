import fs from 'node:fs';
import path from 'node:path';
import { resolveHermesRuntime } from './settings.mjs';

// Local evidence only: never import Python, invoke Hermes, install or call a model.
function read(file) {
  try {
    if (fs.statSync(file).size > 131072) return '';
    return fs.readFileSync(file, 'utf8');
  } catch { return ''; }
}

function directories(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); }
  catch { return []; }
}

function gitCommit(source) {
  let git = path.join(source, '.git');
  const pointer = read(git).trim().match(/^gitdir: (.+)$/);
  if (pointer) git = path.resolve(source, pointer[1]);
  const head = read(path.join(git, 'HEAD')).trim();
  if (/^[a-f0-9]{40,64}$/i.test(head)) return head.toLowerCase();
  const ref = head.match(/^ref: (refs\/[\w./-]+)$/)?.[1];
  if (!ref || ref.split('/').includes('..')) return 'unknown';
  const common = read(path.join(git, 'commondir')).trim();
  const shared = common ? path.resolve(git, common) : git;
  const loose = read(path.join(shared, ref)).trim();
  if (/^[a-f0-9]{40,64}$/i.test(loose)) return loose.toLowerCase();
  const packed = read(path.join(shared, 'packed-refs')).split(/\r?\n/)
    .map(line => line.split(' ')).find(parts => parts[1] === ref)?.[0];
  return /^[a-f0-9]{40,64}$/i.test(packed || '') ? packed.toLowerCase() : 'unknown';
}

function metadata(sitePaths, distribution) {
  const versions = new Set();
  for (const site of sitePaths) {
    for (const entry of directories(site).filter(e => e.endsWith('.dist-info'))) {
      const data = read(path.join(site, entry, 'METADATA'));
      const name = data.match(/^Name: (.+)\r?$/m)?.[1]?.trim().toLowerCase().replace(/[-_.]+/g, '-');
      if (name !== distribution) continue;
      const version = data.match(/^Version: (.+)\r?$/m)?.[1]?.trim();
      if (/^\d+(?:\.\d+)*(?:[a-z0-9.+-]*)$/i.test(version || '')) versions.add(version);
    }
  }
  return versions.size === 1 ? [...versions][0] : 'unknown';
}

/** Historical version compatibility, NOT a current execution/acceptance result. */
export function runtimeCompatibility(cwd = process.cwd(), env = process.env) {
  // cwd is retained for the server API; the baseline is bundled, not project-controlled approval.
  void cwd;
  const baseline = JSON.parse(read(new URL('../config/hermes-compat.json', import.meta.url)));
  const expected = { ...baseline.expected };
  const { root, python } = resolveHermesRuntime(env);
  const source = path.join(root, 'hermes-agent');
  const venv = path.dirname(path.dirname(python));
  const cfg = read(path.join(venv, 'pyvenv.cfg'));
  const pythonVersion = cfg.match(/^version\s*=\s*(\d+\.\d+(?:\.\d+)?)\s*$/m)?.[1] || 'unknown';
  const sites = [path.join(venv, 'Lib/site-packages'), path.join(venv, 'lib/site-packages'),
    ...directories(path.join(venv, 'lib')).filter(d => /^python\d+\.\d+$/.test(d)).map(d => path.join(venv, 'lib', d, 'site-packages'))];
  const detected = {
    hermes: metadata(sites, 'hermes-agent'),
    commit: gitCommit(source),
    python: pythonVersion,
    sdk: metadata(sites, baseline.sdkDistribution),
  };
  const compare = (actual, want, prefix = false) => actual === 'unknown' ? 'unverified'
    : (prefix ? actual === want || actual.startsWith(want + '.') : actual.replace(/^v/, '') === want.replace(/^v/, '')) ? 'verified_baseline' : 'mismatch';
  const components = {
    hermes: { expected: expected.hermes, detected: detected.hermes, status: compare(detected.hermes, expected.hermes), source: 'installed METADATA' },
    commit: { expected: expected.commit, detected: detected.commit, status: detected.commit === 'unknown' ? 'unverified' : detected.commit.startsWith(expected.commit) ? 'verified_baseline' : 'mismatch', source: '.git HEAD/ref' },
    python: { expected: expected.python, detected: detected.python, status: compare(detected.python, expected.python, true), source: 'selected Python pyvenv.cfg' },
    sdk: { expected: expected.sdk, detected: detected.sdk, status: compare(detected.sdk, expected.sdk, true), source: 'openai METADATA' },
  };
  const states = Object.values(components).map(c => c.status);
  // A full build version suffices when Git metadata is absent (e.g. a wheel install).
  const complete = ['hermes', 'python', 'sdk'].every(k => components[k].status === 'verified_baseline');
  const status = states.includes('mismatch') ? 'mismatch' : complete ? 'verified_baseline' : 'unverified';
  return {
    expected, detected, status, components,
    reason: status === 'mismatch' ? '本地版本证据与曾验证基线不一致；需手动实测后确认'
      : status === 'unverified' ? '本地只读版本证据不足或不确定；需手动实测后确认'
        : '版本 metadata 与曾验证基线一致；静态检查不代表当前真实运行通过，需手动实测后确认',
    runtimeVerified: false,
    requiresManualTest: true,
  };
}
