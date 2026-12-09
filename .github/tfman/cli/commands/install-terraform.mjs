import { readFile, mkdtemp, chmod, mkdir, appendFile, rm, lstat, copyFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireArgs, runCommand } from '../../lib/utils.mjs';
import { assertVersion, parseSha256Sums, assertSigningFingerprint, platformSuffix, HASHICORP_KEY_ID } from '../../lib/ops/terraform-installer.mjs';

export async function download(url, destPath, _fetch = globalThis.fetch) {
  // Validate every redirect before requesting it, keeping downloads on the release host.
  for (let redirects = 0; redirects <= 10; redirects++) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.host !== 'releases.hashicorp.com' || parsed.username || parsed.password) {
      throw new Error('Invalid Terraform download URL');
    }
    const response = await _fetch(parsed, { redirect: 'manual' });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location) throw new Error('Missing download redirect location');
      url = new URL(location, parsed).href;
      continue;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw Object.assign(new Error(`Terraform download failed: HTTP ${response.status}`), { status: response.status });
    }
    let created = false;
    const output = createWriteStream(destPath, { flags: 'wx' });
    output.once('open', () => { created = true; });
    try {
      await pipeline(Readable.fromWeb(response.body), output);
    } catch (error) {
      if (created) await rm(destPath, { force: true });
      throw error;
    }
    return;
  }
  throw new Error('Too many Terraform download redirects');
}

async function runGpg(args, env) {
  return (await runCommand('gpg', args, { env })).stdout;
}

export async function extract(zipPath, dir) {
  await runCommand('unzip', ['-o', zipPath, 'terraform', '-d', dir]);
}

/** Installs only a release authenticated by the pinned signing key. */
export async function run(args, { _fetch = globalThis.fetch, _download = (url, dest) => download(url, dest, _fetch), _runGpg = runGpg, _extract = extract } = {}) {
  requireArgs(args, ['version-file']);
  const version = assertVersion((await readFile(args['version-file'], 'utf8')).replace(/\n$/, ''));
  const suffix = platformSuffix(os.platform(), os.arch());
  const installDir = resolve(args['install-dir'] ?? join(process.env.RUNNER_TEMP || os.tmpdir(), 'terraform-bin'));
  if (/[\r\n]/.test(installDir)) throw new Error('Invalid install directory');
  const temp = await mkdtemp(join(os.tmpdir(), 'tfman-terraform-'));
  try {
    const home = await mkdtemp(join(temp, 'gnupg-'));
    await chmod(home, 0o700);
    const sumsName = `terraform_${version}_SHA256SUMS`;
    const zipName = `terraform_${version}_${suffix}.zip`;
    const signatureName = `${sumsName}.${HASHICORP_KEY_ID}.sig`;
    for (const name of [sumsName, signatureName, zipName]) {
      try {
        await _download(`https://releases.hashicorp.com/terraform/${version}/${name}`, join(temp, name));
      } catch (error) {
        if (name === signatureName && error.status === 404) {
          throw new Error(`no signature from the pinned key for Terraform ${version}; versions released before this key was published are not supported`, { cause: error });
        }
        throw error;
      }
    }
    const env = { ...process.env, GNUPGHOME: home };
    const key = fileURLToPath(new URL('../../keys/hashicorp.asc', import.meta.url));
    await _runGpg(['--batch', '--no-tty', '--import', key], env);
    const status = await _runGpg(['--batch', '--no-tty', '--status-fd', '1', '--verify', join(temp, signatureName), join(temp, sumsName)], env);
    assertSigningFingerprint(status);
    const expected = parseSha256Sums(await readFile(join(temp, sumsName), 'utf8')).get(zipName);
    if (!expected) throw new Error('Terraform zip missing from SHA256SUMS');
    const actual = createHash('sha256').update(await readFile(join(temp, zipName))).digest('hex');
    if (actual !== expected) throw new Error('Terraform zip SHA256 mismatch');
    const extractedDir = await mkdtemp(join(temp, 'extract-'));
    await _extract(join(temp, zipName), extractedDir);
    const executable = join(extractedDir, 'terraform');
    if (!(await lstat(executable)).isFile()) throw new Error('Extracted Terraform is not a regular file');
    await chmod(executable, 0o755);
    await mkdir(installDir, { recursive: true });
    const destination = join(installDir, 'terraform');
    await rm(destination, { force: true });
    await copyFile(executable, destination);
    if (process.env.GITHUB_PATH) await appendFile(process.env.GITHUB_PATH, `${installDir}\n`);
    console.error(`Installed verified Terraform ${version}`);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
