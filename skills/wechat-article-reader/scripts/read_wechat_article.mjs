#!/usr/bin/env node

import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extractArticle } from './extract_article.mjs';

const wechatHost = 'mp.weixin.qq.com';
const privateParameters = new Set(['key', 'pass_ticket', 'appmsg_token', 'uin', 'cookie', 'token', 'sns_ticket']);
const redirectCodes = new Set([301, 302, 303, 307, 308]);
const retryableCodes = new Set([408, 425, 429, 500, 502, 503, 504]);
const maxPageBytes = 16 * 1024 * 1024;

const usage = `Usage:
  node read_wechat_article.mjs "<URL>" [--output FILE.md] [--expected-title TITLE]
  node read_wechat_article.mjs --xlsx FILE.xlsx [--sheet NAME] [--column NAME] --out-dir DIR
  node read_wechat_article.mjs --csv FILE.csv --out-dir DIR
  node read_wechat_article.mjs --list URLS.txt --out-dir DIR
  node read_wechat_article.mjs "<URL>" --html-file SAVED.html [--output FILE.md]

Options:
  --json              Print a JSON result.
  --concurrency N     Batch parallelism, 1–6 (default 3).
  --timeout-ms N      Deadline for each direct attempt (default 15000).
  --limit N           Process the first N input rows.
  --browser           For one URL, allow a visible browser for manual verification.
  --no-browser        Direct reading only (default).
  --python EXE        Use this Python executable for spreadsheet input.
  --help              Show this message.`;

const optionNames = new Map([
  ['--output', 'output'], ['--out-dir', 'outDir'], ['--list', 'list'],
  ['--xlsx', 'xlsx'], ['--csv', 'csv'], ['--sheet', 'sheet'], ['--column', 'column'],
  ['--html-file', 'htmlFile'], ['--concurrency', 'concurrency'],
  ['--timeout-ms', 'timeoutMs'], ['--limit', 'limit'], ['--python', 'python'],
  ['--expected-title', 'expectedTitle'],
]);

function readInteger(value, name, min, max) {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < min || result > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  }
  return result;
}

