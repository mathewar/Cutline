// Caption style model, presets, and cookie persistence. Fonts live in fonts.js.

export const DEFAULT_STYLE = {
  font: 'inter',
  size: 6,            // % of video height
  weight: 800,
  uppercase: false,
  color: '#ffffff',
  strokeColor: '#000000',
  edgeAuto: true,     // outline/box colour = automatic opposite of the text colour
  stroke: 14,         // outline width, % of font size
  shadow: 'soft',     // none | soft | hard
  raised: false,      // offset 3-D extrusion
  raisedDepth: 6,     // % of font size
  raisedAngle: 45,    // direction the extrusion falls: 0 = right, 90 = down, 45 = down-right
  box: 'none',        // none | box | band
  boxOpacity: 55,     // %
  position: 'bottom', // bottom | middle | top
  margin: 8,          // % of height from the edge
  align: 'center',
  maxWidth: 84,       // % of width
  lineHeight: 1.15,
  fade: true,
  anim: 'none',       // none | pop | slide | words | karaoke
  hlColor: '#ffd60a', // highlight colour for 'karaoke'
};

export const PRESETS = {
  clean:   { ...DEFAULT_STYLE },
  outline: { ...DEFAULT_STYLE, font: 'archivo-black', stroke: 22, shadow: 'none', uppercase: true },
  raised:  { ...DEFAULT_STYLE, font: 'anton', weight: 400, raised: true, raisedDepth: 8, stroke: 8, shadow: 'hard', uppercase: true, size: 7.5 },
  boxed:   { ...DEFAULT_STYLE, box: 'box', stroke: 0, shadow: 'none', weight: 600, size: 5 },
  band:    { ...DEFAULT_STYLE, box: 'band', stroke: 0, shadow: 'none', weight: 600, size: 5, boxOpacity: 62, margin: 6 },
};

const COOKIE = 'cutline_style';

export function loadStyle() {
  try {
    const m = document.cookie.split('; ').find(c => c.startsWith(COOKIE + '='));
    if (!m) return { ...DEFAULT_STYLE };
    const saved = JSON.parse(decodeURIComponent(m.slice(COOKIE.length + 1)));
    delete saved.autoContrast; // removed option
    return { ...DEFAULT_STYLE, ...saved };
  } catch { return { ...DEFAULT_STYLE }; }
}

export function saveStyle(style) {
  // Only store what differs from defaults to keep the cookie small.
  const diff = {};
  for (const k of Object.keys(style)) if (style[k] !== DEFAULT_STYLE[k]) diff[k] = style[k];
  const v = encodeURIComponent(JSON.stringify(diff));
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${COOKIE}=${v}; Max-Age=${60 * 60 * 24 * 365}; Path=/; SameSite=Lax${secure}`;
}

