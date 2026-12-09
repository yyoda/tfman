import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, mkdtemp, rm, writeFile, access, readdir, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runCommand } from '../../../lib/utils.mjs';
import { assertSigningFingerprint, HASHICORP_KEY_ID, assertVersion, parseSha256Sums, parseValidSig, platformSuffix, HASHICORP_FINGERPRINT as F } from '../../../lib/ops/terraform-installer.mjs';

const valid = (signer = F, primary = F) => `[GNUPG:] VALIDSIG ${signer} 2026-01-01 1767225600 0 4 0 1 8 00 ${primary}`;
it('accepts only exact stable versions', () => {
  assert.equal(assertVersion('1.9.0'), '1.9.0');
  for (const value of ['1.9.0-beta', '../x', '', '1.9.0\n', '1.9.\n0', '1.9. 0', 'v1.9.0', ' 1.9.0']) assert.throws(() => assertVersion(value));
});
it('parses checksums strictly', () => {
  const hash = 'a'.repeat(64);
  assert.equal(parseSha256Sums(`${hash}  file.zip\n`).get('file.zip'), hash);
  assert.equal(parseSha256Sums(`${hash} *file.zip`).get('file.zip'), hash);
  for (const value of ['', `${hash}  file\n${hash}  file`, `${'g'.repeat(64)}  file`, `${hash}   file`, `${hash}  file `, `${hash.slice(1)}  file`]) assert.throws(() => parseSha256Sums(value));
});
it('requires a primary fingerprint and rejects bad signature statuses', () => {
  assert.equal(parseValidSig(valid()), F);
  assert.equal(parseValidSig(valid('A'.repeat(40))), F);
  assert.equal(parseValidSig(valid(F, 'B'.repeat(40))), 'B'.repeat(40));
  for (const status of ['BADSIG', 'ERRSIG', 'EXPKEYSIG', 'REVKEYSIG', 'EXPSIG']) {
    assert.throws(() => parseValidSig(`${valid()}\n[GNUPG:] ${status} key`));
  }
  assert.throws(() => parseValidSig(''));
  assert.throws(() => parseValidSig(valid().slice(0, -41)));
});
it('supports only Linux amd64 and arm64', () => {
  assert.equal(platformSuffix('linux', 'x64'), 'linux_amd64');
  assert.equal(platformSuffix('linux', 'arm64'), 'linux_arm64');
  for (const pair of [['darwin', 'arm64'], ['linux', 'ia32'], ['win32', 'x64']]) assert.throws(() => platformSuffix(...pair));
});
it('pins the armored primary public key fingerprint without gpg', async () => {
  const armor = await readFile(new URL('../../../keys/hashicorp.asc', import.meta.url), 'utf8');
  const encoded = armor.split(/\r?\n/).filter(line => /^[A-Za-z0-9+/]+={0,2}$/.test(line)).join('');
  const bytes = Buffer.from(encoded, 'base64');
  let offset = 0;
  while (offset < bytes.length) {
    const header = bytes[offset++];
    assert.ok(header & 0x80);
    let tag, length;
    if (header & 0x40) {
      tag = header & 63;
      const first = bytes[offset++];
      if (first < 192) length = first;
      else if (first < 224) length = ((first - 192) << 8) + bytes[offset++] + 192;
      else if (first === 255) { length = bytes.readUInt32BE(offset); offset += 4; }
      else assert.fail('Partial packet lengths are unsupported');
    } else {
      tag = (header >> 2) & 15;
      const type = header & 3;
      assert.notEqual(type, 3);
      const size = 1 << type;
      length = bytes.readUIntBE(offset, size); offset += size;
    }
    assert.ok(offset + length <= bytes.length);
    const body = bytes.subarray(offset, offset + length);
    if (tag === 6) {
      assert.equal(body[0], 4);
      const prefix = Buffer.alloc(3); prefix[0] = 0x99; prefix.writeUInt16BE(body.length, 1);
      assert.equal(createHash('sha1').update(prefix).update(body).digest('hex').toUpperCase(), F);
      return;
    }
    offset += length;
  }
  assert.fail('Missing primary public-key packet');
});
it('verifies a real signature with an ephemeral GPG key', async t => {
  const probe = spawnSync('gpg', ['--version']);
  if (probe.error?.code === 'ENOENT') { t.skip('gpg is not on PATH'); return; }
  assert.ifError(probe.error);
  assert.equal(probe.status, 0);
  const home = await mkdtemp(join(tmpdir(), 'tfman-gpg-test-'));
  t.after(async () => { await rm(home, { recursive: true, force: true }); await assert.rejects(access(home), { code: 'ENOENT' }); });
  const gpg = args => runCommand('gpg', ['--batch', '--no-tty', ...args], { env: { ...process.env, GNUPGHOME: home } });
  await gpg(['--pinentry-mode', 'loopback', '--passphrase', '', '--quick-generate-key', 'Installer Test <installer@example.invalid>', 'rsa2048', 'sign', '0']);
  const listing = (await gpg(['--with-colons', '--list-keys'])).stdout;
  const primary = listing.split('\n').find(line => line.startsWith('fpr:')).split(':')[9];
  const sums = join(home, 'SHA256SUMS');
  await writeFile(sums, `${'a'.repeat(64)}  fake.zip\n`);
  await gpg(['--pinentry-mode', 'loopback', '--passphrase', '', '--detach-sign', sums]);
  const status = (await gpg(['--status-fd', '1', '--verify', `${sums}.sig`, sums])).stdout;
  assert.equal(parseValidSig(status), primary);
});

