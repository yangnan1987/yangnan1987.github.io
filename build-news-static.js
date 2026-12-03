/**
 * 根据 news-data.json 为 internal/event 类型新闻生成静态 HTML（便于搜索引擎收录）
 * 运行：node build-news-static.js
 * 自检：node --test build-news-static.test.js
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = __dirname;
const NEWS_DATA_PATH = path.join(ROOT, 'news-data.json');
const NEWS_DIR = path.join(ROOT, 'news');
const TEMPLATE_PATH = path.join(ROOT, 'news-detail.html');
const BASE = 'https://newlife-dev-group.com';
const DEFAULT_OG_IMAGE = `${BASE}/hero-bg.jpg`;
/** 公开页 <title> 的统一后缀。首页标题单独维护，不走这里。 */
const TITLE_SUFFIX = '｜ニューライフ開発株式会社';
/** 整条 <title>（标题部分 + 后缀）的上限。日文按 1 字计。 */
const TITLE_MAX_CHARS = 60;
/** meta / og / twitter / JSON-LD description 的上限。按 Unicode 码位计，不含半个括号。 */
const DESC_LIMIT = 160;
const SENTENCE_END = new Set(['。', '！', '？', '!', '?']);
const BRACKET_PAIRS = [
  ['（', '）'],
  ['(', ')'],
  ['「', '」'],
  ['『', '』'],
  ['【', '】'],
  ['[', ']'],
];
const OPEN_BRACKET = new Map(BRACKET_PAIRS);
const CLOSE_BRACKET = new Map(BRACKET_PAIRS.map(([open, close]) => [close, open]));
const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};
/** 首页和新闻列表的正文会随新闻更新被脚本改写。 */
const NEWS_LIST_PAGES = new Set(['index.html', 'news.html']);

function escapeHtml(s) {
  if (!s) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 日本語タイトルの末尾1字落ちを抑える。リスト・詳細見出し用。 */
function formatNewsTitleHtml(title) {
  const raw = String(title || '');
  const chars = Array.from(raw);
  const keep = 4;
  if (chars.length <= keep + 10) return escapeHtml(raw);
  const head = chars.slice(0, -keep).join('');
  const tail = chars.slice(-keep).join('');
  const withBreaks = escapeHtml(head)
    .replace(/——/g, '——<wbr>')
    .replace(/：/g, '：<wbr>');
  return `${withBreaks}<span class="title-nowrap">${escapeHtml(tail)}</span>`;
}

function decodeHtmlEntities(value) {
  return String(value).replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]+);/g, (full, body) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const codePoint = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return full;
      return String.fromCodePoint(codePoint);
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : full;
  });
}

function openBrackets(chars, endExclusive) {
  const stack = [];
  for (let i = 0; i < endExclusive; i++) {
    const ch = chars[i];
    if (OPEN_BRACKET.has(ch)) {
      stack.push(ch);
    } else if (
      CLOSE_BRACKET.has(ch) &&
      stack.length &&
      stack[stack.length - 1] === CLOSE_BRACKET.get(ch)
    ) {
      stack.pop();
    }
  }
  return stack;
}

/**
 * 在 limit 以内按句号等断点截断。没有断点时切断并加上「…」，
 * 且不留下未闭合的括号。断点本身必须落在括号配平的位置。
 */
function truncateDescription(text, limit = DESC_LIMIT) {
  const chars = Array.from(String(text || ''));
  if (chars.length <= limit) return chars.join('');

  let best = -1;
  const scanTo = Math.min(chars.length, limit);
  for (let i = 0; i < scanTo; i++) {
    if (!SENTENCE_END.has(chars[i])) continue;
    const end = i + 1;
    if (openBrackets(chars, end).length === 0) best = end;
  }
  if (best > 0) return chars.slice(0, best).join('');

  let end = Math.min(chars.length, limit - 1);
  while (end > 0 && openBrackets(chars, end).length > 0) end -= 1;
  const body = chars.slice(0, end).join('').replace(/\s+$/u, '');
  return `${body}…`;
}

