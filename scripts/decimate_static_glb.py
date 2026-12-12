"""Decimate a static textured GLB mesh and re-encode its PBR textures as JPEGs."""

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

COMPONENT_DTYPES: dict[int, np.dtype] = {
    5120: np.dtype(np.int8),
    5121: np.dtype(np.uint8),
    5122: np.dtype(np.int16),
    5123: np.dtype(np.uint16),
    5125: np.dtype(np.uint32),
    5126: np.dtype(np.float32),
}

TYPE_COUNTS: dict[str, int] = {
    "SCALAR": 1,
    "VEC2": 2,
    "VEC3": 3,
    "VEC4": 4,
}


def align4(value: int) -> int:
    return (value + 3) & ~3


def parse_glb(input_path: Path) -> tuple[dict, bytes]:
    with input_path.open("rb") as fp:
        header = fp.read(12)
        if len(header) < 12:
            raise ValueError(f"File too small to be GLB: {input_path}")
        magic, version, _ = struct.unpack("<III", header)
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

    return gltf, bin_data


def read_accessor(gltf: dict, bin_data: bytes, accessor_idx: int) -> np.ndarray:
    acc = gltf["accessors"][accessor_idx]
    bv = gltf["bufferViews"][acc["bufferView"]]
    dtype = COMPONENT_DTYPES[acc["componentType"]].newbyteorder("<")
    n_comp = TYPE_COUNTS[acc["type"]]
    count = int(acc["count"])
    bv_offset = int(bv.get("byteOffset", 0))
    acc_offset = int(acc.get("byteOffset", 0))
    start = bv_offset + acc_offset
    stride = int(bv.get("byteStride", 0))
    elem_bytes = dtype.itemsize * n_comp

    if stride == 0 or stride == elem_bytes:
        arr = np.frombuffer(bin_data, dtype=dtype, count=count * n_comp, offset=start)
        arr = arr.reshape(count, n_comp) if n_comp > 1 else arr.reshape(count)
        return arr.copy()

    # Strided bufferView
    out = np.empty((count, n_comp) if n_comp > 1 else (count,), dtype=dtype)
    for i in range(count):
        pos = start + i * stride
        out[i] = np.frombuffer(bin_data, dtype=dtype, count=n_comp, offset=pos)
    return out


def encode_image_jpeg(raw_bytes: bytes, max_size: int, quality: int) -> bytes:
    with Image.open(io.BytesIO(raw_bytes)) as im:
        if im.mode != "RGB":
            im = im.convert("RGB")
        w, h = im.size
        if max(w, h) > max_size:
            scale = max_size / max(w, h)
            im = im.resize((round(w * scale), round(h * scale)), Image.Resampling.LANCZOS)
        out = io.BytesIO()
        im.save(out, format="JPEG", quality=quality, optimize=True)
        return out.getvalue()


def classify_image_roles(gltf: dict) -> dict[int, tuple[int, int, str]]:
    """Map image index -> (max_dim, jpeg_quality, role_label)."""
    textures = gltf.get("textures", [])
    roles: dict[int, tuple[int, int, str]] = {}

    def set_role(tex_info: dict | None, max_dim: int, quality: int, label: str) -> None:
        if not tex_info or "index" not in tex_info:
            return
        tex_idx = tex_info["index"]
        if tex_idx < len(textures):
            img_idx = textures[tex_idx].get("source")
            if img_idx is not None:
                roles[img_idx] = (max_dim, quality, label)

    for mat in gltf.get("materials", []):
        pbr = mat.get("pbrMetallicRoughness", {})
        set_role(pbr.get("baseColorTexture"), 1024, 88, "baseColor")
        set_role(mat.get("normalTexture"), 1024, 92, "normal")
        set_role(pbr.get("metallicRoughnessTexture"), 512, 88, "metallicRoughness")
        set_role(mat.get("occlusionTexture"), 512, 88, "occlusion")
        set_role(mat.get("emissiveTexture"), 512, 88, "emissive")

    return roles


def build_deduped_buffers(
    verts: np.ndarray,
    norms: np.ndarray,
    faces: np.ndarray,
    wedge_uvs: np.ndarray | None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray | None, np.ndarray]:
    """Deduplicate (vertex_idx, quantized_uv) pairs without flipping glTF V."""
    num_faces = faces.shape[0]
    flat_v = faces.reshape(-1)

    if wedge_uvs is not None and wedge_uvs.size > 0:
        # Wedge UVs are already in glTF top-left V coordinates; do NOT flip 1.0 - v.
        uvs = np.clip(wedge_uvs.reshape(num_faces * 3, 2).astype(np.float32), 0.0, 1.0)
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


