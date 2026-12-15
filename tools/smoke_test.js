// Смоук-тест extract.js и hls.js на синтетических данных. Запуск: node tools/smoke_test.js
'use strict';

require('../extract.js');
require('../hls.js');
const PinExtract = globalThis.PinExtract;
const PinHls = globalThis.PinHls;

function assert(condition, message) {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

// ─── extract.js ──────────────────────────────────────────────────────────────

// 1) relay-пейлоад со стори-пином (видео + обложка)
const payload = JSON.stringify({
  data: {
    v3GetPinQuery: {
      data: {
        id: '111222333',
        storyPinData: {
          pages: [
            {
              blocks: [
                {
                  video: {
                    videoList720P: {
                      javascript_disabled: {
                        url: 'https://v1.pinimg.com/videos/mc/expMP4/ab/cd/ef_720p.mp4',
                        width: 720,
                        height: 1280,
                      },
                    },
                  },
                  image: { images: { '750x': { url: 'https://i.pinimg.com/750x/ab/cd/ef.jpg', width: 750, height: 750 } } },
                },
              ],
            },
            {
              blocks: [
                {
                  image: { images: { '1200x': { url: 'https://i.pinimg.com/1200x/ab/cd/ff.jpg', width: 1200, height: 1200 } } },
                },
              ],
            },
          ],
        },
      },
    },
  },
});
const relayHtml = `<html><head><script data-relay-completed-request="true">`
  + `window.__PWS_RELAY_REGISTER_COMPLETED_REQUEST__('req_0', ${payload});`
  + `</script></head></html>`;
const slides = PinExtract.parseHtml(relayHtml, '111222333');
console.log('story slides:', JSON.stringify(slides, null, 0));
assert(slides.length === 2, 'ожидались два слайда стори');
assert(slides[0].type === 'video' && slides[0].url.includes('ef_720p.mp4'), 'слайд 1 — видео');
assert(slides[1].type === 'image' && slides[1].url.includes('1200x'), 'слайд 2 — картинка 1200x');
assert(slides[0].thumbnail?.includes('750x'), 'обложка видео — 750x');

// 2) JSON-LD contentUrl
const ldHtml = '<script type="application/ld+json">'
  + '{"@type":"VideoObject","contentUrl":"https://v1.pinimg.com/videos/mc/xx/yy/zz.mp4"}'
  + '</script>';
const ldSlides = PinExtract.parseHtml(ldHtml, '999');
assert(ldSlides.length === 1 && ldSlides[0].ext === 'mp4', 'JSON-LD contentUrl');

// 3) выбор originals среди картинок
const imageData = {
  id: '42',
  images: {
    '236x': { url: 'https://i.pinimg.com/236x/aa/bb/cc.jpg', width: 236, height: 236 },
    originals: { url: 'https://i.pinimg.com/originals/aa/bb/cc.jpg', width: 1000, height: 1000 },
    '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc.jpg', width: 736, height: 736 },
  },
};
const imageSlides = PinExtract.fromData(imageData, '42');
assert(imageSlides[0].url === 'https://i.pinimg.com/originals/aa/bb/cc.jpg', 'originals приоритетнее');
assert(imageSlides[0].downloadUrls.length === 3, 'все размеры в downloadUrls');

// 4) og:image → GIF
const og = PinExtract.parseOgImage('<meta property="og:image" content="https://i.pinimg.com/originals/aa/bb/cc.gif&amp;w=1">');
assert(og?.type === 'gif', 'og:image gif');

// 5) обложка видео не затирает видео при слиянии пейлоадов
const coverOnly = PinExtract.fromData({ id: '777', images: { '736x': { url: 'https://i.pinimg.com/736x/dd/ee/ff.jpg', width: 736, height: 736 } } }, '777');
const videoSlide = PinExtract.fromData({ id: '777', is_video: true, videos: { video_list: { v720p: { url: 'https://v1.pinimg.com/videos/mc/1/2/3.mp4', width: 720, height: 1280 } } } }, '777');
const merged = PinExtract.mergeSlides(coverOnly, videoSlide);
assert(merged[0].type === 'video', 'видео побеждает обложку при слиянии');

// 6) ссылка не с pinimg.com отвергается
const foreign = PinExtract.parseOgImage('<meta property="og:image" content="https://evil.example/aa/bb/cc.gif">');
assert(foreign === null, 'чужой домен отброшен');

