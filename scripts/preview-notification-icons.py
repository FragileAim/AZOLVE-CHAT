#!/usr/bin/env python3
"""Render the notification vector drawables to a contact sheet so they can be
eyeballed at the size Android actually uses (18dp in the status bar)."""
import os, re, glob
import cairosvg
from PIL import Image

RES = "mobile/android/app/src/main/res/drawable"
OUT = "/tmp/icons"
os.makedirs(OUT, exist_ok=True)

def parse(path):
    src = open(path, encoding="utf-8").read()
    body = re.sub(r"<!--.*?-->", "", src, flags=re.S)
    paths = []
    for m in re.finditer(r"<path\b(.*?)/>", body, flags=re.S):
        attrs = m.group(1)
        d = re.search(r'android:pathData="([^"]+)"', attrs)
        if not d:
            continue
        even = 'evenOdd' in attrs
        paths.append((d.group(1), even))
    groups = []
    for m in re.finditer(r'<group([^>]*)>(.*?)</group>', body, flags=re.S):
        rot = re.search(r'android:rotation="([-\d.]+)"', m.group(1))
        groups.append(float(rot.group(1)) if rot else 0.0)
    return paths, (groups[0] if groups else 0.0)

def svg(path, color="#FFFFFF"):
    paths, rot = parse(path)
    inner = "".join(
        f'<path d="{d}" fill="{color}" fill-rule="{"evenodd" if e else "nonzero"}"/>'
        for d, e in paths
    )
    if rot:
        inner = f'<g transform="rotate({rot} 12 12)">{inner}</g>'
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">{inner}</svg>'

files = sorted(glob.glob(os.path.join(RES, "ic_*.xml")))
tiles = []
for f in files:
    name = os.path.splitext(os.path.basename(f))[0]
    png = os.path.join(OUT, name + ".png")
    cairosvg.svg2png(bytestring=svg(f).encode(), write_to=png, output_width=192, output_height=192)
    tiles.append((name, Image.open(png).convert("RGBA")))

# Contact sheet: big (192) and status-bar size (18 -> shown at 18 and blown up)
pad = 16
W = pad + len(tiles) * (192 + pad)
H = 192 + 60 + 18 + 40 + pad
sheet = Image.new("RGB", (W, H), (24, 28, 38))
for i, (name, im) in enumerate(tiles):
    x = pad + i * (192 + pad)
    sheet.paste(im, (x, pad), im)
    small = im.resize((18, 18), Image.LANCZOS)
    sheet.paste(small, (x + 80, pad + 192 + 20), small)
    big = small.resize((54, 54), Image.NEAREST)
    sheet.paste(big, (x + 62, pad + 192 + 50), big)

sheet.save("/tmp/icons/sheet.png")
print("wrote /tmp/icons/sheet.png", sheet.size)
print([t[0] for t in tiles])
