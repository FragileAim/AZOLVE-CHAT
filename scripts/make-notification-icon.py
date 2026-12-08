#!/usr/bin/env python3
"""
Generate the notification large icon.

The shade shows `setLargeIcon` at 64dp. Without one, Android falls back to the
small icon blown up, which is a flat white silhouette on a grey square - the
reason the notifications looked unfinished. This draws the real product mark:
the launcher's blue-to-cyan gradient with the white AZOLVE "A".

Run from the repo root:  python3 scripts/make-notification-icon.py
"""
import os
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RES = os.path.join(ROOT, "mobile/android/app/src/main/res")

# Sampled from the launcher so the notification mark and the app icon match.
TOP_LEFT = (100, 107, 250)
BOTTOM_RIGHT = (41, 198, 217)

DENSITIES = {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}


def gradient(size):
    """Diagonal gradient, drawn small and scaled up so it stays smooth."""
    small = Image.new("RGB", (64, 64))
    px = small.load()
    for y in range(64):
        for x in range(64):
            t = (x + y) / 126.0
            px[x, y] = tuple(
                int(round(TOP_LEFT[i] + (BOTTOM_RIGHT[i] - TOP_LEFT[i]) * t))
                for i in range(3)
            )
    return small.resize((size, size), Image.BICUBIC)


def rounded_mask(size, radius_ratio=0.225):
    mask = Image.new("L", (size, size), 0)
    d = ImageDraw.Draw(mask)
    r = int(size * radius_ratio)
    d.rounded_rectangle([0, 0, size - 1, size - 1], radius=r, fill=255)
    return mask


def monogram(size):
    """The A: a triangle with a V notch cut from the bottom edge."""
    layer = Image.new("L", (size * 4, size * 4), 0)
    d = ImageDraw.Draw(layer)
    s = size * 4
    # Glyph box: 54% of the tile, optically centred (a triangle needs to sit a
    # little high or it looks like it is falling out of the bottom).
    gw = s * 0.54
    gh = s * 0.50
    cx = s / 2.0
    top = s * 0.255
    bottom = top + gh
    apex = (cx, top)
    left = (cx - gw / 2.0, bottom)
    right = (cx + gw / 2.0, bottom)
    # Notch: 26% of the glyph width each side, rising 26% of its height.
    notch_half = gw * 0.15
    notch_top = bottom - gh * 0.50
    poly = [
        apex,
        right,
        (cx + notch_half, bottom),
        (cx, notch_top),
        (cx - notch_half, bottom),
        left,
    ]
    d.polygon(poly, fill=255)
    return layer.resize((size, size), Image.LANCZOS)


def build(size):
    tile = gradient(size).convert("RGBA")
    tile.putalpha(rounded_mask(size))
    a = monogram(size)
    white = Image.new("RGBA", (size, size), (255, 255, 255, 255))
    tile.paste(white, (0, 0), a)
    return tile


def main():
    for name, size in DENSITIES.items():
        out_dir = os.path.join(RES, f"mipmap-{name}")
        os.makedirs(out_dir, exist_ok=True)
        img = build(size)
        path = os.path.join(out_dir, "ic_notification_large.png")
        img.save(path, "PNG", optimize=True)
        print(f"{path}  {size}x{size}")


if __name__ == "__main__":
    main()