// 6b) тяжёлый JSON-пейлоад без id пина пропускается без разбора
const noisePayload = JSON.stringify({
  feed: {
    items: Array.from({ length: 3000 }, (_, i) => ({
      id: `other_pin_${i}`,
      description: 'x'.repeat(80),
      image: { url: 'https://i.pinimg.com/236x/aa/bb/dd.jpg', width: 236, height: 236 },
    })),
  },
});
const noiseHtml = `<html><script type="application/json">${noisePayload}</script>`
  + `<script type="application/json">${JSON.stringify({ id: '555666777', images: { originals: { url: 'https://i.pinimg.com/originals/11/22/33.jpg', width: 900, height: 900 } } })}</script></html>`;
const noiseSlides = PinExtract.parseHtml(noiseHtml, '555666777');
assert(noiseSlides.length === 1 && noiseSlides[0].url.includes('originals'),
  'чужой пейлоад пропущен, свой найден (одно прохождение вместо двух JSON.parse)');

// 6c) contentUrl без id пина: доверяем только при trustContentUrl
const ldOnly = '<script type="application/ld+json">'
  + '{"@type":"VideoObject","contentUrl":"https://v1.pinimg.com/videos/mc/stale/old.mp4"}'
  + '</script>';
assert(PinExtract.parseHtml(ldOnly, '888').length === 1, 'trustContentUrl по умолчанию включён');
assert(PinExtract.parseHtml(ldOnly, '888', { trustContentUrl: false }).length === 0,
  'чужой contentUrl отброшен при SPA-навигации');

// ─── hls.js ──────────────────────────────────────────────────────────────────

const base = 'https://v1.pinimg.com/videos/mc/aa/bb/index.m3u8';
const master = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=720x1280',
  'video_720.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=360x640',
  'video_360.m3u8',
].join('\n');
const parsed = PinHls.parseMaster(master, base);
assert(!parsed.isMedia && parsed.variants.length === 2, 'master: два варианта');
assert(parsed.variants[0].width === 720, 'master: сортировка по разрешению');
assert(parsed.variants[0].url.endsWith('video_720.m3u8'), 'master: относительные URL');

const media = [
  '#EXTM3U',
  '#EXT-X-VERSION:6',
  '#EXT-X-MAP:URI="track_1.mp4"',
  'track_1.mp4',
  'track_1.mp4',
  'track_1.mp4',
  '#EXT-X-ENDLIST',
].join('\n');
const track = PinHls.parseTrackUrl(media, 'https://v1.pinimg.com/videos/mc/aa/bb/video_720.m3u8');
assert(track === 'https://v1.pinimg.com/videos/mc/aa/bb/track_1.mp4', 'media: однофайловый VOD');

const mustFail = (fn, name) => {
  let threw = false;
  try { fn(); } catch { threw = true; }
  assert(threw, `${name} должен отклоняться`);
};
mustFail(() => PinHls.parseTrackUrl(media.replace('#EXT-X-ENDLIST', ''), base), 'живой поток');
mustFail(() => PinHls.parseTrackUrl(media.replace('\ntrack_1.mp4\ntrack_1.mp4\ntrack_1.mp4', '\nother.mp4'), base), 'многофайловый поток');
mustFail(() => PinHls.parseTrackUrl(media.replace('URI="track_1.mp4"', 'URI="track_1.mp4"\n#EXT-X-KEY:METHOD=AES-128,URI="k"'), base), 'шифрованный поток');
mustFail(() => PinHls.parseMaster(master.replace('video_360.m3u8', 'https://evil.example/video_360.m3u8'), base), 'чужой домен в вариантах');

// ─── hls.js mux: пересборка синтетического fMP4 ──────────────────────────────

const u16 = n => [n >>> 8 & 255, n & 255];
const u32 = n => [n >>> 24 & 255, n >>> 16 & 255, n >>> 8 & 255, n & 255];
const tbox = (type, ...payload) => {
  const body = payload.flat(Infinity);
  return [...u32(8 + body.length), ...[...type].map(c => c.charCodeAt(0)), ...body];
};
const full = (version, flags, ...body) => [version, ...u32(flags).slice(1), ...body];

const mvhd = () => tbox('mvhd', full(0, 0, ...u32(0), ...u32(0), ...u32(1000), ...u32(4000),
  ...u32(0x00010000), ...u16(0x0100), ...u16(0), ...new Array(8).fill(0),
  ...new Array(36).fill(0), ...new Array(6).fill(0), ...u32(2)));
const tkhd = trackId => tbox('tkhd', full(0, 7, ...u32(0), ...u32(0), ...u32(trackId), ...u32(0),
  ...u32(0), ...new Array(8).fill(0), ...new Array(8).fill(0), ...new Array(36).fill(0),
  ...u32(0), ...u32(0)));
