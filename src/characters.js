/**
 * Central registry of WebAR characters.
 * Each character is accessed solely via its QR URL parameter (`?p=<id>`).
 */
export const CHARACTERS = [
  {
    id: 'host',
    name: 'Cartoon Host',
    modelUrl: './models/chibi.glb?v=3',
    defaultScale: 0.45,
    minScale: 0.15,
    maxScale: 1.2,
    shadowSize: 1.15,
  },
  {
    id: 'friend',
    name: 'Little Friend',
    modelUrl: './models/friend.glb?v=1',
    defaultScale: 0.28,
    minScale: 0.1,
    maxScale: 0.85,
    shadowSize: 1.6,
  },
  {
    id: 'abe',
    name: 'Abe',
    modelUrl: './models/abe.glb?v=1',
    defaultScale: 0.27,
    minScale: 0.1,
    maxScale: 0.85,
    shadowSize: 1.75,
    landingImage: './assets/abe-bg.jpg?v=1',
    minimalLanding: true,
  },
];

/**
 * Resolves a character entry from URL query parameters (`?p=<id>` or `?c=<id>`).
 * Returns CHARACTERS[0] when no parameter is provided, or null if unknown.
 */
export function resolveCharacterFromURL(search = window.location.search) {
  const params = new URLSearchParams(search);
  const raw = (params.get('p') ?? params.get('c') ?? '').trim().toLowerCase();
  if (!raw) {
    return CHARACTERS[0];
  }
  return CHARACTERS.find((entry) => entry.id.toLowerCase() === raw) || null;
}
