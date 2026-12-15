/* Извлечение ссылок на медиа из JSON, который Pinterest публикует прямо на
   странице пина (relay-пейлоады, Redux-состояние, JSON-LD). Чужой код не
   исполняется — только JSON.parse. Модуль общий: подключается и в content
   script, и в service worker, и в попапе. */
(function (root) {
  'use strict';

  // Защита от циклов в данных и от сверхбольших пейлоадов ленты.
  const DEPTH_LIMIT = 24;
  const NODE_BUDGET = 60000;

  const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'webp'];

  // ─── URL ────────────────────────────────────────────────────────────────────

  function pinIdFromUrl(url) {
    try {
      return new URL(url).pathname.match(/\/pin\/(\d+)/)?.[1] || null;
    } catch {
      return null;
    }
  }

  // Годится только https и pinimg.com, без порта и credentials.
  // Быстрый отсев до new URL: в пейлоадах тысячи строк-не-ссылок.
  function mediaUrl(value) {
    if (typeof value !== 'string' || value.length > 500 || !value.startsWith('https://')) return null;
    let url;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    if (!url.hostname.endsWith('.pinimg.com')) return null;
    if (url.port || url.username || url.password) return null;
    return url.href;
  }

  // Расширение ищем по всему URL: хвост может продолжаться query-строкой
  // (в том числе через «&» без «?» — так тоже встречается в og:image).
  const MEDIA_EXT_RE = /\.(mp4|m3u8|jpe?g|png|webp|gif)(?:$|[?&])/i;

  function mediaExt(url) {
    return (typeof url === 'string' ? url : '').match(MEDIA_EXT_RE)?.[1].toLowerCase() || null;
  }

  // ─── Сбор всех pinimg-ссылок в поддереве ────────────────────────────────────

  function collect(value, key, depth, budget, out) {
    if (!value || depth > DEPTH_LIMIT || --budget.left < 0) return;
    if (typeof value === 'string') {
      const url = mediaUrl(value);
      if (url) out.push({ url, key, area: 0 });
    } else if (Array.isArray(value)) {
      for (const item of value) collect(item, key, depth + 1, budget, out);
    } else if (typeof value === 'object') {
      const url = mediaUrl(value.url);
      if (url) out.push({ url, key, area: (Number(value.width) || 0) * (Number(value.height) || 0) });
      for (const [k, v] of Object.entries(value)) {
        if (k !== 'url') collect(v, `${key}/${k}`, depth + 1, budget, out);
      }
    }
  }

  function collectMedia(value) {
    const out = [];
    collect(value, '', 0, { left: NODE_BUDGET }, out);
    return out;
  }

  // Качество видео: габариты объекта либо цифры в ключе/URL (720P, 736x…).
  function videoQuality(entry) {
    if (entry.area) return entry.area;
    const m = entry.key.match(/(?:List|_|\/)(\d{3,4})(?:P|x|w)/i) || entry.url.match(/\/(\d{3,4})x\//);
    return m ? Number(m[1]) ** 2 : 0;
  }

  // Для картинок: /originals/ — максимум Pinterest, дальше известные размеры.
  function imageScore(entry) {
    if (/\/originals\//.test(entry.url)) return 1000000;
    return Number(entry.url.match(/\/(\d{3,4})x\//)?.[1]) || videoQuality(entry);
  }

  // ─── Название пина и безопасное имя файла ────────────────────────────────────

  // Лучшее человеческое название из полей, которые публикует Pinterest.
  function pinTitle(pin) {
    for (const key of ['title', 'grid_title', 'gridTitle', 'seo_title', 'description']) {
      const value = pin[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return '';
  }

  // Строка, безопасная для имени файла на Windows и в chrome.downloads:
  // запрещённые символы, суффиксы «| Pinterest…», префикс «… on Pinterest:»,
  // зарезервированные имена устройств, точки и пробелы в конце, длина.
  function cleanTitle(raw) {
    let s = String(raw || '')
      .replace(/[\r\n\t]+/g, ' ');
    // Хвосты вида «| Пины и идеи | Pinterest» — отрезаем всё после первого «|».
    const pipeAt = s.indexOf('|');
    if (pipeAt >= 0 && /pinterest/i.test(s.slice(pipeAt))) s = s.slice(0, pipeAt);
    s = s
      .replace(/^[^:]{0,120}\bon Pinterest:\s*/i, '')
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[.\s]+$/, '');
    if (!s) return '';
    if (/^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) s = `_${s}`;
    if (s.length > 80) s = s.slice(0, 80).replace(/[\s.]+$/, '');
    return s;
  }

  // ─── Слайд из набора собранных ссылок ───────────────────────────────────────

  function slideFromEntries(entries, index, context) {
    const ext = entry => mediaExt(entry.url);
    const videos = entries.filter(e => ext(e) === 'mp4').sort((a, b) => videoQuality(b) - videoQuality(a));
    const hlsUrls = [...new Set(entries.filter(e => ext(e) === 'm3u8').map(e => e.url))];
    const stills = entries
      .filter(e => IMAGE_EXTS.includes(ext(e)) && !/cover|thumbnail/i.test(e.key))
      .sort((a, b) => imageScore(b) - imageScore(a));
    const gifs = entries.filter(e => ext(e) === 'gif');

    // Страница-видео без mp4: не подменяем её обложкой, публикуем HLS, если есть.
    if (context?.expectsVideo && !videos.length) {
      return { index, title: context.title || '', type: 'video', ext: 'mp4', unavailable: true, hlsUrls };
    }
    const chosen = videos[0] || gifs[0] || stills[0];
    if (!chosen) return { index, unavailable: true };
    const chosenExt = ext(chosen);
    const kind = chosenExt === 'mp4'
      ? videos
      : chosenExt === 'gif' ? gifs : stills.filter(e => ext(e) === chosenExt);
    return {
      index,
      title: context?.title || '',
      url: chosen.url,
      ext: chosenExt,
      type: chosenExt === 'mp4' ? 'video' : chosenExt === 'gif' ? 'gif' : 'image',
      thumbnail: stills[0]?.url,
      downloadUrls: [...new Set(kind.map(e => e.url))],
      hlsUrls,
      quality: chosenExt === 'mp4' ? videoQuality(chosen) : imageScore(chosen),
    };
  }

  // ─── Поиск слайдов в JSON по id пина ────────────────────────────────────────

  function slidesForPin(pin) {
    const title = pinTitle(pin);
    const pages = pin.storyPinData?.pages || pin.story_pin_data?.pages
      || pin.carouselData?.carousel_slots || pin.carousel_data?.carousel_slots;
    if (Array.isArray(pages)) {
      return pages.map((page, i) => {
        const entries = collectMedia(page);
        // Признак видео-страницы: is_video/videos или хотя бы один m3u8 в
        // блоке — тогда обложка не должна подменить видео-слайд.
        const expectsVideo = Boolean(page.is_video || page.videos)
          || entries.some(entry => mediaExt(entry.url) === 'm3u8');
        return slideFromEntries(entries, i + 1, { expectsVideo, title });
      });
    }
    const own = { images: pin.images, videos: pin.videos, video: pin.video, embed: pin.embed };
    if (own.images || own.videos || own.video || own.embed) {
      const entries = collectMedia(own);
      const expectsVideo = Boolean(pin.is_video)
        || entries.some(entry => mediaExt(entry.url) === 'm3u8');
      return [slideFromEntries(entries, 1, { expectsVideo, title })];
    }
    return [];
  }

  function fromData(data, pinId) {
    let result = [];
    const budget = { left: NODE_BUDGET };
    (function walk(value, depth) {
      if (!value || typeof value !== 'object' || depth > DEPTH_LIMIT || --budget.left < 0) return;
      const id = value.entityId ?? value.id;
      if (id != null && String(id) === String(pinId)) {
        result = mergeSlides(result, slidesForPin(value));
      }
      for (const child of Object.values(value)) walk(child, depth + 1);
    })(data, 0);
    return result;
  }

  // ─── Слияние слайдов из разных пейлоадов ────────────────────────────────────

  const TYPE_RANK = { video: 3, gif: 2, image: 1 };

  function prefer(a, b) {
    if (!a) return b;
    if (!b) return a;
    // Обложка видео не затирает известный поток.
    if (a.type === 'video' && b.type !== 'video') return a;
    if (b.type === 'video' && a.type !== 'video') return b;
    if (a.type === b.type) {
      const best = (a.quality || 0) >= (b.quality || 0) ? a : b;
      const rest = best === a ? b : a;
      return {
        ...best,
        downloadUrls: [...new Set([best.url, ...(best.downloadUrls || []),
          rest.url, ...(rest.downloadUrls || [])].filter(Boolean))],
        hlsUrls: [...new Set([...(best.hlsUrls || []), ...(rest.hlsUrls || [])])],
        thumbnail: best.thumbnail || rest.thumbnail,
        title: best.title || rest.title || '',
      };
    }
    return (TYPE_RANK[a.type] || 0) >= (TYPE_RANK[b.type] || 0) ? a : b;
  }

  function mergeSlides(a, b) {
    const length = Math.max(a.length, b.length);
    const result = [];
    for (let i = 0; i < length; i += 1) {
      const merged = prefer(a[i], b[i]);
      if (merged) result.push(merged);
    }
    return result;
  }

  // ─── Разбор HTML страницы ───────────────────────────────────────────────────

  const SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  const RELAY_MARKER = '__PWS_RELAY_REGISTER_COMPLETED_REQUEST__';

  // Relay-вызов: первый аргумент — id запроса в кавычках, второй — JSON-объект.
  // Границу объекта находим скобочным балансом: жадный регэксп здесь ненадёжен.
  function relayPayload(scriptText) {
    const marker = scriptText.indexOf(RELAY_MARKER);
    if (marker < 0) return null;
    const open = scriptText.indexOf('(', marker + RELAY_MARKER.length);
    if (open < 0) return null;
    let i = open + 1;
    const quote = scriptText[i];
    if (quote !== "'" && quote !== '"') return null;
    i += 1;
    while (i < scriptText.length) {
      const ch = scriptText[i];
      if (ch === '\\') { i += 2; continue; }
      i += 1;
      if (ch === quote) break;
    }
    while (i < scriptText.length && scriptText[i] !== '{') i += 1;
    if (i >= scriptText.length) return null;
    const start = i;
    let depth = 0;
    let inString = false;
    let stringQuote = '';
    for (; i < scriptText.length; i += 1) {
      const ch = scriptText[i];
      if (inString) {
        if (ch === '\\') i += 1;
        else if (ch === stringQuote) inString = false;
      } else if (ch === '"' || ch === "'") {
        inString = true;
        stringQuote = ch;
      } else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return scriptText.slice(start, i + 1);
      }
    }
    return null;
  }

  // trustContentUrl=false: ссылки без id пина (JSON-LD contentUrl) нельзя
  // привязать к конкретному пину — при SPA-навигации в документе остаются
  // скрипты предыдущего пина, и медиа можно перепутать.
  function parseHtml(html, pinId, { trustContentUrl = true } = {}) {
    let result = [];
    for (const match of html.matchAll(SCRIPT_RE)) {
      const [, attrs, body] = match;
      let text = null;
      if (body.includes(RELAY_MARKER)) {
        text = relayPayload(body);
        // Пейлоад без id текущего пина — чужой (лента, родственные пины):
        // пропускаем без дорогого JSON.parse мегабайтного состояния.
        if (text && pinId && !text.includes(pinId)) text = null;
      } else if (/type\s*=\s*["']application\/ld\+json["']/i.test(attrs)) {
        // JSON-LD маленький и не всегда содержит id — разбираем всегда.
        text = body.trim();
      } else if (/type\s*=\s*["']application\/json["']/i.test(attrs)) {
        if (pinId && body.includes(pinId)) text = body.trim();
      }
      if (!text) continue;
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        continue; // невалидный или обрезанный пейлоад — не наши данные
      }
      let slides = fromData(data, pinId);
      // JSON-LD видеопина: contentUrl — прямой mp4.
      if (!slides.length && trustContentUrl && typeof data?.contentUrl === 'string') {
        const url = mediaUrl(data.contentUrl);
        if (url && mediaExt(url) === 'mp4') slides = [{ index: 1, url, ext: 'mp4', type: 'video' }];
      }
      if (slides.length) result = mergeSlides(result, slides);
    }
    return result;
  }

  function parseVideoSnippet(html) {
    const m = html.match(/<script[^>]*data-test-id="video-snippet"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) return null;
    try {
      const url = mediaUrl(JSON.parse(m[1].trim())?.contentUrl);
      if (url && mediaExt(url) === 'mp4') return { index: 1, url, ext: 'mp4', type: 'video' };
    } catch { /* битый JSON-LD — пропускаем */ }
    return null;
  }

  function parseOgImage(html) {
    const m = html.match(/<meta[^>]*property="og:image"[^>]*content="([^"]+)"/)
      || html.match(/<meta[^>]*content="([^"]+)"[^>]*property="og:image"/);
    const url = mediaUrl(m?.[1]?.replace(/&amp;/g, '&'));
    if (!url) return null;
    const ext = mediaExt(url);
    return { index: 1, url, ext: ext || 'jpg', type: ext === 'gif' ? 'gif' : 'image' };
  }

  root.PinExtract = { pinIdFromUrl, mediaExt, pinTitle, cleanTitle, parseHtml, parseVideoSnippet, parseOgImage, fromData, mergeSlides };
})(typeof globalThis !== 'undefined' ? globalThis : this);