function parseArgs(args) {
  const options = { urls: [], tables: [], concurrency: 3, timeoutMs: 15000 };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--browser' || arg === '--no-browser') {
      const requested = arg === '--browser';
      if (options.browser !== undefined && options.browser !== requested) {
        throw new Error('Choose one browser mode.');
      }
      options.browser = requested;
      continue;
    }
    if (!arg.startsWith('-')) {
      options.urls.push(arg);
      continue;
    }
    const key = optionNames.get(arg);
    const value = args[index + 1];
    if (!key) throw new Error(`Unknown option: ${arg}`);
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}.`);
    index += 1;
    if (key === 'xlsx' || key === 'csv') {
      options.tables.push(value);
    } else if (key === 'concurrency') {
      options[key] = readInteger(value, arg, 1, 6);
    } else if (key === 'timeoutMs') {
      options[key] = readInteger(value, arg, 1000, 120000);
    } else if (key === 'limit') {
      options[key] = readInteger(value, arg, 1, 100000);
    } else {
      options[key] = value;
    }
  }
  if (!options.tables.length && (options.sheet || options.column)) {
    throw new Error('--sheet and --column require a workbook or CSV input.');
  }
  return options;
}

function getPublicUrl(input) {
  // HTTP share links from older archives use the HTTPS endpoint. Keep the original
  // path and query byte-for-byte; rebuilding the query can lose required parameters.
  const exact = input.trim().replace(/^http:/i, 'https:');
  if (/[\u0000-\u0020\u007f]/.test(exact)) throw new Error('URL contains whitespace or control characters.');
  let parsed;
  try {
    parsed = new URL(exact);
  } catch {
    throw new Error('Enter a valid WeChat article URL.');
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== wechatHost || parsed.port || parsed.username || parsed.password) {
    throw new Error('Only public mp.weixin.qq.com article URLs are accepted.');
  }
  const shortLink = /^\/s\/[\w-]+\/?$/.test(parsed.pathname);
  const longLink = /^\/s\/?$/.test(parsed.pathname)
    && parsed.searchParams.has('__biz')
    && /^\d+$/.test(parsed.searchParams.get('mid') ?? '')
    && /^\d+$/.test(parsed.searchParams.get('idx') ?? '');
  if (!shortLink && !longLink) throw new Error('Expected a WeChat /s/ short link or /s? article link.');
  for (const key of parsed.searchParams.keys()) {
    if (privateParameters.has(key.toLowerCase())) {
      throw new Error('The link contains a private session parameter. Provide a public share link.');
    }
  }
  return exact.split('#', 1)[0];
}

function readTable(file, options) {
  const helper = fileURLToPath(new URL('./read_workbook_links.py', import.meta.url));
  const args = [helper, resolve(file)];
  if (options.sheet) args.push('--sheet', options.sheet);
  if (options.column) args.push('--column', options.column);
  const commands = options.python ? [[options.python]] : [['python3'], ['python'], ['py', '-3']];
  let unavailable = true;
  for (const [program, ...prefix] of commands) {
    const outcome = spawnSync(program, [...prefix, ...args], {
      encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024,
    });
    if (outcome.error?.code === 'ENOENT') continue;
    if (outcome.status !== 0) {
      unavailable = false;
      const detail = outcome.stderr?.trim();
      if (!options.python && /not found|no installed python|can't open file/i.test(detail ?? '')) continue;
      throw new Error(detail || 'The workbook link reader failed.');
    }
    return JSON.parse(outcome.stdout);
  }
  throw new Error(unavailable
    ? 'Python 3 was not found. Use --python or provide a text URL list.'
    : 'Python 3 could not run the workbook link reader.');
}

async function loadEntries(options) {
  const items = options.urls.map(url => ({ url }));
  if (options.list) {
    const content = await readFile(resolve(options.list), 'utf8');
    const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      const url = line.trim();
      if (url && !url.startsWith('#')) items.push({ url, row: index + 1 });
    }
  }
  for (const [fileIndex, file] of options.tables.entries()) {
    items.push(...readTable(file, options).map(item => ({ ...item, fileIndex: fileIndex + 1 })));
  }
  return items.slice(0, options.limit ?? items.length);
}

class HttpError extends Error {
  constructor(status, delay) {
    super(`WeChat returned HTTP ${status}.`);
    this.status = status;
    this.delay = delay;
  }
}

async function readResponse(response) {
  const stream = response.body;
  if (!stream) return '';
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxPageBytes) {
      await reader.cancel();
      throw new RangeError('The WeChat page exceeds the supported size.');
    }
    chunks.push(decoder.decode(value, { stream: true }));
  }
  chunks.push(decoder.decode());
  return chunks.join('');
}

function delayFromHeader(value) {
  if (!value) return 450;
  const wait = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(wait) ? Math.max(0, wait) : 450;
}

async function fetchPage(url, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  let next = url;
  for (let hop = 0; hop <= 5; hop += 1) {
    const reply = await fetch(next, {
      redirect: 'manual',
      signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125 Safari/537.36',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        Referer: 'https://mp.weixin.qq.com/',
      },
    });
    if (redirectCodes.has(reply.status)) {
      const destination = reply.headers.get('location');
      await reply.body?.cancel();
      if (!destination) throw new Error('WeChat redirected without a destination.');
      const resolved = new URL(destination, next);
      if (resolved.origin !== `https://${wechatHost}` || resolved.username || resolved.password) {
        throw new Error('WeChat redirected outside the public article host.');
      }
      next = resolved.href;
      continue;
    }
    if (!reply.ok) {
      const delay = delayFromHeader(reply.headers.get('retry-after'));
      await reply.body?.cancel();
      throw new HttpError(reply.status, delay);
    }
    return readResponse(reply);
  }
  throw new Error('Too many WeChat redirects.');
}

