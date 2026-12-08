import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rm, stat, writeFile, mkdir, symlink } from 'node:fs/promises';
import os from 'node:os';
import { join, dirname, basename } from 'node:path';
import { run, download } from '../../../cli/commands/install-terraform.mjs';
import { HASHICORP_FINGERPRINT as F } from '../../../lib/ops/terraform-installer.mjs';

async function fixture(t, fault) {
  const root = await mkdtemp(join(os.tmpdir(), 'tfman-install-test-'));
  const previous = process.env.GITHUB_PATH;
  process.env.GITHUB_PATH = join(root, 'path');
  t.mock.method(os, 'platform', () => 'linux');
  t.mock.method(os, 'arch', () => 'x64');
  t.after(async () => {
    if (previous === undefined) delete process.env.GITHUB_PATH; else process.env.GITHUB_PATH = previous;
    await rm(root, { recursive: true, force: true });
    await assert.rejects(access(root), { code: 'ENOENT' });
  });
  const versionFile = join(root, 'version');
  await writeFile(versionFile, '1.9.0\n');
  await writeFile(process.env.GITHUB_PATH, 'existing\n');
  const payload = 'fake zip';
  const hash = createHash('sha256').update(payload).digest('hex');
  let temp, extracted = false;
  const deps = {
    _download: async (url, dest) => {
      temp = dirname(dest);
      assert.equal(url, `https://releases.hashicorp.com/terraform/1.9.0/${basename(dest)}`);
      if (fault === 'download') throw new Error('download failed');
      await writeFile(dest, dest.endsWith('SHA256SUMS') ? `${fault === 'hash' ? '0'.repeat(64) : hash}  ${fault === 'missing' ? 'other.zip' : 'terraform_1.9.0_linux_amd64.zip'}\n` : payload);
    },
    _runGpg: async (args, env) => {
      assert.equal((await stat(env.GNUPGHOME)).mode & 0o777, 0o700);
      if (args.includes('--import')) { assert.ok(args.at(-1).endsWith('/keys/hashicorp.asc')); return ''; }
      assert.ok(args[5].endsWith('SHA256SUMS.72D7468F.sig'));
      assert.deepEqual(args.slice(0, 5), ['--batch', '--no-tty', '--status-fd', '1', '--verify']);
      if (fault === 'gpg') throw Object.assign(new Error('gpg verify failed'), { stdout: `[GNUPG:] VALIDSIG ${F} 2026-01-01 1767225600 0 4 0 1 8 00 ${F}` });
      return `[GNUPG:] VALIDSIG ${F} 2026-01-01 1767225600 0 4 0 1 8 00 ${fault === 'fingerprint' ? 'A'.repeat(40) : F}`;
    },
    _extract: async (zip, dir) => {
      extracted = true;
      assert.equal(zip, join(temp, 'terraform_1.9.0_linux_amd64.zip'));
      assert.notEqual(dir, join(root, 'bin'));
      if (fault === 'extract') throw new Error('extraction failed');
      if (fault === 'directory') return mkdir(join(dir, 'terraform'));
      if (fault === 'symlink') return symlink(versionFile, join(dir, 'terraform'));
      await writeFile(join(dir, 'terraform'), 'fake executable');
    },
  };
  return { root, versionFile, deps, args: { 'version-file': versionFile, 'install-dir': join(root, 'bin') }, check: async expected => {
    assert.equal(extracted, expected);
    if (temp) await assert.rejects(access(temp), { code: 'ENOENT' });
    assert.equal(await readFile(process.env.GITHUB_PATH, 'utf8'), `existing\n${expected ? join(root, 'bin') + '\n' : ''}`);
  } };
}
it('installs verified bytes, sets permissions and appends PATH', async t => {
  const f = await fixture(t);
  assert.equal(await run(f.args, f.deps), undefined);
  await f.check(true);
  assert.equal((await stat(join(f.root, 'bin/terraform'))).mode & 0o777, 0o755);
});
for (const [fault, error] of [['download', /download failed/], ['gpg', /gpg verify failed/], ['fingerprint', /fingerprint/], ['hash', /SHA256 mismatch/], ['missing', /missing from SHA256SUMS/]]) {
  it(`fails closed on ${fault} failure`, async t => {
    const f = await fixture(t, fault);
    await assert.rejects(run(f.args, f.deps), error);
    await f.check(false);
  });
}
it('requires a version file and removes only one trailing newline', async t => {
  await assert.rejects(run({}), /Missing required arguments/);
  const f = await fixture(t);
  await writeFile(f.versionFile, '1.9.0\n\n');
  await assert.rejects(run(f.args, f.deps), /Invalid Terraform version/);
  await f.check(false);
});

