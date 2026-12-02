import type { PluginSvgIcon } from "@getpaseo/plugin";

/**
 * Ghostty terminal mark: rounded ghost silhouette with a `>_` prompt cutout.
 * Uses `currentColor` so Paseo's light/dark themes and active/muted tab states tint it cleanly.
 */
export const GHOSTTY_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none">' +
  '<path fill="currentColor" fill-rule="evenodd" clip-rule="evenodd" ' +
  'd="M12 2.5C7.306 2.5 3.5 6.306 3.5 11v9.15c0 .74.83 1.18 1.44.76l2.06-1.41a1 1 0 0 1 1.14 0l1.93 1.32a1 1 0 0 0 1.13 0l.8-.55.8.55a1 1 0 0 0 1.13 0l1.93-1.32a1 1 0 0 1 1.14 0l2.06 1.41c.61.42 1.44-.02 1.44-.76V11c0-4.694-3.806-8.5-8.5-8.5ZM7.7 9.45a.85.85 0 0 1 1.2 0l2.45 2.45a.85.85 0 0 1 0 1.2L8.9 15.55a.85.85 0 1 1-1.2-1.2L9.55 12.5 7.7 10.65a.85.85 0 0 1 0-1.2Zm5.15 4.35a.85.85 0 0 1 .85-.85h3.1a.85.85 0 1 1 0 1.7h-3.1a.85.85 0 0 1-.85-.85Z"/>' +
  "</svg>";

export const GHOSTTY_ICON: PluginSvgIcon = { svg: GHOSTTY_ICON_SVG };
