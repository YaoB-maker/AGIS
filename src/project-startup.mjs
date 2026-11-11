import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// WScript.Run expands %NAME% even inside command-line quotes. Do not accept it
// in filesystem input, or accept Windows aliases that could bypass link checks.
function localPath(value) {
  if (typeof value !== 'string' || !value || !path.isAbsolute(value) || /^[\\/]{2}/.test(value) || /[\x00-\x1f\x7f-\x9f\u2028\u2029"%<>|?*]/.test(value)) {
    throw new Error('Invalid login startup path 路径字符');
  }
  const root = path.parse(value).root;
  for (const part of value.slice(root.length).split(/[\\/]/).filter(Boolean)) {
    if (part.includes(':') || /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) {
      throw new Error('Invalid login startup path alias 路径别名');
    }
  }
  return path.resolve(value);
}

/** Check every existing ancestor, including junctions and hard-linked files. */
function checkPath(full, kind, allowMissing = false) {
  const root = path.parse(full).root, parts = full.slice(root.length).split(path.sep).filter(Boolean);
  let cursor = root;
  for (let index = -1; index < parts.length; index++) {
    if (index >= 0) cursor = path.join(cursor, parts[index]);
    let stat;
    try { stat = fs.lstatSync(cursor); }
    catch (error) { if (allowMissing && error.code === 'ENOENT') return false; throw error; }
    if (stat.isSymbolicLink() || stat.isFile() && stat.nlink !== 1) throw new Error('Login startup refuses link 链接');
    const expected = index === parts.length - 1 ? kind : 'directory';
    if (expected === 'directory' ? !stat.isDirectory() : !stat.isFile()) throw new Error('Invalid login startup path 文件或目录类型');
  }
  return true;
}

function definition({ cwd, startupDirectory }) {
  cwd = localPath(cwd);
  checkPath(cwd, 'directory');
  cwd = fs.realpathSync.native(cwd);
  const launcher = path.join(cwd, 'launch-agis.ps1');
  const launcherExists = checkPath(launcher, 'file', true);
  if (startupDirectory === undefined) {
    if (!process.env.APPDATA) throw new Error('APPDATA path 未配置');
    startupDirectory = path.join(localPath(process.env.APPDATA), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
  }
  startupDirectory = localPath(startupDirectory);
  const directoryExists = checkPath(startupDirectory, 'directory', true);
  if (directoryExists) startupDirectory = fs.realpathSync.native(startupDirectory);
  const hash = crypto.createHash('sha256').update(cwd.toLowerCase()).digest('hex');
  const file = path.join(startupDirectory, `AGIS-${hash}.vbs`);
  const command = `powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${launcher}" -NoOpen`;
  // UTF-16LE BOM is understood by Windows Script Host, including Chinese paths.
  const script = ["' AGIS login startup v1", 'Option Explicit', 'Dim shell', 'Set shell = CreateObject("WScript.Shell")',
    `shell.Run "${command.replaceAll('"', '""')}", 0, False`, ''].join('\r\n');
  const content = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(script, 'utf16le')]);
  return { file, content, launcherExists, startupDirectory, directoryExists };
}

function entry({ file, content }) {
  if (!checkPath(file, 'file', true)) return { exists: false, own: false };
  if (fs.statSync(file).size !== content.length) return { exists: true, own: false };
  return { exists: true, own: fs.readFileSync(file).equals(content) };
}
const result = (definition, enabled) => ({ supported: true, enabled, path: definition.file });
const conflict = () => Object.assign(new Error('Login startup conflict 冲突：不是本程序的完整启动文件'), { code: 'STARTUP_CONFLICT' });

/** Read-only: never creates directories, enables startup, or launches a process. */
export function getLoginStartup({ cwd, startupDirectory, platform = process.platform } = {}) {
  if (platform !== 'win32') return { supported: false, enabled: false };
  const spec = definition({ cwd, startupDirectory });
  return result(spec, entry(spec).own);
}

/** Call only after an explicit user action. Existing foreign entries are immutable. */
export function setLoginStartup({ cwd, enabled, startupDirectory, platform = process.platform } = {}) {
  if (platform !== 'win32') return { supported: false, enabled: false };
  if (typeof enabled !== 'boolean') throw new TypeError('enabled must be boolean 布尔值');
  const spec = definition({ cwd, startupDirectory });
  if (enabled && !spec.launcherExists) throw new Error('Missing launch-agis.ps1 启动文件');
  const current = entry(spec);
  if (current.exists && !current.own) throw conflict();
  if (!enabled) {
    if (current.own) fs.unlinkSync(spec.file);
    return result(spec, false);
  }
  if (current.own) return result(spec, true);
  if (!spec.directoryExists) fs.mkdirSync(spec.startupDirectory, { recursive: true });
  checkPath(spec.startupDirectory, 'directory');
  try { fs.writeFileSync(spec.file, spec.content, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    // An exclusive create also protects against another writer after the read.
    if (error.code !== 'EEXIST') throw error;
    if (!entry(spec).own) throw conflict();
  }
  return result(spec, true);
}
