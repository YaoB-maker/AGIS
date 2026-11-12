import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ensureRecoveryBackup} from '../src/recovery-backup.mjs';

function fixture(t){const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-recovery-backup-'));t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));fs.mkdirSync(path.join(cwd,'.agis','jobs'),{recursive:true});return cwd;}

test('migration backs up original metadata bytes including corrupt records, never business or credentials',t=>{
  const cwd=fixture(t),file=path.join(cwd,'.agis','jobs','old.json');fs.writeFileSync(file,'{corrupt original');fs.writeFileSync(path.join(cwd,'business.txt'),'user data');fs.writeFileSync(path.join(cwd,'.agis','settings.json'),'synthetic-private-settings');
  const backup=ensureRecoveryBackup(cwd);
  assert.equal(backup.version,1);assert.deepEqual(backup.files.map(f=>f.path),['jobs/old.json']);
  assert.equal(fs.readFileSync(path.join(cwd,'.agis',backup.directory,'jobs','old.json'),'utf8'),'{corrupt original');
  assert.equal(fs.readFileSync(file,'utf8'),'{corrupt original');assert.doesNotMatch(JSON.stringify(backup),/synthetic-private-settings/);
});

test('completed backup is immutable and does not overwrite later live metadata or user files',t=>{
  const cwd=fixture(t),file=path.join(cwd,'.agis','jobs','old.json');fs.writeFileSync(file,'{"version":1}');
  const first=ensureRecoveryBackup(cwd);fs.writeFileSync(file,'{"version":2}');
  assert.deepEqual(ensureRecoveryBackup(cwd),first);assert.equal(fs.readFileSync(file,'utf8'),'{"version":2}');
  assert.equal(fs.readFileSync(path.join(cwd,'.agis',first.directory,'jobs','old.json'),'utf8'),'{"version":1}');
});

test('incomplete migration publishes no success marker and can retry preserving the first attempt',t=>{
  const cwd=fixture(t),file=path.join(cwd,'.agis','jobs','old.json');fs.writeFileSync(file,'{"version":1}');
  assert.throws(()=>ensureRecoveryBackup(cwd,{copyFile:()=>{throw Error('backup disk full');}}),/backup disk full/);
  const home=path.join(cwd,'.agis','migrations','hermes-dispatch-recovery-v1');
  assert.equal(fs.existsSync(path.join(home,'manifest.json')),false);assert.equal(fs.readFileSync(file,'utf8'),'{"version":1}');
  assert.equal(ensureRecoveryBackup(cwd).files.length,1);
});

test('corrupt migration manifest fails closed and preserves the original metadata',t=>{
  const cwd=fixture(t),file=path.join(cwd,'.agis','jobs','old.json');fs.writeFileSync(file,'{"version":1}');
  const manifest=path.join(cwd,'.agis','migrations','hermes-dispatch-recovery-v1','manifest.json');
  fs.mkdirSync(path.dirname(manifest),{recursive:true});fs.writeFileSync(manifest,'{corrupt manifest');
  assert.throws(()=>ensureRecoveryBackup(cwd),/manifest|JSON|Unexpected/i);
  assert.equal(fs.readFileSync(file,'utf8'),'{"version":1}');
  assert.equal(fs.readFileSync(manifest,'utf8'),'{corrupt manifest');
});

test('rollback remains manual and never overwrites later user or metadata changes',t=>{
  const cwd=fixture(t),metadata=path.join(cwd,'.agis','jobs','old.json'),business=path.join(cwd,'business.txt');
  fs.writeFileSync(metadata,'{"version":1}');fs.writeFileSync(business,'user edit before');
  const backup=ensureRecoveryBackup(cwd);
  assert.equal(backup.restore,'manual_review_only_no_automatic_overwrite');
  fs.writeFileSync(metadata,'{"version":2}');fs.writeFileSync(business,'user edit after');
  assert.deepEqual(ensureRecoveryBackup(cwd),backup);
  assert.equal(fs.readFileSync(metadata,'utf8'),'{"version":2}');
  assert.equal(fs.readFileSync(business,'utf8'),'user edit after');
  assert.equal(fs.readFileSync(path.join(cwd,'.agis',backup.directory,'jobs','old.json'),'utf8'),'{"version":1}');
});

test('legacy run metadata is backed up before interruption recovery, without copying output artifacts',t=>{
  const cwd=fixture(t),run=path.join(cwd,'runs','old-run');fs.mkdirSync(run,{recursive:true});
  fs.writeFileSync(path.join(run,'meta.json'),'{"finishedAt":null}');fs.writeFileSync(path.join(run,'learning.json'),'{"status":"running"}');fs.writeFileSync(path.join(run,'private-output.txt'),'not migration metadata');
  const backup=ensureRecoveryBackup(cwd);
  assert.deepEqual(backup.files.map(file=>file.path),['runs/old-run/learning.json','runs/old-run/meta.json']);
  assert.equal(fs.readFileSync(path.join(cwd,'.agis',backup.directory,'runs','old-run','meta.json'),'utf8'),'{"finishedAt":null}');
});

test('project goal metadata is copied while nested model configuration and credentials are excluded',t=>{
  const cwd=fixture(t),home=path.join(cwd,'.agis','projects','p1');
  fs.mkdirSync(path.join(home,'goals'),{recursive:true});fs.mkdirSync(path.join(home,'configuration','.agis'),{recursive:true});
  fs.writeFileSync(path.join(home,'goals','goal.json'),'{"status":"stopping"}');fs.writeFileSync(path.join(home,'configuration','.agis','settings.json'),'{"apiKey":"synthetic-private"}');
  const backup=ensureRecoveryBackup(cwd);assert.deepEqual(backup.files.map(file=>file.path),['projects/p1/goals/goal.json']);
});
