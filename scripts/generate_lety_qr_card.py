"""Generate the dual-use 7 cm circular QR lid target for Lety (and optionally compile .mind).

Supports two modes:
  1. Bespoke circular frame mode (`--bg <path>`):
     - Auto-detects the outer circular medallion boundary and crops tightly so the
       medallion spans the full 7.0 cm (1200x1200) diameter cleanly.
     - Auto-detects the inner pure-white rounded square and its largest inscribed
       100%-white axis-aligned square (clearing rounded corners).
     - Renders an integer pixel-snapped Version 4-M (33x33) QR code in crisp
       midnight-navy (#131E33) centered inside the white box with a guaranteed
       >= 4.0-module pure #FFFFFF quiet zone on all four sides and corners.
  2. Procedural fallback mode (no `--bg`):
     - Synthesizes an asymmetric collector medallion in Lety's palette and
       composites the QR code + curved typography inside.

Outputs:
  - assets/cards/lety-card.jpg   : 1200x1200 RGB (flat white outside circle) for MindAR & preview
  - assets/cards/lety-qr-7cm.png : 1200x1200 RGBA (transparent outside 7.0 cm circle, exact DPI)
"""

from __future__ import annotations

import argparse
import math
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

DEFAULT_URL = "https://caox85.github.io/chibi-ar/carta.html?m=lety"
DEFAULT_SIZE = 1200
DEFAULT_DIAMETER_CM = 7.0
DEFAULT_DARK_HEX = "#131E33"


def parse_hex_color(value: str) -> tuple[int, int, int]:
    s = value.strip().lstrip("#")
    if len(s) != 6:
        raise ValueError(f"Expected 6-digit hex color, got: {value!r}")
    return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))


def load_font(size: int, bold: bool = True) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = (
        [
            r"C:\Windows\Fonts\segoeuib.ttf",
            r"C:\Windows\Fonts\arialbd.ttf",
            r"C:\Windows\Fonts\bahnschrift.ttf",
            r"C:\Windows\Fonts\calibrib.ttf",
        ]
        if bold
        else [
            r"C:\Windows\Fonts\segoeui.ttf",
            r"C:\Windows\Fonts\arial.ttf",
            r"C:\Windows\Fonts\bahnschrift.ttf",
            r"C:\Windows\Fonts\calibri.ttf",
        ]
    )
    for path in candidates:
        if Path(path).exists():
            return ImageFont.truetype(path, size=size)
    return ImageFont.load_default()


def encode_qr_matrix(url: str, ecc: str = "M") -> np.ndarray:
    """Return exact dark/light QR module matrix (0=dark, 255=light) with quiet border stripped."""
    ecc_map = {
        "L": cv2.QRCODE_ENCODER_CORRECT_LEVEL_L,
        "M": cv2.QRCODE_ENCODER_CORRECT_LEVEL_M,
        "Q": cv2.QRCODE_ENCODER_CORRECT_LEVEL_Q,
        "H": cv2.QRCODE_ENCODER_CORRECT_LEVEL_H,
    }
    params = cv2.QRCodeEncoder_Params()
    params.correction_level = ecc_map[ecc.upper()]
    encoder = cv2.QRCodeEncoder_create(params)
    raw = encoder.encode(url)
    if raw is None or raw.ndim != 2:
        raise RuntimeError(f"Failed to encode QR for URL: {url}")

    # OpenCV's QRCodeEncoder includes a 2-module white border; strip to exact NxN modules.
    ys, xs = np.where(raw == 0)
    if len(xs) == 0:
        raise RuntimeError("Encoded QR matrix contains no dark modules")
    trimmed = raw[ys.min() : ys.max() + 1, xs.min() : xs.max() + 1]
    if trimmed.shape[0] != trimmed.shape[1]:
        raise RuntimeError(f"Non-square QR matrix after trimming: {trimmed.shape}")
    return trimmed


