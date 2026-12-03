const tokenPattern = /<!--[\s\S]*?(?:-->|$)|<![^>]*>|<\/?([a-z][\w:-]*)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
const rawTags = new Set(['script', 'style', 'template', 'noscript']);
const blockTags = new Set([
  'article', 'blockquote', 'div', 'dl', 'dt', 'dd', 'figcaption', 'figure',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'li', 'ol', 'p', 'pre', 'section',
  'table', 'tr', 'ul',
]);
const namedEntities = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  ensp: '\u2002', emsp: '\u2003', thinsp: '\u2009', zwnj: '\u200c', zwj: '\u200d',
  ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', sbquo: '‚',
  ldquo: '“', rdquo: '”', bdquo: '„', hellip: '…', middot: '·',
  laquo: '«', raquo: '»', bull: '•', copy: '©', reg: '®', trade: '™',
  cent: '¢', pound: '£', yen: '¥', euro: '€', times: '×', divide: '÷',
  deg: '°', plusmn: '±', minus: '−', ne: '≠', le: '≤', ge: '≥',
  rarr: '→', larr: '←', uarr: '↑', darr: '↓', check: '✓',
};

function fromCodePoint(value) {
  return value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff)
    ? String.fromCodePoint(value)
    : '\ufffd';
}

function decodeEntities(value) {
  return value.replace(/&(?:#(x[\da-f]+|\d+);?|([a-z][a-z0-9]+);)/gi, (entity, numeric, name) => {
    if (numeric) {
      const isHex = numeric[0].toLowerCase() === 'x';
      return fromCodePoint(Number.parseInt(isHex ? numeric.slice(1) : numeric, isHex ? 16 : 10));
    }
    const lower = name.toLowerCase();
    return Object.hasOwn(namedEntities, lower) ? namedEntities[lower] : entity;
  });
}

function attributes(markup) {
  const result = new Map();
  const start = markup.search(/\s/);
  if (start < 0) return result;
  const pairs = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g;
  for (const [, key, doubleQuoted, singleQuoted, unquoted] of markup.slice(start, -1).matchAll(pairs)) {
    const name = key.toLowerCase();
    if (!result.has(name)) result.set(name, doubleQuoted ?? singleQuoted ?? unquoted ?? '');
  }
  return result;
}

function* tags(html) {
  const tokens = new RegExp(tokenPattern);
  let token;
  while ((token = tokens.exec(html))) {
    const markup = token[0];
    const name = token[1]?.toLowerCase();
    const start = token.index;
    const end = tokens.lastIndex;
    const closing = markup.startsWith('</');

    if (name && rawTags.has(name) && !closing) {
      const terminator = new RegExp('</' + name + '\\s*>', 'gi');
      terminator.lastIndex = end;
      const last = terminator.exec(html);
      const rawEnd = last?.index ?? html.length;
      tokens.lastIndex = last ? terminator.lastIndex : html.length;
      yield { name, markup, start, end: tokens.lastIndex, rawStart: end, rawEnd };
      continue;
    }
    yield { name, markup, start, end, closing, selfClosed: /\/\s*>$/.test(markup) };
  }
}

function pageParts(html) {
  const ids = new Map();
  const meta = new Map();
  const canonicals = [];
  const scripts = [];
  const active = [];
  const wanted = new Set(['js_content', 'activity-name', 'js_name', 'publish_time', 'js_author_name']);
  let title = '';
  let titleStart;

  for (const token of tags(html)) {
    const { name, markup, closing, selfClosed, start, end, rawStart, rawEnd } = token;
    if (rawStart !== undefined) {
      if (name === 'script' && !attributes(markup).has('src')) {
        scripts.push(html.slice(rawStart, rawEnd));
      }
      continue;
    }
    if (!name) continue;

    for (let index = active.length - 1; index >= 0; index -= 1) {
      const element = active[index];
      if (name !== element.name) continue;
      if (closing) element.depth -= 1;
      else if (!selfClosed) element.depth += 1;
      if (element.depth === 0) {
        ids.set(element.id, html.slice(element.start, end));
        active.splice(index, 1);
      }
    }

    if (name === 'title') {
      if (!closing && titleStart === undefined) titleStart = end;
      else if (closing && titleStart !== undefined) {
        title ||= htmlToText(html.slice(titleStart, start));
        titleStart = undefined;
      }
    }
    if (closing) continue;

    if (name === 'meta') {
      const data = attributes(markup);
      const key = (data.get('property') || data.get('name'))?.toLowerCase();
      const value = data.get('content');
      if (key && value && !meta.has(key)) meta.set(key, decodeEntities(value.trim()));
    } else if (name === 'link') {
      const data = attributes(markup);
      const rel = data.get('rel')?.toLowerCase().split(/\s+/);
      if (rel?.includes('canonical') && data.has('href')) {
        canonicals.push(decodeEntities(data.get('href')));
      }
    }

    if (/\sid\s*=/i.test(markup)) {
      const id = attributes(markup).get('id');
      if (wanted.has(id) && !ids.has(id) && !active.some(element => element.id === id)) {
        if (selfClosed) ids.set(id, markup);
        else active.push({ id, name, start, depth: 1 });
      }
    }
  }

  return { ids, meta, canonicals, scripts, title };
}

