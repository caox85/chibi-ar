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
  {
    id: 'lety',
    name: 'Lety',
    subtitle: 'Figura 3D · Tapa QR AR',
    modelUrl: './models/obj/lety.glb?v=1',
    defaultScale: 0.45,
    minScale: 0.1,
    maxScale: 1.8,
    shadowSize: 1.15,
    cardTarget: './targets/lety.mind?v=1',
    cardImage: './assets/cards/lety-card.jpg?v=1',
    printableCardImage: './assets/cards/lety-qr-7cm.png?v=1',
    printableDiameterCm: 7,
    canonicalCardUrl: 'https://caox85.github.io/chibi-ar/carta.html?m=lety',
    cardScale: 0.65,
    cardRotationX: 0,
    cardCenterY: -0.95,
    cardLiftZ: 0.42,
    missTolerance: 8,
    cardBadge: 'Tapa QR AR · Figurina 3D',
    cardSubtitle:
      'Apunta la cámara de nuevo al código QR circular de la tapa (7 cm) para ver a Lety en 3D encima y moverla con la tapa.',
    cardStartLabel: '✨ Iniciar Tapa QR AR',
    cardPrompt: 'Apunta al código QR de la tapa',
    cardFoundStatus: '¡Tapa QR detectada! Mueve la tapa libremente',
    cardHint: 'Mueve la tapa QR · Arrastra para girar · Pellizca para tamaño',
  },
  {
    id: 'chibi_lety',
    name: 'Chibi Lety',
    modelUrl: './models/obj/chibi_lety.glb?v=1',
    defaultScale: 0.45,
    minScale: 0.1,
    maxScale: 1.8,
    shadowSize: 0.72,
    cardTarget: './targets/chibi_lety.mind?v=1',
    cardImage: './assets/cards/chibi_lety-card.jpg?v=1',
    cardScale: 0.45,
    cardRotationX: 0,
    cardCenterY: -0.95,
    cardLiftZ: 0.42,
    missTolerance: 8,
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