def decimate_static_glb(
    input_path: Path,
    output_path: Path,
    target_faces: int = 30000,
) -> None:
    gltf, bin_data = parse_glb(input_path)

    meshes = gltf.get("meshes", [])
    if not meshes or not meshes[0].get("primitives"):
        raise ValueError(f"No mesh primitives found in {input_path}")
    prim = meshes[0]["primitives"][0]
    attrs = prim["attributes"]

    pos = read_accessor(gltf, bin_data, attrs["POSITION"]).astype(np.float64)
    if "TEXCOORD_0" in attrs:
        uv = read_accessor(gltf, bin_data, attrs["TEXCOORD_0"]).astype(np.float64)
    else:
        uv = None
    if "indices" in prim:
        indices = read_accessor(gltf, bin_data, prim["indices"]).astype(np.int32)
    else:
        indices = np.arange(pos.shape[0], dtype=np.int32)
    faces = indices.reshape(-1, 3)

    orig_verts = pos.shape[0]
    orig_faces = faces.shape[0]

    ms = pymeshlab.MeshSet()
    if uv is not None:
        mesh = pymeshlab.Mesh(vertex_matrix=pos, face_matrix=faces, v_tex_coords_matrix=uv)
        ms.add_mesh(mesh)
        ms.compute_texcoord_transfer_vertex_to_wedge()
        # Weld glTF UV-seam vertex splits while keeping wedge UVs intact so decimation
        # can collapse across UV seams cleanly instead of treating them as open boundaries.
        ms.meshing_merge_close_vertices(threshold=pymeshlab.PercentageValue(0.0))
    else:
        mesh = pymeshlab.Mesh(vertex_matrix=pos, face_matrix=faces)
        ms.add_mesh(mesh)
        ms.meshing_merge_close_vertices(threshold=pymeshlab.PercentageValue(0.0))

    if orig_faces > target_faces:
        if ms.current_mesh().has_wedge_tex_coord():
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
    dec_faces = m.face_matrix().astype(np.int32)
    wedge_uvs = m.wedge_tex_coord_matrix() if m.has_wedge_tex_coord() else None

    # Center X/Z around 0 and shift Y so min_y == 0.0 (feet squarely on floor/card).
    min_v = verts.min(axis=0)
    max_v = verts.max(axis=0)
    verts[:, 0] -= np.float32(0.5 * (min_v[0] + max_v[0]))
    verts[:, 1] -= np.float32(min_v[1])
    verts[:, 2] -= np.float32(0.5 * (min_v[2] + max_v[2]))

    pos_out, norm_out, uv_out, idx_out = build_deduped_buffers(
        verts, norms, dec_faces, wedge_uvs
    )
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
        bv: dict = {"buffer": 0, "byteOffset": offset, "byteLength": len(raw)}
        if target is not None:
            bv["target"] = target
        buffer_views.append(bv)
        return len(buffer_views) - 1

    # 0: POSITION
    pos_bv = append_bv(pos_out.tobytes(), 34962)
    accessors.append(
        {
            "bufferView": pos_bv,
            "componentType": 5126,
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

    out_attrs: dict[str, int] = {"POSITION": 0, "NORMAL": 1}

    # 2: TEXCOORD_0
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
        out_attrs["TEXCOORD_0"] = len(accessors) - 1

    # Indices
    idx_bv = append_bv(idx_out.tobytes(), 34963)
    idx_comp_type = 5123 if idx_out.dtype == np.uint16 else 5125
    accessors.append(
        {
            "bufferView": idx_bv,
            "componentType": idx_comp_type,
            "count": int(idx_out.shape[0]),
            "type": "SCALAR",
        }
    )
    idx_accessor = len(accessors) - 1

    # Preserve material & PBR properties
    src_mats = gltf.get("materials", [])
    src_mat = src_mats[prim.get("material", 0)] if src_mats else {}
    src_pbr = src_mat.get("pbrMetallicRoughness", {})

    out_pbr: dict = {
        "metallicFactor": float(src_pbr.get("metallicFactor", 1.0)),
        "roughnessFactor": float(src_pbr.get("roughnessFactor", 1.0)),
    }
    if "baseColorFactor" in src_pbr:
        out_pbr["baseColorFactor"] = [float(x) for x in src_pbr["baseColorFactor"]]
    if "baseColorTexture" in src_pbr:
        out_pbr["baseColorTexture"] = dict(src_pbr["baseColorTexture"])
    if "metallicRoughnessTexture" in src_pbr:
        out_pbr["metallicRoughnessTexture"] = dict(src_pbr["metallicRoughnessTexture"])

    out_mat: dict = {
        "doubleSided": True,
        "pbrMetallicRoughness": out_pbr,
    }
    if "name" in src_mat:
        out_mat["name"] = src_mat["name"]
    if "normalTexture" in src_mat:
        out_mat["normalTexture"] = dict(src_mat["normalTexture"])
    if "occlusionTexture" in src_mat:
        out_mat["occlusionTexture"] = dict(src_mat["occlusionTexture"])
    if "emissiveTexture" in src_mat:
        out_mat["emissiveTexture"] = dict(src_mat["emissiveTexture"])
    if "alphaMode" in src_mat:
        out_mat["alphaMode"] = src_mat["alphaMode"]

    out_gltf: dict = {
        "asset": {"version": "2.0", "generator": "chibi_3d decimate_static_glb.py"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0, "name": output_path.stem}],
        "meshes": [
            {
                "name": output_path.stem,
                "primitives": [
                    {
                        "attributes": out_attrs,
                        "indices": idx_accessor,
                        "material": 0,
                        "mode": 4,
                    }
                ],
            }
        ],
        "materials": [out_mat],
        "accessors": accessors,
        "bufferViews": buffer_views,
        "buffers": [{"byteLength": 0}],
    }

    # Re-encode all embedded images as JPEG according to their PBR role
    src_images = gltf.get("images", [])
    if src_images:
        image_roles = classify_image_roles(gltf)
        out_images: list[dict] = []
        for img_idx, img in enumerate(src_images):
            if "bufferView" not in img:
                raise ValueError(f"Image {img_idx} does not use a bufferView")
            src_bv = gltf["bufferViews"][img["bufferView"]]
            off = int(src_bv.get("byteOffset", 0))
            length = int(src_bv["byteLength"])
            raw_bytes = bin_data[off : off + length]

            max_dim, quality, label = image_roles.get(img_idx, (1024, 88, "other"))
            jpg_bytes = encode_image_jpeg(raw_bytes, max_size=max_dim, quality=quality)
            img_bv = append_bv(jpg_bytes)
            img_entry: dict = {"bufferView": img_bv, "mimeType": "image/jpeg"}
            if "name" in img:
                img_entry["name"] = img["name"]
            out_images.append(img_entry)
            print(
                f"Image[{img_idx}] ({label}): {length:,} B -> {len(jpg_bytes):,} B "
                f"(max {max_dim}px JPEG q={quality})"
            )

        out_gltf["images"] = out_images
        if gltf.get("samplers"):
            out_gltf["samplers"] = gltf["samplers"]
        else:
            out_gltf["samplers"] = [
                {"magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497}
            ]
        if gltf.get("textures"):
            out_gltf["textures"] = gltf["textures"]
        else:
            out_gltf["textures"] = [
                {"sampler": 0, "source": i} for i in range(len(out_images))
            ]

    bin_pad = align4(len(bin_buf)) - len(bin_buf)
    if bin_pad:
        bin_buf.extend(b"\x00" * bin_pad)
    out_gltf["buffers"][0]["byteLength"] = len(bin_buf)

    json_bytes = json.dumps(out_gltf, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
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

    size_bytes = output_path.stat().st_size
    print(f"Wrote {output_path} ({size_bytes:,} bytes / {size_bytes / (1024 * 1024):.2f} MB)")


def main() -> None:
    parser = argparse.ArgumentParser(description="Decimate a static textured GLB and compress textures")
    parser.add_argument("input_glb", type=Path, help="Input .glb path")
    parser.add_argument("output_glb", type=Path, help="Output .glb path")
    parser.add_argument("--faces", type=int, default=30000, help="Target triangle count")
    args = parser.parse_args()
    decimate_static_glb(args.input_glb, args.output_glb, target_faces=args.faces)


if __name__ == "__main__":
    main()
