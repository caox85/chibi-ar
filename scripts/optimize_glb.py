"""Optimize a Meshy.ai GLB by resizing and JPEG-compressing embedded textures."""

from __future__ import annotations

import io
import json
import os
import struct
import sys
from pathlib import Path
from PIL import Image

ROOT_DIR = Path(__file__).resolve().parent.parent
INPUT_GLB = ROOT_DIR / "Meshy_AI_Cheerful_Cartoon_Host_20261205_animate(1).glb"
OUTPUT_GLB = ROOT_DIR / "models" / "chibi.glb"

GLB_MAGIC = 0x46546C67  # "glTF"
GLB_VERSION = 2
CHUNK_JSON = 0x4E4F534A  # "JSON"
CHUNK_BIN = 0x004E4942   # "BIN\0"


def align4(value: int) -> int:
    return (value + 3) & ~3


def classify_images(gltf: dict) -> dict[int, tuple[tuple[int, int], int, str]]:
    """Map image index -> ((width, height), jpeg_quality, role_label)."""
    textures = gltf.get("textures", [])
    roles: dict[int, tuple[tuple[int, int], int, str]] = {}

    def set_role(tex_info: dict | None, size: tuple[int, int], quality: int, label: str) -> None:
        if not tex_info or "index" not in tex_info:
            return
        tex_idx = tex_info["index"]
        if tex_idx < len(textures):
            img_idx = textures[tex_idx].get("source")
            if img_idx is not None:
                roles[img_idx] = (size, quality, label)

    for mat in gltf.get("materials", []):
        pbr = mat.get("pbrMetallicRoughness", {})
        set_role(pbr.get("baseColorTexture"), (1024, 1024), 88, "baseColor")
        set_role(mat.get("normalTexture"), (1024, 1024), 92, "normal")
        set_role(pbr.get("metallicRoughnessTexture"), (512, 512), 88, "metallicRoughness")
        set_role(mat.get("occlusionTexture"), (512, 512), 88, "occlusion")
        set_role(mat.get("emissiveTexture"), (512, 512), 88, "emissive")

    return roles


def compress_image(raw_bytes: bytes, target_size: tuple[int, int], quality: int) -> bytes:
    with Image.open(io.BytesIO(raw_bytes)) as img:
        if img.mode != "RGB":
            img = img.convert("RGB")
        if img.size != target_size:
            img = img.resize(target_size, Image.Resampling.LANCZOS)
        out = io.BytesIO()
        img.save(out, format="JPEG", quality=quality, optimize=True)
        return out.getvalue()


def optimize_glb(input_path: Path, output_path: Path) -> None:
    with input_path.open("rb") as fp:
        magic, version, total_len = struct.unpack("<III", fp.read(12))
        if magic != GLB_MAGIC or version != GLB_VERSION:
            raise ValueError(f"Unsupported GLB header: magic={magic:#x}, version={version}")

        json_len, json_type = struct.unpack("<II", fp.read(8))
        if json_type != CHUNK_JSON:
            raise ValueError("First GLB chunk is not JSON")
        gltf = json.loads(fp.read(json_len).decode("utf-8"))

        bin_len, bin_type = struct.unpack("<II", fp.read(8))
        if bin_type != CHUNK_BIN:
            raise ValueError("Second GLB chunk is not BIN")
        bin_data = fp.read(bin_len)

    image_roles = classify_images(gltf)
    bv_to_image: dict[int, int] = {}
    for img_idx, img in enumerate(gltf.get("images", [])):
        if "bufferView" in img:
            bv_to_image[img["bufferView"]] = img_idx

    new_bin = bytearray()
    for bv_idx, bv in enumerate(gltf.get("bufferViews", [])):
        old_offset = bv.get("byteOffset", 0)
        old_length = bv["byteLength"]
        chunk_bytes = bin_data[old_offset : old_offset + old_length]

        if bv_idx in bv_to_image:
            img_idx = bv_to_image[bv_idx]
            target_size, quality, label = image_roles.get(img_idx, ((1024, 1024), 88, "other"))
            compressed = compress_image(chunk_bytes, target_size, quality)
            print(
                f"Image[{img_idx}] ({label}): {old_length:,} B -> {len(compressed):,} B "
                f"({target_size[0]}x{target_size[1]} JPEG q={quality})"
            )
            chunk_bytes = compressed
            gltf["images"][img_idx]["mimeType"] = "image/jpeg"

        # Align each bufferView to 4 bytes
        pad = align4(len(new_bin)) - len(new_bin)
        if pad:
            new_bin.extend(b"\x00" * pad)

        bv["byteOffset"] = len(new_bin)
        bv["byteLength"] = len(chunk_bytes)
        new_bin.extend(chunk_bytes)

    # Pad final BIN chunk to 4 bytes
    bin_pad = align4(len(new_bin)) - len(new_bin)
    if bin_pad:
        new_bin.extend(b"\x00" * bin_pad)

    gltf["buffers"][0]["byteLength"] = len(new_bin)

    json_bytes = json.dumps(gltf, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    json_pad = align4(len(json_bytes)) - len(json_bytes)
    if json_pad:
        json_bytes += b" " * json_pad

    output_path.parent.mkdir(parents=True, exist_ok=True)
    final_length = 12 + 8 + len(json_bytes) + 8 + len(new_bin)
    with output_path.open("wb") as fp:
        fp.write(struct.pack("<III", GLB_MAGIC, GLB_VERSION, final_length))
        fp.write(struct.pack("<II", len(json_bytes), CHUNK_JSON))
        fp.write(json_bytes)
        fp.write(struct.pack("<II", len(new_bin), CHUNK_BIN))
        fp.write(new_bin)

    orig_size = os.path.getsize(input_path)
    new_size = os.path.getsize(output_path)
    ratio = (1.0 - new_size / orig_size) * 100.0
    print(f"Optimized GLB written to {output_path}")
    print(f"Size: {orig_size / (1024 * 1024):.2f} MB -> {new_size / (1024 * 1024):.2f} MB ({ratio:.1f}% smaller)")


if __name__ == "__main__":
    input_glb = Path(sys.argv[1]) if len(sys.argv) > 1 else INPUT_GLB
    output_glb = Path(sys.argv[2]) if len(sys.argv) > 2 else OUTPUT_GLB
    optimize_glb(input_glb, output_glb)
