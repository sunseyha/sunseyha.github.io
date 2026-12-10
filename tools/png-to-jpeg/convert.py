"""PNG -> JPEG converter. Runs in the browser via Pyodide (also works in normal Python)."""
from io import BytesIO

from PIL import Image


def png_to_jpeg(data: bytes, quality: int = 90, background=(255, 255, 255)) -> bytes:
    if hasattr(data, "to_bytes"):  # Uint8Array from the browser (Pyodide JsProxy)
        data = data.to_bytes()
    img = Image.open(BytesIO(bytes(data)))
    # JPEG has no transparency: flatten onto a solid background.
    if img.mode in ("RGBA", "LA", "P"):
        img = img.convert("RGBA")
        bg = Image.new("RGB", img.size, background)
        bg.paste(img, mask=img.split()[-1])
        img = bg
    else:
        img = img.convert("RGB")
    out = BytesIO()
    img.save(out, format="JPEG", quality=quality, optimize=True)
    return out.getvalue()


import sys

# Command-line use only. Pyodide also runs this file as __main__, but with no args.
if __name__ == "__main__" and len(sys.argv) == 3:
    src, dst = sys.argv[1], sys.argv[2]
    with open(src, "rb") as f:
        result = png_to_jpeg(f.read())
    with open(dst, "wb") as f:
        f.write(result)
