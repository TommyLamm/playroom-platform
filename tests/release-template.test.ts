import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { makeZip } from './helpers.js';

const run = promisify(execFile);

test('release workflow keeps the runner context out of job-level env and exports work paths', async () => {
  const workflow = await fs.readFile('templates/game-release.yml', 'utf8');
  // GitHub rejects the whole workflow ("Unrecognized named-value: 'runner'") when
  // jobs.<job_id>.env uses the runner context, so tag pushes would never release.
  const jobHeader = workflow.match(/\n {2}release:\r?\n([\s\S]*?)\r?\n {4}steps:/)?.[1];
  assert.ok(jobHeader, 'workflow must define the release job');
  assert.doesNotMatch(jobHeader, /runner\./);
  const setPaths = workflow.match(/- name: Set work paths\r?\n\s+run: \|\r?\n([\s\S]*?)\r?\n\s+- uses: actions\/checkout/)?.[1];
  assert.ok(setPaths, 'workflow must export its work paths before checkout');
  assert.match(setPaths, /"PLATFORM_DIR=\$RUNNER_TEMP\/playroom-platform-tools" >> "\$GITHUB_ENV"/);
  assert.match(setPaths, /"GAME_ZIP=\$RUNNER_TEMP\/playroom-release\/game\.zip" >> "\$GITHUB_ENV"/);
  assert.doesNotMatch(workflow, /working-directory: \$\{\{\s*env\.PLATFORM_DIR/);
});

test('release workflow verifies a pinned archive and rejects changed checksum or unsafe lock paths', async (t) => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'playroom-tool-lock-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  await run(process.execPath, ['--import', 'tsx', 'scripts/build-game-tools.ts']);
  const workflow = await fs.readFile('templates/game-release.yml', 'utf8');
  const checks = [...workflow.matchAll(/node --input-type=module <<'JS'\r?\n([\s\S]*?)\r?\n\s+JS/g)].map((match) => match[1]);
  assert.equal(checks.length, 3);
  const lock = JSON.parse(await fs.readFile('templates/game-tools.lock.json', 'utf8'));
  const lockFile = path.join(temporary, '.playroom', 'game-tools.lock.json');
  await fs.mkdir(path.dirname(path.join(temporary, lock.archive)), { recursive: true });
  await fs.copyFile(`artifacts/playroom-game-tools-${lock.toolsVersion}.zip`, path.join(temporary, lock.archive));
  await fs.writeFile(lockFile, JSON.stringify(lock));
  const envFile = path.join(temporary, 'github-env');
  const env = { ...process.env, GITHUB_ENV: envFile };
  await run(process.execPath, ['--input-type=module', '--eval', checks[1]], { env, cwd: temporary });
  assert.match(await fs.readFile(envFile, 'utf8'), /TOOLS_VERSION=1.2.0/);
  await fs.writeFile(lockFile, JSON.stringify({ ...lock, sha256: '0'.repeat(64) }));
  await assert.rejects(run(process.execPath, ['--input-type=module', '--eval', checks[1]], { env, cwd: temporary }), /checksum differs/);
  await fs.writeFile(lockFile, JSON.stringify({ ...lock, archive: '../outside.zip' }));
  await assert.rejects(run(process.execPath, ['--input-type=module', '--eval', checks[1]], { env, cwd: temporary }), /archive path/);
  const verified = { ...env, PLATFORM_DIR: path.resolve('artifacts/game-tools/1.2.0'), TOOLS_VERSION: '1.2.0', TOOLS_SHA256: lock.sha256 };
  await run(process.execPath, ['--input-type=module', '--eval', checks[2]], { env: verified });
  await assert.rejects(run(process.execPath, ['--input-type=module', '--eval', checks[2]], { env: { ...verified, TOOLS_VERSION: '9.0.0' } }), /metadata version differs/);
});

test('release version check uses environment values and rejects mismatched tags', async (t) => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'playroom-release-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const directory = path.join(temporary, 'built game');
  await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, 'game.json'), JSON.stringify({ version: '1.2.3' }));
  const workflow = await fs.readFile('templates/game-release.yml', 'utf8');
  const code = workflow.match(/node --input-type=module <<'JS'\r?\n([\s\S]*?)\r?\n\s+JS/)?.[1];
  assert.ok(code, 'workflow must contain its version check');
  const envFile = path.join(temporary, 'github-env');
  const env = {
    ...process.env,
    GITHUB_WORKSPACE: temporary,
    GITHUB_ENV: envFile,
    GAME_DIR: 'built game',
    RELEASE_TAG: 'v1.2.3',
  };
  await run(process.execPath, ['--input-type=module', '--eval', code], { env });
  assert.equal(await fs.readFile(envFile, 'utf8'), `GAME_PATH=${directory}\nRELEASE_PRERELEASE=false\n`);
  await assert.rejects(
    run(process.execPath, ['--input-type=module', '--eval', code], {
      env: { ...env, RELEASE_TAG: 'v1.2.4' },
    }),
    /Tag and manifest version differ/,
  );
  await assert.rejects(
    run(process.execPath, ['--input-type=module', '--eval', code], {
      env: { ...env, RELEASE_TAG: 'v1.2.3$(echo unsafe)' },
    }),
    /Tag and manifest version differ/,
  );
  await assert.rejects(
    run(process.execPath, ['--input-type=module', '--eval', code], {
      env: { ...env, GAME_DIR: '../outside' },
    }),
    /GAME_DIR must be a directory inside/,
  );
  await fs.writeFile(path.join(directory, 'game.json'), JSON.stringify({ version: '1.2.3-beta.1' }));
  await fs.writeFile(envFile, '');
  await run(process.execPath, ['--input-type=module', '--eval', code], {
    env: { ...env, RELEASE_TAG: 'v1.2.3-beta.1' },
  });
  assert.equal(await fs.readFile(envFile, 'utf8'), `GAME_PATH=${directory}\nRELEASE_PRERELEASE=true\n`);
});

