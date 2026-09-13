#!/usr/bin/env python3
"""生成 PWA 图标：public/app-icon.svg、icon-192.png、icon-512.png、icon-maskable.png、apple-touch-icon.png。

图形基础跟计件跟踪/跟单系统同一家族（白色小票 + ¥ 符号的渐变圆角方块），主色改成本系统专属的森林绿。
改图形只改这里，然后跑一次：python3 scripts/make_icons.py（需要 Pillow）
"""
import os
from PIL import Image, ImageDraw

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "public")
S = 1024            # 先画 1024 再缩小，等于 4 倍超采样抗锯齿
K = S / 512         # 设计稿坐标系是 512
BLUE = (0x15, 0x7A, 0x4C)   # 变量名沿用，现在其实是绿色（跟 CSS 的 --green 一致）
STOPS = [(0.0, (0x1F, 0xAA, 0x6E)), (0.55, (0x15, 0x7A, 0x4C)), (1.0, (0x0A, 0x4A, 0x30))]

RECEIPT_ZIGZAG = [(366, 420), (329.3, 396), (292.7, 420), (256, 396), (219.3, 420), (182.7, 396), (146, 420)]
YEN_STROKES = [((206, 164), (256, 226)), ((306, 164), (256, 226)), ((256, 226), (256, 346)),
               ((210, 254), (302, 254)), ((210, 298), (302, 298))]

SVG = """<svg viewBox="0 0 512 512" xmlns="http://www.w3.org/2000/svg" fill="none">
  <defs>
    <linearGradient id="bg" x1="60" y1="30" x2="440" y2="490" gradientUnits="userSpaceOnUse">
      <stop stop-color="#1FAA6E"/><stop offset=".55" stop-color="#157A4C"/><stop offset="1" stop-color="#0A4A30"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" rx="116" fill="url(#bg)"/>
  <path d="M170 92H342A24 24 0 0 1 366 116V420L329.3 396 292.7 420 256 396 219.3 420 182.7 396 146 420V116A24 24 0 0 1 170 92Z" fill="#fff"/>
  <path d="M206 164 256 226 306 164M256 226V346M210 254H302M210 298H302" stroke="#157A4C" stroke-width="26" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
"""


def lerp(t):
    for (t0, c0), (t1, c1) in zip(STOPS, STOPS[1:]):
        if t <= t1:
            u = (t - t0) / (t1 - t0)
            return tuple(round(a + (b - a) * u) for a, b in zip(c0, c1))
    return STOPS[-1][1]


def gradient():
    # 跟 SVG 一样：渐变轴从 (60,30) 到 (440,490)，每个像素投影到轴上取颜色
    ax, ay, bx, by = 60 * K, 30 * K, 440 * K, 490 * K
    dx, dy = bx - ax, by - ay
    l2 = dx * dx + dy * dy
    lut = [lerp(i / 255) for i in range(256)]
    img = Image.new("RGB", (S, S))
    px = img.load()
    for y in range(S):
        for x in range(S):
            t = ((x - ax) * dx + (y - ay) * dy) / l2
            px[x, y] = lut[int(min(1, max(0, t)) * 255)]
    return img


def draw_glyph(img, scale):
    d = ImageDraw.Draw(img)
    c = 256

    def p(x, y):
        return ((c + (x - c) * scale) * K, (c + (y - c) * scale) * K)

    d.polygon([p(146, 116), p(366, 116)] + [p(x, y) for x, y in RECEIPT_ZIGZAG], fill="white")
    (x0, y0), (x1, y1) = p(146, 92), p(366, 160)
    d.rounded_rectangle([x0, y0, x1, y1], radius=24 * K * scale, fill="white")

    w = 26 * K * scale
    for a, b in YEN_STROKES:
        d.line([p(*a), p(*b)], fill=BLUE, width=round(w))
        for pt in (a, b):   # 圆头端点，顺带把折角补圆
            X, Y = p(*pt)
            d.ellipse([X - w / 2, Y - w / 2, X + w / 2, Y + w / 2], fill=BLUE)


def make(base, rounded, scale):
    img = base.copy().convert("RGBA")
    draw_glyph(img, scale)
    if rounded:
        mask = Image.new("L", (S, S), 0)
        ImageDraw.Draw(mask).rounded_rectangle([0, 0, S - 1, S - 1], radius=116 * K, fill=255)
        img.putalpha(mask)
    return img


def save(img, size, name):
    img.resize((size, size), Image.LANCZOS).save(os.path.join(ROOT, name), optimize=True)
    print("  ", name)


if __name__ == "__main__":
    base = gradient()
    with open(os.path.join(ROOT, "app-icon.svg"), "w") as f:
        f.write(SVG)
    print("   app-icon.svg")
    rounded = make(base, True, 1.0)
    save(rounded, 192, "icon-192.png")
    save(rounded, 512, "icon-512.png")
    # maskable：系统会裁成圆形/水滴等形状，图形要缩进 80% 的安全区里
    save(make(base, False, 0.78), 512, "icon-maskable.png")
    # iOS 自己加圆角，给不透明的方图
    save(make(base, False, 1.0).convert("RGB"), 180, "apple-touch-icon.png")
