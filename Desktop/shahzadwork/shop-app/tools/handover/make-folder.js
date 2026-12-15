// Fills the handover folder:  node tools/handover/make-folder.js "<folder>"
// Only the files listed here are copied, so the private key and the code never go in.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const target = process.argv[2];
if (!target) throw new Error('Give the handover folder');
const usb = path.join(target, '1 - COPY TO SHOP (USB)');
const copy = [
  [path.join(here, 'INSTALL.cmd'), path.join(usb, 'INSTALL.cmd')],
  [path.join(here, 'Shop Guide.html'), path.join(usb, 'Shop Guide.html')],
  [path.join(here, 'install.ps1'), path.join(usb, 'files', 'install.ps1')],
  [path.join(here, '..', '..', 'dist', 'ShopManager.exe'), path.join(usb, 'files', 'ShopManager.exe')],
  [path.join(here, 'SETUP STEPS.txt'), path.join(target, '2 - SETUP STEPS (for you).txt')],
  [path.join(here, 'Agreement.txt'), path.join(target, '3 - Agreement (print and sign).txt')],
];
for (const [from, to] of copy) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  console.log(path.relative(target, to));
}