const mdhd = (timescale, duration) => tbox('mdhd', full(0, 0, ...u32(0), ...u32(0),
  ...u32(timescale), ...u32(duration), ...u32(0x55c40000), ...u16(0)));
const trex = trackId => tbox('trex', full(0, 0, ...u32(trackId), ...u32(1), ...u32(0), ...u32(0), ...u32(0)));
const tftype = () => tbox('ftyp', ...[...'M4A '].map(c => c.charCodeAt(0)), ...u32(0));
const mfhd = seq => tbox('mfhd', full(0, 0, ...u32(seq)));
const tfhd = trackId => tbox('tfhd', full(0, 0x020000, ...u32(trackId)));
const tfdt = time => tbox('tfdt', full(0, 0, ...u32(time)));
const fragment = (seq, trackId, time) => [
  tbox('moof', mfhd(seq), tbox('traf', tfhd(trackId), tfdt(time))),
  tbox('mdat', ...new Array(16).fill(0xab)),
];

// Видео: track_ID 1, timescale 1000, фрагменты t=1000 и t=3000.
const videoBytes = Uint8Array.from([
  tftype(),
  tbox('moov', mvhd(), tbox('trak', tkhd(1), tbox('mdia', mdhd(1000, 4000))), tbox('mvex', trex(1))),
  fragment(1, 1, 1000),
  fragment(3, 1, 3000),
].flat(Infinity));
// Аудио: исходный track_ID 9 (mux должен переназначить на 2), timescale 44100.
const audioBytes = Uint8Array.from([
  tftype(),
  tbox('moov', mvhd(), tbox('trak', tkhd(9), tbox('mdia', mdhd(44100, 88200))), tbox('mvex', trex(9))),
  fragment(1, 9, 22050),
  fragment(2, 9, 44100),
].flat(Infinity));

const output = PinHls.mux(videoBytes, audioBytes);
const parseBoxes = (bytes, start = 0, end = bytes.length) => {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const result = [];
  let at = start;
  while (at + 8 <= end) {
    const size = dv.getUint32(at);
    result.push({
      type: String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]),
      start: at,
      end: at + size,
    });
    at += size;
  }
  return result;
};
const find = (bytes, list, type) => list.find(b => b.type === type);
const inner = (bytes, box) => parseBoxes(bytes, box.start + 8, box.end);

const top = parseBoxes(output);
assert(top.map(b => b.type).join(',') === 'ftyp,moov,moof,mdat,moof,mdat,moof,mdat,moof,mdat',
  'верхний уровень: ftyp + moov + 4 фрагмента');

// Порядок фрагментов по времени декодирования: 0.5s аудио, 1.0s видео,
// 1.0s аудио, 3.0s видео; mfhd перенумерован с единицы.
const expected = [
  { seq: 1, track: 2, time: 22050 },
  { seq: 2, track: 1, time: 1000 },
  { seq: 3, track: 2, time: 44100 },
  { seq: 4, track: 1, time: 3000 },
];
expected.forEach((want, i) => {
  const moof = top[2 + i * 2];
  const children = inner(output, moof);
  const seqBytes = output.slice(children.find(b => b.type === 'mfhd').start + 12, children.find(b => b.type === 'mfhd').start + 16);
  assert(new DataView(seqBytes.buffer).getUint32(0) === want.seq, `mfhd seq #${i + 1}`);
  const traf = find(output, children, 'traf');
  const trafChildren = inner(output, traf);
  const tfhdBox = find(output, trafChildren, 'tfhd');
  assert(new DataView(output.buffer, output.byteOffset).getUint32(tfhdBox.start + 12) === want.track, `tfhd track_ID #${i + 1}`);
  const tfdtBox = find(output, trafChildren, 'tfdt');
  assert(new DataView(output.buffer, output.byteOffset).getUint32(tfdtBox.start + 12) === want.time, `tfdt time #${i + 1}`);
});

// Новый moov: mvhd + trak видео + trak аудио + mvex, next_track_ID = 3.
const initBox = find(output, top, 'moov');
assert(inner(output, initBox).map(b => b.type).join(',') === 'mvhd,trak,trak,mvex', 'структура нового moov');
const mvex = find(output, inner(output, initBox), 'mvex');
assert(inner(output, mvex).length === 2, 'в mvex два trex');
const mvhdBox = find(output, inner(output, initBox), 'mvhd');
const nextTrackId = new DataView(output.buffer, output.byteOffset).getUint32(mvhdBox.end - 4);
assert(nextTrackId === 3, 'next_track_ID = 3');

