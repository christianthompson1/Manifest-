import fs from 'fs';
import path from 'path';
import vm from 'node:vm';
import { SyntaxProfile } from './core/profile.ts';
import { migrateV0ToV1 } from './migration/v0-to-v1-migrator.ts';
import {
  ContractExecutionSession,
  checkManifestSource,
  compileManifestV1,
  runManifestOnRustMvm,
} from './pipeline.ts';
import { COMPILER_TARGETS, resolveCompilerTarget } from './targets/target-registry.ts';
import { buildEvmSolidityTarget } from './targets/evm-solidity-target.ts';
import { compileAndRunEvmNode, compileSolidityWithSolc } from './targets/evm-toolchain.ts';
import { buildTonTactTarget } from './targets/ton-tact-target.ts';
import { compileAndRunTonNode, compileTactInMemory } from './targets/ton-toolchain.ts';
import { compileMoveNode, detectMoveToolchain } from './targets/move-toolchain.ts';
import { compileAndRunNativeNode, detectHostRustc } from './targets/native-toolchain.ts';
import { detectSolanaSbfToolchain } from './solana/solana-node-toolchain.ts';
import { parseSolanaProgramSource } from './solana/solana-program-parser.ts';
import { SolanaSimulator } from './solana/solana-simulator.ts';
import { disassembleMbcInRustVm, executeMbcInRustVm, verifyMbcInRustVm } from './vm/mvm-runner.ts';
import { PackageManager, OFFICIAL_PACKAGE_REGISTRY } from './package/package-manager.ts';
import { createDefaultPackageCache } from './package/package-cache.ts';
import { ManifestHttpServer } from './backend/manifest-server.ts';

function parseFlags(args: string[]): {
  positional: string[];
  target?: string;
  out?: string;
  profile?: SyntaxProfile | 'auto';
  allow: string[];
  port?: number;
  host?: string;
  offline: boolean;
  strict: boolean;
} {
  const positional: string[] = [];
  let target: string | undefined;
  let out: string | undefined;
  let profile: SyntaxProfile | 'auto' | undefined;
  const allow: string[] = ['console'];
  let port: number | undefined;
  let host: string | undefined;
  let offline = false;
  let strict = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--target' || a === '-t') {
      target = args[++i];
    } else if (a === '--out' || a === '-o') {
      out = args[++i];
    } else if (a === '--profile' || a === '-p') {
      const p = args[++i];
      if (p === 'beginner' || p === 'professional' || p === 'auto') profile = p;
    } else if (a === '--allow') {
      const caps = (args[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
      allow.push(...caps);
    } else if (a === '--port') {
      const parsed = parseInt(args[++i] || '', 10);
      if (!Number.isNaN(parsed) && parsed >= 0 && parsed <= 65535) port = parsed;
    } else if (a === '--host') {
      host = args[++i];
    } else if (a === '--offline') {
      offline = true;
    } else if (a === '--strict') {
      strict = true;
    } else {
      positional.push(a);
    }
  }
  return { positional, target, out, profile, allow: Array.from(new Set(allow)), port, host, offline, strict };
}

function loadWorkspaceFiles(entryFile: string): Record<string, string> {
  const rootDir = path.dirname(path.resolve(entryFile));
  const files: Record<string, string> = {};
  const walk = (dir: string, relPrefix: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'target') continue;
      const full = path.join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(full, rel);
      else if (ent.name.endsWith('.manifest')) {
        files[rel] = fs.readFileSync(full, 'utf-8');
      }
    }
  };
  try {
    walk(rootDir, '');
  } catch {
    // ignore directory read errors
  }
  return files;
}

