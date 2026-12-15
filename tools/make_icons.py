# Генератор иконок Pin Ref Saver: красный скруглённый квадрат с белой стрелкой.
# Только стандартная библиотека: PNG собирается вручную (struct + zlib).
import struct
import zlib
from pathlib import Path

SIZES = (16, 32, 48, 128)
BG = (230, 0, 35)     # pinterest red
FG = (255, 255, 255)


def rounded_rect_hit(px, py, x0, y0, x1, y1, r):
    if not (x0 <= px <= x1 and y0 <= py <= y1):
        return False
    cx = min(max(px, x0 + r), x1 - r)
    cy = min(max(py, y0 + r), y1 - r)
    return (px - cx) ** 2 + (py - cy) ** 2 <= r * r


def arrow_hit(px, py, s):
    cx = s / 2
    # вал стрелки
    if abs(px - cx) <= s * 0.10 and s * 0.24 <= py <= s * 0.50:
        return True
    # наконечник (треугольник)
    if s * 0.50 <= py <= s * 0.66:
        t = (py - s * 0.50) / (s * 0.16)
        if abs(px - cx) <= s * 0.24 * (1 - t):
            return True
    # подставка
    if s * 0.70 <= py <= s * 0.76 and abs(px - cx) <= s * 0.26:
        return True
    return False


def coverage(hit_fn, x, y):
    total = 0.0
    for sy in range(3):
        for sx in range(3):
            px, py = x + (sx + 0.5) / 3, y + (sy + 0.5) / 3
            if hit_fn(px, py):
                total += 1.0
    return total / 9.0


def pixel(x, y, s):
    inside_bg = rounded_rect_hit(x + 0.5, y + 0.5, s * 0.05, s * 0.05, s * 0.95, s * 0.95, s * 0.24)
    if not inside_bg:
        return (0, 0, 0, 0)
    if coverage(lambda px, py: arrow_hit(px, py, s), x, y) > 0.3:
        return (*FG, 255)
    return (*BG, 255)


def write_png(path, size):
    raw = bytearray()
    for y in range(size):
        raw.append(0)  # фильтр None
        for x in range(size):
            r, g, b, a = pixel(x, y, size)
            raw.extend((r, g, b, a))

    def chunk(tag, data):
        return (struct.pack('>I', len(data)) + tag + data
                + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff))

    ihdr = struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)
    png = (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr)
           + chunk(b'IDAT', zlib.compress(bytes(raw), 9)) + chunk(b'IEND', b''))
    Path(path).write_bytes(png)


def main():
    out = Path(__file__).resolve().parent.parent / 'icons'
    out.mkdir(exist_ok=True)
    for size in SIZES:
        write_png(out / f'icon{size}.png', size)
        print(f'icon{size}.png')


if __name__ == '__main__':
    main()
