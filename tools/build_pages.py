"""Convertit les pages utiles de monet.pdf en images WebP pour la visionneuse.

Usage : python tools/build_pages.py monet.pdf pages
Nécessite : pip install pymupdf pillow
"""
import re
import sys
from pathlib import Path

import pymupdf
from PIL import Image, ImageDraw

WIDTH = 1600      # largeur des images en pixels
QUALITY = 80      # qualité WebP
PAGES = list(range(1, 371))  # 371-372 : pub et mentions légales, ignorées
# Zones à masquer (fractions de la page : x0, y0, x1, y1), remplies avec la couleur de fond.
# Page 49 (sachet 6) : encart qui montre le tableau terminé en transparence.
MASKS = {49: [(0.035, 0.014, 0.64, 0.60)]}
BACKGROUND = (136, 142, 147)
# Pages de montage : les notes du designer (texte en anglais qui parle de Monet,
# du pont, des nymphéas...) y sont masquées automatiquement.
FIRST_BUILD_PAGE, LAST_BUILD_PAGE = 12, 366
PROSE = re.compile(r"[A-Za-z]{4,}")


def designer_notes(page):
    """Rectangles (en points PDF) des blocs de texte rédigé de la page."""
    return [b[:4] for b in page.get_text("blocks") if b[6] == 0 and PROSE.search(b[4])]


def main(pdf_path: str, out_dir: str) -> None:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    doc = pymupdf.open(pdf_path)
    for n in PAGES:
        target = out / f"p{n:03}.webp"
        if target.exists():
            continue
        page = doc[n - 1]
        zoom = WIDTH / page.rect.width
        pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom))
        img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
        draw = ImageDraw.Draw(img)
        for x0, y0, x1, y1 in MASKS.get(n, []):
            w, h = img.size
            draw.rectangle([x0 * w, y0 * h, x1 * w, y1 * h], fill=BACKGROUND)
        if FIRST_BUILD_PAGE <= n <= LAST_BUILD_PAGE:
            for x0, y0, x1, y1 in designer_notes(page):
                draw.rectangle([x0 * zoom - 6, y0 * zoom - 6, x1 * zoom + 6, y1 * zoom + 6], fill=BACKGROUND)
        img.save(target, "WEBP", quality=QUALITY, method=5)
        print(n, target.stat().st_size // 1024, "Ko", flush=True)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