function printUsage(): void {
  console.log(`Manifest Language Toolchain CLI v1.0

Usage:
  manifest check <file.manifest> [--profile beginner|professional]
  manifest build <file.manifest> [--target mvm|web-js|wasm|native|solana-sbf|evm-solidity|move|ton-tact] [--out <dir>]
  manifest run <file.manifest|file.mbc> [--target mvm|web-js|wasm|native|solana-sbf|evm-solidity|move|ton-tact] [--allow console,...]
  manifest serve <file.manifest> [--port 4000] [--host 127.0.0.1] [--allow console,net,crypto]
  manifest ir <file.manifest>
  manifest bytecode <file.manifest> [--out <file.mbc>]
  manifest disassemble <file.manifest|file.mbc>
  manifest verify <file.mbc>
  manifest migrate <file.manifest> [--profile beginner|professional] [--out <file.manifest>]
  manifest targets
  manifest package init [name]
  manifest package add <pkg|github:owner/repo@ref> [version]
  manifest package remove <pkg>
  manifest package install [--offline]
  manifest package update [pkg]
  manifest package list
  manifest package tree
  manifest package verify [--strict]
  manifest package cache [list|path|verify]
  manifest package clean
  manifest add <pkg> [version]
  manifest remove <pkg>
`);
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.length === 0 || rawArgs[0] === '--help' || rawArgs[0] === '-h') {
    printUsage();
    process.exit(rawArgs.length === 0 ? 1 : 0);
  }

  const knownCommands = new Set([
    'check',
    'build',
    'run',
    'serve',
    'ir',
    'bytecode',
    'disassemble',
    'verify',
    'migrate',
    'targets',
    'package',
    'add',
    'remove',
  ]);

  let command = rawArgs[0];
  let restArgs = rawArgs.slice(1);

  if (!knownCommands.has(command) && fs.existsSync(command)) {
    restArgs = [command, ...restArgs];
    command = 'run';
  }

  const flags = parseFlags(restArgs);

  const handleAddPackage = async (pkgSpec: string | undefined, verArg: string) => {
    if (!pkgSpec) {
      console.error('Usage: manifest package add <package-name|github:owner/repo@ref> [version]');
      process.exit(1);
    }
    const tomlPath = path.resolve('manifest.toml');
    const tomlContent = fs.existsSync(tomlPath)
      ? fs.readFileSync(tomlPath, 'utf-8')
      : PackageManager.initPackage(path.basename(process.cwd()) || 'app');
    const cache = createDefaultPackageCache();
    const res = await PackageManager.addDependencyAsync(tomlContent, pkgSpec, verArg, {
      cache,
      offline: flags.offline,
    });
    if (!res.ok) {
      console.error(`Failed to add '${pkgSpec}':`);
      for (const d of res.diagnostics) console.error(`  [${d.code}] ${d.message}`);
      process.exit(1);
    }
    fs.writeFileSync(tomlPath, res.toml, 'utf-8');
    if (res.lock) {
      fs.writeFileSync(path.resolve('manifest.lock'), res.lock, 'utf-8');
    }
    console.log(`Added '${pkgSpec}' (${res.installed.length} resolved package(s) in manifest.lock v2)`);
  };

  const handleRemovePackage = (pkgName: string | undefined) => {
    if (!pkgName) {
      console.error('Usage: manifest package remove <package-name>');
      process.exit(1);
    }
    const tomlPath = path.resolve('manifest.toml');
    if (!fs.existsSync(tomlPath)) {
      console.error('Error: manifest.toml not found');
      process.exit(1);
    }
    const tomlContent = fs.readFileSync(tomlPath, 'utf-8');
    const res = PackageManager.removeDependency(tomlContent, pkgName);
    if (!res.ok) {
      console.error(`Failed to remove '${pkgName}':`);
      for (const d of res.result.diagnostics) console.error(`  [${d.code}] ${d.message}`);
      process.exit(1);
    }
    fs.writeFileSync(tomlPath, res.toml, 'utf-8');
    if (res.lock) {
      fs.writeFileSync(path.resolve('manifest.lock'), res.lock, 'utf-8');
    }
    console.log(`Removed dependency '${pkgName}' and updated manifest.lock`);
  };

  if (command === 'package') {
    const subCmd = flags.positional[0] || 'list';
    const cache = createDefaultPackageCache();

    if (subCmd === 'init') {
      const name = flags.positional[1] || path.basename(process.cwd());
      const toml = PackageManager.initPackage(name);
      const tomlPath = path.resolve('manifest.toml');
      if (fs.existsSync(tomlPath)) {
        console.error('Error: manifest.toml already exists');
        process.exit(1);
      }
      fs.writeFileSync(tomlPath, toml, 'utf-8');
      console.log(`Created manifest.toml for package '${name}'`);
      return;
    }

    if (subCmd === 'add') {
      await handleAddPackage(flags.positional[1], flags.positional[2] || '^1.0.0');
      return;
    }

    if (subCmd === 'remove') {
      handleRemovePackage(flags.positional[1]);
      return;
    }

    if (subCmd === 'install') {
      const tomlPath = path.resolve('manifest.toml');
      if (!fs.existsSync(tomlPath)) {
        console.error('Error: manifest.toml not found');
        process.exit(1);
      }
      const lockPath = path.resolve('manifest.lock');
      const tomlContent = fs.readFileSync(tomlPath, 'utf-8');
      const lockContent = fs.existsSync(lockPath) ? fs.readFileSync(lockPath, 'utf-8') : undefined;
      const res = await PackageManager.installDependencies(tomlContent, lockContent, {
        cache,
        offline: flags.offline,
      });
      if (!res.ok) {
        console.error('Package install failed:');
        for (const d of res.diagnostics) console.error(`  [${d.code}] ${d.message}`);
        process.exit(1);
      }
      if (res.lock) {
        fs.writeFileSync(lockPath, res.lock, 'utf-8');
      }
      const cacheHits = res.installed.filter((i) => i.fromCache).length;
      console.log(
        `Installed ${res.installed.length} package(s) (${cacheHits} from offline cache, lockfile v2 written to manifest.lock)`
      );
      return;
    }

    if (subCmd === 'update') {
      const tomlPath = path.resolve('manifest.toml');
      if (!fs.existsSync(tomlPath)) {
        console.error('Error: manifest.toml not found');
        process.exit(1);
      }
      const lockPath = path.resolve('manifest.lock');
      const tomlContent = fs.readFileSync(tomlPath, 'utf-8');
      const lockContent = fs.existsSync(lockPath) ? fs.readFileSync(lockPath, 'utf-8') : undefined;
      const targetPkg = flags.positional[1];
      const res = await PackageManager.updateDependencies(tomlContent, lockContent, targetPkg, {
        cache,
        offline: flags.offline,
      });
      if (!res.ok) {
        console.error('Package update failed:');
        for (const d of res.diagnostics) console.error(`  [${d.code}] ${d.message}`);
        process.exit(1);
      }
      if (res.lock) {
        fs.writeFileSync(lockPath, res.lock, 'utf-8');
      }
      console.log(
        `Updated ${targetPkg || 'all dependencies'} (${res.installed.length} package(s) locked in manifest.lock v2)`
      );
      return;
    }

    if (subCmd === 'tree') {
      const tomlPath = path.resolve('manifest.toml');
      if (!fs.existsSync(tomlPath)) {
        console.error('Error: manifest.toml not found');
        process.exit(1);
      }
      const tomlContent = fs.readFileSync(tomlPath, 'utf-8');
      const lockPath = path.resolve('manifest.lock');
      const lockContent = fs.existsSync(lockPath) ? fs.readFileSync(lockPath, 'utf-8') : undefined;
      console.log(PackageManager.formatDependencyTree(tomlContent, lockContent));
      return;
    }

    if (subCmd === 'verify') {
      const tomlPath = path.resolve('manifest.toml');
      if (!fs.existsSync(tomlPath)) {
        console.error('Error: manifest.toml not found');
        process.exit(1);
      }
      const tomlContent = fs.readFileSync(tomlPath, 'utf-8');
      const lockPath = path.resolve('manifest.lock');
      const lockContent = fs.existsSync(lockPath) ? fs.readFileSync(lockPath, 'utf-8') : undefined;
      const res = await PackageManager.verifyPackageDetailed(tomlContent, lockContent, {
        cache,
        strictCache: flags.strict,
      });
      if (!res.ok) {
        console.error('Package verification failed:');
        for (const e of res.errors) console.error(`  - ${e}`);
        process.exit(1);
      }
      for (const w of res.warnings) {
        console.log(`  [WARN] ${w}`);
      }
      console.log(
        `Package verification succeeded (lockfile v${res.lockfileVersion}, ${res.verifiedPackages.length} locked package(s) checked).`
      );
      return;
    }

    if (subCmd === 'cache') {
      const cacheAction = flags.positional[1] || 'list';
      if (cacheAction === 'path') {
        console.log(cache.getLocation());
        return;
      }
      const entries = await cache.list();
      if (cacheAction === 'verify') {
        let corrupted = 0;
        for (const e of entries) {
          const check = await cache.get(e.cacheKey, e.integrity);
          if (!check.hit) {
            corrupted++;
            console.error(`[FAIL] ${e.cacheKey}: ${check.error}`);
          } else {
            console.log(`[OK] ${e.cacheKey} (${e.integrity.slice(0, 19)}...)`);
          }
        }
        if (corrupted > 0) process.exit(1);
        console.log(`Cache verified (${entries.length} package archive(s) intact at ${cache.getLocation()})`);
        return;
      }
      console.log(`Package Cache (${cache.backendName} @ ${cache.getLocation()}):`);
      if (entries.length === 0) {
        console.log('  (empty)');
      } else {
        for (const e of entries) {
          console.log(`  - ${e.cacheKey} (${e.byteLength} bytes, ${e.integrity.slice(0, 19)}...)`);
        }
      }
      return;
    }

    if (subCmd === 'clean') {
      const removed = await cache.clean();
      console.log(`Cleared ${removed} cached package artifact(s) from ${cache.getLocation()}`);
      return;
    }

    // Default: list
    const tomlPath = path.resolve('manifest.toml');
    if (!fs.existsSync(tomlPath)) {
      console.log('Available Official Standard Packages:');
      for (const [pkg, versions] of Object.entries(OFFICIAL_PACKAGE_REGISTRY)) {
        const caps = versions[0]?.requiredCapabilities || [];
        console.log(
          `  - ${pkg} (versions: ${versions.map((v) => v.version).join(', ')}) [caps: ${caps.join(', ') || 'pure'}]`
        );
      }
      return;
    }
    const config = PackageManager.parsePackageToml(fs.readFileSync(tomlPath, 'utf-8'));
    const lockPath = path.resolve('manifest.lock');
    const lock = fs.existsSync(lockPath) ? PackageManager.parseLockfile(fs.readFileSync(lockPath, 'utf-8')) : null;
    console.log(`Declared dependencies for '${config.name}' v${config.version}:`);
    for (const [dep, ver] of Object.entries(config.dependencies)) {
      const locked = lock?.packages?.[dep];
      const status = locked ? `locked v${locked.version} ${locked.integrity.slice(0, 19)}...` : 'unlocked';
      console.log(`  - ${dep} = "${ver}" (${status})`);
    }
    return;
  }

  if (command === 'add') {
    await handleAddPackage(flags.positional[0], flags.positional[1] || '^1.0.0');
    return;
  }

  if (command === 'remove') {
    handleRemovePackage(flags.positional[0]);
    return;
  }

  if (command === 'targets') {
    const rustcProbe = detectHostRustc();
    const moveProbe = detectMoveToolchain();
    const solProbe = detectSolanaSbfToolchain();

    console.log('Manifest v1.0 Compiler Targets:\n');
    for (const t of COMPILER_TARGETS) {
      let effectiveStatus: string = `${t.status} (supportLevel=${t.supportLevel})`;
      if (t.id === 'native') {
        effectiveStatus = rustcProbe.available
          ? `available (${rustcProbe.version})`
          : 'requires-toolchain (host rustc missing; source-only)';
      } else if (t.id === 'move') {
        effectiveStatus = moveProbe.availableCli
          ? `available (${moveProbe.availableCli})`
          : 'requires-toolchain (aptos/move/sui CLI missing; source-only)';
      } else if (t.id === 'solana-sbf') {
        effectiveStatus =
          solProbe.anchorAvailable || solProbe.cargoBuildSbfAvailable
            ? `available-with-limitations (Anchor/SBF CLI detected)`
            : 'available-with-limitations (Anchor+IDL+LiteSVM SysProg; host anchor/cargo-build-sbf missing)';
      } else if (t.id === 'evm-solidity') {
        effectiveStatus = 'available-with-limitations (solc + @ethereumjs/evm bundled)';
      } else if (t.id === 'ton-tact') {
        effectiveStatus = 'available-with-limitations (@tact-lang/compiler + @ton/sandbox bundled)';
      }
      console.log(`  ${t.id.padEnd(14)} ${t.name.padEnd(24)} [${effectiveStatus}]`);
      console.log(`                 Artifacts: ${t.artifactExtensions.join(', ') || '(native binary)'}`);
      console.log(`                 ${t.description}`);
    }
    return;
  }

  const file = flags.positional[0];
  if (!file || !fs.existsSync(file)) {
    console.error(`Error: File not found: '${file || ''}'`);
    process.exit(1);
  }

  if (command === 'migrate') {
    const source = fs.readFileSync(file, 'utf-8');
    const targetProf = flags.profile === 'professional' ? 'professional' : 'beginner';
    const res = migrateV0ToV1(source, { targetProfile: targetProf });
    if (flags.out) {
      fs.writeFileSync(flags.out, res.migratedSource, 'utf-8');
      console.log(`Migrated '${file}' -> '${flags.out}' (${res.changes.length} change(s), target hint: ${res.targetHint})`);
    } else {
      process.stdout.write(res.migratedSource);
    }
    for (const w of res.warnings) {
      console.error(`[MIGRATE WARNING] ${w}`);
    }
    return;
  }

  if (command === 'serve') {
    const source = fs.readFileSync(file, 'utf-8');
    const server = new ManifestHttpServer({
      port: flags.port ?? 4000,
      host: flags.host ?? '127.0.0.1',
      grantedCapabilities: flags.allow,
    });
    server.registerCompiledManifestRoute('ANY' as any, '/*', source, {
      files: loadWorkspaceFiles(file),
      allowedCapabilities: flags.allow,
    });
    const bound = await server.start();
    console.log(
      `Manifest HTTP server listening at http://${bound.host}:${bound.port} (capabilities: [${flags.allow.join(', ')}])`
    );
    const shutdown = async () => {
      await server.stop(3000);
      process.exit(0);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    return;
  }

  if (command === 'verify') {
    const bytes = new Uint8Array(fs.readFileSync(file));
    const rustRes = await verifyMbcInRustVm(bytes);
    if (!rustRes.ok) {
      console.error(`Verification FAILED for '${file}':`);
      if (rustRes.error) console.error(`  - [Rust MVM] ${rustRes.error}`);
      process.exit(1);
    }
    console.log(
      `Verified '${file}' (${bytes.length} bytes): module='${rustRes.moduleName}', functions=${rustRes.functions}, constants=${rustRes.constants}, imports=${rustRes.imports}`
    );
    return;
  }

  if (command === 'disassemble') {
    if (file.endsWith('.mbc')) {
      const bytes = new Uint8Array(fs.readFileSync(file));
      const rustDis = await disassembleMbcInRustVm(bytes);
      if (!rustDis.ok || !rustDis.disassembly) {
        console.error(`Disassembly FAILED for '${file}': ${rustDis.error || 'Unknown error'}`);
        process.exit(1);
      }
      console.log(rustDis.disassembly);
      return;
    }
    const source = fs.readFileSync(file, 'utf-8');
    const build = await compileManifestV1(source, {
      target: 'mvm',
      profile: flags.profile,
      entryFile: path.basename(file),
      files: loadWorkspaceFiles(file),
    });
    if (!build.success || !build.disassembly) {
      for (const d of build.diagnostics) console.error(`[${d.code}] line ${d.line}:${d.column} ${d.message}`);
      process.exit(1);
    }
    console.log(build.disassembly);
    return;
  }

  if (command === 'check') {
    const source = fs.readFileSync(file, 'utf-8');
    const res = await checkManifestSource(source, {
      profile: flags.profile,
      entryFile: path.basename(file),
      files: loadWorkspaceFiles(file),
    });
    for (const d of res.diagnostics) {
      console.log(`[${d.severity.toUpperCase()}] ${d.code} (${d.line}:${d.column}): ${d.message}`);
    }
    if (!res.ok) process.exit(1);
    console.log(
      `Check passed (${res.resolvedProfile} profile)${res.capabilityAudit ? ` | requires: [${res.capabilityAudit.declaredRequires.join(', ')}] | inferred effects: [${res.capabilityAudit.inferredModuleEffects.join(', ')}]` : ''}`
    );
    return;
  }

  if (command === 'ir') {
    const source = fs.readFileSync(file, 'utf-8');
    const res = await checkManifestSource(source, {
      profile: flags.profile,
      entryFile: path.basename(file),
      files: loadWorkspaceFiles(file),
    });
    if (!res.ok || !res.irText) {
      for (const d of res.diagnostics) console.error(`[${d.code}] line ${d.line}:${d.column} ${d.message}`);
      process.exit(1);
    }
    console.log(res.irText);
    return;
  }

  if (command === 'bytecode') {
    const source = fs.readFileSync(file, 'utf-8');
    const build = await compileManifestV1(source, {
      target: 'mvm',
      profile: flags.profile,
      entryFile: path.basename(file),
      files: loadWorkspaceFiles(file),
    });
    if (!build.success || !build.mbcBytes) {
      for (const d of build.diagnostics) console.error(`[${d.code}] line ${d.line}:${d.column} ${d.message}`);
      process.exit(1);
    }
    const outPath = flags.out || file.replace(/\.manifest$/i, '') + '.mbc';
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(outPath, build.mbcBytes);
    console.log(`Wrote verified Manifest Bytecode: ${outPath} (${build.mbcBytes.length} bytes)`);
    return;
  }

  if (command === 'build') {
    const source = fs.readFileSync(file, 'utf-8');
    const targetSpec = resolveCompilerTarget(flags.target || 'mvm');
    const build = await compileManifestV1(source, {
      target: targetSpec.id,
      profile: flags.profile,
      entryFile: path.basename(file),
      files: loadWorkspaceFiles(file),
    });
    if (!build.success) {
      for (const d of build.diagnostics) {
        if (d.severity === 'error') {
          console.error(`[${d.code}] line ${d.line}:${d.column} ${d.message}`);
        }
      }
      process.exit(1);
    }

    const outDir = path.resolve(flags.out || 'build');
    fs.mkdirSync(outDir, { recursive: true });

    for (const art of build.artifacts) {
      const rel =
        targetSpec.id === 'move'
          ? art.filename.replace(/^build\//, '')
          : path.basename(art.filename);
      const dest = path.join(outDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (art.isBinary && art.bytes) {
        fs.writeFileSync(dest, art.bytes);
      } else if (art.text !== undefined) {
        fs.writeFileSync(dest, art.text, 'utf-8');
      }
      console.log(`Emitted ${dest}`);
    }

    if (targetSpec.id === 'native' && build.mir) {
      const binFile = path.join(outDir, path.basename(file, '.manifest'));
      const natRes = compileAndRunNativeNode(build.mir, { outBinaryPath: binFile, execute: false });
      if (!natRes.binaryCompiled) {
        console.log(`Note: ${natRes.error || 'Host rustc not found; emitted standalone Rust source only.'}`);
      } else {
        console.log(`Compiled native executable via ${natRes.toolchainVersion}: ${binFile} (${natRes.binarySizeBytes} bytes)`);
      }
    }

    if (targetSpec.id === 'evm-solidity' && build.mir) {
      const solBuild = buildEvmSolidityTarget(build.mir);
      const evmRes = compileSolidityWithSolc(solBuild);
      if (!evmRes.success || !evmRes.bytecodeHex) {
        for (const d of evmRes.diagnostics) {
          console.error(`[${d.code}] ${d.message}`);
        }
        process.exit(1);
      }
      const base = solBuild.contractName;
      fs.writeFileSync(path.join(outDir, `${base}.abi.json`), JSON.stringify(evmRes.abi || [], null, 2), 'utf-8');
      fs.writeFileSync(path.join(outDir, `${base}.bin`), evmRes.bytecodeHex, 'utf-8');
      if (evmRes.deployedBytecodeHex) {
        fs.writeFileSync(path.join(outDir, `${base}.deployed.bin`), evmRes.deployedBytecodeHex, 'utf-8');
      }
      console.log(`Compiled Solidity via solc (${evmRes.compileStatus}/${evmRes.validationStatus}): ${base}.bin`);
    }

    if (targetSpec.id === 'ton-tact' && build.mir) {
      const tactBuild = buildTonTactTarget(build.mir);
      const tonRes = await compileTactInMemory(tactBuild);
      if (!tonRes.success || !tonRes.codeBoc) {
        for (const d of tonRes.diagnostics) {
          console.error(`[${d.code}] ${d.message}`);
        }
        process.exit(1);
      }
      const base = tactBuild.contractName;
      fs.writeFileSync(path.join(outDir, `${base}.code.boc`), tonRes.codeBoc);
      if (tonRes.abiJson) {
        fs.writeFileSync(path.join(outDir, `${base}.abi.json`), tonRes.abiJson, 'utf-8');
      }
      if (tonRes.funcCode) {
        fs.writeFileSync(path.join(outDir, `${base}.code.fc`), tonRes.funcCode, 'utf-8');
      }
      console.log(`Compiled Tact via @tact-lang/compiler (${tonRes.compileStatus}/${tonRes.validationStatus}): ${base}.code.boc (${tonRes.codeBoc.length} bytes)`);
    }

    if (targetSpec.id === 'move' && build.mir) {
      const mvRes = compileMoveNode(build.mir);
      if (!mvRes.success) {
        for (const d of mvRes.diagnostics) {
          console.error(`[${d.code}] ${d.message}`);
        }
        process.exit(1);
      }
      console.log(`[Move Toolchain] ${mvRes.compileStatus} / ${mvRes.validationStatus}: ${mvRes.reason}`);
    }

    if (targetSpec.id === 'solana-sbf') {
      const solProbe = detectSolanaSbfToolchain();
      console.log(`[Solana Toolchain] ${solProbe.compileStatus} / ${solProbe.validationStatus}: ${solProbe.details}`);
    }
    return;
  }

  if (command === 'run') {
    if (file.endsWith('.mbc')) {
      const bytes = new Uint8Array(fs.readFileSync(file));
      const vmRes = await executeMbcInRustVm(bytes, { grantedCapabilities: flags.allow });
      for (const l of vmRes.stdout) console.log(l);
      if (!vmRes.ok) {
        console.error(`Runtime Error: ${vmRes.error}`);
        process.exit(1);
      }
      if (vmRes.returnValue !== 'void') {
        console.log(`=> ${vmRes.returnValue} (${vmRes.returnType}) [${vmRes.steps} steps]`);
      }
      return;
    }

    const source = fs.readFileSync(file, 'utf-8');
    const targetSpec = resolveCompilerTarget(flags.target || 'mvm');

    if (targetSpec.id === 'web-js') {
      const build = await compileManifestV1(source, {
        target: 'web-js',
        profile: flags.profile,
        entryFile: path.basename(file),
        files: loadWorkspaceFiles(file),
      });
      if (!build.success || !build.jsCode) {
        for (const d of build.diagnostics) console.error(`[${d.code}] ${d.message}`);
        process.exit(1);
      }
      const logs: string[] = [];
      const esmStripped = build.jsCode
        .replace(/export\s+function\s+__runManifestModule/g, 'function __runManifestModule')
        .replace(/export\s+default\s+__runManifestModule\s*;?/g, '');
      const scriptSrc = `${esmStripped}\n__runManifestModule({ onOutput: (m) => __hostOut(String(m)) });`;
      const ctx = vm.createContext({
        __hostOut: (s: string) => logs.push(s),
        console: { log: (s: unknown) => logs.push(String(s)), error: (s: unknown) => logs.push(String(s)) },
        Math,
        Date,
        Map,
        Array,
        String,
        Number,
        Boolean,
        BigInt,
        Object,
        JSON,
        Error,
        TextEncoder,
        crypto: globalThis.crypto,
      });
      const res = vm.runInContext(scriptSrc, ctx, { timeout: 5000 });
      for (const l of logs) console.log(l);
      if (res && typeof res.returnValue !== 'undefined') {
        console.log(`=> ${String(res.returnValue)}`);
      }
      return;
    }

    if (targetSpec.id === 'wasm') {
      const build = await compileManifestV1(source, {
        target: 'wasm',
        profile: flags.profile,
        entryFile: path.basename(file),
        files: loadWorkspaceFiles(file),
      });
      if (!build.success || !build.wasmBytes) {
        for (const d of build.diagnostics) console.error(`[${d.code}] ${d.message}`);
        process.exit(1);
      }
      const logs: string[] = [];
      const { instance } = await WebAssembly.instantiate(build.wasmBytes as BufferSource, {
        env: {
          print_i32: (n: number) => logs.push(String(n)),
          print_f64: (n: number) => logs.push(String(n)),
          print_i64: (n: bigint) => logs.push(String(n)),
        },
      });
      const mainFn = instance.exports.main as (() => unknown) | undefined;
      const ret = mainFn ? mainFn() : undefined;
      for (const l of logs) console.log(l);
      if (ret !== undefined) console.log(`=> ${String(ret)}`);
      return;
    }

    if (targetSpec.id === 'native') {
      const check = await checkManifestSource(source, {
        profile: flags.profile,
        entryFile: path.basename(file),
        files: loadWorkspaceFiles(file),
      });
      if (!check.ok || !check.mir) {
        for (const d of check.diagnostics) console.error(`[${d.code}] ${d.message}`);
        process.exit(1);
      }
      const natRes = compileAndRunNativeNode(check.mir, { execute: true });
      if (!natRes.binaryCompiled) {
        console.error(`Native execution unavailable: ${natRes.error || 'Host rustc not found on PATH.'}`);
        process.exit(1);
      }
      if (natRes.stdout) process.stdout.write(natRes.stdout);
      if (!natRes.success) {
        console.error(`Native execution failed (exit ${natRes.exitCode}): ${natRes.error || ''}`);
        process.exit(1);
      }
      return;
    }

    if (targetSpec.id === 'evm-solidity') {
      const check = await checkManifestSource(source, {
        profile: flags.profile,
        entryFile: path.basename(file),
        files: loadWorkspaceFiles(file),
      });
      if (!check.ok || !check.mir) {
        for (const d of check.diagnostics) console.error(`[${d.code}] ${d.message}`);
        process.exit(1);
      }
      const evmRes = await compileAndRunEvmNode(check.mir, { execute: true });
      for (const l of evmRes.logs) console.log(l);
      if (!evmRes.success || evmRes.reverted) {
        for (const d of evmRes.diagnostics) {
          if (d.severity === 'error') console.error(`[${d.code}] ${d.message}`);
        }
        if (evmRes.revertReason) console.error(`EVM Revert: ${evmRes.revertReason}`);
        process.exit(1);
      }
      console.log(`=> ${evmRes.returnValue} [EVM contract=${evmRes.contractAddress}, gas=${evmRes.gasUsed}]`);
      return;
    }

    if (targetSpec.id === 'ton-tact') {
      const check = await checkManifestSource(source, {
        profile: flags.profile,
        entryFile: path.basename(file),
        files: loadWorkspaceFiles(file),
      });
      if (!check.ok || !check.mir) {
        for (const d of check.diagnostics) console.error(`[${d.code}] ${d.message}`);
        process.exit(1);
      }
      const tonRes = await compileAndRunTonNode(check.mir, { execute: true });
      for (const l of tonRes.debugLogs) console.log(l);
      if (!tonRes.success || tonRes.aborted) {
        for (const d of tonRes.diagnostics) {
          if (d.severity === 'error') console.error(`[${d.code}] ${d.message}`);
        }
        if (tonRes.abortReason) console.error(`TVM Abort: ${tonRes.abortReason}`);
        process.exit(1);
      }
      console.log(`=> ${tonRes.returnValue} [TON contract=${tonRes.contractAddress}, gas=${tonRes.gasUsed}, exit=${tonRes.tvmExitCode}]`);
      return;
    }

    if (targetSpec.id === 'move') {
      const check = await checkManifestSource(source, {
        profile: flags.profile,
        entryFile: path.basename(file),
        files: loadWorkspaceFiles(file),
      });
      if (!check.ok || !check.mir) {
        for (const d of check.diagnostics) console.error(`[${d.code}] ${d.message}`);
        process.exit(1);
      }
      const mvRes = compileMoveNode(check.mir);
      console.error(`Move execution unavailable (${mvRes.executionStatus}): ${mvRes.reason}`);
      process.exit(1);
    }

    if (targetSpec.id === 'solana-sbf') {
      const build = await compileManifestV1(source, {
        target: 'solana-sbf',
        profile: flags.profile,
        entryFile: path.basename(file),
        files: loadWorkspaceFiles(file),
      });
      if (!build.success) {
        for (const d of build.diagnostics) console.error(`[${d.code}] ${d.message}`);
        process.exit(1);
      }
      if (build.mir?.contracts && build.mir.contracts.length > 0) {
        const contract = build.mir.contracts[0];
        console.log(
          `[Solana Anchor Lowering] Contract '${contract.name}' generated (${contract.methods.length} method(s), ${contract.stateFields.length} state field(s), IDL + Cargo.toml ready).`
        );
        const initFn = contract.methods.find((m) => m.role === 'init');
        if (initFn && initFn.params.length === 0) {
          const session = new ContractExecutionSession(build.mir, contract.name, {
            grantedCapabilities: flags.allow,
          });
          const res = session.callMethod(initFn.name, {
            args: [],
            sender: 'ManifestHost11111111111111111111111111111111',
          });
          console.log(`[Host Contract Session] init '${initFn.name}': ${res.ok ? 'OK' : res.errorCode}`);
        }
        const probe = detectSolanaSbfToolchain();
        console.log(`[Solana SBF Runtime] ${probe.details}`);
        return;
      }
      const parsed = parseSolanaProgramSource(source);
      if (!parsed.program) {
        console.error('Failed to parse Solana PROGRAM declaration.');
        process.exit(1);
      }
      const sim = new SolanaSimulator(parsed.program);
      sim.initializeDefaultAccounts();
      const firstIx = parsed.program.instructions[0];
      if (firstIx) {
        const tx = sim.executeInstruction(firstIx.name, 'Authority1111111111111111111111111111111111');
        console.log(`[Solana Simulator] ${firstIx.name}: ${tx.success ? 'OK' : `REJECTED (${tx.error})`}`);
      }
      const probe = detectSolanaSbfToolchain();
      console.log(`[Solana SBF Runtime] ${probe.details}`);
      return;
    }

    // Default: run on Rust Manifest Virtual Machine (`mvm`) or host ContractExecutionSession for contract-only modules
    const checkPre = await checkManifestSource(source, {
      profile: flags.profile,
      entryFile: path.basename(file),
      files: loadWorkspaceFiles(file),
    });
    if (
      checkPre.ok &&
      checkPre.mir &&
      checkPre.mir.contracts &&
      checkPre.mir.contracts.length > 0 &&
      !checkPre.mir.functions.some((f) => f.name === 'main')
    ) {
      const contract = checkPre.mir.contracts[0];
      const session = new ContractExecutionSession(checkPre.mir, contract.name, {
        grantedCapabilities: flags.allow,
      });
      console.log(
        `Initialized ContractExecutionSession for '${contract.name}' (methods: ${contract.methods
          .map((m) => `${m.role}:${m.name}`)
          .join(', ')})`
      );
      const zeroArgInit = contract.methods.find((m) => m.role === 'init' && m.params.length === 0);
      if (zeroArgInit) {
        const initRes = session.callMethod(zeroArgInit.name, {
          args: [],
          sender: '0x0000000000000000000000000000000000000001',
        });
        if (!initRes.ok) {
          console.error(`Contract init failed: ${initRes.error || initRes.errorCode}`);
          process.exit(1);
        }
        console.log(`Executed init '${zeroArgInit.name}' cleanly.`);
      }
      return;
    }

    const runRes = await runManifestOnRustMvm(source, {
      profile: flags.profile,
      entryFile: path.basename(file),
      files: loadWorkspaceFiles(file),
      grantedCapabilities: flags.allow,
    });
    for (const l of runRes.stdout) console.log(l);
    if (!runRes.ok) {
      console.error(`Error: ${runRes.error}`);
      process.exit(1);
    }
    if (runRes.returnValue !== 'void') {
      console.log(`=> ${runRes.returnValue} [${runRes.stepsExecuted} MVM steps]`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
