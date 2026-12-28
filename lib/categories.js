/** Kategori dari Task Remark — port langsung dari Code.gs (classifyCategories_). */

function collapseRepeatedLetters(token) {
  return String(token || '').toLowerCase().replace(/([a-z])\1+/g, '$1');
}

function editDistanceAtMostOne(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let previous = [];
  for (let j = 0; j <= b.length; j++) previous[j] = j;
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let rowMinimum = current[0];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1,
        previous[j - 1] + (a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1));
      rowMinimum = Math.min(rowMinimum, current[j]);
    }
    if (rowMinimum > 1) return false;
    previous = current;
  }
  return previous[b.length] <= 1;
}

function isApproximateToken(value, target) {
  const token = String(value || '').toLowerCase();
  const expected = String(target || '').toLowerCase();
  if (!token || !expected) return false;
  if (token === expected) return true;
  if (expected.length < 5) return false;
  if (editDistanceAtMostOne(token, expected)) return true;

  if (token.length !== expected.length) return false;
  for (let i = 0; i < token.length - 1; i++) {
    if (token.charAt(i) === expected.charAt(i)) continue;
    return token.charAt(i) === expected.charAt(i + 1) &&
      token.charAt(i + 1) === expected.charAt(i) &&
      token.slice(i + 2) === expected.slice(i + 2);
  }
  return false;
}

function normalizeRemarkWords(remark) {
  return String(remark || '').toLowerCase()
    .replace(/[\u2018\u2019\u201B\u2032\u02BC\uFF07]/g, "'")
    .replace(/([a-z])'([a-z])/g, '$1$2')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

function remarkHasApproximateAlQuran(remark) {
  const words = normalizeRemarkWords(remark).split(' ').filter(Boolean)
    .map((word) => collapseRepeatedLetters(word));
  for (let i = 0; i < words.length; i++) {
    if (isApproximateToken(words[i], 'alquran')) return true;
    if (words[i] === 'al' && i + 1 < words.length && isApproximateToken(words[i + 1], 'quran')) return true;
  }
  return false;
}

export function classifyCategories(remark) {
  const normalizedRemark = String(remark || '').trim().toLowerCase();
  if (!normalizedRemark || normalizedRemark === 'blank') return ['Reguler'];
  const rawTokens = normalizedRemark.match(/[a-z]+/g) || [];
  const tokens = rawTokens.map((token) => collapseRepeatedLetters(token));
  const categories = [];
  if (tokens.some((token) => token === 'tipis' || (token.length >= 4 && token === 'tipis') || (token.length >= 5 && editDistanceAtMostOne(token, 'tipis')))) {
    categories.push('Paket Tipis');
  }
  if (tokens.some((token) => token === 'bul' || token.indexOf('bulk') === 0 ||
    (token.length >= 4 && (editDistanceAtMostOne(token, 'bulk') || editDistanceAtMostOne(token, 'bulky'))))) {
    categories.push('Bulky');
  }
  if (tokens.some((token) => token === 'liquid' || (token.length >= 6 && editDistanceAtMostOne(token, 'liquid')))) {
    categories.push('Liquid');
  }
  if (tokens.some((token) => isApproximateToken(token, 'mesin'))) categories.push('MESIN');
  if (tokens.some((token) => isApproximateToken(token, 'kaca'))) categories.push('KACA');
  if (remarkHasApproximateAlQuran(remark)) categories.push("AL QUR'AN");
  return categories;
}