// Одна дорожка: без аудио next_track_ID = 2 и trak один.
const videoOnly = PinHls.mux(videoBytes, null);
const topSingle = parseBoxes(videoOnly);
assert(topSingle.map(b => b.type).join(',') === 'ftyp,moov,moof,mdat,moof,mdat', 'только видео: 2 фрагмента');
const singleMoov = find(videoOnly, topSingle, 'moov');
assert(inner(videoOnly, singleMoov).map(b => b.type).join(',') === 'mvhd,trak,mvex', 'moov без аудио');
assert(new DataView(videoOnly.buffer, videoOnly.byteOffset).getUint32(find(videoOnly, inner(videoOnly, singleMoov), 'mvhd').end - 4) === 2, 'next_track_ID = 2');

// ─── название пина и имя файла ───

// 7) pinTitle: поля названия по приоритету
assert(PinExtract.pinTitle({ title: '  Кровать-подиум  ', description: 'длинное описание' }) === 'Кровать-подиум', 'title приоритетнее description');
assert(PinExtract.pinTitle({ title: '', grid_title: 'сеточное' }) === 'сеточное', 'fallback на grid_title');
assert(PinExtract.pinTitle({ title: '   ' }) === '', 'пустые поля → пустая строка');

// 8) title попадает в слайды и переносится при слиянии
const titledSlides = PinExtract.fromData({ id: '314', title: 'Стол из дуба', images: { originals: { url: 'https://i.pinimg.com/originals/44/55/66.jpg', width: 800, height: 800 } } }, '314');
assert(titledSlides[0].title === 'Стол из дуба', 'title в слайде');
const withTitle = [{ index: 1, type: 'image', ext: 'jpg', url: 'https://i.pinimg.com/736x/aa.jpg', quality: 5, title: 'Т' }];
const noTitle = [{ index: 1, type: 'image', ext: 'jpg', url: 'https://i.pinimg.com/1200x/aa.jpg', quality: 9 }];
assert(PinExtract.mergeSlides(withTitle, noTitle)[0].title === 'Т', 'title переносится при слиянии');

// 9) cleanTitle: безопасное имя файла
assert(PinExtract.cleanTitle('Идея | Пины и идеи | Pinterest') === 'Идея', 'хвост Pinterest отрезан');
assert(PinExtract.cleanTitle('Anna on Pinterest: стол из дуба') === 'стол из дуба', 'префикс on Pinterest отрезан');
assert(PinExtract.cleanTitle('a/b<c>:d*e?f"g|h') === 'a b c d e f g h', 'запрещённые символы заменены');
assert(PinExtract.cleanTitle('con') === '_con', 'зарезервированное имя Windows');
assert(PinExtract.cleanTitle('точки...') === 'точки', 'точки в конце убраны');
assert(PinExtract.cleanTitle('x'.repeat(200)).length === 80, 'длина ограничена 80');
assert(PinExtract.cleanTitle('   ') === '', 'пустое → пустая строка');
assert(PinExtract.cleanTitle(null) === '', 'null → пустая строка');

// 10) story-страница с видео только в HLS: обложка не подменяет видео (регресс ревью Codex)
const hlsOnly = PinExtract.fromData({
  id: '424242',
  storyPinData: {
    pages: [
      {
        blocks: [
          {
            video: { videoList: { v_hlsv3: { url: 'https://v1.pinimg.com/videos/mc/hls/aa/bb.m3u8', width: 720, height: 1280 } } },
            image: { images: { '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc.jpg', width: 736, height: 736 } } },
          },
        ],
      },
    ],
  },
}, '424242');
assert(hlsOnly.length === 1 && hlsOnly[0].type === 'video' && hlsOnly[0].unavailable === true,
  'HLS-страница распознана как видео, а не обложка');
assert(!hlsOnly[0].url && hlsOnly[0].hlsUrls?.length === 1, 'слайд отдаёт hlsUrls без url обложки');

// 11) обычная картиночная страница без m3u8 не становится видео
const imagePage = PinExtract.fromData({
  id: '515151',
  storyPinData: {
    pages: [
      { blocks: [ { image: { images: { '1200x': { url: 'https://i.pinimg.com/1200x/aa/bb/dd.jpg', width: 1200, height: 1200 } } } } ] },
    ],
  },
}, '515151');
assert(imagePage.length === 1 && imagePage[0].type === 'image' && imagePage[0].url,
  'картиночная страница остаётся картинкой');

console.log('SMOKE-OK');