async function fetchWithRetry(url, timeoutMs) {
  try {
    return await fetchPage(url, timeoutMs);
  } catch (error) {
    const transient = error instanceof HttpError
      ? retryableCodes.has(error.status) && error.delay <= 3500
      : error instanceof TypeError || error.name === 'TimeoutError';
    if (!transient) throw error;
    await new Promise(done => setTimeout(done, error.delay ?? 450));
    return fetchPage(url, timeoutMs);
  }
}

const headingsEqual = (a, b) => a.normalize('NFKC').replace(/\s/g, '') === b.normalize('NFKC').replace(/\s/g, '');

function classifyProblem(error) {
  if (error instanceof HttpError) {
    return { status: 'http_error', error: error.message, httpStatus: error.status };
  }
  if (error.name === 'TimeoutError') return { status: 'network_error', error: 'The direct request timed out.' };
  if (error instanceof TypeError) return { status: 'network_error', error: 'The direct request failed.' };
  return { status: 'read_error', error: error.message };
}

function yamlString(value) {
  return JSON.stringify(String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' '));
}

function toMarkdown(article, url) {
  const head = [
    '---', `source: ${yamlString(url)}`, `account: ${yamlString(article.account)}`,
    `published_at: ${yamlString(article.publishedAt)}`,
    `retrieved_at: ${yamlString(new Date().toISOString())}`,
  ];
  if (article.author) head.push(`author: ${yamlString(article.author)}`);
  if (Number.isInteger(article.itemShowType)) head.push(`item_show_type: ${article.itemShowType}`);
  head.push('---', '', `# ${article.title.replace(/\s+/g, ' ')}`, '', article.text, '');
  return head.join('\n');
}

function safeTitle(title) {
  const stem = title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80).replace(/[ .]+$/, '');
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(stem)) return `_${stem}`;
  return stem || 'wechat-article';
}

async function writeNew(path, body, reserveName = false) {
  await mkdir(dirname(path), { recursive: true });
  const extensionAt = path.lastIndexOf('.');
  const stem = extensionAt > path.lastIndexOf('/') && extensionAt > path.lastIndexOf('\\') ? path.slice(0, extensionAt) : path;
  const ext = path.slice(stem.length);
  for (let ordinal = 1; ordinal < 1000; ordinal += 1) {
    const target = ordinal === 1 ? path : `${stem}-${ordinal}${ext}`;
    try {
      await writeFile(target, body, { encoding: 'utf8', flag: 'wx' });
      return target;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (reserveName) throw new Error('The requested output already exists. Choose a different path.');
    }
  }
  throw new Error('Could not reserve a unique output name.');
}

async function readEntry(entry, options, batch) {
  const result = { index: entry.index, url: entry.url };
  for (const field of ['sheet', 'row', 'fileIndex']) {
    if (entry[field] !== undefined) result[field] = entry[field];
  }
  let article;
  try {
    const html = options.htmlFile
      ? await readFile(resolve(options.htmlFile), 'utf8')
      : await fetchWithRetry(entry.url, options.timeoutMs);
    article = extractArticle(html, entry.url);
    if (article.status === 'verification_required' && options.browser && !options.htmlFile) {
      const { readWithBrowser } = await import('./browser_handoff.mjs');
      const interrupt = new AbortController();
      const cancel = () => interrupt.abort(new Error('Browser verification was cancelled.'));
      process.once('SIGINT', cancel);
      process.once('SIGTERM', cancel);
      try {
        const browserHtml = await readWithBrowser(entry.url, {
          onReady: note => process.stderr.write(`${note}\n`),
          signal: interrupt.signal,
        });
        article = extractArticle(browserHtml, entry.url);
      } catch (error) {
        return { ...result, status: 'verification_required', error: error.message };
      } finally {
        process.removeListener('SIGINT', cancel);
        process.removeListener('SIGTERM', cancel);
      }
    }
  } catch (error) {
    return { ...result, ...classifyProblem(error) };
  }
  const metadata = {
    title: article.title, account: article.account, publishedAt: article.publishedAt,
    author: article.author, itemShowType: article.itemShowType, imageCount: article.imageCount,
    identity: article.identity,
  };
  if (options.expectedTitle && article.title && !headingsEqual(options.expectedTitle, article.title)) {
    return { ...result, ...metadata, status: 'identity_mismatch', error: 'The page title differs from the expected title.' };
  }
  if (article.status !== 'ok') return { ...result, ...metadata, status: article.status, error: article.error };
  const basename = batch ? `${String(entry.index).padStart(4, '0')}-${safeTitle(article.title)}` : safeTitle(article.title);
  const path = options.output ? resolve(options.output) : join(resolve(options.outDir ?? 'outputs'), `${basename}.md`);
  try {
    const saved = await writeNew(path, toMarkdown(article, entry.url), Boolean(options.output));
    return { ...result, ...metadata, status: 'ok', output: saved, characters: [...article.text].length };
  } catch (error) {
    return { ...result, ...metadata, status: 'output_error', error: error.message };
  }
}

