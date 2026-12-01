export const presetBaseUrls = [
  "https://cdn.jsdelivr.net/gh/misanoid/bafilter@filters",
  "https://raw.githubusercontent.com/misanoid/bafilter/filters",
] as const;

export const presets = { standard: "standard", strict: "strict" } as const;
export type Preset = keyof typeof presets;
