export function copyLink(url: string, label: string, options: { buttonClass?: string; buttonText?: string } = {}) {
  const controls = document.createElement('div');
  controls.className = 'reader-share';
  const address = document.createElement('input');
  address.type = 'url';
  address.readOnly = true;
  address.hidden = true;
  address.value = url;
  address.setAttribute('aria-label', label);
  const notice = document.createElement('span');
  notice.setAttribute('role', 'status');
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.textContent = options.buttonText ?? 'Zkopírovat odkaz';
  if (options.buttonClass) copy.className = options.buttonClass;
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(url);
      notice.textContent = 'Odkaz zkopírován.';
    } catch {
      address.hidden = false;
      address.focus();
      address.select();
    }
  };
  controls.append(copy, notice, address);
  return controls;
}

export function eventShare(url: string) {
  const panel = document.createElement('div');
  panel.className = 'event-share';
  const menu = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'Sdílet';
  const options = document.createElement('div');
  options.className = 'event-share-options';
  const show = document.createElement('button');
  show.type = 'button';
  show.textContent = 'QR kód';
  show.setAttribute('aria-haspopup', 'dialog');
  const dialog = document.createElement('dialog');
  dialog.className = 'bjb-card event-qr';
  dialog.setAttribute('aria-label', 'QR kód akce');
  const heading = document.createElement('h2');
  heading.textContent = 'QR kód akce';
  const canvas = document.createElement('canvas');
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'QR kód s odkazem na akci');
  canvas.hidden = true;
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.textContent = 'Zkopírovat QR kód';
  copy.disabled = true;
  const download = document.createElement('a');
  download.textContent = 'Stáhnout QR kód';
  download.download = 'qr-kod-akce.png';
  download.hidden = true;
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = 'Zavřít';
  close.onclick = () => dialog.close();
  const actions = document.createElement('div');
  actions.className = 'live-controls';
  actions.append(copy, close);
  dialog.append(heading, canvas, status, actions, download);
  options.append(copyLink(url, 'Odkaz na akci', { buttonText: 'Odkaz' }), show);
  menu.append(summary, options);
  panel.append(menu, dialog);
  menu.addEventListener('focusout', event => {
    if (!menu.contains(event.relatedTarget as Node | null)) menu.open = false;
  });
  menu.addEventListener('keydown', event => {
    if (event.key === 'Escape' && menu.open) {
      event.preventDefault();
      menu.open = false;
      summary.focus();
    }
  });
  dialog.addEventListener('close', () => summary.focus());

  let png: Blob | null = null;
  show.onclick = async () => {
    menu.open = false;
    dialog.showModal();
    if (png) return;
    status.textContent = 'Vytvářím QR kód…';
    try {
      const { default: createCode } = await import('qrcode-generator');
      const code = createCode(0, 'M');
      code.addData(url);
      code.make();
      const modules = code.getModuleCount();
      const margin = 4;
      const pixels = 8;
      canvas.width = canvas.height = (modules + 2 * margin) * pixels;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Nelze vytvořit obrázek.');
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.fillStyle = '#000';
      for (let row = 0; row < modules; row++) {
        for (let col = 0; col < modules; col++) {
          if (code.isDark(row, col)) context.fillRect((col + margin) * pixels, (row + margin) * pixels, pixels, pixels);
        }
      }
      png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      if (!png) throw new Error('Nelze vytvořit obrázek.');
      canvas.hidden = false;
      copy.disabled = false;
      download.href = canvas.toDataURL('image/png');
      status.textContent = '';
    } catch {
      status.textContent = 'QR kód se nepodařilo vytvořit.';
    }
  };
  copy.onclick = async () => {
    if (!png) return;
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
      status.textContent = 'QR kód zkopírován.';
    } catch {
      download.hidden = false;
      status.textContent = 'QR kód si můžete stáhnout jako obrázek.';
    }
  };
  return panel;
}
