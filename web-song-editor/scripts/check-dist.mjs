import { readdirSync, readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = new URL('../dist/', import.meta.url);
const files = [];
function walk(dir, prefix = '') {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name), relative = prefix + name;
    if (lstatSync(path).isSymbolicLink()) throw Error(`Symlink: ${relative}`);
    if (lstatSync(path).isDirectory()) walk(path, relative + '/');
    else files.push(relative);
  }
}
walk(fileURLToPath(root));
const pages = ['index.html', 'songbook.html'];
const licenses = [
  'font-licenses/montserrat.txt', 'font-licenses/open-sans.txt',
  'third-party-licenses/qrcode-generator.txt',
];
for (const file of files) {
  const bundle = /^assets\/(?:index|songbook|libraryApi|playlistDates|songXml|bjb-theme)-[\w-]+\.(js|css)$/.test(file);
  const font = /^assets\/(?:montserrat|open-sans)-latin(?:-ext)?-[\w-]+\.woff2$/.test(file);
  const qrBundle = /^assets\/qrcode-[\w-]+\.js$/.test(file);
  if (!pages.includes(file) && !licenses.includes(file) && !bundle && !font && !qrBundle) {
    throw Error(`Unexpected public file: ${file}`);
  }
}
for (const page of pages) {
  const html = readFileSync(new URL(page, root), 'utf8');
  if (!html.includes('./assets/') || /(?:src|href)="\//.test(html)) throw Error(`Non-relative asset URL in ${page}`);
}
console.log('Public artifact allowlist OK:', files.join(', '));
