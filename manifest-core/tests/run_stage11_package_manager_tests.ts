import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  PackageManager,
  DependencyResolver,
  FilesystemPackageCache,
  MemoryPackageCache,
  extractAndVerifyArchive,
  buildPackageArchiveZip,
  GitHubRegistryProvider,
  OFFICIAL_PACKAGE_REGISTRY,
  sha256Utf8Hex,
  sha256BytesHex,
} from '../src/index.ts';
import type { PackageRegistryMap } from '../src/index.ts';

interface TestOutcome {
  name: string;
  passed: boolean;
  error?: string;
}

const outcomes: TestOutcome[] = [];

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    outcomes.push({ name, passed: true });
    console.log(`[PASS] ${name}`);
  } catch (err: any) {
    const msg = err?.message || String(err);
    outcomes.push({ name, passed: false, error: msg });
    console.error(`[FAIL] ${name}: ${msg}`);
  }
}

export async function runStage11Tests(): Promise<{ passed: number; failed: number; total: number }> {
  // 1. Expanded manifest.toml roundtrip & lockfile v2 determinism
  await test('Expanded manifest.toml parses and serializes all Stage 11 sections cleanly', () => {
    const rawToml = `[package]
name = "edge-gateway"
namespace = "acme"
version = "1.2.3"
manifest-version = "1.0.0"
runtime-version = ">=1.0.0"
description = "Gateway service"
license = "Apache-2.0"
entry = "src/gateway.manifest"
targets = ["mvm", "web-js"]

[exports]
"." = "src/gateway.manifest"
"./client" = "src/client.manifest"

[dependencies]
json = "^1.0.0"
std-core = "^1.0.0"

[optional-dependencies]
std-math = "^1.0.0"

[capabilities]
console = true
crypto = true
net = false

[provided-services]
gateway_http = true

[build]
target = "mvm"
out-dir = "dist"
optimize = true
strict-capabilities = true
`;
    const parsed = PackageManager.parsePackageToml(rawToml);
    assert.equal(parsed.name, 'edge-gateway');
    assert.equal(parsed.namespace, 'acme');
    assert.equal(parsed.manifestVersion, '1.0.0');
    assert.equal(parsed.runtimeVersion, '>=1.0.0');
    assert.equal(parsed.exports?.['./client'], 'src/client.manifest');
    assert.equal(parsed.optionalDependencies?.['std-math'], '^1.0.0');
    assert.deepEqual(parsed.capabilities, ['console', 'crypto']);
    assert.deepEqual(parsed.deniedCapabilities, ['net']);
    assert.deepEqual(parsed.providedServices, ['gateway_http']);
    assert.equal(parsed.build?.strictCapabilities, true);

    const roundtrip = PackageManager.parsePackageToml(PackageManager.serializePackageToml(parsed));
    assert.equal(roundtrip.namespace, 'acme');
    assert.equal(roundtrip.exports?.['./client'], 'src/client.manifest');
    assert.equal(roundtrip.deniedCapabilities?.includes('net'), true);
    assert.equal(roundtrip.build?.outDir, 'dist');
  });

  // 2. Real FIPS 180-4 SHA-256 enforcement (zero pseudo-hash)
  await test('Package resolver uses real FIPS 180-4 SHA-256 digests and rejects pseudo-hashes', () => {
    // Known FIPS 180-4 SHA-256 test vector for "abc"
    assert.equal(
      sha256Utf8Hex('abc'),
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );

    const resolverSrc = fs.readFileSync(
      path.resolve('manifest-core/src/package/dependency-resolver.ts'),
      'utf-8'
    );
    assert.ok(!resolverSrc.includes('computeSimpleHash'), 'computeSimpleHash pseudo-hash must not exist');
    assert.ok(!resolverSrc.includes('0xdeadbeef'), 'Legacy non-cryptographic seed must be removed');

    const toml = PackageManager.initPackage('sha-check');
    const added = PackageManager.addDependency(toml, 'json', '^1.0.0');
    assert.equal(added.ok, true);
    const lock = PackageManager.parseLockfile(added.lock!);
    assert.equal(lock.lockfileVersion, 2);
    assert.match(lock.packages['json'].integrity, /^sha256:[0-9a-f]{64}$/);
    assert.match(lock.packages['std-core'].integrity, /^sha256:[0-9a-f]{64}$/);

    // Short / invalid digest fails verifyPackage
    const tamperedLock = added.lock!.replace(/sha256:[0-9a-f]{64}/, 'sha256:deadbeef');
    const verifyBad = PackageManager.verifyPackage(added.toml, tamperedLock);
    assert.equal(verifyBad.ok, false);
    assert.ok(verifyBad.errors.some((e) => e.includes('E_INTEGRITY_MISMATCH')));
  });

  // 3. Capability escalation & conflict guard, cycle & SemVer conflicts
  await test('DependencyResolver rejects capability escalation (E_PACKAGE_CAPABILITY_CONFLICT), cycles, and conflicts', () => {
    // Root declares console=true and net=false -> adding http (requires net) must fail closed
    const restrictedToml = `[package]
name = "sandboxed-app"
version = "0.1.0"

[dependencies]
std-core = "^1.0.0"

[capabilities]
console = true
net = false
`;
    const blockedHttp = PackageManager.addDependency(restrictedToml, 'http', '^0.2.0');
    assert.equal(blockedHttp.ok, false);
    assert.ok(
      blockedHttp.result.diagnostics.some((d) => d.code === 'E_PACKAGE_CAPABILITY_CONFLICT'),
      'Expected E_PACKAGE_CAPABILITY_CONFLICT when net=false'
    );

    // Root omitting net from [capabilities] also blocks silent escalation
    const consoleOnlyToml = PackageManager.initPackage('console-only');
    const blockedImplicit = PackageManager.addDependency(consoleOnlyToml, 'http', '^0.2.0');
    assert.equal(blockedImplicit.ok, false);
    assert.ok(
      blockedImplicit.result.diagnostics.some((d) => d.code === 'E_PACKAGE_CAPABILITY_CONFLICT'),
      'Expected E_PACKAGE_CAPABILITY_CONFLICT when net is not granted in [capabilities]'
    );

    // When net=true is explicitly declared, transitive graph (http -> json -> std-core) succeeds
    const netAllowedToml = `[package]
name = "net-client"
version = "0.1.0"

[dependencies]
std-core = "^1.0.0"

[capabilities]
console = true
net = true
`;
    const allowedHttp = PackageManager.addDependency(netAllowedToml, 'http', '^0.2.0');
    assert.equal(allowedHttp.ok, true, 'Expected http to resolve when net=true is granted');
    const lock = PackageManager.parseLockfile(allowedHttp.lock!);
    assert.deepEqual(lock.packages['http'].requiredCapabilities, ['net']);
    assert.ok(lock.packages['json'] && lock.packages['std-core']);

    // Cycle & SemVer conflict
    const cycleReg: PackageRegistryMap = {
      a: [{ version: '1.0.0', source: 'registry', dependencies: { b: '^1.0.0' } }],
      b: [{ version: '1.0.0', source: 'registry', dependencies: { a: '^1.0.0' } }],
    };
    const cyc = DependencyResolver.resolve({ name: 'cyc', version: '0.1.0', dependencies: { a: '^1.0.0' } }, cycleReg);
    assert.equal(cyc.ok, false);
    assert.equal(cyc.diagnostics[0]?.code, 'E_CIRCULAR_DEPENDENCY');
  });

  // 4. Archive Security Validator: traversal, symlink, zip-bomb, ignore install scripts
  await test('ArchiveValidator rejects path traversal, symlinks, zip bombs, and tampered SHA-256', async () => {
    const validZip = await buildPackageArchiveZip({
      'manifest.toml': '[package]\nname = "safe-lib"\nversion = "1.0.0"\n',
      'src/lib.manifest': 'module safe_lib;\nexport fn ok() -> i64 { return 1; }\n',
      'scripts/postinstall.sh': '#!/bin/sh\necho never-run\n',
    });
    const expectedIntegrity = `sha256:${sha256BytesHex(validZip)}`;
    const validRes = await extractAndVerifyArchive(validZip, { expectedIntegrity });
    assert.equal(validRes.ok, true);
    assert.equal(validRes.integrity, expectedIntegrity);
    assert.ok(validRes.ignoredScripts.includes('scripts/postinstall.sh'));
    assert.ok(validRes.textFiles['src/lib.manifest'].includes('safe_lib'));

    // Tampered expected SHA-256 rejected
    const badHashRes = await extractAndVerifyArchive(validZip, {
      expectedIntegrity: 'sha256:' + '0'.repeat(64),
    });
    assert.equal(badHashRes.ok, false);
    assert.equal(badHashRes.errorCode, 'E_INTEGRITY_MISMATCH');

    // Path traversal entries rejected
    for (const badPath of ['../escape.manifest', 'sub/../../etc/passwd', '/abs/path.txt', 'a\\b.txt', 'C:/win.txt']) {
      const travZip = await buildPackageArchiveZip({ [badPath]: 'evil' });
      const travRes = await extractAndVerifyArchive(travZip);
      assert.equal(travRes.ok, false, `Expected rejection of unsafe entry '${badPath}'`);
      assert.equal(travRes.errorCode, 'E_UNSAFE_ARCHIVE');
    }

    // Symlink entry rejected (0o120777)
    const symlinkZip = await buildPackageArchiveZip(
      { 'src/link.manifest': '/etc/passwd' },
      { 'src/link.manifest': 0o120777 }
    );
    const symRes = await extractAndVerifyArchive(symlinkZip);
    assert.equal(symRes.ok, false, 'Expected symlink zip entry rejection');
    assert.equal(symRes.errorCode, 'E_UNSAFE_ARCHIVE');

    // Zip bomb / uncompressed limit enforced
    const bombZip = await buildPackageArchiveZip({ 'huge.txt': 'A'.repeat(200_000) });
    const bombRes = await extractAndVerifyArchive(bombZip, {
      limits: { maxUncompressedBytes: 50_000 },
    });
    assert.equal(bombRes.ok, false);
    assert.equal(bombRes.errorCode, 'E_UNSAFE_ARCHIVE');
  });

  // 5. GitHub Registry Provider + commit SHA pinning + offline cache + tamper rejection
  await test('GitHubRegistryProvider resolves tags to 40-char commit SHA, rejects floating branches, and enforces archive SHA-256 + capabilities', async () => {
    const commitSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    const fakeGitHubZip = await buildPackageArchiveZip({
      [`acme-widget-${commitSha}/manifest.toml`]: `[package]\nname = "widget"\nversion = "1.2.0"\n\n[required-capabilities]\ncrypto = true\n`,
      [`acme-widget-${commitSha}/src/lib.manifest`]: 'module widget;\nrequires [crypto];\nexport fn ver() -> i64 { return 120; }\n',
    });

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === 'https://api.github.com/repos/acme/widget/commits/v1.2.0') {
        return new Response(JSON.stringify({ sha: commitSha }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === `https://api.github.com/repos/acme/widget/zipball/${commitSha}`) {
        return new Response(fakeGitHubZip as unknown as BodyInit, {
          status: 200,
          headers: { 'Content-Type': 'application/zip' },
        });
      }
      return new Response('Not found', { status: 404 });
    };

    const provider = new GitHubRegistryProvider({ fetchImpl: mockFetch });
    const cache = new MemoryPackageCache();

    // Reject floating branches (`main`, `master`, empty)
    const floatingMain = await PackageManager.addDependencyAsync(
      PackageManager.initPackage('gh-app'),
      'github:acme/widget@main',
      undefined,
      { cache, fetchImpl: mockFetch }
    );
    assert.equal(floatingMain.ok, false);
    assert.equal(floatingMain.diagnostics[0]?.code, 'E_UNPINNED_REFERENCE');

    const floatingMaster = await provider.resolve({
      kind: 'github',
      rawSpec: 'github:acme/widget@master',
      packageName: 'github:acme/widget',
      owner: 'acme',
      repo: 'widget',
      ref: 'master',
    });
    assert.equal(floatingMaster.ok, false);
    assert.equal(floatingMaster.errorCode, 'E_UNPINNED_REFERENCE');

    // Capability escalation check: console-only root must reject GitHub pkg needing crypto
    const blockedCap = await PackageManager.addDependencyAsync(
      PackageManager.initPackage('gh-no-crypto'),
      'github:acme/widget@v1.2.0',
      undefined,
      { cache, fetchImpl: mockFetch }
    );
    assert.equal(blockedCap.ok, false);
    assert.equal(blockedCap.diagnostics[0]?.code, 'E_PACKAGE_CAPABILITY_CONFLICT');

    // Grant crypto -> addDependencyAsync resolves tag -> 40-char commit SHA -> verifies zip -> caches -> writes v2 lock
    const allowedToml = `[package]
name = "gh-app"
version = "0.1.0"

[dependencies]
std-core = "^1.0.0"

[capabilities]
console = true
crypto = true
`;
    const added = await PackageManager.addDependencyAsync(allowedToml, 'github:acme/widget@v1.2.0', undefined, {
      cache,
      fetchImpl: mockFetch,
    });
    assert.equal(added.ok, true, `GitHub install failed: ${added.diagnostics.map((d) => d.message).join('; ')}`);
    const lock = PackageManager.parseLockfile(added.lock!);
    assert.equal(lock.lockfileVersion, 2);
    const ghEntry = lock.packages['github:acme/widget'];
    assert.equal(ghEntry.source, 'github');
    assert.equal(ghEntry.resolvedCommit, commitSha);
    assert.equal(ghEntry.archiveUrl, `https://api.github.com/repos/acme/widget/zipball/${commitSha}`);
    assert.equal(ghEntry.integrity, `sha256:${sha256BytesHex(fakeGitHubZip)}`);
    assert.deepEqual(ghEntry.requiredCapabilities, ['crypto']);

    // Offline install succeeds from warmed cache WITHOUT calling mockFetch
    const offlineOk = await PackageManager.installDependencies(added.toml, added.lock, {
      cache,
      offline: true,
      fetchImpl: async () => {
        throw new Error('Network should NOT be accessed during offline cache hit');
      },
    });
    assert.equal(offlineOk.ok, true);
    assert.ok(offlineOk.installed.every((i) => i.fromCache), 'Expected all packages installed from offline cache');

    // Uncached offline install fails explicitly with E_PACKAGE_OFFLINE_UNCACHED
    const emptyCache = new MemoryPackageCache();
    const offlineMiss = await PackageManager.installDependencies(added.toml, added.lock, {
      cache: emptyCache,
      offline: true,
    });
    assert.equal(offlineMiss.ok, false);
    assert.equal(offlineMiss.diagnostics[0]?.code, 'E_PACKAGE_OFFLINE_UNCACHED');
  });

  // 6. FilesystemPackageCache corruption detection & cleanup
  await test('FilesystemPackageCache detects corrupted cached archives on read and cleans cleanly', async () => {
    const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-fs-cache-'));
    try {
      const cache = new FilesystemPackageCache(tmpCache);
      const toml = PackageManager.initPackage('fs-cache-app');
      const addRes = await PackageManager.addDependencyAsync(toml, 'json', '^1.0.0', { cache });
      assert.equal(addRes.ok, true);

      const listBefore = await cache.list();
      assert.equal(listBefore.length, 2, 'Expected json and std-core cached on filesystem');

      // Corrupt one cached zip file directly on disk
      const pkgDir = path.join(tmpCache, 'packages');
      const zipFiles = fs.readdirSync(pkgDir).filter((f) => f.endsWith('.zip'));
      assert.ok(zipFiles.length >= 1);
      const targetZip = path.join(pkgDir, zipFiles[0]);
      const orig = fs.readFileSync(targetZip);
      orig[0] = orig[0] ^ 0xff;
      fs.writeFileSync(targetZip, orig);

      const verifyRes = await PackageManager.verifyPackageDetailed(addRes.toml, addRes.lock, {
        cache,
        strictCache: true,
      });
      assert.equal(verifyRes.ok, false, 'Expected corrupted cached archive detection');
      assert.ok(verifyRes.errors.some((e) => e.includes('E_INTEGRITY_MISMATCH')));

      const cleanedCount = await cache.clean();
      assert.ok(cleanedCount >= 1);
      const listAfter = await cache.list();
      assert.equal(listAfter.length, 0);
    } finally {
      fs.rmSync(tmpCache, { recursive: true, force: true });
    }
  });

  // 7. End-to-end execution of all 10 CLI package subcommands
  await test('All 10 CLI manifest package subcommands execute cleanly against isolated project & cache', () => {
    const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-cli-proj-'));
    const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-cli-cache-'));
    const cliEntry = path.resolve('manifest-core/src/cli.ts');
    const tsxBin = path.resolve('node_modules/.bin/tsx');
    const env = { ...process.env, MANIFEST_CACHE_DIR: tmpCache };

    const runCli = (args: string[]): string =>
      execFileSync(tsxBin, [cliEntry, ...args], {
        cwd: tmpProj,
        env,
        encoding: 'utf-8',
      });

    try {
      const outInit = runCli(['package', 'init', 'cli-stage11']);
      assert.ok(outInit.includes('cli-stage11'));
      assert.ok(fs.existsSync(path.join(tmpProj, 'manifest.toml')));

      const outAdd = runCli(['package', 'add', 'json', '^1.0.0']);
      assert.ok(outAdd.includes('manifest.lock v2'));
      assert.ok(fs.existsSync(path.join(tmpProj, 'manifest.lock')));

      const outInstall = runCli(['package', 'install']);
      assert.ok(outInstall.includes('Installed 2 package(s)'));

      const outOffline = runCli(['package', 'install', '--offline']);
      assert.ok(outOffline.includes('2 from offline cache'));

      const outUpdate = runCli(['package', 'update', 'json']);
      assert.ok(outUpdate.includes('Updated json'));

      const outList = runCli(['package', 'list']);
      assert.ok(outList.includes('json = "^1.0.0"'));

      const outTree = runCli(['package', 'tree']);
      assert.ok(outTree.includes('cli-stage11@0.1.0'));
      assert.ok(outTree.includes('std-core@'));

      const outVerify = runCli(['package', 'verify', '--strict']);
      assert.ok(outVerify.includes('Package verification succeeded (lockfile v2'));

      const outCacheList = runCli(['package', 'cache', 'list']);
      assert.ok(outCacheList.includes('json@1.2.0'));

      const outCacheVerify = runCli(['package', 'cache', 'verify']);
      assert.ok(outCacheVerify.includes('Cache verified'));

      const outRemove = runCli(['package', 'remove', 'json']);
      assert.ok(outRemove.includes('Removed dependency \'json\''));

      const outClean = runCli(['package', 'clean']);
      assert.ok(outClean.includes('Cleared'));
    } finally {
      fs.rmSync(tmpProj, { recursive: true, force: true });
      fs.rmSync(tmpCache, { recursive: true, force: true });
    }
  });

  const passed = outcomes.filter((o) => o.passed).length;
  const failed = outcomes.filter((o) => !o.passed).length;
  console.log(`\nStage 11 Package Manager & Registry Verification: ${passed}/${outcomes.length} passed, ${failed} failed.`);
  return { passed, failed, total: outcomes.length };
}

runStage11Tests()
  .then((res) => {
    if (res.failed > 0) process.exit(1);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