function stripHtml(html) {
  if (!html) return '';
  // 先去标签再解码。若先把 &lt; 解成 <，后面的标签正则会把正文吃掉。
  const withoutTags = String(html).replace(/<[^>]+>/g, ' ');
  const decoded = decodeHtmlEntities(withoutTags);
  const text = decoded.replace(/\s+/g, ' ').trim();
  return truncateDescription(text, DESC_LIMIT);
}

function parseDateToIso(dateStr) {
  if (!dateStr) return new Date().toISOString().slice(0, 10);
  const normalized = String(dateStr)
    .replace(/年/g, '-')
    .replace(/月/g, '-')
    .replace(/日/g, '')
    .replace(/\./g, '-')
    .trim();
  const parts = normalized.split('-').filter(Boolean);
  if (parts.length >= 3) {
    const y = parts[0];
    const m = String(parts[1]).padStart(2, '0');
    const d = String(parts[2]).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return new Date().toISOString().slice(0, 10);
}

function extractFirstImage(content) {
  const m = String(content || '').match(/src="images\/([^"]+)"/);
  if (m) return `${BASE}/images/${m[1]}`;
  return DEFAULT_OG_IMAGE;
}

/**
 * sitemap 的 lastmod 必须稳定，不能用文件 mtime。
 * clone / checkout 会把 mtime 改成检出时刻，上次运行曾因此把固定页的 lastmod 全部改掉。
 * 这里取该文件最后一次 git 提交的提交者日期（%cI 前 10 位，与运行环境时区无关）。
 * 首页和 news.html 不用这个日期：脚本在同一次更新里先改文件、后提交，
 * git log 只能看到上一篇新闻的提交日，lastmod 会稳定地晚一周。
 */
function gitLastmod(relativePath) {
  let out = '';
  try {
    out = execFileSync('git', ['log', '-1', '--format=%cI', '--', relativePath], {
      cwd: ROOT,
      encoding: 'utf8',
    }).trim();
  } catch (err) {
    throw new Error(`无法读取 ${relativePath} 的 git 提交日期：${err.message}`);
  }
  const matched = out.match(/^(\d{4}-\d{2}-\d{2})/);
  if (!matched) {
    throw new Error(`无法读取 ${relativePath} 的 git 提交日期（git log 无记录）`);
  }
  return matched[1];
}

/** 新闻 lastmod 用 news-data.json 的发布日，不用 mtime，也不用“今天”。 */
function publishLastmod(dateStr) {
  const iso = parseDateToIso(dateStr);
  const roundTrip = String(dateStr || '')
    .replace(/年/g, '-')
    .replace(/月/g, '-')
    .replace(/日/g, '')
    .replace(/\./g, '-')
    .trim();
  const parts = roundTrip.split('-').filter(Boolean);
  if (parts.length < 3 || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    throw new Error(`新闻日期无法解析，拒绝写入 sitemap：${dateStr}`);
  }
  return iso;
}

/** 新闻列表页的 lastmod：最新一条新闻的发布日，而不是这两个文件的上次提交日。 */
function latestPublishLastmod(items) {
  let latest = '';
  for (const item of items || []) {
    const iso = publishLastmod(item.date);
    if (iso > latest) latest = iso;
  }
  if (!latest) {
    throw new Error('没有可用的新闻发布日，无法写入首页和 news.html 的 lastmod');
  }
  return latest;
}

function fixedPageLastmod(file, latestNewsDate, readGitLastmod) {
  if (NEWS_LIST_PAGES.has(file)) return latestNewsDate;
  return readGitLastmod(file);
}

function charCount(s) {
  return Array.from(String(s || '')).length;
}

/**
 * <title>、og:title、twitter:title 用的标题部分。
 * 有 seoTitle 时优先用它；否则用 title。
 * 可见 h1 和 JSON-LD headline 始终用 title，不在这里缩短。
 */
