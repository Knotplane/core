/**
 * Read a text color and its actual opaque surface from a rendered page.
 * Gradients and translucent surfaces require pixel compositing, so callers
 * receive an explicit failure instead of a misleading WCAG ratio.
 */
export async function opaqueTextPair(locator) {
  return locator.evaluate((element) => {
    const parseColor = (value) => {
      const channels = (value.match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
      if (channels.length < 3) throw new Error(`Unsupported computed color: ${value}`);
      return { rgb: channels.slice(0, 3), alpha: channels[3] ?? 1 };
    };
    const foreground = parseColor(getComputedStyle(element).color);
    if (foreground.alpha !== 1) throw new Error("Text has a translucent foreground and needs compositing");

    let current = element;
    while (current) {
      const style = getComputedStyle(current);
      if (style.backgroundImage !== "none") throw new Error("Text surface uses a background image and needs compositing");
      const background = parseColor(style.backgroundColor);
      if (background.alpha === 0) {
        current = current.parentElement;
        continue;
      }
      if (background.alpha !== 1) throw new Error("Text surface is translucent and needs compositing");
      return { foreground: foreground.rgb, background: background.rgb };
    }
    throw new Error("No opaque surface found for text");
  });
}

export function contrastRatio(foreground, background) {
  const srgb = (channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const luminance = (color) => 0.2126 * srgb(color[0]) + 0.7152 * srgb(color[1]) + 0.0722 * srgb(color[2]);
  const [lighter, darker] = [luminance(foreground), luminance(background)].sort((left, right) => right - left);
  return (lighter + 0.05) / (darker + 0.05);
}
