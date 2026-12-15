// Start file of the packed program (ShopManager.exe). Built by tools/build/build.js.
// - The data folder is next to the .exe, so a new .exe can replace the old one safely.
// - If the program is already open, it only opens the browser page.
// - If another program uses port 3000, the next free port is used.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import sea from 'node:sea';
import { spawn } from 'node:child_process';
import { createApp } from './index.js';
import publicKeyPem from './license-public.pem';

const home = path.dirname(process.execPath);
const dataDir = process.env.SHOP_DATA || path.join(home, 'data');
const FIRST_PORT = Number(process.env.PORT || 3000);
const PORTS_TO_TRY = 20;

const say = (text) => process.stdout.write(`${text}\n`);

function log(...args) {
  const line = args.map((a) => (a instanceof Error ? a.stack : String(a))).join(' ');
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.appendFileSync(path.join(dataDir, 'error-log.txt'), `${new Date().toISOString()} ${line}\n`);
  } catch { /* nothing more can be done */ }
}
// Errors go to a file. Text in the window could freeze the program if someone clicks inside it.
console.error = log;
console.warn = log;

function openBrowser(url) {
  if (process.env.SHOP_NO_BROWSER) return;
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe');
  spawn(exe, ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' })
    .on('error', log)
    .unref();
}

function readAsset(name) {
  try {
    return Buffer.from(sea.getRawAsset(name));
  } catch {
    return null;
  }
}

// Is this same shop program (same data folder) already answering on this port?
// (Plain http, not fetch: on Windows, closing right after fetch can crash.)
function isOurs(port, dataId) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/status', agent: false, timeout: 2000 }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('error', () => resolve(false));
      res.on('end', () => {
        try {
          const s = JSON.parse(text);
          resolve(s.appName === 'Shop Manager' && s.dataId === dataId);
        } catch {
          resolve(false);
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

async function start() {
  try { process.title = 'Shop Manager - keep this window open'; } catch { /* no window */ }
  say('Shop Manager is starting...');
  const app = createApp({ dataDir, publicKeyPem, readAsset, port: 0 });
  for (let port = FIRST_PORT; port < FIRST_PORT + PORTS_TO_TRY; port++) {
    try {
      await app.listen(port);
    } catch (err) {
      if (err.code !== 'EADDRINUSE' && err.code !== 'EACCES') throw err;
      if (await isOurs(port, app.dataId)) {
        openBrowser(`http://127.0.0.1:${port}/`);
        app.store.close();
        setTimeout(() => process.exit(0), 500); // time for the browser to open
        return;
      }
      continue;
    }
    const url = `http://127.0.0.1:${port}/`;
    say(`\nShop Manager is running at ${url}`);
    say('Keep this window open while you work. You can make it small.');
    say('Closing it stops the program. Your records are always saved.');
    openBrowser(url);
    return;
  }
  throw new Error('No free port was found. Restart the computer and try again.');
}

function stopWithMessage(err) {
  log(err);
  say(`\nThe program could not run: ${err.message}`);
  say(`Details are saved in ${path.join(dataDir, 'error-log.txt')}`);
  say('Show this window to your software provider. Press Enter to close.');
  process.stdin.once('data', () => process.exit(1));
  process.stdin.once('end', () => process.exit(1));
}

process.on('uncaughtException', stopWithMessage);
start().catch(stopWithMessage);