function seoHeadline(item) {
  const full = String(item.title || '');
  const custom = item.seoTitle != null && String(item.seoTitle).trim() !== ''
    ? String(item.seoTitle).trim()
    : '';
  const headline = custom || full;
  const docLen = charCount(headline + TITLE_SUFFIX);
  if (docLen > TITLE_MAX_CHARS) {
    const limit = TITLE_MAX_CHARS - charCount(TITLE_SUFFIX);
    throw new Error(
      `${item.id || '(no id)'} 的页面标题为 ${docLen} 字，超过 ${TITLE_MAX_CHARS} 字。请在 news-data.json 增加不超过 ${limit} 字的 seoTitle（只用于 <title>、og:title、twitter:title）。`
    );
  }
  return headline;
}

function getTagClass(tag) {
  if (tag === 'お知らせ') return 'tag-internal';
  if (tag === 'ニュース') return 'tag-news';
  if (tag === '活動レポート' || tag === '研究レポート') return 'tag-event';
  return '';
}

function stripExistingSeoMeta(html) {
  return html
    .replace(/\s*<meta\s+name="robots"[^>]*>\s*/gi, '\n    ')
    .replace(/\s*<meta\s+name="description"[^>]*>\s*/gi, '\n    ')
    .replace(/\s*<link\s+rel="canonical"[^>]*>\s*/gi, '\n    ')
    .replace(/\s*<meta\s+property="og:[^"]*"[^>]*>\s*/gi, '\n    ')
    .replace(/\s*<meta\s+property="article:[^"]*"[^>]*>\s*/gi, '\n    ')
    .replace(/\s*<meta\s+name="twitter:[^"]*"[^>]*>\s*/gi, '\n    ')
    .replace(/\s*<script\s+type="application\/ld\+json">[\s\S]*?<\/script>\s*/gi, '\n    ');
}

function buildArticleSeoBlock(item, id, socialTitle, schemaHeadline, desc) {
  const pageUrl = `${BASE}/news/${id}.html`;
  const ogImage = extractFirstImage(item.content);
  const datePublished = parseDateToIso(item.date);

  const ogTwitter = `    <!-- Open Graph -->
    <meta property="og:type" content="article">
    <meta property="og:title" content="${escapeHtml(socialTitle)}">
    <meta property="og:description" content="${escapeHtml(desc)}">
    <meta property="og:url" content="${pageUrl}">
    <meta property="og:image" content="${ogImage}">
    <meta property="og:site_name" content="ニューライフ開発株式会社">
    <meta property="og:locale" content="ja_JP">
    <meta property="article:published_time" content="${datePublished}">
    <!-- Twitter Card -->
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${escapeHtml(socialTitle)}">
    <meta name="twitter:description" content="${escapeHtml(desc)}">
    <meta name="twitter:image" content="${ogImage}">`;

  const jsonLd = `    <script type="application/ld+json">
    {
      "@context": "https://schema.org",
      "@type": "NewsArticle",
      "headline": ${JSON.stringify(schemaHeadline)},
      "description": ${JSON.stringify(desc)},
      "datePublished": "${datePublished}",
      "dateModified": "${datePublished}",
      "url": "${pageUrl}",
      "image": "${ogImage}",
      "author": {
        "@type": "Organization",
        "name": "ニューライフ開発株式会社"
      },
      "publisher": {
        "@type": "Organization",
        "name": "ニューライフ開発株式会社",
        "logo": {
          "@type": "ImageObject",
          "url": "${DEFAULT_OG_IMAGE}"
        }
      },
      "mainEntityOfPage": {
        "@type": "WebPage",
        "@id": "${pageUrl}"
      }
    }
    </script>`;

  return { ogTwitter, jsonLd, datePublished };
}

