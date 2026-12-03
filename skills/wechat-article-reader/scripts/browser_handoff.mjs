import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const wechatOrigin = 'https://mp.weixin.qq.com';
const privateParameters = new Set(['key', 'pass_ticket', 'appmsg_token', 'uin', 'cookie', 'token', 'sns_ticket']);

function articleIdentity(url) {
  if (url.origin !== wechatOrigin || url.username || url.password) return null;
  const short = /^\/s\/([\w-]+)\/?$/.exec(url.pathname);
  if (short) return { form: 'short', key: short[1] };
  if (!/^\/s\/?$/.test(url.pathname)) return null;
  const [biz, mid, idx] = ['__biz', 'mid', 'idx'].map(name => url.searchParams.get(name));
  if (!biz || !/^\d+$/.test(mid ?? '') || !/^\d+$/.test(idx ?? '')) return null;
  return { form: 'long', key: JSON.stringify([biz.replace(/=+$/, ''), mid, idx]) };
}

function findBrowser() {
  const { CHROME_PATH, ProgramFiles, LOCALAPPDATA } = process.env;
  const roots = [ProgramFiles, process.env['ProgramFiles(x86)'], LOCALAPPDATA].filter(Boolean);
  const paths = roots.flatMap(root => [
    join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ]);
  return [CHROME_PATH, ...paths].find(path => path && existsSync(path));
}

async function recycleProfile(profile) {
  if (process.platform !== 'win32' || !process.env.SystemRoot
      || await realpath(profile).catch(() => null) !== profile) return;
  const command = [
    '$target = $env:WECHAT_READER_TEMP_PROFILE',
    '$item = Get-Item -LiteralPath $target -Force -ErrorAction Stop',
    'if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 1 }',
    'Add-Type -AssemblyName Microsoft.VisualBasic',
    '[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($target, "OnlyErrorDialogs", "SendToRecycleBin")',
  ].join('\n');
  const helper = spawn(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
    {
      stdio: 'ignore', windowsHide: true,
      env: { ...process.env, WECHAT_READER_TEMP_PROFILE: profile },
    });
  await new Promise(resolve => {
    const deadline = setTimeout(() => {
      helper.kill();
      resolve();
    }, 2_500);
    const finish = () => {
      clearTimeout(deadline);
      resolve();
    };
    helper.once('error', finish);
    helper.once('exit', finish);
  });
}

function openSocket(endpoint, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const socket = new WebSocket(endpoint);
    function finish(error) {
      socket.removeEventListener('open', opened);
      socket.removeEventListener('error', failed);
      socket.removeEventListener('close', failed);
      signal.removeEventListener('abort', aborted);
      if (error) {
        socket.close();
        reject(error);
      } else {
        resolve(socket);
      }
    }
    const opened = () => finish();
    const failed = () => finish(new Error('Could not connect to the new browser.'));
    const aborted = () => finish(signal.reason);
    socket.addEventListener('open', opened);
    socket.addEventListener('error', failed);
    socket.addEventListener('close', failed);
    signal.addEventListener('abort', aborted);
  });
}

function cdpClient(socket) {
  let sequence = 0;
  return (method, params, signal, sessionId) => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    if (socket.readyState !== WebSocket.OPEN) throw new Error('The new browser was closed.');
    const id = ++sequence;
    function finish(error, result) {
      socket.removeEventListener('message', onMessage);
      socket.removeEventListener('close', onClose);
      socket.removeEventListener('error', onClose);
      signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(result);
    }
    function onMessage(event) {
      let reply;
      try {
        reply = JSON.parse(event.data);
      } catch {
        return;
      }
      if (reply.id !== id) return;
      if (reply.error) finish(new Error('A browser request failed.'));
      else finish(null, reply.result);
    }
    const onClose = () => finish(new Error('The new browser was closed.'));
    const onAbort = () => finish(signal.reason);
    socket.addEventListener('message', onMessage);
    socket.addEventListener('close', onClose);
    socket.addEventListener('error', onClose);
    signal.addEventListener('abort', onAbort);
    try {
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    } catch {
      onClose();
    }
  });
}

async function waitForSocket(profile, browserExited, signal) {
  const startupEnd = performance.now() + 12_000;
  while (performance.now() < startupEnd) {
    signal.throwIfAborted();
    if (browserExited()) throw new Error('Chrome or Edge exited before the reader could connect.');
    try {
      const [port, endpoint] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
      if (/^\d+$/.test(port) && Number(port) > 0 && Number(port) <= 65535
          && /^\/devtools\/browser\/[\w-]+$/.test(endpoint)) {
        return await openSocket(
          `ws://127.0.0.1:${port}${endpoint}`,
          AbortSignal.any([signal, AbortSignal.timeout(900)]),
        );
      }
    } catch {
      signal.throwIfAborted();
    }
    await delay(160, undefined, { signal });
  }
  throw new Error('Chrome or Edge did not start a local debugging endpoint.');
}

