"""Image converter. Runs in the browser via Pyodide (also works in normal Python).

Camera RAW files are decoded by LibRaw in tool.js, which passes plain pixels to convert_pixels().
"""
import sys
from io import BytesIO

from PIL import Image, ImageFilter, ImageOps

# Files are the user's own and stay on their device, so allow very large photos.
Image.MAX_IMAGE_PIXELS = None

SAVE_OPTIONS = {
    "JPEG": {"optimize": True},
    "TIFF": {"compression": "tiff_lzw"},
}
LOSSY = {"JPEG", "WEBP", "PDF"}
NO_ALPHA = {"JPEG", "BMP", "PDF"}

# LibRaw "flip" value -> rotation that makes the picture upright.
FLIPS = {
    3: Image.Transpose.ROTATE_180,
    5: Image.Transpose.ROTATE_90,
    6: Image.Transpose.ROTATE_270,
}


def _to_bytes(data) -> bytes:
    if hasattr(data, "to_bytes"):  # Uint8Array from the browser (Pyodide JsProxy)
        return data.to_bytes()
    return bytes(data)


def _upright(img, flip=0):
    """Rotate by the EXIF orientation, or by LibRaw's `flip` if the picture has none."""
    if img.getexif().get(0x0112, 1) != 1:
        return ImageOps.exif_transpose(img)
    if flip in FLIPS and (flip == 3 or img.width > img.height):  # not already upright
        return img.transpose(FLIPS[flip])
    return img


def _normalize(img):
    """Any Pillow mode -> 8-bit RGB or RGBA."""
    if img.mode.startswith("I") or img.mode == "F":  # 16/32-bit gray: scale down, don't clip
        img = img.convert("F")
        low, high = img.getextrema()
        if low < 0 or high > 65535:
            img = img.point(lambda v: v * (255 / ((high - low) or 1)) - low * 255 / ((high - low) or 1))
        elif high > 255:
            img = img.point(lambda v: v * (1 / 257) + 0)
        return img.convert("L").convert("RGB")
    if img.mode in ("RGBA", "LA", "PA", "La", "RGBa") or "transparency" in img.info:
        return img.convert("RGBA")
    return img.convert("RGB")


def _save(img, fmt, quality, background=(255, 255, 255), icc=None):
    """Returns (file bytes, small PNG thumbnail bytes for the result list)."""
    if fmt in NO_ALPHA and img.mode == "RGBA":
        # No transparency in this format: flatten onto a solid background.
        flat = Image.new("RGB", img.size, background)
        flat.paste(img, mask=img.getchannel("A"))
        img = flat
    thumb = img.copy()
    thumb.thumbnail((128, 128))
    preview = BytesIO()
    thumb.save(preview, format="PNG", icc_profile=icc)
    options = dict(SAVE_OPTIONS.get(fmt, {}))
    if fmt in LOSSY:
        options["quality"] = quality
        if fmt == "JPEG" and quality >= 90:
            options["subsampling"] = 0  # keep full colour detail
    if icc:
        options["icc_profile"] = icc
    out = BytesIO()
    img.save(out, format=fmt, **options)
    return out.getvalue(), preview.getvalue()


