import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createAuthManager,
  encodeOpenSshEd25519PrivateKey,
  encodeOpenSshEd25519PublicKey,
  parseOpenSshEd25519PublicKey,
} from './auth.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const commentArg = args.find((a) => !a.startsWith('--')) || `dev-${crypto.randomBytes(2).toString('hex')}`;
const autoAuthorize = args.includes('--authorize');

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const rawPub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
const rawSeed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);

const pubLine = encodeOpenSshEd25519PublicKey(rawPub, commentArg);
const privPem = encodeOpenSshEd25519PrivateKey(rawSeed, rawPub, commentArg);
const parsed = parseOpenSshEd25519PublicKey(pubLine);

console.log('=== Generated Ed25519 SSH Key Pair ===\n');
console.log(`Fingerprint: ${parsed.fingerprint}`);
console.log('\n--- Public Key (append to server authorized_keys) ---');
console.log(pubLine);
console.log('\n--- Private Key (keep secret on client / import into browser) ---');
console.log(privPem.trimEnd());

if (autoAuthorize) {
  const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
  const auth = createAuthManager({
    dataDir,
    authorizedKeysPath: process.env.AUTHORIZED_KEYS_PATH || '',
  });
  auth.appendAuthorizedKey(pubLine);
  console.log(`\n[OK] Public key appended to: ${auth.keysFile}`);

  const outPriv = path.join(dataDir, `test_${commentArg}_id_ed25519`);
  fs.writeFileSync(outPriv, privPem, { encoding: 'utf8', mode: 0o600 });
  console.log(`[OK] Test private key saved to: ${outPriv}`);
}