const snapshotExpression = `(() => {
  if (location.origin !== 'https://mp.weixin.qq.com' || document.readyState === 'loading') return null;
  const body = document.getElementById('js_content');
  if (!body || !(body.textContent.trim() || body.querySelector('img'))) return null;
  return {
    url: location.href,
    aliases: [
      document.querySelector('meta[property="og:url"]')?.content,
      document.querySelector('link[rel="canonical"]')?.href,
    ].filter(Boolean),
    html: document.documentElement.outerHTML,
  };
})()`;

function snapshotMatches(snapshot, expected) {
  const shown = articleIdentity(new URL(snapshot.url));
  if (!shown) return false;
  if (shown.form === expected.form) return shown.key === expected.key;
  return snapshot.aliases.some(alias => {
    try {
      const identity = articleIdentity(new URL(alias, snapshot.url));
      return identity?.form === expected.form && identity.key === expected.key;
    } catch {
      return false;
    }
  });
}

export async function readWithBrowser(url, { waitMs = 180_000, onReady = () => {}, signal } = {}) {
  let target;
  try {
    target = new URL(url);
  } catch {
    throw new Error('Enter a public WeChat article URL.');
  }
  const expected = articleIdentity(target);
  if (!expected || [...target.searchParams.keys()].some(key => privateParameters.has(key.toLowerCase()))) {
    throw new Error('Enter a public WeChat article URL.');
  }
  if (!Number.isSafeInteger(waitMs) || waitMs < 1 || waitMs > 2_147_483_647) {
    throw new Error('Browser wait time must be a positive number of milliseconds.');
  }
  if (signal?.aborted) throw new Error('Browser reading was cancelled.');
  if (typeof WebSocket !== 'function') throw new Error('Browser reading requires Node.js 22 or later.');
  const executable = findBrowser();
  if (!executable) throw new Error('Chrome or Edge was not found. Set CHROME_PATH to its executable.');
  const timeout = AbortSignal.timeout(waitMs);
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const localTemp = await realpath(tmpdir());
  const profile = await mkdtemp(join(localTemp, 'wechat-reader-browser-'));
  let browser;
  let socket;
  let request;
  let exited = false;
  try {
    active.throwIfAborted();
    browser = spawn(executable, [
      '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-mode',
      '--new-window',
      'about:blank',
    ], { stdio: 'ignore', windowsHide: false });
    browser.once('error', () => { exited = true; });
    browser.once('exit', () => { exited = true; });
    socket = await waitForSocket(profile, () => exited, active);
    request = cdpClient(socket);
    const { browserContextId } = await request('Target.createBrowserContext', { disposeOnDetach: true }, active);
    const { targetId } = await request('Target.createTarget', {
      url: 'about:blank', browserContextId, newWindow: true,
    }, active);
    const { sessionId } = await request('Target.attachToTarget', { targetId, flatten: true }, active);
    // Send the original share URL only over this browser's loopback connection.
    const destination = { url: String(url) };
    const navigation = await request('Page.navigate', destination, active, sessionId);
    if (/^net::ERR_(?:TIMED_OUT|CONNECTION_RESET|CONNECTION_CLOSED|NETWORK_CHANGED|TEMPORARILY_THROTTLED)$/
      .test(navigation?.errorText ?? '')) {
      await delay(750, undefined, { signal: active });
      await request('Page.navigate', destination, active, sessionId);
    }
    onReady('The article is open in a separate browser window. Waiting for WeChat to show the article.');
    while (true) {
      active.throwIfAborted();
      const step = AbortSignal.any([active, AbortSignal.timeout(2_000)]);
      try {
        const response = await request('Runtime.evaluate', {
          expression: snapshotExpression, returnByValue: true,
        }, step, sessionId);
        const snapshot = response?.result?.value;
        if (snapshot?.html && snapshotMatches(snapshot, expected)) return snapshot.html;
      } catch {
        active.throwIfAborted();
        if (socket.readyState !== WebSocket.OPEN) throw new Error('The new browser was closed.');
      }
      await delay(450, undefined, { signal: active });
    }
  } catch (error) {
    if (signal?.aborted) throw new Error('Browser reading was cancelled.');
    if (timeout.aborted) throw new Error('Timed out waiting for WeChat to show the article.');
    throw error;
  } finally {
    if (request && socket.readyState === WebSocket.OPEN) {
      await request('Browser.close', {}, AbortSignal.timeout(850)).catch(() => {});
    }
    socket?.close();
    if (browser?.pid && !exited) {
      await delay(200);
      if (!exited) browser.kill();
      await delay(200);
    }
    await recycleProfile(profile).catch(() => {});
  }
}
