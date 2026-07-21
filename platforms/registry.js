const PLATFORM_RULES = [
  ["skool", /(^|\.)skool\.com$/i],
  ["kajabi", /(^|\.)kajabi\.com$/i],
  ["teachable", /(^|\.)teachable\.com$/i],
  ["thinkific", /(^|\.)thinkific\.com$/i],
  ["podia", /(^|\.)podia\.com$/i],
  ["circle", /(^|\.)circle\.so$/i],
  ["learnworlds", /(^|\.)learnworlds\.com$/i]
];

export function platformFor(value) {
  try {
    const hostname = new URL(value).hostname;
    return PLATFORM_RULES.find(([, pattern]) => pattern.test(hostname))?.[0] || "generic-page";
  } catch {
    return "generic-page";
  }
}
