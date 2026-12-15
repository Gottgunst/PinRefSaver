/* HLS → MP4 для пинов, у которых Pinterest публикует только m3u8.
   Потоки Pinterest — нешифрованный VOD, где init-сегмент (#EXT-X-MAP) и все
   медиа-сегменты указывают на один и тот же файл (однофайловый CMAF). Такой
   файл скачивается целиком, а видеодорожка и аудио склеиваются пересборкой
   ISO-BMFF-контейнера — без зависимостей и без потери качества. */
(function (root) {
  'use strict';

  const MAX_PLAYLIST_BYTES = 512 * 1024;

  // ─── URL ────────────────────────────────────────────────────────────────────

  function assertMediaUrl(value, base) {
    const url = new URL(value, base);
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.pinimg.com') || url.port) {
      throw new Error('Недопустимый источник видео.');
    }
    return url.href;
  }

  // Пар значений в тегах #EXT; значения в кавычках могут содержать запятые.
  function attributes(line) {
    const result = {};
    for (const m of line.matchAll(/([A-Z0-9-]+)=("([^"]*)"|[^,\s]+)/g)) {
      result[m[1]] = m[3] ?? m[2];
    }
    return result;
  }

  function isEncrypted(lines) {
    return lines.some(line =>
      /^#EXT-X-(?:SESSION-)?KEY:/.test(line) && attributes(line).METHOD !== 'NONE');
  }

  // ─── Плейлисты ──────────────────────────────────────────────────────────────

  const toLines = text => text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);

  // Master-плейлист: варианты с разрешением и группой аудио.
  // Если STREAM-INF нет — это сразу media-плейлист (isMedia).
  function parseMaster(text, base) {
    const lines = toLines(text);
    if (lines[0] !== '#EXTM3U') throw new Error('Это не HLS-плейлист.');
    if (isEncrypted(lines)) throw new Error('Поток зашифрован — скачивание невозможно.');
    const audio = new Map();
    const variants = [];
    let sawVariant = false;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.startsWith('#EXT-X-MEDIA:')) {
        const a = attributes(line);
        if (a.TYPE === 'AUDIO' && a.URI) audio.set(a['GROUP-ID'], assertMediaUrl(a.URI, base));
      } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
        sawVariant = true;
        const a = attributes(line);
        const next = lines[i + 1];
        if (!next || next.startsWith('#')) throw new Error('Некорректный master-плейлист.');
        const [w, h] = String(a.RESOLUTION || '0x0').split('x').map(Number);
        variants.push({
          url: assertMediaUrl(next, base),
          width: w || 0,
          height: h || 0,
          bandwidth: Number(a.BANDWIDTH) || 0,
          audioUrl: a.AUDIO ? audio.get(a.AUDIO) : undefined,
        });
      }
    }
    if (sawVariant) {
      variants.sort((a, b) => (b.width * b.height - a.width * a.height) || (b.bandwidth - a.bandwidth));
    } else {
      variants.push({ url: base, width: 0, height: 0, bandwidth: 0, audioUrl: undefined });
    }
    return { variants, isMedia: !sawVariant };
  }

  // Media-плейлист: только полностью записанные (VOD) нешифрованные потоки,
  // у которых вся дорожка лежит одним файлом.
  function parseTrackUrl(text, base) {
    const lines = toLines(text);
    if (lines[0] !== '#EXTM3U' || !lines.includes('#EXT-X-ENDLIST')) {
      throw new Error('Поддерживаются только полностью записанные видео.');
    }
    if (isEncrypted(lines)) throw new Error('Поток зашифрован — скачивание невозможно.');
    const map = lines.find(l => l.startsWith('#EXT-X-MAP:'));
    if (!map) throw new Error('У потока нет init-сегмента.');
    const trackUrl = assertMediaUrl(attributes(map).URI, base);
    const segments = lines.filter(l => !l.startsWith('#'));
    if (!segments.length) throw new Error('Плейлист без сегментов.');
    // Однофайловость: каждый сегмент — тот же файл, что и init.
    if (segments.some(l => assertMediaUrl(l, base) !== trackUrl)) {
      throw new Error('Поток не публикуется единым файлом.');
    }
    return trackUrl;
  }

  // ─── ISO-BMFF (MP4) ─────────────────────────────────────────────────────────

  const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxType = bytes => String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);

  function boxes(bytes, start = 0, end = bytes.length) {
    const result = [];
    let at = start;
    while (at + 8 <= end) {
      const size = view(bytes).getUint32(at);
      if (size < 8 || at + size > end) throw new Error('Повреждённый MP4.');
      result.push({ type: boxType(bytes.subarray(at, at + 8)), start: at, end: at + size });
      at += size;
    }
    if (at !== end) throw new Error('Повреждённый MP4.');
    return result;
  }

  function child(bytes, parent, type) {
    const found = boxes(bytes, parent.start + 8, parent.end).find(b => b.type === type);
    if (!found) throw new Error(`В контейнере нет бокса ${type}.`);
    return found;
  }

  function join(parts) {
    const total = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }

  function box(type, ...parts) {
    const body = join(parts);
    const out = new Uint8Array(body.length + 8);
    view(out).setUint32(0, out.length);
    out.set([...type].map(c => c.charCodeAt(0)), 4);
    out.set(body, 8);
    return out;
  }

  // Читаем одну дорожку из прогрессивного fMP4: переназначаем track_ID и
  // собираем фрагменты (moof+mdat) с временем декодирования.
  function inspectTrack(input, trackId) {
    const bytes = new Uint8Array(input);
    const top = boxes(bytes);
    const moovs = top.filter(b => b.type === 'moov');
    if (moovs.length !== 1) throw new Error('Некорректная инициализация MP4.');
    const moov = moovs[0];
    const moovChildren = boxes(bytes, moov.start + 8, moov.end);
    const traks = moovChildren.filter(b => b.type === 'trak');
    if (traks.length !== 1) throw new Error('Ожидалась ровно одна дорожка в файле.');
    const trak = traks[0];
    const tkhd = child(bytes, trak, 'tkhd');
    const mdhd = child(bytes, child(bytes, trak, 'mdia'), 'mdhd');
    const version = bytes[tkhd.start + 8];
    view(bytes).setUint32(tkhd.start + (version === 1 ? 28 : 20), trackId); // track_ID
    const scale = view(bytes).getUint32(mdhd.start + (bytes[mdhd.start + 8] === 1 ? 28 : 20));
    if (!scale) throw new Error('Некорректный timescale дорожки.');
    const trex = child(bytes, child(bytes, moov, 'mvex'), 'trex');
    view(bytes).setUint32(trex.start + 12, trackId); // track_ID в default-описателе
    const trexBox = { start: trex.start, end: trex.end };
    const fragments = [];
    for (let i = 0; i < top.length; i += 1) {
      if (top[i].type !== 'moof') continue;
      const moof = top[i];
      const mdat = top[i + 1];
      i += 1;
      if (!mdat || mdat.type !== 'mdat') throw new Error('Оборванный фрагмент MP4.');
      const traf = child(bytes, moof, 'traf');
      const tfhd = child(bytes, traf, 'tfhd');
      const tfdt = child(bytes, traf, 'tfdt');
      const flags = view(bytes).getUint32(tfhd.start + 8) & 0xffffff;
      // Смещения должны быть относительными (default-base-is-moof, без
      // base-data-offset), иначе перестановка фрагментов сломает файл.
      if (!(flags & 0x020000) || (flags & 0x000001)) {
        throw new Error('Абсолютные смещения MP4 не поддерживаются.');
      }
      view(bytes).setUint32(tfhd.start + 12, trackId);
      const decodeTime = bytes[tfdt.start + 8] === 1
        ? Number(view(bytes).getBigUint64(tfdt.start + 12))
        : view(bytes).getUint32(tfdt.start + 12);
      const seqOffset = child(bytes, moof, 'mfhd').start - moof.start;
      // Время храним в секундах: тики разных дорожек имеют разный timescale.
      fragments.push({ time: decodeTime / scale, bytes: bytes.subarray(moof.start, mdat.end), seqOffset });
    }
    if (!fragments.length) throw new Error('В дорожке нет медиа-фрагментов.');
    return { bytes, top, moovChildren, trak, trexBox, fragments };
  }

  // Склейка: новый moov (дети видеодорожки + trak аудио + общий mvex),
  // затем все фрагменты interleaved по времени декодирования.
  function mux(videoInput, audioInput) {
    const video = inspectTrack(videoInput, 1);
    const audio = audioInput ? inspectTrack(audioInput, 2) : null;
    const parts = video.moovChildren
      .filter(b => b.type !== 'mvex')
      .map(b => video.bytes.subarray(b.start, b.end));
    const defaults = [video.bytes.subarray(video.trexBox.start, video.trexBox.end)];
    if (audio) {
      parts.push(audio.bytes.subarray(audio.trak.start, audio.trak.end));
      defaults.push(audio.bytes.subarray(audio.trexBox.start, audio.trexBox.end));
    }
    parts.push(box('mvex', ...defaults));
    const init = box('moov', ...parts);
    const mvhd = child(init, { start: 0, end: init.length }, 'mvhd');
    view(init).setUint32(mvhd.end - 4, audio ? 3 : 2); // next_track_ID
    const ftyp = video.top.find(b => b.type === 'ftyp');
    if (!ftyp) throw new Error('В инициализации нет ftyp.');
    const fragments = [...video.fragments, ...(audio ? audio.fragments : [])]
      .sort((a, b) => a.time - b.time);
    fragments.forEach((f, i) => view(f.bytes).setUint32(f.seqOffset + 12, i + 1));
    return join([video.bytes.subarray(ftyp.start, ftyp.end), init, ...fragments.map(f => f.bytes)]);
  }

  // ─── Загрузка ───────────────────────────────────────────────────────────────

  function requestSignal(signal) {
    const timeout = AbortSignal.timeout(30000);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  async function load(urls, { signal, onBytes, maxBytes = 50 * 1024 * 1024 } = {}) {
    const fetchText = async url => {
      const res = await fetch(url, { credentials: 'omit', redirect: 'error', signal: requestSignal(signal) });
      if (!res.ok || !res.body) throw new Error('Источник видео недоступен.');
      const buffer = await res.arrayBuffer();
      if (buffer.byteLength > MAX_PLAYLIST_BYTES) throw new Error('Плейлист слишком велик.');
      return new TextDecoder().decode(buffer);
    };
    const fetchTrack = async (url, limit) => {
      const res = await fetch(url, { credentials: 'omit', redirect: 'error', signal: requestSignal(signal) });
      if (!res.ok || !res.body) throw new Error('Источник видео недоступен.');
      const reader = res.body.getReader();
      const parts = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > limit) { await reader.cancel(); throw new Error('Видео больше 50 МБ.'); }
        parts.push(value);
        onBytes?.(value.length);
      }
      if (!size) throw new Error('Файл дорожки пуст.');
      return join(parts);
    };
    const downloadTracks = async (trackUrl, audioUrl, limit) => {
      const videoBytes = await fetchTrack(trackUrl, limit);
      const audioBytes = audioUrl ? await fetchTrack(audioUrl, limit - videoBytes.length) : null;
      const data = mux(videoBytes, audioBytes);
      if (data.length > limit) throw new Error('Видео больше 50 МБ.');
      return data;
    };

    let lastError;
    for (const url of [...new Set(urls)]) {
      try {
        const masterUrl = assertMediaUrl(url);
        const first = await fetchText(masterUrl);
        const { variants, isMedia } = parseMaster(first, masterUrl);
        if (isMedia) {
          const trackUrl = parseTrackUrl(first, masterUrl);
          return { data: await downloadTracks(trackUrl, null, maxBytes), hasAudio: true };
        }
        for (const variant of variants) {
          try {
            const trackUrl = parseTrackUrl(await fetchText(variant.url), variant.url);
            const audioUrl = variant.audioUrl
              ? parseTrackUrl(await fetchText(variant.audioUrl), variant.audioUrl)
              : null;
            const data = await downloadTracks(trackUrl, audioUrl, maxBytes);
            return { data, width: variant.width, height: variant.height, hasAudio: Boolean(audioUrl) };
          } catch (error) {
            signal?.throwIfAborted();
            if (/50 МБ/.test(error.message)) throw error;
            lastError = error;
          }
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (/50 МБ/.test(error.message)) throw error;
        lastError = error;
      }
    }
    throw lastError || new Error('Не удалось собрать HLS-поток.');
  }

  root.PinHls = { load, mux, parseMaster, parseTrackUrl };
})(typeof globalThis !== 'undefined' ? globalThis : this);