test('release publish command passes the prerelease flag and quotes artifact arguments', async (t) => {
  const bash = process.platform === 'win32'
    ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe')
    : 'bash';
  if (process.platform === 'win32') {
    try { await fs.access(bash); }
    catch { t.skip('Git Bash is required to execute the workflow publish command'); return; }
  }
  const workflow = await fs.readFile('templates/game-release.yml', 'utf8');
  const command = workflow.match(/run: (gh release create[^\r\n]+)/)?.[1];
  assert.ok(command);
  // A shell function records arguments without contacting GitHub or creating a release.
  for (const prerelease of ['false', 'true']) {
    const env = {
      ...process.env, RELEASE_TAG: prerelease === 'true' ? 'v1.2.3-beta.1' : 'v1.2.3',
      GAME_ZIP: '/tmp/build output/game.zip', RELEASE_REPO: 'example/game', RELEASE_PRERELEASE: prerelease,
    };
    const result = await run(bash, ['-c', 'gh() { printf "%s\\n" "$@"; }\n' + command], { env });
    assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
      'release', 'create', env.RELEASE_TAG, env.GAME_ZIP, '--repo', env.RELEASE_REPO,
      '--verify-tag', '--generate-notes', `--prerelease=${prerelease}`,
    ]);
  }
});

test('release CLI accepts a complete artifact and rejects invalid ZIP contents', async (t) => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'playroom-release-cli-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const directory = path.join(temporary, 'build output');
  await fs.cp('examples/starter', directory, { recursive: true });
  const zip = path.join(temporary, 'game.zip');
  const packed = await run(process.execPath, ['--import', 'tsx', 'scripts/pack-game.ts', directory, zip]);
  assert.match(packed.stdout, /Packed signal-tap/);
  const validated = await run(process.execPath, ['--import', 'tsx', 'scripts/validate-game.ts', zip]);
  assert.match(validated.stdout, /Valid: signal-tap/);
  const invalid = await makeZip(path.join(temporary, 'invalid.zip'), undefined, [
    { name: 'INDEX.html', contents: 'case collision' },
  ]);
  await assert.rejects(
    run(process.execPath, ['--import', 'tsx', 'scripts/validate-game.ts', invalid]),
    /重複/,
  );
  await fs.rm(path.join(directory, 'index.html'));
  await assert.rejects(
    run(process.execPath, ['--import', 'tsx', 'scripts/pack-game.ts', directory, zip]),
    /index.html/,
  );
});
