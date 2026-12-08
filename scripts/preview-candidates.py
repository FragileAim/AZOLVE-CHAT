#!/usr/bin/env python3
"""Render candidate shapes at 192px and at the real 18dp status-bar size."""
import cairosvg
from PIL import Image

CANDIDATES = {
    # A: solid triangle with a narrow V notch (matches the launcher mark)
    "A_notch": ["M12,2.4 L22,21.6 L14.2,21.6 L12,13.2 L9.8,21.6 L2,21.6 Z"],
    # A: solid triangle, wide shallow notch
    "A_notch_wide": ["M12,2.4 L22,21.6 L15.0,21.6 L12,12.0 L9.0,21.6 L2,21.6 Z"],
    # A: triangle with a small high counter (letter A)
    "A_counter": ["M12,2.4 L22,21.6 L2,21.6 Z M12,9.4 L16.2,16.6 L7.8,16.6 Z"],
    # Decline: chunky arch with two legs (handset on the hook)
    "hang_arch": [
        "M2.6,12.6 A9.4,9.4 0 0 1 21.4,12.6 L17.6,12.6 A5.6,5.6 0 0 0 6.4,12.6 Z",
        "M2.6,12.6 h3.8 v4.2 a1.9,1.9 0 0 1 -3.8,0 Z",
        "M21.4,12.6 h-3.8 v4.2 a1.9,1.9 0 0 0 3.8,0 Z",
    ],
    # Decline: the wide call_end handset, thickened with a body bar
    "call_end": [
        "M12,9c-1.6,0 -3.1,0.3 -4.5,0.8v3.1c0,0.5 -0.3,0.9 -0.7,1.1 -1.2,0.6 -2.3,1.4 -3.3,2.3 -0.2,0.2 -0.5,0.3 -0.7,0.3 -0.3,0 -0.5,-0.1 -0.7,-0.3L0.3,14.5c-0.2,-0.2 -0.3,-0.4 -0.3,-0.7 0,-0.3 0.1,-0.5 0.3,-0.7C4.4,9.5 9.9,7.1 16,7.1s11.6,2.4 15.7,6c0.2,0.2 0.3,0.4 0.3,0.7 0,0.3 -0.1,0.5 -0.3,0.7l-1.8,1.8c-0.2,0.2 -0.4,0.3 -0.7,0.3 -0.3,0 -0.5,-0.1 -0.7,-0.3 -1,-0.9 -2.1,-1.7 -3.3,-2.3 -0.4,-0.2 -0.7,-0.6 -0.7,-1.1v-3.1C15.1,9.3 13.6,9 12,9Z",
        "M6.2,7.4 h11.6 a1.6,1.6 0 0 1 0,3.2 h-11.6 a1.6,1.6 0 0 1 0,-3.2 Z",
    ],
}

def svg(paths):
    inner = "".join(f'<path d="{d}" fill="#FFFFFF" fill-rule="evenodd"/>' for d in paths)
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">{inner}</svg>'

names = list(CANDIDATES)
tiles = []
for n in names:
    png = f"/tmp/icons/c_{n}.png"
    cairosvg.svg2png(bytestring=svg(CANDIDATES[n]).encode(), write_to=png,
                     output_width=192, output_height=192)
    tiles.append(Image.open(png).convert("RGBA"))

pad = 16
W = pad + len(tiles) * (192 + pad)
H = pad + 192 + 20 + 18 + 60 + pad
sheet = Image.new("RGB", (W, H), (24, 28, 38))
for i, im in enumerate(tiles):
    x = pad + i * (192 + pad)
    sheet.paste(im, (x, pad), im)
    small = im.resize((18, 18), Image.LANCZOS)
    sheet.paste(small, (x + 87, pad + 192 + 20), small)
    big = small.resize((54, 54), Image.NEAREST)
    sheet.paste(big, (x + 69, pad + 192 + 50), big)
sheet.save("/workspace/azolve/tmpicons/candidates.png")
print("ok", names)
