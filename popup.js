/* Попап: список слайдов текущего пина и кнопки скачивания. */
'use strict';

let pinId = null;
let pageTitle = ''; // запас для имени файла, если у слайдов нет своего названия
const rows = [];

function setStatus(text, kind) {
  const status = document.getElementById('status');
  status.textContent = text;
  status.dataset.kind = kind || '';
}

// Миниатюра в 44px не должна тянуть оригинал в несколько мегабайт:
// /originals/ и крупные размеры заменяем на /236x/, не открылось — вернём полную ссылку.
function smallThumb(url) {
  return url.replace(/\/(?:originals|\d+x\d*)\//, '/236x/');
}

function rowFor(slide) {
  const li = document.createElement('li');
  li.className = 'slide';

  const thumb = document.createElement('div');
  thumb.className = 'thumb';
  const fullUrl = slide.thumbnail || (slide.type === 'image' ? slide.url : null);
  const thumbUrl = fullUrl ? smallThumb(fullUrl) : null;
  if (thumbUrl) {
    const img = document.createElement('img');
    img.src = thumbUrl;
    img.alt = '';
    img.loading = 'lazy';
    img.addEventListener('error', () => {
      img.src = fullUrl;
    }, { once: true });
    thumb.appendChild(img);
  } else {
    thumb.textContent = slide.type === 'video' ? '▶' : (slide.ext || '?').toUpperCase();
  }

  const meta = document.createElement('div');
  meta.className = 'meta';
  const title = document.createElement('div');
  title.className = 'title';
  title.textContent = Number(slide.index) > 1
    ? `Слайд ${slide.index}`
    : slide.type === 'video' ? 'Видео' : slide.type === 'gif' ? 'GIF' : 'Картинка';
  const badge = document.createElement('span');
  badge.className = 'badge';
  badge.textContent = (slide.ext || '').toUpperCase();
  title.appendChild(badge);
  const note = document.createElement('div');
  note.className = 'note';
  note.textContent = !slide.url && slide.hlsUrls?.length ? 'HLS — собирается в MP4' : '';
  meta.append(title, note);

  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Скачать';
  button.addEventListener('click', () => downloadOne(slide, button));

  li.append(thumb, meta, button);
  rows.push({ slide, button });
  return li;
}

async function downloadOne(slide, button) {
  if (!pinId || button.disabled) return;
  button.disabled = true;
  button.textContent = '…';
  try {
    const response = await chrome.runtime.sendMessage({
      type: 'downloadSlide',
      slide,
      pinId,
      title: slide.title || pageTitle,
    });
    if (!response?.ok) throw new Error(response?.error || 'не удалось скачать');
    button.textContent = 'Готово ✓';
  } catch (error) {
    button.textContent = 'Ошибка';
    button.title = String(error?.message || error);
  }
}

async function downloadAll(headerButton) {
  headerButton.disabled = true;
  let done = 0;
  const total = rows.length;
  for (const { slide, button } of rows) {
    await downloadOne(slide, button);
    done += 1;
    headerButton.textContent = `Скачиваем ${done}/${total}…`;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  headerButton.textContent = 'Готово ✓';
}

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url || !/^https:\/\/[^/]*pinterest\./i.test(tab.url)) {
    setStatus('Откройте страницу пина на pinterest.com.', 'error');
    return;
  }
  pinId = PinExtract.pinIdFromUrl(tab.url);
  if (!pinId) {
    setStatus('Это не страница пина — откройте конкретный пин.', 'error');
    return;
  }
  pageTitle = PinExtract.cleanTitle(tab.title || '');
  setStatus('Ищем медиа…');

  let slides = null;
  try {
    const response = await chrome.tabs.sendMessage(tab.id, { type: 'getSlides' });
    if (response?.ok) {
      slides = response.slides;
      if (response.title) pageTitle = response.title;
    }
  } catch { /* на этой странице нет контентного скрипта */ }
  if (!slides?.length) {
    try {
      const response = await chrome.runtime.sendMessage({ type: 'extractSlides', pinUrl: tab.url });
      if (response?.ok) slides = response.slides;
    } catch { /* и фон не смог */ }
  }

  const usable = (slides || []).filter(slide => slide.url || slide.hlsUrls?.length);
  if (!usable.length) {
    setStatus('Медиа не найдены. Убедитесь, что открыт именно пин, и обновите страницу.', 'error');
    return;
  }
  setStatus(`Найдено слайдов: ${usable.length}`);
  const list = document.getElementById('slides');
  for (const slide of usable) list.appendChild(rowFor(slide));
  const all = document.getElementById('download-all');
  all.textContent = usable.length > 1 ? `Скачать всё (${usable.length})` : 'Скачать';
  all.hidden = false;
  all.addEventListener('click', () => downloadAll(all));
}

document.addEventListener('DOMContentLoaded', init);
