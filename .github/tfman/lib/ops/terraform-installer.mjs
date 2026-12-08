export const HASHICORP_FINGERPRINT = 'C874011F0AB405110D02105534365D9472D7468F';
export const HASHICORP_KEY_ID = HASHICORP_FINGERPRINT.slice(-8);

export function assertSigningFingerprint(status, expected = HASHICORP_FINGERPRINT) {
  if (parseValidSig(status) !== expected) throw new Error('Unexpected Terraform signing fingerprint');
}

/** Accepts only stable, exact release versions. */
export function assertVersion(version) {
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version) || /\s/.test(version)) {
    throw new Error('Invalid Terraform version');
  }
  return version;
}

/** Parses the strict sha256sum format, rejecting ambiguous entries. */
export function parseSha256Sums(text) {
  const lines = text.replace(/\n$/, '').split('\n');
  const sums = new Map();
  for (const line of lines) {
    const match = /^([a-fA-F0-9]{64}) [ *](\S+)$/.exec(line);
    if (!match || sums.has(match[2])) throw new Error('Malformed or duplicate SHA256SUMS entry');
    sums.set(match[2], match[1].toLowerCase());
  }
  return sums;
}

/** Returns the primary fingerprint, including for subkey signatures. */
export function parseValidSig(statusOutput) {
  let fingerprint;
  for (const line of statusOutput.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields[0] !== '[GNUPG:]') continue;
    if (['BADSIG', 'ERRSIG', 'EXPKEYSIG', 'REVKEYSIG', 'EXPSIG'].includes(fields[1])) {
      throw new Error(`Rejected GPG status: ${fields[1]}`);
    }
    if (fields[1] === 'VALIDSIG') {
      const primary = fields[11];
      if (!/^[A-Fa-f0-9]{40}$/.test(primary ?? '') || fingerprint) throw new Error('Invalid VALIDSIG primary fingerprint');
      fingerprint = primary.toUpperCase();
    }
  }
  if (!fingerprint) throw new Error('Missing VALIDSIG primary fingerprint');
  return fingerprint;
}

export function platformSuffix(platform, arch) {
  if (platform === 'linux' && ['x64', 'arm64'].includes(arch)) {
    return `linux_${arch === 'x64' ? 'amd64' : 'arm64'}`;
  }
  throw new Error(`Unsupported Terraform platform: ${platform}/${arch}`);
}
