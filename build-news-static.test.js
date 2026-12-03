const test = require('node:test');
const assert = require('node:assert/strict');
const {
  escapeHtml,
  stripHtml,
  truncateDescription,
  latestPublishLastmod,
  fixedPageLastmod,
} = require('./build-news-static.js');

const DESC_LIMIT = 160;

test('stripHtml decodes entities once so HTML attributes escape a single time', () => {
  const html = '<p>M&amp;Aと&lt;注&gt;と&quot;引用&quot;。</p>';
  const desc = stripHtml(html);
  assert.equal(desc, 'M&Aと<注>と"引用"。');
  assert.equal(escapeHtml(desc), 'M&amp;Aと&lt;注&gt;と&quot;引用&quot;。');
  assert.equal(JSON.parse(JSON.stringify(desc)), desc);
  assert.equal(desc.includes('&amp;'), false);
});

test('nbsp becomes a normal space and collapses', () => {
  assert.equal(stripHtml('<p>A&nbsp;&nbsp;B。</p>'), 'A B。');
});

test('n_20261130_1 description is M&A and ends on the first sentence', () => {
  const data = require('./news-data.json');
  const item = data.find((entry) => entry.id === 'n_20261130_1');
  const desc = stripHtml(item.content);
  assert.equal(
    desc,
    '中小企業庁は2026年11月20日、M&A支援機関登録制度の令和8年度公募（10月分）において登録が認められたフィナンシャル・アドバイザー（FA）および仲介業者を公表しました。'
  );
  assert.match(escapeHtml(desc), /M&amp;A/);
  assert.equal(escapeHtml(desc).includes('M&amp;amp;'), false);
  assert.equal(desc.includes('&amp;'), false);
  assert.equal(desc.includes('（法'), false);
  assert.equal([...desc].length <= DESC_LIMIT, true);
});

test('cuts at the last full stop that fits, without an ellipsis', () => {
  const text = '一文。' + '二文です。' + '続'.repeat(200);
  assert.equal(truncateDescription(text, DESC_LIMIT), '一文。二文です。');
});

test('short text is kept as-is', () => {
  assert.equal(truncateDescription('短い。', DESC_LIMIT), '短い。');
});

test('no sentence break cuts inside the limit and adds an ellipsis', () => {
  const text = 'あ'.repeat(180);
  const out = truncateDescription(text, DESC_LIMIT);
  assert.equal(out, 'あ'.repeat(DESC_LIMIT - 1) + '…');
  assert.equal([...out].length, DESC_LIMIT);
});

test('hard cut does not leave a half-open parenthesis', () => {
  const text = 'あ'.repeat(150) + '（法人2,713件、個人事業主782件）' + '続'.repeat(40);
  const out = truncateDescription(text, DESC_LIMIT);
  assert.equal([...out].length <= DESC_LIMIT, true);
  assert.equal(out.endsWith('…'), true);
  assert.equal(out.includes('（'), false);
  assert.equal(out.includes('）'), false);
});

test('a full stop inside an unclosed parenthesis is not a break', () => {
  const text = 'あ'.repeat(140) + '（注：ここ。まだ閉じない' + '続'.repeat(40);
  const out = truncateDescription(text, DESC_LIMIT);
  assert.equal(out.endsWith('…'), true);
  assert.equal(out.includes('（'), false);
  assert.equal(out.includes('。'), false);
  assert.equal([...out].length <= DESC_LIMIT, true);
});

test('question and exclamation marks are sentence breaks', () => {
  const text = '本当？' + '続'.repeat(200);
  assert.equal(truncateDescription(text, DESC_LIMIT), '本当？');
  const bang = '注意！' + '続'.repeat(200);
  assert.equal(truncateDescription(bang, DESC_LIMIT), '注意！');
});

test('latest news publish date is used for the home page and news.html', () => {
  const latest = latestPublishLastmod([
    { date: '2026.11.23' },
    { date: '2026.11.30' },
    { date: '2026.10.5' },
  ]);
  assert.equal(latest, '2026-11-30');
  assert.equal(
    fixedPageLastmod('index.html', latest, () => {
      throw new Error('首页 lastmod 不应读取 git 提交日');
    }),
    '2026-11-30'
  );
  assert.equal(
    fixedPageLastmod('news.html', latest, () => {
      throw new Error('news.html lastmod 不应读取 git 提交日');
    }),
    '2026-11-30'
  );
  assert.equal(
    fixedPageLastmod('service-ma.html', latest, () => '2026-10-26'),
    '2026-10-26'
  );
});

test('every stored article description stays within the limit and balanced', () => {
  const data = require('./news-data.json');
  for (const item of data) {
    const desc = stripHtml(item.content);
    assert.equal([...desc].length <= DESC_LIMIT, true, item.id);
    assert.equal(desc.includes('&amp;'), false, item.id);
    assert.equal(escapeHtml(desc).includes('&amp;amp;'), false, item.id);
    for (const [open, close] of [['（', '）'], ['「', '」'], ['『', '』'], ['【', '】']]) {
      const opens = desc.split(open).length - 1;
      const closes = desc.split(close).length - 1;
      assert.equal(opens, closes, `${item.id} ${open}${close}`);
    }
  }
});
