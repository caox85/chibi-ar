"""Convert and decimate a textured .obj model (with .mtl/.png) into an optimized mobile GLB."""

from __future__ import annotations

import argparse
import io
import json
import struct
from pathlib import Path

import numpy as np
import pymeshlab
from PIL import Image

GLB_MAGIC = 0x46546C67  # "glTF"
GLB_VERSION = 2
CHUNK_JSON = 0x4E4F534A  # "JSON"
CHUNK_BIN = 0x004E4942   # "BIN\0"


def align4(value: int) -> int:
    return (value + 3) & ~3


def find_obj_and_texture(input_path: Path) -> tuple[Path, Path | None]:
    if input_path.is_dir():
        objs = sorted(input_path.glob("*.obj"))
        if not objs:
            raise FileNotFoundError(f"No .obj file found in {input_path}")
        obj_path = objs[0]
        base_dir = input_path
    else:
        obj_path = input_path
        base_dir = obj_path.parent

    mtl_name: str | None = None
    with obj_path.open("r", encoding="utf-8", errors="ignore") as fp:
        for line in fp:
            stripped = line.strip()
            if stripped.startswith("mtllib "):
                mtl_name = stripped.split(None, 1)[1].strip()
                break

    tex_path: Path | None = None
    mtl_candidates: list[Path] = []
    if mtl_name:
        mtl_candidates.append(base_dir / mtl_name)
    mtl_candidates.extend(sorted(base_dir.glob("*.mtl")))

    for mtl_path in mtl_candidates:
        if not mtl_path.exists():
            continue
        with mtl_path.open("r", encoding="utf-8", errors="ignore") as fp:
            for line in fp:
                stripped = line.strip()
                if stripped.lower().startswith("map_kd "):
                    tex_name = stripped.split(None, 1)[1].strip()
                    candidate = base_dir / tex_name
                    if candidate.exists():
                        tex_path = candidate
                        break
        if tex_path is not None:
            break

    if tex_path is None:
        for ext in ("*.png", "*.jpg", "*.jpeg", "*.webp"):
            imgs = sorted(base_dir.glob(ext))
            if imgs:
                tex_path = imgs[0]
                break

    return obj_path, tex_path


def encode_texture_jpeg(tex_path: Path, max_size: int = 1024, quality: int = 88) -> bytes:
    with Image.open(tex_path) as im:
        if im.mode != "RGB":
            im = im.convert("RGB")
        w, h = im.size
        if max(w, h) > max_size:
            scale = max_size / max(w, h)
            im = im.resize((round(w * scale), round(h * scale)), Image.Resampling.LANCZOS)
        out = io.BytesIO()
        im.save(out, format="JPEG", quality=quality, optimize=True)
        return out.getvalue()


def build_deduped_buffers(
    verts: np.ndarray,
    norms: np.ndarray,
    faces: np.ndarray,
    wedge_uvs: np.ndarray | None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray | None, np.ndarray]:
    """Deduplicate (vertex_idx, quantized_uv) pairs so wedge UV seams stay intact."""
    num_faces = faces.shape[0]
    flat_v = faces.reshape(-1)

    if wedge_uvs is not None and wedge_uvs.size > 0:
        uvs = wedge_uvs.reshape(num_faces * 3, 2).astype(np.float32)
        # Convert OBJ bottom-left V to glTF top-left V
        uvs[:, 1] = 1.0 - uvs[:, 1]
        q_u = np.round(uvs[:, 0] * 10000.0).astype(np.int64)
        q_v = np.round(uvs[:, 1] * 10000.0).astype(np.int64)

        keys = np.empty(
            flat_v.shape[0],
            dtype=[("v", np.int32), ("u", np.int64), ("w", np.int64)],
        )
        keys["v"] = flat_v
        keys["u"] = q_u
        keys["w"] = q_v
        _, first_idx, inverse = np.unique(keys, return_index=True, return_inverse=True)
        # Preserve deterministic vertex order
        order = np.argsort(first_idx)
        inv_remap = np.empty_like(order)
        inv_remap[order] = np.arange(order.shape[0])
        ordered_first = first_idx[order]
        indices = inv_remap[inverse]

        src_v = flat_v[ordered_first]
        pos_out = verts[src_v].astype(np.float32)
        norm_out = norms[src_v].astype(np.float32)
        uv_out = uvs[ordered_first].astype(np.float32)
    else:
        pos_out = verts.astype(np.float32)
        norm_out = norms.astype(np.float32)
        uv_out = None
        indices = flat_v

    if pos_out.shape[0] <= 65535:
        idx_out = indices.astype(np.uint16)
    else:
        idx_out = indices.astype(np.uint32)

    return pos_out, norm_out, uv_out, idx_out