def _match_look(img, reference, nodes=17):
    """Give a developed RAW the look of the camera's own picture of the same scene.

    Compares the same spots in both pictures to learn how the camera renders each colour, as a
    3D colour table, then applies that table to the full-detail image. Needs numpy.
    """
    import numpy as np

    img, reference = img.convert("RGB"), reference.convert("RGB")

    # Developed RAW files include a few extra border pixels, so compare the centre.
    scale = min(img.width / reference.width, img.height / reference.height)
    w, h = reference.width * scale, reference.height * scale
    if 1 < img.width / reference.width < 1.03 and 1 < img.height / reference.height < 1.03:
        w, h = reference.size
    x, y = (img.width - w) / 2, (img.height - h) / 2
    size = (256, max(1, round(256 * h / w))) if w >= h else (max(1, round(256 * w / h)), 256)
    small = img.resize(size, Image.Resampling.BOX, box=(x, y, x + w, y + h))
    target = reference.resize(size, Image.Resampling.BOX)

    # 1. Overall brightness: one curve shared by all channels, so it can't tint anything.
    def cumulative(picture):
        return np.cumsum(picture.convert("L").histogram())

    curve = np.searchsorted(cumulative(target), cumulative(small)).clip(0, 255).astype(float)
    curve = np.convolve(np.pad(curve, 6, mode="edge"), np.ones(13) / 13, mode="valid")
    curve[0], curve[255] = min(curve[0], 8), max(curve[255], 247)
    curve = np.maximum.accumulate(curve)

    # 2. Colour: average the remaining difference around each node of the colour table.
    source = curve[np.asarray(small)].reshape(-1, 3) / 255
    wanted = np.asarray(target).reshape(-1, 3) / 255
    # Trust flat areas most; edges may not line up exactly (lens corrections, sharpening).
    edges = np.asarray(small.convert("L").filter(ImageFilter.FIND_EDGES)).reshape(-1)
    trust = 1 / (1 + (edges / 12.0) ** 2)
    position = source * (nodes - 1)
    low = np.minimum(position.astype(int), nodes - 2)
    part = position - low
    weight = np.zeros(nodes**3)
    change = np.zeros((nodes**3, 3))
    for corner in np.ndindex(2, 2, 2):
        share = trust * np.prod(np.where(corner, part, 1 - part), axis=1)
        index = (low + corner) @ (nodes * nodes, nodes, 1)
        weight += np.bincount(index, share, nodes**3)
        for c in range(3):
            change[:, c] += np.bincount(index, share * (wanted - source)[:, c], nodes**3)
    weight = weight.reshape(nodes, nodes, nodes, 1)
    change = change.reshape(nodes, nodes, nodes, 3)
    # Colours that are rare or missing in the photo take the correction of their neighbours.
    table = change.sum((0, 1, 2)) / weight.sum() * np.ones_like(change)
    for _ in range(150):
        padded = np.pad(table, ((1, 1), (1, 1), (1, 1), (0, 0)), mode="edge")
        around = (
            padded[2:, 1:-1, 1:-1] + padded[:-2, 1:-1, 1:-1]
            + padded[1:-1, 2:, 1:-1] + padded[1:-1, :-2, 1:-1]
            + padded[1:-1, 1:-1, 2:] + padded[1:-1, 1:-1, :-2]
        ) / 6
        table = (change + 2 * around) / (weight + 2)

    # Pillow wants red changing fastest; table[r, g, b] -> order b, g, r.
    axis = np.linspace(0, 1, nodes)
    identity = np.stack(np.meshgrid(axis, axis, axis, indexing="ij"), axis=-1)
    final = (identity + table).clip(0, 1).transpose(2, 1, 0, 3).reshape(-1).tolist()
    img = img.point([round(v) for v in curve] * 3)
    return img.filter(ImageFilter.Color3DLUT(nodes, final))


def enable_heif():
    """HEIC/HIF input. Needs the pillow-heif package."""
    import pillow_heif

    pillow_heif.register_heif_opener()


def convert_image(data, fmt="JPEG", quality=90, flip=0):
    """Convert an encoded image file (PNG, JPEG, HEIC, ...) to `fmt`."""
    img = Image.open(BytesIO(_to_bytes(data)))
    # The colour profile only still applies if the pixels stay RGB.
    icc = img.info.get("icc_profile") if img.mode in ("RGB", "RGBA", "P") else None
    return _save(_normalize(_upright(img, flip)), fmt, quality, icc=icc)


def convert_pixels(data, width, height, channels, fmt="JPEG", quality=90, preview=None):
    """Convert raw 8-bit pixels (1 = gray, 3 = RGB, 4 = RGBA) to `fmt`.

    `preview` is the camera's own picture of the same photo: (data, width, height, flip) for
    RGB pixels, or (data, 0, 0, flip) for a JPEG. The result is matched to its look.
    """
    mode = {1: "L", 3: "RGB", 4: "RGBA"}[channels]
    img = Image.frombytes(mode, (width, height), _to_bytes(data))
    if preview and channels == 3:
        camera, w, h, flip = preview
        camera = _to_bytes(camera)
        camera = Image.frombytes("RGB", (w, h), camera) if w else Image.open(BytesIO(camera))
        img = _match_look(img, _upright(camera, flip))
        # Cameras sharpen their pictures a little too; undeveloped sensor data looks soft.
        img = img.filter(ImageFilter.UnsharpMask(radius=1, percent=70, threshold=2))
    return _save(_normalize(img), fmt, quality)


# Command-line use only: convert.py photo.png photo.webp
# Pyodide also runs this file as __main__, but with no args.
if __name__ == "__main__" and len(sys.argv) == 3:
    src, dst = sys.argv[1], sys.argv[2]
    Image.init()
    target = Image.EXTENSION.get("." + dst.rsplit(".", 1)[-1].lower(), "JPEG")
    with open(src, "rb") as f:
        result, _ = convert_image(f.read(), target)
    with open(dst, "wb") as f:
        f.write(result)