function htmlToText(html) {
  let cursor = 0;
  const pieces = [];
  for (const token of tags(html)) {
    pieces.push(decodeEntities(html.slice(cursor, token.start)).replace(/\s+/gu, ' '));
    if (blockTags.has(token.name)) pieces.push('\n\n');
    else if (token.name === 'br') pieces.push('\n');
    else if (token.closing && /^(?:td|th)$/.test(token.name)) pieces.push(' ');
    cursor = token.end;
  }
  pieces.push(decodeEntities(html.slice(cursor)).replace(/\s+/gu, ' '));
  return pieces.join('')
    .replace(/[\u200b\ufeff]/gu, '')
    .replace(/ +/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeScriptString(value) {
  const result = value.replace(/\\(?:x([\da-f]{2})|u\{([\da-f]+)\}|u([\da-f]{4})|(['"\\nrtbf]))/gi,
    (_, hex, unicodeLong, unicode, escaped) => {
      if (unicode) return String.fromCharCode(Number.parseInt(unicode, 16));
      if (hex || unicodeLong) return fromCodePoint(Number.parseInt(hex ?? unicodeLong, 16));
      return { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[escaped] ?? escaped;
    });
  return decodeEntities(result);
}

function assignment(script, name) {
  const pattern = new RegExp(
    '(?:^|[;\\r\\n])\\s*(?:(?:var|let|const)\\s+|window\\.)' + name + '\\s*=\\s*([^;\\r\\n]+)',
  );
  const expression = pattern.exec(script)?.[1].trim();
  if (!expression) return '';
  const literals = /^(?:htmlDecode\(\s*)?(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|(\d+)(?![\w.]))/;
  let remainder = expression;
  while (remainder) {
    const match = literals.exec(remainder);
    if (!match) return '';
    const tail = remainder.slice(match[0].length).trimStart();
    const value = match[1] ?? match[2] ?? match[3];
    if (value) return decodeScriptString(value).trim();
    if (!tail.startsWith('||')) return '';
    remainder = tail.slice(2).trimStart();
  }
  return '';
}

function firstAssignment(scripts, name) {
  for (const script of scripts) {
    const value = assignment(script, name);
    if (value) return value;
  }
  return '';
}

function parseArticleUrl(value) {
  if (!value) return {};
  let url;
  try {
    url = value instanceof URL ? value : new URL(value);
  } catch {
    return {};
  }
  if (url.hostname !== 'mp.weixin.qq.com' || !/^\/s(?:\/|$)/.test(url.pathname)) return {};
  const search = url.searchParams;
  return {
    long: /^\/s\/?$/.test(url.pathname),
    biz: search.get('__biz') ?? '',
    mid: search.get('mid') ?? '',
    idx: search.get('idx') ?? '',
  };
}

function pageIdentity({ meta, canonicals, scripts }) {
  const urls = [meta.get('og:url'), ...canonicals].map(parseArticleUrl);
  const canonical = urls.find(id => id.mid && id.idx) ?? urls.find(id => id.mid) ?? {};
  // Only take script identities from one initialization block with all three fields.
  let primary = {};
  if (!canonical.biz || !canonical.mid || !canonical.idx) {
    for (const script of scripts) {
      const biz = assignment(script, 'biz');
      const mid = assignment(script, 'mid') || assignment(script, 'appmsgid');
      const idx = assignment(script, 'idx');
      if (/^[\w+/-]+=*$/.test(biz) && /^\d+$/.test(mid) && /^\d+$/.test(idx)
          && (!canonical.mid || mid === canonical.mid) && (!canonical.idx || idx === canonical.idx)) {
        primary = { biz, mid, idx };
        break;
      }
    }
  }
  return {
    biz: canonical.biz || primary.biz || '',
    mid: canonical.mid || primary.mid || '',
    idx: canonical.idx || primary.idx || '',
  };
}

function publishedDate(ids, meta, scripts) {
  const nodeDate = htmlToText(ids.get('publish_time') ?? '');
  const unparsed = nodeDate || meta.get('article:published_time') || meta.get('og:article:published_time')
    || firstAssignment(scripts, 'createTime') || firstAssignment(scripts, 'publish_time')
    || firstAssignment(scripts, 'create_time') || firstAssignment(scripts, 'ct');
  if (/^\d{10}$|^\d{13}$/.test(unparsed)) {
    const timestamp = Number(unparsed) * (unparsed.length === 10 ? 1000 : 1);
    return new Date(timestamp).toISOString();
  }
  return unparsed;
}

function countImages(contentHtml) {
  let count = 0;
  for (const token of tags(contentHtml)) {
    if (token.name !== 'img' || token.closing) continue;
    const data = attributes(token.markup);
    if (data.get('data-src') || data.get('src') || data.get('srcset')) count += 1;
  }
  return count;
}

function hasArticleText(text) {
  const characters = text.match(/[\p{L}\p{N}]/gu);
  return (characters?.length ?? 0) >= 20;
}

function unavailablePage(title, visibleText) {
  if (/^(?:访问验证|安全验证|微信安全验证|环境异常)$/.test(title)
      || /(?:当前)?(?:网络|访问|操作|系统)?环境异常[，,.。！!\s]*(?:请)?完成验证/
        .test(visibleText)
      || /(?:请先|请|需要先|需要)完成(?:安全|人机)?验证(?:后|才)(?:即可|可|能)?继续访问/
        .test(visibleText)
      || /完成验证后即可继续访问|访问过于频繁.{0,26}(?:验证|重试)/s.test(visibleText)) {
    return 'verification_required';
  }
  if (/^(?:内容已被删除|文章已被删除|内容无法查看)$/.test(title)
      || /(?:当前|该|此|此条)?(?:内容|文章|图文)(?:已被|已由|已遭|已)删除|(?:此|该)(?:内容|文章)因(?:涉嫌)?违规已无法查看|内容因违规无法查看|(?:内容|文章)已被发布者删除|该内容已被作者删除/
        .test(visibleText)) {
    return 'deleted';
  }
  return '';
}

export function extractArticle(html, sourceUrl) {
  if (typeof html !== 'string' || !html.trim()) {
    return { status: 'no_body', error: 'The response contains no HTML article document.' };
  }

  const parts = pageParts(html);
  const { ids, meta, scripts } = parts;
  const contentHtml = ids.get('js_content') ?? '';
  const text = htmlToText(contentHtml);
  const identity = pageIdentity(parts);
  const expected = parseArticleUrl(sourceUrl);
  const pageTitle = /^(?:微信公众平台|微信|WeChat)$/i.test(parts.title) ? '' : parts.title;
  const title = htmlToText(ids.get('activity-name') ?? '') || meta.get('og:title')
    || firstAssignment(scripts, 'msg_title') || pageTitle;
  const account = htmlToText(ids.get('js_name') ?? '') || meta.get('og:article:author_nickname')
    || firstAssignment(scripts, 'nickname');
  const author = htmlToText(ids.get('js_author_name') ?? '') || meta.get('og:article:author')
    || meta.get('article:author') || firstAssignment(scripts, 'author');
  const itemType = firstAssignment(scripts, 'item_show_type');
  const itemShowType = /^\d+$/.test(itemType) ? Number(itemType) : null;
  const imageCount = countImages(contentHtml);
  const details = { title, account, publishedAt: publishedDate(ids, meta, scripts), author, itemShowType, imageCount, identity };

  const identityKeys = ['biz', 'mid', 'idx'];
  for (const key of identityKeys) {
    const normalize = key === 'biz' ? value => value.trim().replace(/=+$/, '') : value => value;
    if (expected[key] && identity[key] && normalize(expected[key]) !== normalize(identity[key])) {
      return { status: 'identity_mismatch', ...details, error: 'The article page has a different ' + key + ' from the requested URL.' };
    }
  }

  if (itemShowType === 8) {
    return { status: 'image_only', ...details, text, contentHtml, error: 'WeChat identifies this as an image post.' };
  }

  const hasArticleHeading = ids.has('activity-name') || Boolean(meta.get('og:title'));
  const hasText = hasArticleText(text);
  if (contentHtml && hasText
      && (hasArticleHeading || !unavailablePage(parts.title, text))) {
    if (!title) {
      return { status: 'no_body', ...details, error: 'The article body has no title that can be verified.' };
    }
    if (expected.long && !identityKeys.every(key => expected[key] && identity[key])) {
      return { status: 'no_body', ...details, error: 'Could not verify the requested long link against the article page metadata.' };
    }
    return { status: 'ok', ...details, text, contentHtml };
  }

  const visiblePage = htmlToText(html);
  const status = unavailablePage(parts.title, visiblePage);
  if (status === 'verification_required') {
    return { status, ...details, error: 'WeChat returned a verification page.' };
  }
  if (status === 'deleted') {
    return { status, ...details, error: 'WeChat indicates the content is unavailable or deleted.' };
  }
  if (imageCount > 0 && !hasText) {
    return { status: 'image_only', ...details, text, contentHtml, error: 'The article body contains images and too little readable text.' };
  }
  return { status: 'no_body', ...details, error: 'No meaningful text was found in the WeChat article body.' };
}