async function readAll(items, options, batch) {
  const results = new Array(items.length);
  const queue = [];
  const seen = new Map();
  for (const [offset, item] of items.entries()) {
    const index = offset + 1;
    const origin = { index, sheet: item.sheet, row: item.row, fileIndex: item.fileIndex };
    try {
      const url = getPublicUrl(item.url);
      if (seen.has(url)) {
        results[offset] = { ...origin, url, status: 'duplicate', duplicateOf: seen.get(url) };
      } else {
        seen.set(url, index);
        queue.push({ ...origin, url });
      }
    } catch (error) {
      results[offset] = { ...origin, status: 'invalid_url', error: error.message };
    }
  }

  let cursor = 0;
  let stopForVerification = false;
  async function worker() {
    while (cursor < queue.length) {
      const entry = queue[cursor++];
      if (stopForVerification) {
        results[entry.index - 1] = { ...entry, status: 'skipped_after_verification' };
        continue;
      }
      const result = await readEntry(entry, options, batch);
      results[entry.index - 1] = result;
      if (result.status === 'verification_required') stopForVerification = true;
    }
  }
  await Promise.all(Array.from({ length: Math.min(options.concurrency, queue.length) }, worker));
  return results;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${usage}\n`);
    return;
  }
  const inputs = await loadEntries(options);
  if (!inputs.length) throw new Error('No article links were supplied.');
  const batch = inputs.length > 1 || Boolean(options.tables.length || options.list);
  if (inputs.length !== 1 && (options.output || options.expectedTitle || options.htmlFile)) {
    throw new Error('--output, --expected-title and --html-file need exactly one URL.');
  }
  if (batch && options.browser) throw new Error('--browser is available for a single direct URL.');
  if (options.browser && options.htmlFile) throw new Error('--html-file reads an existing file and cannot open a browser.');

  const results = await readAll(inputs, options, batch);
  const counts = {};
  for (const item of results) counts[item.status] = (counts[item.status] ?? 0) + 1;
  const report = { total: results.length, counts, results };
  if (batch) {
    const manifest = await writeNew(join(resolve(options.outDir ?? 'outputs'), 'manifest.json'), `${JSON.stringify(report, null, 2)}\n`);
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ total: report.total, counts, manifest })}\n`);
    } else {
      process.stdout.write(`Processed ${report.total} inputs. Read ${counts.ok ?? 0} articles. Manifest: ${manifest}\n`);
    }
  } else {
    const [result] = results;
    if (options.json) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else if (result.status === 'ok') {
      process.stdout.write(`Saved: ${result.output}\n`);
    } else {
      process.stderr.write(`${result.status}${result.error ? `: ${result.error}` : ''}\n`);
    }
  }
  const failed = results.some(item => item.status !== 'ok' && item.status !== 'duplicate');
  if (failed) process.exitCode = 2;
}

main().catch(error => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});