function buildNewsCardHtml(item, variant) {
  const linkHref =
    item.type === 'internal' || item.type === 'event'
      ? `news/${item.id}.html`
      : item.url || '#';
  const linkTarget = item.type === 'internal' || item.type === 'event' ? '' : ' target="_blank" rel="noopener noreferrer"';
  const linkText = item.type === 'internal' || item.type === 'event' ? '詳細を見る' : '記事を読む';
  const tagClass = getTagClass(item.tag);
  const title = formatNewsTitleHtml(item.title || '');
  const date = escapeHtml(item.date || '');
  const tag = escapeHtml(item.tag || '');

  if (variant === 'home') {
    return `                <div class="news-card-home">
                    <div class="news-info-home">
                        <span class="news-date-home">${date}</span>
                        <span class="news-tag-home ${tagClass}">${tag}</span>
                        <div class="news-title-home">${title}</div>
                    </div>
                    <a href="${linkHref}" class="news-link-btn-home"${linkTarget}>${linkText}</a>
                </div>`;
  }

  return `                <div class="news-card">
                    <div class="news-info">
                        <span class="news-date">${date}</span>
                        <span class="news-tag ${tagClass}">${tag}</span>
                        <div class="news-title">${title}</div>
                    </div>
                    <a href="${linkHref}" class="news-link-btn"${linkTarget}>${linkText}</a>
                </div>`;
}

function buildCrawlNewsList(data, limit) {
  const list = limit ? data.slice(0, limit) : data;
  const cards = list.map((item) => buildNewsCardHtml(item, limit ? 'home' : 'list')).join('\n');
  return `${cards}
                <noscript><p><a href="news.html">ニュース一覧を見る</a></p></noscript>`;
}

function injectBetweenMarkers(filePath, startMarker, endMarker, content) {
  const html = fs.readFileSync(filePath, 'utf8');
  const start = html.indexOf(startMarker);
  const end = html.indexOf(endMarker);
  if (start === -1 || end === -1 || end <= start) {
    console.warn('Markers not found in', filePath);
    return;
  }
  const updated =
    html.slice(0, start + startMarker.length) +
    '\n' +
    content +
    '\n' +
    html.slice(end);
  fs.writeFileSync(filePath, updated, 'utf8');
  console.log('Injected crawl links into', path.basename(filePath));
}

function markOrphanNewsPages(activeIds) {
  if (!fs.existsSync(NEWS_DIR)) return;
  const files = fs.readdirSync(NEWS_DIR).filter((f) => f.endsWith('.html'));
  for (const file of files) {
    const id = file.replace(/\.html$/, '');
    if (activeIds.has(id)) continue;
    const filePath = path.join(NEWS_DIR, file);
    let html = fs.readFileSync(filePath, 'utf8');
    if (!/name="robots"\s+content="[^"]*noindex/i.test(html)) {
      html = html.replace(
        '<meta charset="UTF-8">',
        '<meta charset="UTF-8">\n    <meta name="robots" content="noindex, follow">'
      );
    }
    const canonicalCount = (html.match(/<link\s+rel="canonical"/gi) || []).length;
    if (canonicalCount > 1) {
      html = html.replace(/\s*<link\s+rel="canonical"[^>]*>\s*/gi, '\n    ');
      html = html.replace(
        '<meta charset="UTF-8">',
        `<meta charset="UTF-8">\n    <link rel="canonical" href="${BASE}/news/${id}.html">`
      );
    }
    fs.writeFileSync(filePath, html, 'utf8');
    console.log('Marked orphan as noindex:', file);
  }
}

