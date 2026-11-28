import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolvePaths, sha256 } from '../src/paths.mjs';
import { parseElectronFuses, verifyBundleIntegrity } from '../src/bundle_verify.mjs';
import { listPromptFiles } from '../src/md_patch.mjs';
import { runDoctor } from '../src/doctor.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('live Kimi Desktop read-only audit leaves _common untouched and leaks no secrets', () => {
  const paths = resolvePaths();
  if (!fs.existsSync(paths.kimiExe) || !fs.existsSync(paths.promptDir)) {
    return;
  }

  // Snapshot SHA-256 of all _common/*.md before read-only checks
  const before = {};
  for (const fn of listPromptFiles(paths.promptDir)) {
    before[fn] = sha256(fs.readFileSync(path.join(paths.promptDir, fn), 'utf8'));
  }

  const bundle = verifyBundleIntegrity(paths);
  assert.equal(bundle.ok, true, `bundle issues: ${bundle.issues.join('; ')}`);
  assert.equal(bundle.critical.missing.length, 0);
  assert.equal(bundle.stamp.ok, true);

  const fuses = parseElectronFuses(paths.kimiExe);
  assert.equal(fuses.found, true);
  assert.ok(fuses.fuseCount >= 6);
  assert.equal(typeof fuses.fuses.RunAsNode, 'boolean');
  assert.equal(typeof fuses.fuses.EnableNodeOptionsEnvironmentVariable, 'boolean');
  assert.equal(typeof fuses.fuses.EnableEmbeddedAsarIntegrityValidation, 'boolean');

  const report = runDoctor({ paths, skipProcesses: false });
  assert.equal(report.bundle.ok, true);
  assert.equal(report.prompts.fileCount, Object.keys(before).length);

  const serialized = JSON.stringify(report);
  assert.equal(/sk-kimi-[A-Za-z0-9_-]{8,}/.test(serialized), false, 'doctor output must not leak sk-kimi key');
  assert.equal(/\bsk-[A-Za-z0-9_-]{16,}/.test(serialized), false, 'doctor output must not leak sk-* API key');
  assert.equal(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(serialized), false, 'doctor output must not leak JWT');
  assert.equal(/ak_[A-Za-z0-9]{10,}/.test(serialized), false, 'doctor output must not leak LongCat API key');

  if (fs.existsSync(paths.kimiCodeConfigToml)) {
    assert.equal(report.kimiCode15.config.tomllibValid, true);
    assert.equal(report.kimiCode15.config.bakOriginalExists, true);
  }

  // Verify zero modifications to live _common/*.md
  const after = {};
  for (const fn of listPromptFiles(paths.promptDir)) {
    after[fn] = sha256(fs.readFileSync(path.join(paths.promptDir, fn), 'utf8'));
  }
  assert.deepEqual(after, before);
});

test('all Windows .bat entry scripts use pure GBK + CRLF with no UTF-8 BOM', () => {
  const bats = fs.readdirSync(PROJECT_ROOT).filter((n) => n.toLowerCase().endsWith('.bat'));
  assert.ok(bats.length >= 4, 'expected at least 4 .bat scripts in project root');

  for (const fn of bats) {
    const full = path.join(PROJECT_ROOT, fn);
    const buf = fs.readFileSync(full);
    assert.equal(buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, `${fn} must not have UTF-8 BOM`);

    let lf = 0;
    let crlf = 0;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a) {
        lf++;
        if (i > 0 && buf[i - 1] === 0x0d) crlf++;
      }
    }
    assert.ok(lf > 0 && lf === crlf, `${fn} must strictly use CRLF line endings (LF=${lf}, CRLF=${crlf})`);

    // Strict GBK decode verification via Python
    const out = execFileSync(
      'python',
      [
        '-c',
        'import sys; b=open(sys.argv[1],"rb").read(); t=b.decode("gbk",errors="strict"); print("OK", len(t))',
        full,
      ],
      { encoding: 'utf8' },
    );
    assert.ok(out.startsWith('OK '), `${fn} failed strict GBK decode: ${out}`);
  }
});

test('all macOS .command entry scripts use UTF-8 + Unix LF with no BOM or CRLF', () => {
  const cmds = fs.readdirSync(PROJECT_ROOT).filter((n) => n.toLowerCase().endsWith('.command'));
  assert.ok(cmds.length >= 3, 'expected at least 3 .command scripts in project root');

  for (const fn of cmds) {
    const full = path.join(PROJECT_ROOT, fn);
    const buf = fs.readFileSync(full);
    assert.equal(buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, `${fn} must not have UTF-8 BOM`);
    assert.equal(buf.includes(0x0d), false, `${fn} must strictly use Unix LF without CR`);
    const txt = buf.toString('utf8');
    assert.ok(txt.startsWith('#!/usr/bin/env bash'), `${fn} must start with bash shebang`);
    assert.equal(txt.includes('\uFFFD'), false, `${fn} must decode cleanly as UTF-8`);
  }
});