it('derives the filename key ID from the full pinned fingerprint', () => {
  assert.equal(HASHICORP_KEY_ID, F.slice(-8));
});
for (const scenario of ['signing subkey', 'tampered sums', 'different key']) {
  it(`verifies real GPG behavior: ${scenario}`, async t => {
    const probe = spawnSync('gpg', ['--version']);
    if (probe.error?.code === 'ENOENT') return t.skip('gpg is not on PATH');
    assert.ifError(probe.error);
    assert.equal(probe.status, 0);
    const home = await mkdtemp(join(tmpdir(), 'tfman-gpg-test-'));
    t.after(async () => { await rm(home, { recursive: true, force: true }); await assert.rejects(access(home), { code: 'ENOENT' }); });
    const gpg = args => runCommand('gpg', ['--batch', '--no-tty', ...args], { env: { ...process.env, GNUPGHOME: home } });
    const secret = ['--pinentry-mode', 'loopback', '--passphrase', ''];
    await gpg([...secret, '--quick-generate-key', 'Installer Test <installer@example.invalid>', 'rsa2048', 'cert', '0']);
    const primary = (await gpg(['--with-colons', '--list-keys'])).stdout.split('\n').find(line => line.startsWith('fpr:')).split(':')[9];
    await gpg([...secret, '--quick-add-key', primary, 'rsa2048', 'sign', '0']);
    const sums = join(home, 'SHA256SUMS');
    await writeFile(sums, `${'a'.repeat(64)}  fake.zip\n`);
    await gpg([...secret, '--detach-sign', sums]);
    if (scenario === 'tampered sums') {
      await writeFile(sums, `${'b'.repeat(64)}  fake.zip\n`);
      await assert.rejects(gpg(['--status-fd', '1', '--verify', `${sums}.sig`, sums]));
    } else {
      const status = (await gpg(['--status-fd', '1', '--verify', `${sums}.sig`, sums])).stdout;
      if (scenario === 'different key') assert.throws(() => assertSigningFingerprint(status), /fingerprint/);
      else {
        const fields = status.split('\n').find(line => line.startsWith('[GNUPG:] VALIDSIG ')).split(/\s+/);
        assert.notEqual(fields[2], primary);
        assert.equal(fields[11], primary);
        assert.doesNotThrow(() => assertSigningFingerprint(status, primary));
      }
    }
  });
}
it('extracts only terraform from a real zip', async t => {
  for (const tool of ['zip', 'unzip']) {
    const probe = spawnSync(tool, ['-v']);
    if (probe.error?.code === 'ENOENT') return t.skip(`${tool} is not on PATH`);
    assert.ifError(probe.error);
    assert.equal(probe.status, 0);
  }
  const root = await mkdtemp(join(tmpdir(), 'tfman-unzip-test-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); await assert.rejects(access(root), { code: 'ENOENT' }); });
  await writeFile(join(root, 'terraform'), 'executable');
  await writeFile(join(root, 'extra'), 'extra');
  const archive = join(root, 'release.zip');
  await runCommand('zip', ['-j', archive, join(root, 'terraform'), join(root, 'extra')]);
  const destination = join(root, 'extracted');
  await mkdir(destination);
  const { extract } = await import('../../../cli/commands/install-terraform.mjs');
  await extract(archive, destination);
  assert.deepEqual(await readdir(destination), ['terraform']);
  assert.equal(await readFile(join(destination, 'terraform'), 'utf8'), 'executable');
});
