#!/usr/bin/env python3
"""Try transforms of the accept handset for the decline glyph."""
import cairosvg
from PIL import Image

HS = "M6.9,2.8c-1.6,0 -2.9,1.3 -2.9,2.9 0,8.5 6.9,15.4 15.4,15.4 1.6,0 2.9,-1.3 2.9,-2.9v-2.5c0,-1.3 -0.9,-2.4 -2.2,-2.6l-2.9,-0.5c-1.1,-0.2 -2.1,0.3 -2.7,1.2l-0.8,1.2c-2.3,-1.3 -4.1,-3.1 -5.4,-5.4l1.2,-0.8c0.9,-0.6 1.4,-1.6 1.2,-2.7l-0.5,-2.9C10.1,3.7 9,2.8 7.7,2.8Z"

CAND = {
    "accept":      (HS, None),
    "flip_v":      (HS, "translate(0,24) scale(1,-1)"),
    "rot180":      (HS, "rotate(180 12 12)"),
    "rot135":      (HS, "rotate(135 12 12)"),
    "rot225":      (HS, "rotate(225 12 12)"),
    "flip_v_rot20": (HS, "translate(0,24) scale(1,-1) rotate(20 12 12)"),
}

def svg(d, t):
    g = f'<g transform="{t}">{""}<path d="{d}" fill="#FFFFFF"/></g>' if t else f'<path d="{d}" fill="#FFFFFF"/>'
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">{g}</svg>'

tiles = []
for n, (d, t) in CAND.items():
    png = f"/tmp/icons/d_{n}.png"
    cairosvg.svg2png(bytestring=svg(d, t).encode(), write_to=png, output_width=192, output_height=192)
    tiles.append(Image.open(png).convert("RGBA"))

pad = 16
W = pad + len(tiles) * (192 + pad)
H = pad + 192 + 20 + 18 + 60 + pad
sheet = Image.new("RGB", (W, H), (24, 28, 38))
for i, im in enumerate(tiles):
    x = pad + i * (192 + pad)
    sheet.paste(im, (x, pad), im)
    s = im.resize((18, 18), Image.LANCZOS)
    sheet.paste(s, (x + 87, pad + 212), s)
    sheet.paste(s.resize((54, 54), Image.NEAREST), (x + 69, pad + 242), s.resize((54, 54), Image.NEAREST))
sheet.save("/workspace/azolve/tmpicons/decline.png")
print(list(CAND))
