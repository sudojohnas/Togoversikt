// Words that belong together are not split over two lines, whatever the
// width of the screen: a stretch such as «Røros–Støren» (a browser may break
// after the dash), a time span such as «08:56–09:07», a number and its unit
// («+4 min», «1 t 1 min»), «kl. 14:00», and a word and its number («Spor 1»,
// «Tog 55219», «Rutegraf 11»). They are wrapped in a <keep-together>
// element that does not wrap; the text itself stays the same. An element of
// its own, so no style for spans in a label or a list reaches it.

// A word or a clock time: letters and digits, with «:», «.», «'» or «-» inside.
const NAME = "[\\p{L}\\p{N}](?:[\\p{L}\\p{N}:.'’-]*[\\p{L}\\p{N}])?";
const PATTERNS = [
  // A dash between two words or times, also several: «Skøyen–Oslo S–Gjøvik» is
  // kept as far as it has no spaces.
  `${NAME}(?:–${NAME})+`,
  // A date with its weekday and time: «tir. 22. des. kl. 07:00».
  `(?:(?:man|tir|ons|tor|fre|lør|søn)\\. )?\\d{1,2}\\. (?:jan|feb|mars|apr|mai|juni|juli|aug|sep|okt|nov|des)\\.?(?: kl\\. \\d{1,2}[:.]\\d{2})?`,
  // A number and its unit, with hours and minutes together.
  `[+−-]?\\d+ t(?: \\d+ min)?(?![\\p{L}\\d])`,
  `[+−-]?\\d+ (?:min|sek|timer|time|dager|dag|km|m)(?![\\p{L}\\d])`,
  // A clock time after «kl.», and a word and its number.
  `kl\\. \\d{1,2}[:.]\\d{2}(?:–\\d{1,2}[:.]\\d{2})?`,
  `(?<!\\p{L})(?:Spor|spor|Tog|tog|Rutegraf|rutegraf|Graf|graf|Linje|linje|Plattform|plattform) \\d+[A-Za-z]?`,
  // A dash or a dot with spaces stays with the word before it, so no line
  // starts with it.
  `\\S+(?= [–·] )`,
];
// Each also takes a dash or a dot with spaces after it: «kl. 07:00 –», «Tog 53344 ·».
const KEEP = new RegExp(`(?:${PATTERNS.join('|')})(?: [–·](?= ))?`, 'gu');

// The text in parts, each {text, keep}: keep is true for the parts to hold together.
export function keepTogetherParts(text) {
  const parts = [];
  let last = 0;
  for (const match of String(text).matchAll(KEEP)) {
    if (!match[0].includes(' ') && !match[0].includes('–')) continue;
    if (match.index > last) parts.push({text: text.slice(last, match.index), keep: false});
    parts.push({text: match[0], keep: true});
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({text: text.slice(last), keep: false});
  return parts;
}

// Elements whose text is not shown as flowing text, or cannot hold a span.
const SKIP = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'OPTION', 'SELECT', 'TITLE', 'svg', 'SVG', 'text', 'INPUT', 'NOSCRIPT']);
const skipped = node => {
  for (let el = node.parentNode; el && el.nodeType === 1; el = el.parentNode) {
    if (SKIP.has(el.nodeName) || el.localName === 'keep-together' || el.namespaceURI === 'http://www.w3.org/2000/svg') return true;
  }
  return false;
};

function wrapText(node) {
  const text = node.nodeValue;
  if (!text || !/[–\d]|kl\. /.test(text) || skipped(node)) return;
  const parts = keepTogetherParts(text);
  if (!parts.some(part => part.keep)) return;
  const fragment = node.ownerDocument.createDocumentFragment();
  for (const part of parts) {
    if (!part.keep) { fragment.append(part.text); continue; }
    const kept = node.ownerDocument.createElement('keep-together');
    kept.textContent = part.text;
    fragment.append(kept);
  }
  node.replaceWith(fragment);
}

export function keepTogether(root) {
  if (!root) return;
  if (root.nodeType === 3) { wrapText(root); return; }
  if (root.nodeType !== 1 && root.nodeType !== 11) return;
  const walker = root.ownerDocument.createTreeWalker(root, 4);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  nodes.forEach(wrapText);
}

// Keeps doing it for everything the page shows later.
export function watchKeepTogether(root) {
  keepTogether(root);
  new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'characterData') wrapText(record.target);
      else record.addedNodes.forEach(keepTogether);
    }
  }).observe(root, {childList: true, subtree: true, characterData: true});
}
