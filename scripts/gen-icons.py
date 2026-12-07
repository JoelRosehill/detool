#!/usr/bin/env python3
"""Generate DeTool extension icons (16/32/48/128) with PIL.

A lime rounded-square with a dark 6-point "spark" — reads as create/generate
and stays crisp down to 16px via 8x supersampling + Lanczos downscale.
"""
import os
from PIL import Image, ImageDraw

OUT = os.path.join(os.path.dirname(__file__), "..", "assets")
os.makedirs(OUT, exist_ok=True)

LIME = (201, 242, 77, 255)     # brand accent
LIME_HI = (216, 250, 120, 255) # subtle top highlight
DARK = (24, 30, 10, 255)       # mark color on lime

SS = 1024  # supersample canvas


def capsule(size, length_frac, thick_frac):
    """A horizontal rounded bar centered on a transparent square."""
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    L = size * length_frac
    T = size * thick_frac
    x0 = (size - L) / 2
    y0 = (size - T) / 2
    d.rounded_rectangle([x0, y0, x0 + L, y0 + T], radius=T / 2, fill=DARK)
    return img


def build():
    img = Image.new("RGBA", (SS, SS), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    # rounded-square background with a smooth top→bottom highlight
    radius = int(SS * 0.235)
    d.rounded_rectangle([0, 0, SS - 1, SS - 1], radius=radius, fill=LIME)

    grad = Image.new("RGBA", (1, SS))
    for y in range(SS):
        t = y / (SS - 1)  # 0 at top → 1 at bottom
        a = int(150 * (1 - t) ** 1.6)  # strongest at top, fades out
        grad.putpixel((0, y), (LIME_HI[0], LIME_HI[1], LIME_HI[2], a))
    grad = grad.resize((SS, SS))
    mask = Image.new("L", (SS, SS), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, SS - 1, SS - 1], radius=radius, fill=255)
    img = Image.composite(Image.alpha_composite(img, grad), img, mask)

    # 6-point spark: three rounded bars at 0 / 60 / 120 degrees
    bar = capsule(SS, length_frac=0.56, thick_frac=0.135)
    spark = Image.new("RGBA", (SS, SS), (0, 0, 0, 0))
    for angle in (0, 60, 120):
        spark = Image.alpha_composite(spark, bar.rotate(angle, resample=Image.BICUBIC))
    img = Image.alpha_composite(img, spark)

    for s in (16, 32, 48, 128):
        icon = img.resize((s, s), Image.LANCZOS)
        path = os.path.join(OUT, f"icon{s}.png")
        icon.save(path)
        print("wrote", os.path.normpath(path))


if __name__ == "__main__":
    build()