def prepare_bespoke_frame(
    bg_path: Path, size: int
) -> tuple[Image.Image, tuple[int, int], int, int, np.ndarray]:
    """Crop tightly to the outer circular medallion, resize to `size`, and detect inner white box.

    Returns:
      - frame_rgb: resized RGB image (size x size) with outer medallion filling diameter
      - inner_center: (icx, icy) center of the inner white rounded square
      - inner_span: straight-edge width/height of the inner pure-white region (px)
      - inscribed_side: largest 100%-white axis-aligned square centered at inner_center (px)
      - inner_mask: boolean mask (size x size) of the inner white region
    """
    src = Image.open(bg_path).convert("RGB")
    src_np = np.array(src)
    gray = cv2.cvtColor(src_np, cv2.COLOR_RGB2GRAY)

    # Detect outer circular medallion (pixels darker than background white)
    non_white = gray < 240
    ys, xs = np.where(non_white)
    if len(xs) == 0:
        raise RuntimeError(f"Background image appears blank white: {bg_path}")

    cx = (xs.min() + xs.max()) / 2.0
    cy = (ys.min() + ys.max()) / 2.0
    # Measure outer rim radius robustly across 72 angles
    radii: list[float] = []
    h, w = gray.shape
    for k in range(72):
        ang = 2.0 * math.pi * k / 72.0
        ca, sa = math.cos(ang), math.sin(ang)
        max_r = 0.0
        for r in range(min(h, w) // 4, min(h, w) // 2):
            px = int(round(cx + r * ca))
            py = int(round(cy + r * sa))
            if 0 <= px < w and 0 <= py < h and gray[py, px] < 240:
                max_r = float(r)
        if max_r > 0:
            radii.append(max_r)
    outer_r = float(np.percentile(radii, 95))

    # Tight square crop around outer circle (+1 px breathing margin for clean resampling)
    half_crop = outer_r + 1.0
    box = (cx - half_crop, cy - half_crop, cx + half_crop, cy + half_crop)
    cropped = src.crop(box)
    resized = cropped.resize((size, size), Image.Resampling.LANCZOS)
    res_np = np.array(resized)
    res_gray = cv2.cvtColor(res_np, cv2.COLOR_RGB2GRAY)

    # Detect inner pure-white rounded square connected component at center
    white_bin = (res_gray >= 244).astype(np.uint8)
    _, labels, stats, _ = cv2.connectedComponentsWithStats(white_bin)
    center_label = int(labels[size // 2, size // 2])
    if center_label == 0:
        raise RuntimeError("Center of bespoke frame is not white; cannot auto-place QR")

    ix, iy, iw, ih, _ = stats[center_label]
    inner_mask = labels == center_label
    icx = int(round(ix + iw / 2.0))
    icy = int(round(iy + ih / 2.0))
    inner_span = int(min(iw, ih))

    # Compute largest centered axis-aligned square strictly inside the inner white region
    max_half = 0
    for half in range(16, inner_span // 2 + 1):
        if inner_mask[icy - half : icy + half, icx - half : icx + half].all():
            max_half = half
        else:
            break
    inscribed_side = 2 * max_half

    # Clean faint JPEG compression off-white inside the inner white box to pure #FFFFFF
    # while leaving the anti-aliased inner gold border untouched (erode mask by 2px).
    clean_mask = cv2.erode(inner_mask.astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
    res_np[clean_mask] = (255, 255, 255)

    return Image.fromarray(res_np, mode="RGB"), (icx, icy), inner_span, inscribed_side, inner_mask


def build_procedural_background(
    size: int,
    primary: tuple[int, int, int],
    secondary: tuple[int, int, int],
    accent: tuple[int, int, int],
) -> Image.Image:
    """Rich, strongly asymmetric procedural circular artwork fallback for MindAR tracking."""
    cx = cy = size / 2.0
    yy, xx = np.mgrid[0:size, 0:size].astype(np.float32)
    dx = (xx - cx) / (size / 2.0)
    dy = (yy - cy) / (size / 2.0)
    r = np.sqrt(dx * dx + dy * dy)
    theta = np.arctan2(dy, dx)

    wave = (
        0.5
        + 0.25 * np.sin(3.0 * theta + 4.5 * r)
        + 0.15 * np.cos(5.0 * theta - 7.0 * r + 0.8)
        + 0.10 * np.sin(theta * 2.0 + dx * 3.5 - dy * 2.0)
    )
    t = np.clip(0.35 * r + 0.55 * wave + 0.15 * dx - 0.10 * dy, 0.0, 1.0)

    c0 = np.array(primary, dtype=np.float32)
    c1 = np.array(secondary, dtype=np.float32)
    c2 = np.array(accent, dtype=np.float32)

    rgb = np.zeros((size, size, 3), dtype=np.float32)
    for ch in range(3):
        mid = c0[ch] * (1.0 - t) + c1[ch] * t
        highlight = np.clip(np.sin(theta * 7.0 + r * 14.0) * 0.5 + 0.5, 0.0, 1.0) ** 3
        rgb[:, :, ch] = mid * (1.0 - 0.22 * highlight) + c2[ch] * (0.22 * highlight)

    img = Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8), mode="RGB").convert("RGBA")
    overlay = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)

    rng = np.random.default_rng(202607)
    for i in range(64):
        ang = rng.uniform(0, 2 * math.pi)
        rad = rng.uniform(size * 0.35, size * 0.475)
        px = cx + rad * math.cos(ang)
        py = cy + rad * math.sin(ang)
        if abs(px - cx) < size * 0.22 and (py < size * 0.16 or py > size * 0.84):
            continue
        shape_kind = i % 4
        s = rng.uniform(10, 28)
        col_choice = [
            (*accent, 215),
            (255, 250, 240, 200),
            (*secondary, 220),
            (255, 215, 130, 210),
        ][i % 4]
        if shape_kind == 0:
            pts = []
            for k in range(8):
                a = ang + k * math.pi / 4.0
                rr = s if k % 2 == 0 else s * 0.36
                pts.append((px + rr * math.cos(a), py + rr * math.sin(a)))
            draw.polygon(pts, fill=col_choice, outline=(25, 20, 40, 180))
        elif shape_kind == 1:
            pts = [
                (px + s * math.cos(ang), py + s * math.sin(ang)),
                (px + s * 0.55 * math.cos(ang + 1.3), py + s * 0.55 * math.sin(ang + 1.3)),
                (px - s * 0.9 * math.cos(ang), py - s * 0.9 * math.sin(ang)),
                (px + s * 0.55 * math.cos(ang - 1.3), py + s * 0.55 * math.sin(ang - 1.3)),
            ]
            draw.polygon(pts, fill=col_choice, outline=(255, 255, 255, 160))
        elif shape_kind == 2:
            draw.ellipse([px - s * 0.6, py - s * 0.6, px + s * 0.6, py + s * 0.6], fill=col_choice)
            draw.ellipse(
                [px - s * 0.28, py - s * 0.28, px + s * 0.28, py + s * 0.28],
                fill=(20, 24, 42, 220),
            )
        else:
            draw.arc(
                [px - s, py - s, px + s, py + s],
                start=int(math.degrees(ang)),
                end=int(math.degrees(ang) + 210),
                fill=col_choice,
                width=5,
            )

    lx, ly = int(size * 0.105), int(size * 0.50)
    br = int(size * 0.062)
    hex_pts = [
        (lx + br * math.cos(math.radians(a)), ly + br * math.sin(math.radians(a)))
        for a in range(0, 360, 60)
    ]
    draw.polygon(hex_pts, fill=(255, 214, 102, 245), outline=(15, 23, 42, 240))
    f_badge = load_font(int(size * 0.044), bold=True)
    draw.text((lx, ly), "3D", font=f_badge, fill=(15, 23, 42, 255), anchor="mm")

    rx, ry = int(size * 0.895), int(size * 0.50)
    draw.ellipse(
        [rx - br, ry - br, rx + br, ry + br],
        fill=(15, 23, 42, 240),
        outline=(255, 225, 150, 245),
        width=5,
    )
    draw.text((rx, ry), "AR", font=f_badge, fill=(255, 248, 220, 255), anchor="mm")

    return Image.alpha_composite(img, overlay)


def draw_curved_text(
    canvas: Image.Image,
    text: str,
    radius: float,
    center_angle_deg: float,
    font_size: int,
    fill: tuple[int, int, int, int],
    stroke_fill: tuple[int, int, int, int],
    stroke_width: int = 5,
    bottom: bool = False,
    letter_spacing_px: float = 4.0,
) -> None:
    size = canvas.width
    cx = cy = size / 2.0
    ss = 2
    font = load_font(font_size * ss, bold=True)

    dummy = ImageDraw.Draw(Image.new("RGBA", (10, 10)))
    advances: list[float] = []
    for ch in text:
        bbox = dummy.textbbox((0, 0), ch, font=font, stroke_width=stroke_width * ss)
        adv = max(bbox[2] - bbox[0], font_size * ss * 0.32) / ss
        advances.append(adv + letter_spacing_px)
    total_arc = sum(advances) - letter_spacing_px

    start_rad = math.radians(center_angle_deg)
    cur_arc = -total_arc / 2.0

    for ch, adv in zip(text, advances):
        char_w = adv - letter_spacing_px
        mid_arc = cur_arc + char_w / 2.0
        cur_arc += adv
        if not ch.strip():
            continue

        theta = start_rad - (mid_arc / radius) if bottom else start_rad + (mid_arc / radius)
        px = cx + radius * math.cos(theta)
        py = cy + radius * math.sin(theta)

        tile_sz = int(font_size * ss * 2.4)
        tile = Image.new("RGBA", (tile_sz, tile_sz), (0, 0, 0, 0))
        tdraw = ImageDraw.Draw(tile)
        tdraw.text(
            (tile_sz // 2, tile_sz // 2 + 4 * ss),
            ch,
            font=font,
            fill=(10, 15, 30, 160),
            stroke_width=stroke_width * ss,
            stroke_fill=(10, 15, 30, 160),
            anchor="mm",
        )
        tdraw.text(
            (tile_sz // 2, tile_sz // 2),
            ch,
            font=font,
            fill=fill,
            stroke_width=stroke_width * ss,
            stroke_fill=stroke_fill,
            anchor="mm",
        )

        rot_deg = 90.0 - math.degrees(theta) if bottom else -(math.degrees(theta) + 90.0)
        rotated = tile.rotate(rot_deg, resample=Image.Resampling.BICUBIC, expand=True)
        down = rotated.resize(
            (max(1, rotated.width // ss), max(1, rotated.height // ss)),
            Image.Resampling.LANCZOS,
        )
        canvas.alpha_composite(
            down, (int(round(px - down.width / 2)), int(round(py - down.height / 2)))
        )


def verify_qr_decoding(image_path: Path, expected_url: str) -> None:
    """Verify QR code decodes cleanly at native size, downscaled, blurred, and rotated."""
    img = cv2.imread(str(image_path), cv2.IMREAD_UNCHANGED)
    if img is None:
        raise RuntimeError(f"Could not read back {image_path}")
    if img.ndim == 3 and img.shape[2] == 4:
        alpha = img[:, :, 3:4].astype(np.float32) / 255.0
        bgr = (img[:, :, :3].astype(np.float32) * alpha + 255.0 * (1.0 - alpha)).astype(np.uint8)
    else:
        bgr = img

    detector = cv2.QRCodeDetector()
    small = cv2.resize(bgr, (360, 360), interpolation=cv2.INTER_AREA)
    blurred = cv2.GaussianBlur(small, (3, 3), 0.8)
    h, w = bgr.shape[:2]
    mat = cv2.getRotationMatrix2D((w / 2, h / 2), 18, 0.92)
    rot = cv2.warpAffine(bgr, mat, (w, h), borderValue=(255, 255, 255))

    for label, sample in [
        ("native", bgr),
        ("downscaled-360px", small),
        ("blurred-360px", blurred),
        ("rotated-18deg", rot),
    ]:
        decoded, _, _ = detector.detectAndDecode(sample)
        if decoded != expected_url:
            raise RuntimeError(
                f"QR decode verification FAILED on {image_path.name} ({label}): "
                f"got {decoded!r}, expected {expected_url!r}"
            )
    print(f"  [verify] {image_path.name}: decoded cleanly across all 4 stress tests")


def generate_card(
    url: str,
    out_jpg: Path,
    out_png: Path,
    bg_path: Path | None = None,
    size: int = DEFAULT_SIZE,
    diameter_cm: float = DEFAULT_DIAMETER_CM,
    ecc: str = "M",
    dark_hex: str = DEFAULT_DARK_HEX,
    title: str = "LETY",
    bottom_text: str = "ESCANEA · AR 3D",
    primary_hex: str = "#131e33",
    secondary_hex: str = "#4a392c",
    accent_hex: str = "#e5b83b",
    min_quiet_modules: float = 4.0,
) -> None:
    dpi = size / (diameter_cm / 2.54)
    dark_color = parse_hex_color(dark_hex)
    qr_matrix = encode_qr_matrix(url, ecc=ecc)
    n_modules = int(qr_matrix.shape[0])

    if bg_path is not None:
        # Mode 1: Bespoke illustrated circular frame with pre-framed inner white square
        frame_rgb, (icx, icy), inner_span, inscribed_side, inner_mask = prepare_bespoke_frame(
            bg_path, size
        )
        # Largest integer module size keeping >= min_quiet_modules inside the 100%-white square
        max_module_px = int(math.floor(inscribed_side / (n_modules + 2.0 * min_quiet_modules)))
        if max_module_px < 4:
            raise RuntimeError(
                f"Inner white box ({inscribed_side}px) too small for {n_modules}x{n_modules} QR"
            )
        module_px = max_module_px
        qr_px = n_modules * module_px
        corner_quiet_mod = (inscribed_side - qr_px) / (2.0 * module_px)
        edge_quiet_mod = (inner_span - qr_px) / (2.0 * module_px)

        print(
            f"Bespoke frame inner white: span={inner_span}px ({inner_span / size * diameter_cm:.2f}cm), "
            f"100%-white inscribed={inscribed_side}px ({inscribed_side / size * diameter_cm:.2f}cm)"
        )
        print(
            f"QR matrix: {n_modules}x{n_modules} (ECC {ecc}), module={module_px}px "
            f"({module_px / size * diameter_cm * 10:.2f}mm), data={qr_px}px "
            f"({qr_px / size * diameter_cm:.2f}cm), quiet zone={corner_quiet_mod:.2f} mod (corners) / "
            f"{edge_quiet_mod:.2f} mod (edges)"
        )

        # Render crisp integer-snapped QR directly onto the pure-white center
        frame_np = np.array(frame_rgb)
        scaled_qr = np.repeat(np.repeat(qr_matrix, module_px, axis=0), module_px, axis=1)
        x0 = icx - qr_px // 2
        y0 = icy - qr_px // 2

        # Verify 100% of the 4.0-module quiet zone rectangle sits inside the pure-white mask
        qz_px = int(math.ceil(4.0 * module_px))
        qz_region = inner_mask[y0 - qz_px : y0 + qr_px + qz_px, x0 - qz_px : x0 + qr_px + qz_px]
        if not qz_region.all():
            raise RuntimeError("4-module quiet zone touches non-white pixels!")

        # Enforce spotless #FFFFFF across the entire 4-module quiet zone + QR background
        frame_np[y0 - qz_px : y0 + qr_px + qz_px, x0 - qz_px : x0 + qr_px + qz_px] = (255, 255, 255)
        target_slice = frame_np[y0 : y0 + qr_px, x0 : x0 + qr_px]
        target_slice[scaled_qr == 0] = dark_color

        work = Image.fromarray(frame_np, mode="RGB").convert("RGBA")

        # Anti-aliased circular alpha mask hugging the outer gold rim cleanly (no white halo)
        ss = 4
        ss_sz = size * ss
        # Inset by 1.5 px at 1x so the outer gold ring edge meets transparency cleanly
        pad = int(round(1.5 * ss))
        ss_mask = Image.new("L", (ss_sz, ss_sz), 0)
        ImageDraw.Draw(ss_mask).ellipse([pad, pad, ss_sz - 1 - pad, ss_sz - 1 - pad], fill=255)
        circle_mask = ss_mask.resize((size, size), Image.Resampling.LANCZOS)
    else:
        # Mode 2: Procedural asymmetric collector medallion fallback
        work = build_procedural_background(
            size,
            parse_hex_color(primary_hex),
            parse_hex_color(secondary_hex),
            parse_hex_color(accent_hex),
        )
        module_px = max(4, int(round(528 / n_modules)))
        qr_px = n_modules * module_px
        quiet_px = int(math.ceil(4.2 * module_px))
        box_px = qr_px + 2 * quiet_px
        if box_px % 2 != 0:
            box_px += 1
            quiet_px = (box_px - qr_px) // 2

        qr_canvas = np.full((box_px, box_px, 3), 255, dtype=np.uint8)
        scaled_qr = np.repeat(np.repeat(qr_matrix, module_px, axis=0), module_px, axis=1)
        qr_canvas[quiet_px : quiet_px + qr_px, quiet_px : quiet_px + qr_px][scaled_qr == 0] = dark_color
        qr_box_rgb = Image.fromarray(qr_canvas, mode="RGB")

        box_x0 = (size - box_px) // 2
        box_y0 = (size - box_px) // 2
        corner_r = 20

        shadow = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        ImageDraw.Draw(shadow).rounded_rectangle(
            [box_x0 - 4, box_y0 + 4, box_x0 + box_px + 4, box_y0 + box_px + 12],
            radius=corner_r + 4,
            fill=(10, 12, 28, 130),
        )
        work = Image.alpha_composite(work, shadow.filter(ImageFilter.GaussianBlur(radius=14)))

        frame_layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        accent_rgb = parse_hex_color(accent_hex)
        ImageDraw.Draw(frame_layer).rounded_rectangle(
            [box_x0 - 6, box_y0 - 6, box_x0 + box_px + 6, box_y0 + box_px + 6],
            radius=corner_r + 5,
            fill=(*accent_rgb, 255),
            outline=(15, 23, 42, 230),
            width=3,
        )
        work = Image.alpha_composite(work, frame_layer)

        qr_mask = Image.new("L", (box_px, box_px), 0)
        ImageDraw.Draw(qr_mask).rounded_rectangle(
            [0, 0, box_px - 1, box_px - 1], radius=corner_r, fill=255
        )
        work.paste(qr_box_rgb.convert("RGBA"), (box_x0, box_y0), qr_mask)

        text_radius = size * 0.415
        if title:
            draw_curved_text(
                work,
                title,
                radius=text_radius,
                center_angle_deg=-90.0,
                font_size=int(size * 0.058),
                fill=(255, 252, 240, 255),
                stroke_fill=(15, 23, 42, 245),
                stroke_width=6,
                bottom=False,
                letter_spacing_px=9.0,
            )
        if bottom_text:
            draw_curved_text(
                work,
                bottom_text,
                radius=text_radius + 4,
                center_angle_deg=90.0,
                font_size=int(size * 0.038),
                fill=(255, 244, 214, 255),
                stroke_fill=(15, 23, 42, 245),
                stroke_width=5,
                bottom=True,
                letter_spacing_px=5.0,
            )

        rim = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        rdraw = ImageDraw.Draw(rim)
        rdraw.ellipse([14, 14, size - 15, size - 15], outline=(*accent_rgb, 235), width=6)
        rdraw.ellipse([24, 24, size - 25, size - 25], outline=(255, 255, 255, 190), width=2)
        rdraw.ellipse([1, 1, size - 2, size - 2], outline=(30, 41, 59, 210), width=3)
        work = Image.alpha_composite(work, rim)

        ss_mask = Image.new("L", (size * 2, size * 2), 0)
        ImageDraw.Draw(ss_mask).ellipse([2, 2, size * 2 - 3, size * 2 - 3], fill=255)
        circle_mask = ss_mask.resize((size, size), Image.Resampling.LANCZOS)

    png_out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    png_out.paste(work, (0, 0), circle_mask)

    # MindAR JPG: identical circular medallion on pure flat white outside the circle
    jpg_bg = Image.new("RGBA", (size, size), (255, 255, 255, 255))
    jpg_out = Image.alpha_composite(jpg_bg, png_out).convert("RGB")

    out_png.parent.mkdir(parents=True, exist_ok=True)
    out_jpg.parent.mkdir(parents=True, exist_ok=True)

    png_out.save(out_png, format="PNG", dpi=(dpi, dpi), optimize=True)
    jpg_out.save(
        out_jpg,
        format="JPEG",
        quality=95,
        subsampling=0,
        dpi=(round(dpi), round(dpi)),
    )

    print(f"Wrote {out_png} ({out_png.stat().st_size:,} bytes, {dpi:.2f} DPI -> {diameter_cm:.2f} cm)")
    print(f"Wrote {out_jpg} ({out_jpg.stat().st_size:,} bytes)")

    verify_qr_decoding(out_png, url)
    verify_qr_decoding(out_jpg, url)


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate Lety 7 cm circular QR target card")
    parser.add_argument("--bg", type=Path, default=None, help="Bespoke circular frame image")
    parser.add_argument("--url", default=DEFAULT_URL)
    parser.add_argument("--size", type=int, default=DEFAULT_SIZE)
    parser.add_argument("--diameter-cm", type=float, default=DEFAULT_DIAMETER_CM)
    parser.add_argument("--ecc", choices=("L", "M", "Q", "H"), default="M")
    parser.add_argument("--dark", default=DEFAULT_DARK_HEX)
    parser.add_argument("--title", default="LETY")
    parser.add_argument("--bottom-text", default="ESCANEA · AR 3D")
    parser.add_argument("--primary", default="#131e33")
    parser.add_argument("--secondary", default="#4a392c")
    parser.add_argument("--accent", default="#e5b83b")
    parser.add_argument("--min-quiet-modules", type=float, default=4.0)
    parser.add_argument("--out-jpg", type=Path, default=Path("assets/cards/lety-card.jpg"))
    parser.add_argument("--out-png", type=Path, default=Path("assets/cards/lety-qr-7cm.png"))
    parser.add_argument(
        "--compile-mind",
        type=Path,
        default=None,
        help="Optional .mind output path to compile immediately",
    )
    args = parser.parse_args()

    generate_card(
        url=args.url,
        out_jpg=args.out_jpg,
        out_png=args.out_png,
        bg_path=args.bg,
        size=args.size,
        diameter_cm=args.diameter_cm,
        ecc=args.ecc,
        dark_hex=args.dark,
        title=args.title,
        bottom_text=args.bottom_text,
        primary_hex=args.primary,
        secondary_hex=args.secondary,
        accent_hex=args.accent,
        min_quiet_modules=args.min_quiet_modules,
    )

    if args.compile_mind is not None:
        from compile_mind import compile_mind

        compile_mind(args.out_jpg, args.compile_mind)


if __name__ == "__main__":
    main()
