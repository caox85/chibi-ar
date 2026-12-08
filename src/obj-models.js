/**
 * Registry of static 3D models (converted from .obj to optimized .glb).
 * Each model is accessed solely via its QR URL parameter (`?m=<id>`).
 */
export const OBJ_MODELS = [
  {
    id: 'oscar',
    name: 'Oscar',
    modelUrl: './models/obj/oscar.glb?v=1',
    defaultScale: 0.45,
    minScale: 0.1,
    maxScale: 1.8,
    shadowSize: 1.15,
    cardTarget: './targets/oscar.mind?v=1',
    cardImage: './assets/cards/oscar-card.jpg?v=1',
    cardScale: 0.65,
  },
];

/**
 * Resolves a static model entry from URL query parameters (`?m=<id>` or `?p=<id>`).
 * Returns OBJ_MODELS[0] when no parameter is provided, or null if unknown.
 */
export function resolveObjModelFromURL(search = window.location.search) {
  const params = new URLSearchParams(search);
  const raw = (params.get('m') ?? params.get('p') ?? '').trim().toLowerCase();
  if (!raw) {
    return OBJ_MODELS[0];
  }
  return OBJ_MODELS.find((entry) => entry.id.toLowerCase() === raw) || null;
}