def convert_obj_to_glb(
    input_path: Path,
    output_path: Path,
    target_faces: int = 30000,
    tex_size: int = 1024,
) -> None:
    obj_path, tex_path = find_obj_and_texture(input_path)
    print(f"Input OBJ: {obj_path}")
    print(f"Texture:   {tex_path}")

    ms = pymeshlab.MeshSet()
    ms.load_new_mesh(str(obj_path))
    m = ms.current_mesh()
    orig_verts, orig_faces = m.vertex_number(), m.face_number()

    if orig_faces > target_faces:
        if m.has_wedge_tex_coord():
            ms.meshing_decimation_quadric_edge_collapse_with_texture(
                targetfacenum=target_faces,
                preserveboundary=True,
                preservenormal=True,
                planarquadric=True,
                qualitythr=0.5,
            )
        else:
            ms.meshing_decimation_quadric_edge_collapse(
                targetfacenum=target_faces,
                preserveboundary=True,
                preservenormal=True,
                planarquadric=True,
            )

    ms.compute_normal_per_vertex()
    m = ms.current_mesh()

    verts = m.vertex_matrix().astype(np.float32).copy()
    norms = m.vertex_normal_matrix().astype(np.float32).copy()
    faces = m.face_matrix().astype(np.int32)
    wedge_uvs = m.wedge_tex_coord_matrix() if m.has_wedge_tex_coord() else None

    # Center X/Z around 0 and rest model bottom (feet) cleanly at Y = 0
    min_v = verts.min(axis=0)
    max_v = verts.max(axis=0)
    verts[:, 0] -= 0.5 * (min_v[0] + max_v[0])
    verts[:, 1] -= min_v[1]
    verts[:, 2] -= 0.5 * (min_v[2] + max_v[2])

    pos_out, norm_out, uv_out, idx_out = build_deduped_buffers(verts, norms, faces, wedge_uvs)
    print(
        f"Mesh: {orig_verts:,} verts / {orig_faces:,} tris -> "
        f"{pos_out.shape[0]:,} glTF verts / {idx_out.shape[0] // 3:,} tris"
    )

    bin_buf = bytearray()
    buffer_views: list[dict] = []
    accessors: list[dict] = []

    def append_bv(raw: bytes, target: int | None = None) -> int:
        pad = align4(len(bin_buf)) - len(bin_buf)
        if pad:
            bin_buf.extend(b"\x00" * pad)
        offset = len(bin_buf)
        bin_buf.extend(raw)
        bv = {"buffer": 0, "byteOffset": offset, "byteLength": len(raw)}
        if target is not None:
            bv["target"] = target
        buffer_views.append(bv)
        return len(buffer_views) - 1

    # 0: POSITION
    pos_bv = append_bv(pos_out.tobytes(), 34962)
    accessors.append(
        {
            "bufferView": pos_bv,
            "componentType": 5126,  # FLOAT
            "count": int(pos_out.shape[0]),
            "type": "VEC3",
            "min": [float(v) for v in pos_out.min(axis=0)],
            "max": [float(v) for v in pos_out.max(axis=0)],
        }
    )

    # 1: NORMAL
    norm_bv = append_bv(norm_out.tobytes(), 34962)
    accessors.append(
        {
            "bufferView": norm_bv,
            "componentType": 5126,
            "count": int(norm_out.shape[0]),
            "type": "VEC3",
        }
    )

    attributes = {"POSITION": 0, "NORMAL": 1}

    # 2: TEXCOORD_0 (optional)
    if uv_out is not None:
        uv_bv = append_bv(uv_out.tobytes(), 34962)
        accessors.append(
            {
                "bufferView": uv_bv,
                "componentType": 5126,
                "count": int(uv_out.shape[0]),
                "type": "VEC2",
            }
        )
        attributes["TEXCOORD_0"] = len(accessors) - 1

    # Indices
    idx_bv = append_bv(idx_out.tobytes(), 34963)
    idx_comp_type = 5123 if idx_out.dtype == np.uint16 else 5125  # UNSIGNED_SHORT / UNSIGNED_INT
    accessors.append(
        {
            "bufferView": idx_bv,
            "componentType": idx_comp_type,
            "count": int(idx_out.shape[0]),
            "type": "SCALAR",
        }
    )
    idx_accessor = len(accessors) - 1

    material: dict = {
        "name": "Material",
        "doubleSided": True,
        "pbrMetallicRoughness": {
            "metallicFactor": 0.05,
            "roughnessFactor": 0.78,
        },
    }

    gltf: dict = {
        "asset": {"version": "2.0", "generator": "chibi_3d convert_obj_to_glb.py"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0, "name": output_path.stem}],
        "meshes": [
            {
                "name": output_path.stem,
                "primitives": [
                    {
                        "attributes": attributes,
                        "indices": idx_accessor,
                        "material": 0,
                    }
                ],
            }
        ],
        "materials": [material],
        "accessors": accessors,
        "bufferViews": buffer_views,
        "buffers": [{"byteLength": 0}],
    }

    if tex_path is not None:
        jpg_bytes = encode_texture_jpeg(tex_path, max_size=tex_size, quality=88)
        img_bv = append_bv(jpg_bytes)
        gltf["images"] = [{"bufferView": img_bv, "mimeType": "image/jpeg", "name": tex_path.stem}]
        gltf["samplers"] = [
            {"magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497}
        ]
        gltf["textures"] = [{"sampler": 0, "source": 0}]
        material["pbrMetallicRoughness"]["baseColorTexture"] = {"index": 0}
        print(f"Embedded JPEG texture: {len(jpg_bytes):,} bytes (max {tex_size}px)")

    bin_pad = align4(len(bin_buf)) - len(bin_buf)
    if bin_pad:
        bin_buf.extend(b"\x00" * bin_pad)
    gltf["buffers"][0]["byteLength"] = len(bin_buf)

    json_bytes = json.dumps(gltf, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    json_pad = align4(len(json_bytes)) - len(json_bytes)
    if json_pad:
        json_bytes += b" " * json_pad

    output_path.parent.mkdir(parents=True, exist_ok=True)
    total_len = 12 + 8 + len(json_bytes) + 8 + len(bin_buf)
    with output_path.open("wb") as fp:
        fp.write(struct.pack("<III", GLB_MAGIC, GLB_VERSION, total_len))
        fp.write(struct.pack("<II", len(json_bytes), CHUNK_JSON))
        fp.write(json_bytes)
        fp.write(struct.pack("<II", len(bin_buf), CHUNK_BIN))
        fp.write(bin_buf)

    print(f"Wrote {output_path} ({output_path.stat().st_size / (1024 * 1024):.2f} MB)")


def main() -> None:
    parser = argparse.ArgumentParser(description="Convert .obj folder/file to optimized .glb")
    parser.add_argument("input_path", type=Path, help="Input .obj file or folder containing .obj")
    parser.add_argument("output_glb", type=Path, help="Output .glb path")
    parser.add_argument("--faces", type=int, default=30000, help="Target triangle count")
    parser.add_argument("--tex-size", type=int, default=1024, help="Max texture dimension in px")
    args = parser.parse_args()
    convert_obj_to_glb(args.input_path, args.output_glb, target_faces=args.faces, tex_size=args.tex_size)


if __name__ == "__main__":
    main()
