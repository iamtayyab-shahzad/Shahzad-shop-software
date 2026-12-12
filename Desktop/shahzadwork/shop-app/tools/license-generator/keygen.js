// Run ONCE on the developer's computer to create the signing keys.
//   npm run license:keygen
// - Writes the PUBLIC key into server/license-public.pem (this ships with the program).
// - Writes the PRIVATE key into tools/license-generator/private-key.pem.
//   Keep this file secret. Anyone with it can create license keys.
//   Never copy it to the shop's computer. Do not share this folder with the shop.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const privatePath = path.join(here, 'private-key.pem');
const publicPath = path.join(here, '..', '..', 'server', 'license-public.pem');

if (fs.existsSync(privatePath)) {
  console.error('A private key already exists. Not overwriting it. Delete it by hand only if you are sure.');
  process.exit(1);
}

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
fs.writeFileSync(privatePath, privateKey.export({ type: 'pkcs8', format: 'pem' }));
fs.writeFileSync(publicPath, publicKey.export({ type: 'spki', format: 'pem' }));
console.log('Keys created.');
console.log(`Public key (ships with the program): ${publicPath}`);
console.log(`Private key (keep secret, stays on this computer): ${privatePath}`);
