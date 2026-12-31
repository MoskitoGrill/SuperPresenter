const key = 'superpresenter-web-text';
const fonts = new Map([
  ['', 'Výchozí'], ['Arial, sans-serif', 'Arial'], ['Georgia, serif', 'Georgia'],
  ['Verdana, sans-serif', 'Verdana'],
]);
const sizes = new Map([['85', '85 %'], ['100', '100 %'], ['115', '115 %'], ['130', '130 %'], ['150', '150 %']]);

export function textPreferences() {
  const settings = document.createElement('details');
  settings.className = 'text-preferences';
  const caption = document.createElement('summary');
  caption.textContent = 'Písmo a velikost';
  const options = document.createElement('div');
  options.className = 'text-preference-options';
  function addChoice(title: string, values: Map<string, string>) {
    const label = document.createElement('label');
    label.textContent = title;
    const select = document.createElement('select');
    for (const [value, name] of values) select.add(new Option(name, value));
    label.append(select);
    options.append(label);
    return select;
  }
  const family = addChoice('Písmo textu', fonts);
  const size = addChoice('Velikost textu', sizes);
  size.value = '100';
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (fonts.has(saved?.family)) family.value = saved.family;
    if (sizes.has(saved?.size)) size.value = saved.size;
  } catch { /* Defaults also work when storage is disabled. */ }

  function apply() {
    const style = document.documentElement.style;
    if (family.value) style.setProperty('--song-text-family', family.value);
    else style.removeProperty('--song-text-family');
    style.setProperty('--song-text-scale', String(Number(size.value) / 100));
  }
  options.addEventListener('change', () => {
    apply();
    try { localStorage.setItem(key, JSON.stringify({ family: family.value, size: size.value })); }
    catch { /* This session keeps the selected appearance. */ }
  });
  apply();
  settings.append(caption, options);
  return settings;
}
