/* Контентный скрипт: каскад извлечения медиа на странице пина, кнопка в теле
   пина (запасная — плавающая), уведомления. Скачивание всегда идёт через фон —
   chrome.downloads из контентного скрипта недоступен. */
(function () {
  'use strict';

  const BUTTON_ID = 'prs-download-button';
  const state = { pinId: null, slides: [], busy: false };
  let extraction = null; // { pinId, promise } — чтобы клик и idle-предизвлечение не делали работу дважды

  // Пин, с которым документ загрузился. Ссылки без id (video-snippet,
  // JSON-LD contentUrl) доверяем только ему: при SPA-навигации Pinterest
  // оставляет в документе скрипты предыдущего пина.
  let initialPinId = currentPinId();

  function currentPinId() {
    return PinExtract.pinIdFromUrl(location.href);
  }

  // ─── Извлечение ─────────────────────────────────────────────────────────────

  // Залогиненный SPA может не иметь SSR-данных, но видео уже играет —
  // его ссылка лежит прямо на элементе.
  function fromDom() {
    const video = document.querySelector(
      '[data-test-id="closeup-media-container"] video, [data-test-id="pin-closeup-video"] video');
    const src = [video?.currentSrc, video?.src]
      .find(s => s && !s.startsWith('blob:') && s.includes('.pinimg.com/') && PinExtract.mediaExt(s) === 'mp4');
    if (src) return [{ index: 1, url: src, ext: 'mp4', type: 'video' }];

    const selectors = [
      '[data-test-id="closeup-media-container"] img',
      '[data-test-id="pin-closeup-image"] img',
      '[data-test-id="closeup-image"] img',
    ];
    for (const selector of selectors) {
      const url = bestFromSrcset(document.querySelector(selector));
      if (url) {
        const ext = PinExtract.mediaExt(url) || 'jpg';
        return [{ index: 1, url, ext, type: ext === 'gif' ? 'gif' : 'image' }];
      }
    }
    return [];
  }

  function bestFromSrcset(img) {
    if (!img?.src?.includes('.pinimg.com/')) return null;
    const candidates = String(img.srcset || '')
      .split(',')
      .map(entry => {
        const [url, width] = entry.trim().split(/\s+/);
        return { url, width: Number(width) || 0 };
      })
      .filter(c => /^https:\/\/[^/]+\.pinimg\.com\//.test(c.url))
      .sort((a, b) => b.width - a.width);
    return candidates[0]?.url || img.currentSrc || img.src;
  }

  function ensureSlides() {
    const pinId = currentPinId();
    if (!pinId) return Promise.resolve([]);
    if (state.pinId === pinId && state.slides.length) return Promise.resolve(state.slides);
    if (extraction?.pinId === pinId) return extraction.promise;
    const promise = extractSlides(pinId);
    extraction = { pinId, promise };
    return promise;
  }

  async function extractSlides(pinId) {
    const html = document.documentElement.outerHTML;
    const trusted = pinId === initialPinId;
    let slides = PinExtract.parseHtml(html, pinId, { trustContentUrl: trusted });
    if (!slides.length && trusted) {
      const snippet = PinExtract.parseVideoSnippet(html);
      if (snippet) slides = [snippet];
    }
    if (!slides.length) slides = fromDom();
    // Локальных данных не хватило (типично для залогиненного SPA) — просим фон:
    // там каскад каноническая страница (omit → include) → PinResource API.
    if (!slides.length || slides.some(s => s.unavailable && !s.url)) {
      try {
        const remote = await chrome.runtime.sendMessage({ type: 'extractSlides', pinUrl: location.href });
        if (remote?.ok && Array.isArray(remote.slides) && remote.slides.length) {
          slides = PinExtract.mergeSlides(slides, remote.slides);
        }
      } catch { /* фон недоступен — работаем с локальным результатом */ }
    }
    // Пока шёл запрос, пользователь мог уйти на другой пин — не кешируем чужое.
    if (currentPinId() !== pinId) return [];
    state.pinId = pinId;
    state.slides = slides;
    return slides;
  }

  // Разбор страницы делаем в простое — клик по кнопке тогда мгновенный.
  function schedulePreExtract() {
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(() => { ensureSlides().catch(() => {}); }, { timeout: 3000 });
    } else {
      setTimeout(() => { ensureSlides().catch(() => {}); }, 800);
    }
  }

  // ─── Скачивание ─────────────────────────────────────────────────────────────

  async function downloadCurrent() {
    if (state.busy) return;
    const pinId = currentPinId();
    if (!pinId) {
      toast('Pin Ref Saver: откройте страницу пина.', 'error');
      return;
    }
    state.busy = true;
    renderButton();
    try {
      const slides = (await ensureSlides()).filter(s => s.url || s.hlsUrls?.length);
      if (!slides.length) throw new Error('Медиа не найдены. Обновите страницу и попробуйте снова.');
      // Название для имени файла: из данных пина, запас — заголовок вкладки.
      const title = PinExtract.cleanTitle(document.title);
      let started = 0;
      const errors = [];
      for (const slide of slides) {
        try {
          const result = await chrome.runtime.sendMessage({
            type: 'downloadSlide',
            slide,
            pinId,
            title: slide.title || title,
          });
          if (result?.ok) started += 1;
          else errors.push(result?.error || 'неизвестная ошибка');
        } catch (error) {
          errors.push(String(error?.message || error));
        }
      }
      if (started && !errors.length) {
        toast(`Скачивание началось: ${started} → Загрузки/Pinterest`, 'ok');
      } else if (started) {
        toast(`Готово: ${started}. Не удалось: ${errors.length} — ${errors[0]}`, 'warn');
      } else {
        throw new Error(errors[0] || 'Pinterest не отдал медиа.');
      }
    } catch (error) {
      toast(`Ошибка: ${String(error?.message || error)}`, 'error');
    } finally {
      state.busy = false;
      renderButton();
    }
  }

  // ─── Кнопка ─────────────────────────────────────────────────────────────────

  // Основное место — плашка действий пина, рядом с «Сохранить» Pinterest.
  // Селекторы — те же точки, куда встаёт оригинальный PinSnap.
  const BAR_SELECTORS = [
    '[data-test-id="closeupActionBar"]',
    '[data-test-id="CloseupDetails"]',
    '[data-test-id="closeup-action-bar"]',
    '[data-test-id="pin-action-bar-container"]',
  ].join(', ');
  const SAVE_SELECTORS = [
    '[data-test-id="standard-save-button"]',
    '[data-test-id="PinBetterSaveButton"]',
    '[data-test-id="quick-save-button"]',
  ].join(', ');

  function ensureButtonElement() {
    let button = document.getElementById(BUTTON_ID);
    if (button) return button;
    button = document.createElement('button');
    button.id = BUTTON_ID;
    button.type = 'button';
    button.title = 'Pin Ref Saver — скачать медиа пина (Alt+Shift+D)';
    button.textContent = 'Скачать';
    button.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      downloadCurrent();
    });
    return button;
  }

  function placeButton() {
    const button = ensureButtonElement();
    const bar = document.querySelector(BAR_SELECTORS);
    if (!bar || !document.body.contains(bar)) {
      // Плашки нет (вёрстка изменилась) — плавающая кнопка в углу.
      button.classList.add('prs-floating');
      if (!button.isConnected && document.body) document.body.appendChild(button);
      return;
    }
    button.classList.remove('prs-floating');
    const save = bar.querySelector(SAVE_SELECTORS);
    if (save?.parentElement) {
      if (button.parentElement !== save.parentElement) save.parentElement.insertBefore(button, save);
    } else if (button.parentElement !== bar) {
      bar.appendChild(button);
    }
  }

  function renderButton() {
    const button = document.getElementById(BUTTON_ID);
    if (!button) return;
    button.textContent = state.busy ? 'Скачиваем…' : 'Скачать';
    button.classList.toggle('prs-busy', state.busy);
  }

  function syncButton() {
    const button = ensureButtonElement();
    button.hidden = !currentPinId();
    if (!button.hidden) placeButton();
  }

  // SPA Pinterest не перезагружает страницу и постоянно перерисовывает DOM
  // (лента, видео) — реагируем дебаунсом, а не на каждую мутацию.
  let syncTimer = 0;
  function scheduleSync() {
    if (syncTimer) return;
    syncTimer = setTimeout(() => {
      syncTimer = 0;
      const pinId = currentPinId();
      if (pinId !== state.pinId) {
        state.pinId = pinId;
        state.slides = [];
        if (pinId) schedulePreExtract();
      }
      syncButton();
    }, 150);
  }
  new MutationObserver(scheduleSync).observe(document.documentElement, {
    childList: true,
    subtree: true,
  });

  // ─── Уведомления ────────────────────────────────────────────────────────────

  function toast(text, kind) {
    const element = document.createElement('div');
    element.className = `prs-toast prs-toast-${kind || 'ok'}`;
    element.setAttribute('role', 'status');
    element.textContent = text;
    document.body.appendChild(element);
    setTimeout(() => {
      element.classList.add('prs-toast-out');
      setTimeout(() => element.remove(), 300);
    }, 4200);
  }

  // ─── Входящие сообщения (попап, хоткей, контекстное меню) ───────────────────

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'getSlides') {
      ensureSlides()
        .then(slides => sendResponse({ ok: true, pinId: state.pinId, title: PinExtract.cleanTitle(document.title), slides }))
        .catch(error => sendResponse({ ok: false, error: String(error?.message || error) }));
      return true;
    }
    if (message?.type === 'triggerDownload') {
      downloadCurrent();
      sendResponse({ ok: true });
      return;
    }
  });

  scheduleSync();
})();
