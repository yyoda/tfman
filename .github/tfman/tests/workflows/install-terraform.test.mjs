import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

for (const name of ['pr-comment', 'pr-review', 'drift-detection', 'manual-ops']) {
  it(`${name} installs verified Terraform after checkout in the matrix directory`, async () => {
    const source = await readFile(new URL(`../../../workflows/${name}.yml`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /hashicorp\/setup-terraform|tf-version/);
    const command = 'node "$GITHUB_WORKSPACE/.github/tfman/cli/index.mjs" install-terraform --version-file .terraform-version';
    assert.equal(source.split(command).length, 2);
    const job = source.slice(0, source.indexOf(command)).split(/\n  [\w-]+:\n/).at(-1);
    assert.match(job, /uses: actions\/checkout@/);
    assert.ok(job.includes('working-directory: ${{ matrix.path }}'));
    assert.match(job, /- name: Install Terraform\n        run: $/);
  });
}
