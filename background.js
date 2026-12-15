/* Service worker: скачивание через chrome.downloads, сборка HLS → MP4,
   извлечение слайдов с канонической страницы пина, контекстное меню и хоткей. */
'use strict';

importScripts('extract.js', 'hls.js');

const PINTEREST_MATCHES = [
  'https://*.pinterest.com/*',
  'https://*.pinterest.de/*',
  'https://*.pinterest.co.uk/*',
  'https://*.pinterest.fr/*',
  'https://*.pinterest.es/*',
  'https://*.pinterest.it/*',
  'https://*.pinterest.ca/*',
  'https://*.pinterest.au/*',
  'https://*.pinterest.in/*',
  'https://*.pinterest.co.kr/*',
  'https://*.pinterest.jp/*',
  'https://*.pinterest.br/*',
  'https://*.pinterest.ru/*',
  'https://*.pinterest.ch/*',
  'https://*.pinterest.se/*',
  'https://*.pinterest.nl/*',
  'https://*.pinterest.be/*',
  'https://*.pinterest.at/*',
  'https://*.pinterest.dk/*',
  'https://*.pinterest.no/*',
  'https://*.pinterest.fi/*',
  'https://*.pinterest.gr/*',
  'https://*.pinterest.hu/*',
  'https://*.pinterest.ie/*',
  'https://*.pinterest.pl/*',
  'https://*.pinterest.cz/*',
  'https://*.pinterest.pt/*',
  'https://*.pinterest.ro/*',
  'https://*.pinterest.za/*',
];

chrome.runtime.onInstalled.addListener(() => {
  // removeAll: при повторном onInstalled (обновление) create с тем же id падает.
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'prs-download-pin',
      title: 'Pin Ref Saver — скачать медиа пина',
      contexts: ['page'],
      documentUrlPatterns: PINTEREST_MATCHES,
    });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'prs-download-pin' && tab?.id) {
    chrome.tabs.sendMessage(tab.id, { type: 'triggerDownload' }).catch(() => {});
  }
});

chrome.commands.onCommand.addListener(async command => {
  if (command !== 'download-current') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) chrome.tabs.sendMessage(tab.id, { type: 'triggerDownload' }).catch(() => {});
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      if (message?.type === 'extractSlides') {
        sendResponse({ ok: true, slides: await extractSlides(message.pinUrl) });
      } else if (message?.type === 'downloadSlide') {
        sendResponse(await downloadSlide(message.slide, message.pinId, message.title));
      } else {
        sendResponse({ ok: false, error: 'Неизвестный тип сообщения.' });
      }
    } catch (error) {
      sendResponse({ ok: false, error: String(error?.message || error) });
    }
  })();
  return true; // ответ приходит асинхронно
});

// ─── Извлечение слайдов с канонической страницы ──────────────────────────────

async function extractSlides(pinUrl) {
  const pinId = PinExtract.pinIdFromUrl(pinUrl);
  if (!pinId) throw new Error('Это не страница пина.');
  const target = `https://www.pinterest.com/pin/${pinId}/`;
  // Без сессии Pinterest отдаёт SSR-страницу с полными JSON-пейлоадами;
  // с сессией — лёгкий SPA-шелл, поэтому порядок именно такой.
  let slides = await extractFromPage(target, 'omit');
  if (!slides.length) slides = await extractFromPage(target, 'include');
  if (!slides.length) slides = await extractFromApi(pinId);
  return slides.map(slide => ({ ...slide, resolved: !slide.unavailable }));
}

async function extractFromPage(target, credentials) {
  try {
    const res = await fetch(target, { credentials, cache: 'no-store', signal: AbortSignal.timeout(15000) });
    if (!res.ok || !(res.headers.get('content-type') || '').includes('text/html')) return [];
    const html = await res.text();
    const pinId = PinExtract.pinIdFromUrl(target);
    let slides = PinExtract.parseHtml(html, pinId);
    if (!slides.length) {
      const snippet = PinExtract.parseVideoSnippet(html);
      if (snippet) slides = [snippet];
    }
    if (!slides.length) {
      const image = PinExtract.parseOgImage(html);
      if (image) slides = [image];
    }
    return slides;
  } catch {
    return [];
  }
}

// Публичный API, которым Pinterest сама пользуется на странице пина.
async function extractFromApi(pinId) {
  try {
    const endpoint = new URL('https://www.pinterest.com/resource/PinResource/get/');
    endpoint.searchParams.set('source_url', `/pin/${pinId}/`);
    endpoint.searchParams.set('data', JSON.stringify({
      options: {
        id: pinId,
        field_set_key: 'unauth_react_main_pin',
        add_connection_type: false,
        fetch_pin_join_by_default: false,
      },
      context: {},
    }));
    const res = await fetch(endpoint.href, {
      credentials: 'include',
      cache: 'no-store',
      headers: { accept: 'application/json', 'x-requested-with': 'XMLHttpRequest' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok || !(res.headers.get('content-type') || '').includes('application/json')) return [];
    const payload = await res.json();
    return PinExtract.fromData(payload?.resource_response?.data, pinId);
  } catch {
    return [];
  }
}

// ─── Скачивание ──────────────────────────────────────────────────────────────

async function downloadSlide(slide, pinId, title) {
  if (!slide) throw new Error('Слайд не определён.');
  const hasUrl = Boolean(slide.url);
  if (!hasUrl && !slide.hlsUrls?.length) throw new Error('У слайда нет доступного медиа.');
  const index = Number(slide.index) > 1 ? `-${Number(slide.index)}` : '';
  const ext = slide.ext || (hasUrl ? 'jpg' : 'mp4');
  // Имя файла: <название пина>-<id из URL>[-<слайд>]; без названия — pin-<id>.
  const name = PinExtract.cleanTitle(title || slide.title) || 'pin';
  const filename = `Pinterest/${name}-${pinId}${index}.${ext}`;
  if (hasUrl) {
    const id = await chrome.downloads.download({ url: slide.url, filename, saveAs: false });
    return { ok: true, id };
  }
  // HLS: собираем MP4 в памяти и отдаём как data: URL — objectURL в MV3 SW нет.
  const { data } = await PinHls.load(slide.hlsUrls, { maxBytes: 50 * 1024 * 1024 });
  const dataUrl = `data:video/mp4;base64,${toBase64(data)}`;
  const id = await chrome.downloads.download({ url: dataUrl, filename, saveAs: false });
  return { ok: true, id };
}

function toBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}