for (const fault of ['extract', 'directory', 'symlink']) {
  it(`keeps PATH unchanged on ${fault} extraction result`, async t => {
    const f = await fixture(t, fault);
    await assert.rejects(run(f.args, f.deps), /extraction failed|not a regular file/);
    assert.equal(await readFile(process.env.GITHUB_PATH, 'utf8'), 'existing\n');
    await assert.rejects(access(join(f.root, 'bin/terraform')), { code: 'ENOENT' });
  });
}
it('overwrites an existing executable', async t => {
  const f = await fixture(t);
  await mkdir(join(f.root, 'bin'));
  await writeFile(join(f.root, 'bin/terraform'), 'old');
  await run(f.args, f.deps);
  assert.equal(await readFile(join(f.root, 'bin/terraform'), 'utf8'), 'fake executable');
});
const releaseUrl = 'https://releases.hashicorp.com/terraform/file';
for (const [name, fetcher, error] of [
  ['other host', () => new Response(null, { status: 302, headers: { location: 'https://example.invalid/file' } }), /Invalid Terraform download URL/],
  ['http', () => new Response(null, { status: 302, headers: { location: 'http://releases.hashicorp.com/file' } }), /Invalid Terraform download URL/],
  ['loop', () => new Response(null, { status: 302, headers: { location: '/loop' } }), /Too many/],
  ['non-2xx', () => new Response('error', { status: 503 }), /HTTP 503/],
  ['missing location', () => new Response(null, { status: 302 }), /Missing download redirect/],
]) {
  it(`rejects download ${name}`, async t => {
    const f = await fixture(t);
    let calls = 0;
    const dest = join(f.root, 'download');
    await assert.rejects(download(releaseUrl, dest, (url, options) => {
      calls++;
      assert.equal(options.redirect, 'manual');
      return fetcher();
    }), error);
    assert.equal(calls, name === 'loop' ? 11 : 1);
    await assert.rejects(access(dest), { code: 'ENOENT' });
  });
}
it('follows same-host HTTPS redirects', async t => {
  const f = await fixture(t);
  let calls = 0;
  const dest = join(f.root, 'download');
  await download(releaseUrl, dest, (url, options) => {
    assert.equal(options.redirect, 'manual');
    if (calls++ === 0) return new Response(null, { status: 302, headers: { location: '/next' } });
    assert.equal(url.href, 'https://releases.hashicorp.com/next');
    return new Response('complete');
  });
  assert.equal(await readFile(dest, 'utf8'), 'complete');
});
function brokenResponse() {
  let sent = false;
  return new Response(new ReadableStream({ pull(controller) {
    if (sent) controller.error(new Error('truncated body'));
    else { sent = true; controller.enqueue(new TextEncoder().encode('partial')); }
  } }));
}
it('removes a partial download and fails installation on stream errors', async t => {
  const f = await fixture(t);
  const dest = join(f.root, 'partial');
  await assert.rejects(download(releaseUrl, dest, brokenResponse), /truncated body/);
  await assert.rejects(access(dest), { code: 'ENOENT' });
  delete f.deps._download;
  await assert.rejects(run(f.args, { ...f.deps, _fetch: brokenResponse }), /truncated body/);
  await f.check(false);
});
it('explains a missing pinned-key signature', async t => {
  const f = await fixture(t);
  delete f.deps._download;
  const urls = [];
  await assert.rejects(run(f.args, { ...f.deps, _fetch: url => {
    urls.push(url.href);
    return new Response('body', { status: url.pathname.endsWith('.sig') ? 404 : 200 });
  } }), /no signature from the pinned key for Terraform 1.9.0; versions released before this key was published are not supported/);
  assert.equal(urls[1], 'https://releases.hashicorp.com/terraform/1.9.0/terraform_1.9.0_SHA256SUMS.72D7468F.sig');
  await f.check(false);
});