function main() {
if (!fs.existsSync(NEWS_DIR)) {
  fs.mkdirSync(NEWS_DIR, { recursive: true });
}

const data = JSON.parse(fs.readFileSync(NEWS_DATA_PATH, 'utf8'));
const template = fs.readFileSync(TEMPLATE_PATH, 'utf8');
const items = data.filter((item) => item.type === 'internal' || item.type === 'event');
const activeIds = new Set(items.map((item) => item.id));

for (const item of items) {
  const id = item.id;
  const title = item.title || '';
  const socialTitle = seoHeadline(item);
  const docTitle = `${socialTitle}${TITLE_SUFFIX}`;
  const desc = stripHtml(item.content) || title;
  const tagClass = getTagClass(item.tag);
  const { ogTwitter, jsonLd } = buildArticleSeoBlock(item, id, socialTitle, title, desc);
  const contentHtml = (item.content || '')
    .replace(/src="images\//g, 'src="../images/')
    .replace(/data-lightbox-src="images\//g, 'data-lightbox-src="../images/');
  const innerHtml = `
    <div class="news-detail-header">
        <h1 class="news-detail-title">${formatNewsTitleHtml(title)}</h1>
        <div class="news-detail-meta">
            <span class="news-detail-date">${escapeHtml(item.date)}</span>
            <span class="news-detail-tag ${tagClass}">${escapeHtml(item.tag)}</span>
        </div>
    </div>
    <div class="news-detail-content">${contentHtml}</div>`;

  let html = stripExistingSeoMeta(template)
    .replace(
      '<title>NEWS 詳細｜ニューライフ開発株式会社</title>',
      `<title>${escapeHtml(docTitle)}</title>`
    )
    .replace(
      '<meta name="viewport" content="width=device-width, initial-scale=1.0">',
      `<meta name="description" content="${escapeHtml(desc)}">
    <link rel="canonical" href="${BASE}/news/${id}.html">
${ogTwitter}
${jsonLd}
    <meta name="viewport" content="width=device-width, initial-scale=1.0">`
    );
  if (!html.includes(`<title>${escapeHtml(docTitle)}</title>`)) {
    throw new Error('新闻模板里的 <title> 占位没有被替换，请检查 news-detail.html');
  }

  html = html
    .replace(/href="index\.html"/g, 'href="../index.html"')
    .replace(/href="news\.html"/g, 'href="../news.html"')
    .replace(/href="service-asset\.html"/g, 'href="../service-asset.html"')
    .replace(/href="service-ma\.html"/g, 'href="../service-ma.html"')
    .replace(/href="service-dental\.html"/g, 'href="../service-dental.html"')
    .replace(/href="service-management\.html"/g, 'href="../service-management.html"')
    .replace(/href="index\.html#services"/g, 'href="../index.html#services"')
    .replace(/href="index\.html#contact"/g, 'href="../index.html#contact"');

  const containerStart = '<div class="container">';
  const scriptEnd = '</script>';
  const idx1 = html.indexOf(containerStart);
  // JSON-LD（以及 head 里的其它 script）也有 </script>，且出现在正文容器之前。
  // 必须从容器之后截取，否则会把模板后半段（第二套 title/body/导航和「読み込み中...」）再拼一次。
  const idx2 = idx1 === -1 ? -1 : html.indexOf(scriptEnd, idx1);
  if (idx1 === -1 || idx2 === -1) {
    console.error('Template structure changed, skip', id);
    continue;
  }

  const before = html.slice(0, idx1);
  const after = html.slice(idx2 + scriptEnd.length);
  const newBlock = `${containerStart}
    <div id="news-detail-container">
${innerHtml}
    </div>
    <div class="back-home">
        <a href="../news.html" class="btn">ニュース一覧に戻る</a>
    </div>
</div>
`;
  html = before + newBlock + after;

  const dynamicMarker = "urlParams.get('id')";
  let searchPos = 0;
  while (true) {
    const s = html.indexOf('<script>', searchPos);
    if (s === -1) break;
    const e = html.indexOf('</script>', s);
    if (e === -1) break;
    const blockEnd = e + '</script>'.length;
    const block = html.slice(s, blockEnd);
    if (block.includes(dynamicMarker)) {
      html = html.slice(0, s) + html.slice(blockEnd);
      break;
    }
    searchPos = s + 1;
  }

  const outPath = path.join(NEWS_DIR, `${id}.html`);
  fs.writeFileSync(outPath, html, 'utf8');
  console.log('Generated:', outPath);
}

// 应被收录的固定页。不收录：noindex 页（premium-medical*、news-detail、404、已下架旧新闻）、
// 以及站内没有链接、社长尚未决定是否公开的 service-beauty / service-trade / service-welfare。
// PDF 是首页、指南页和相关新闻里实际链接的公开文件，与指南页一起交给搜索引擎。
const fixedPageSources = [
  { loc: `${BASE}/`, file: 'index.html', changefreq: 'weekly', priority: '1.0' },
  { loc: `${BASE}/news.html`, file: 'news.html', changefreq: 'weekly', priority: '0.9' },
  { loc: `${BASE}/service-asset.html`, file: 'service-asset.html', changefreq: 'monthly', priority: '0.8' },
  { loc: `${BASE}/service-ma.html`, file: 'service-ma.html', changefreq: 'monthly', priority: '0.8' },
  { loc: `${BASE}/service-dental.html`, file: 'service-dental.html', changefreq: 'monthly', priority: '0.8' },
  { loc: `${BASE}/service-management.html`, file: 'service-management.html', changefreq: 'monthly', priority: '0.8' },
  { loc: `${BASE}/keiei-kanri.html`, file: 'keiei-kanri.html', changefreq: 'monthly', priority: '0.8' },
  { loc: `${BASE}/privacy-policy.html`, file: 'privacy-policy.html', changefreq: 'yearly', priority: '0.3' },
  { loc: `${BASE}/docs/keiei-kanri-guide-2026.pdf`, file: 'docs/keiei-kanri-guide-2026.pdf', changefreq: 'monthly', priority: '0.6' },
];
const latestNewsDate = latestPublishLastmod(data);
const fixedUrls = fixedPageSources.map((u) => ({
  ...u,
  lastmod: fixedPageLastmod(u.file, latestNewsDate, gitLastmod),
}));

const newsUrls = items.map((item) => ({
  loc: `${BASE}/news/${item.id}.html`,
  changefreq: 'monthly',
  priority: item.type === 'internal' ? '0.6' : '0.7',
  // 发布日。批量重生成模板时文件的 git 日期会变成同一天，不能拿来当每篇新闻的 lastmod。
  lastmod: publishLastmod(item.date),
}));

function sitemapUrlEntry(u) {
  return `  <url>
    <loc>${u.loc}</loc>
    <lastmod>${u.lastmod}</lastmod>
    <changefreq>${u.changefreq}</changefreq>
    <priority>${u.priority}</priority>
  </url>`;
}

const sitemapLines = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ...fixedUrls.map(sitemapUrlEntry),
  ...newsUrls.map(sitemapUrlEntry),
  '</urlset>',
];
fs.writeFileSync(path.join(ROOT, 'sitemap.xml'), sitemapLines.join('\n'), 'utf8');
console.log('Updated sitemap.xml with', fixedUrls.length + newsUrls.length, 'URLs.');

const fullListHtml = buildCrawlNewsList(data, 0);
injectBetweenMarkers(
  path.join(ROOT, 'news.html'),
  '<!-- BUILD:NEWS_LIST_START -->',
  '<!-- BUILD:NEWS_LIST_END -->',
  fullListHtml
);

const homeListHtml = buildCrawlNewsList(data, 5);
injectBetweenMarkers(
  path.join(ROOT, 'index.html'),
  '<!-- BUILD:HOME_NEWS_START -->',
  '<!-- BUILD:HOME_NEWS_END -->',
  homeListHtml
);

markOrphanNewsPages(activeIds);

console.log('Done. Generated', items.length, 'static news pages.');
}

if (require.main === module) {
  main();
}

module.exports = {
  escapeHtml,
  stripHtml,
  truncateDescription,
  publishLastmod,
  latestPublishLastmod,
  fixedPageLastmod,
};
