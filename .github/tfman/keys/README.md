# Terraform release signing key

Pinned primary fingerprint: `C874011F0AB405110D02105534365D9472D7468F`.

Source: https://www.hashicorp.com/trust/security
Public key: https://www.hashicorp.com/.well-known/pgp-key.txt

Inspect the primary fingerprint with `gpg --show-keys --with-fingerprint .github/tfman/keys/hashicorp.asc` and compare it with the official security page. Signing subkeys have separate fingerprints; the installer checks the primary fingerprint.

For rotation, replace `hashicorp.asc`, update `HASHICORP_FINGERPRINT` in `lib/ops/terraform-installer.mjs`, and run the installer tests. A reviewer must compare the replacement primary fingerprint against the official security page before accepting the change.

To refresh the key file under the same primary fingerprint (new subkeys, expiry extensions, or revocation):

1. Re-download the key from https://www.hashicorp.com/.well-known/pgp-key.txt.
2. Confirm that the primary fingerprint is unchanged and check for revocation certificates before replacing `hashicorp.asc`.
3. Confirm that the signing subkey for a current release is present and unexpired, and verify that release's signature with the refreshed file. The signing subkey currently in use is `374EC75B485913604A831CC7C820C6D5CD27AB87`. The primary key and this subkey expire on 2030-03-01; refresh before then.
4. Run the installer tests and require review of the refreshed file. Keep `HASHICORP_FINGERPRINT` unchanged for this procedure.
