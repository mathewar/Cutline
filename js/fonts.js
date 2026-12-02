// Caption fonts.
//  • Bundled: open-licence (SIL OFL) fonts served from this site's own /fonts folder, so
//    captions look identical on every computer and nothing is fetched from a third party.
//    Faces are registered up front but only downloaded when first used.
//  • System: common fonts most computers already have (look varies by OS).
//  • This computer: any installed font, via the Local Font Access API (Chrome / Edge).

export const BUNDLED = [
  // id, label, CSS family, package, weights shipped, fallback
  { id: 'inter', label: 'Inter', family: 'Cutline Inter', pkg: 'inter', weights: [400, 600, 800, 900], fb: 'sans-serif', group: 'Sans' },
  { id: 'montserrat', label: 'Montserrat', family: 'Cutline Montserrat', pkg: 'montserrat', weights: [400, 600, 800, 900], fb: 'sans-serif', group: 'Sans' },
  { id: 'poppins', label: 'Poppins', family: 'Cutline Poppins', pkg: 'poppins', weights: [400, 600, 800, 900], fb: 'sans-serif', group: 'Sans' },
  { id: 'roboto-condensed', label: 'Roboto Condensed', family: 'Cutline Roboto Condensed', pkg: 'roboto-condensed', weights: [400, 600, 800, 900], fb: 'sans-serif', group: 'Sans' },
  { id: 'oswald', label: 'Oswald', family: 'Cutline Oswald', pkg: 'oswald', weights: [400, 600, 700], fb: 'sans-serif', group: 'Display' },
  { id: 'bebas-neue', label: 'Bebas Neue', family: 'Cutline Bebas Neue', pkg: 'bebas-neue', weights: [400], fb: 'sans-serif', group: 'Display' },
  { id: 'anton', label: 'Anton', family: 'Cutline Anton', pkg: 'anton', weights: [400], fb: 'sans-serif', group: 'Display' },
  { id: 'archivo-black', label: 'Archivo Black', family: 'Cutline Archivo Black', pkg: 'archivo-black', weights: [400], fb: 'sans-serif', group: 'Display' },
  { id: 'lilita-one', label: 'Lilita One', family: 'Cutline Lilita One', pkg: 'lilita-one', weights: [400], fb: 'sans-serif', group: 'Display' },
  { id: 'bangers', label: 'Bangers (comic)', family: 'Cutline Bangers', pkg: 'bangers', weights: [400], fb: 'sans-serif', group: 'Display' },
  { id: 'playfair', label: 'Playfair Display', family: 'Cutline Playfair', pkg: 'playfair-display', weights: [400, 600, 800, 900], fb: 'serif', group: 'Serif' },
  { id: 'dm-serif', label: 'DM Serif Display', family: 'Cutline DM Serif', pkg: 'dm-serif-display', weights: [400], fb: 'serif', group: 'Serif' },
  { id: 'merriweather', label: 'Merriweather', family: 'Cutline Merriweather', pkg: 'merriweather', weights: [400, 600, 800, 900], fb: 'serif', group: 'Serif' },
  { id: 'jetbrains-mono', label: 'JetBrains Mono', family: 'Cutline JetBrains Mono', pkg: 'jetbrains-mono', weights: [400, 600, 800], fb: 'monospace', group: 'Mono' },
  { id: 'permanent-marker', label: 'Permanent Marker', family: 'Cutline Permanent Marker', pkg: 'permanent-marker', weights: [400], fb: 'cursive', group: 'Hand' },
  { id: 'caveat', label: 'Caveat (handwriting)', family: 'Cutline Caveat', pkg: 'caveat', weights: [400, 600, 700], fb: 'cursive', group: 'Hand' },
  { id: 'pacifico', label: 'Pacifico (script)', family: 'Cutline Pacifico', pkg: 'pacifico', weights: [400], fb: 'cursive', group: 'Hand' },
  { id: 'lobster', label: 'Lobster (script)', family: 'Cutline Lobster', pkg: 'lobster', weights: [400], fb: 'cursive', group: 'Hand' },
];

export const SYSTEM = [
  { id: 'system', label: 'System Sans', css: 'system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif' },
  { id: 'helvetica', label: 'Helvetica / Arial', css: '"Helvetica Neue", Helvetica, Arial, sans-serif' },
  { id: 'impact', label: 'Impact', css: 'Impact, "Haettenschweiler", "Arial Narrow Bold", sans-serif' },
  { id: 'arialblack', label: 'Arial Black', css: '"Arial Black", "Arial Bold", Gadget, sans-serif' },
  { id: 'georgia', label: 'Georgia', css: 'Georgia, "Times New Roman", serif' },
  { id: 'palatino', label: 'Palatino', css: '"Palatino Linotype", Palatino, "Book Antiqua", serif' },
  { id: 'mono', label: 'Monospace', css: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace' },
  { id: 'trebuchet', label: 'Trebuchet', css: '"Trebuchet MS", "Lucida Grande", sans-serif' },
  { id: 'comic', label: 'Comic Sans', css: '"Comic Sans MS", "Comic Neue", "Chalkboard SE", cursive' },
];

export const fontFile = (f, w) => `fonts/${f.pkg}-latin-${w}-normal.woff2`;

let registered = false;
export function registerBundledFonts() {
  if (registered || !('FontFace' in window)) return;
  registered = true;
  for (const f of BUNDLED) {
    for (const w of f.weights) {
      document.fonts.add(new FontFace(f.family, `url(${fontFile(f, w)}) format("woff2")`, { weight: String(w), display: 'block' }));
    }
  }
}

const quote = (name) => `"${name.replace(/["\\]/g, '')}"`;

/** The CSS font-family list for a style's font id. */
export function fontCss(id) {
  if (id?.startsWith('local:')) return `${quote(id.slice(6))}, system-ui, sans-serif`;
  const b = BUNDLED.find(f => f.id === id);
  if (b) return `${quote(b.family)}, ${b.fb}`;
  return (SYSTEM.find(f => f.id === id) || SYSTEM[0]).css;
}

/** Nearest weight the font actually ships, so single-weight display fonts aren't fake-bolded. */
export function effectiveWeight(id, w) {
  const b = BUNDLED.find(f => f.id === id);
  if (!b) return w;
  return b.weights.reduce((best, x) => Math.abs(x - w) < Math.abs(best - w) ? x : best, b.weights[0]);
}

export function fontLabel(id) {
  if (id?.startsWith('local:')) return id.slice(6);
  return (BUNDLED.find(f => f.id === id) || SYSTEM.find(f => f.id === id) || SYSTEM[0]).label;
}

/** Make sure the font is downloaded and usable on a canvas before drawing with it. */
export async function ensureFont(id, weight) {
  if (!document.fonts?.load) return;
  const w = effectiveWeight(id, weight);
  try { await document.fonts.load(`${w} 48px ${fontCss(id)}`, 'Cutline Ag'); } catch { /* fall back silently */ }
}

export const canUseLocalFonts = () => 'queryLocalFonts' in window;

/** Installed font families (asks the user's permission the first time). */
export async function listLocalFamilies() {
  const fonts = await window.queryLocalFonts();
  return [...new Set(fonts.map(f => f.family))].sort((a, b) => a.localeCompare(b));
}
