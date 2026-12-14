import { CARD_CHEATSHEET_EN, CARD_CHEATSHEET_ZH } from "./cheatsheet.ts";
import { CARD_GUIDE_EN, CARD_GUIDE_ZH } from "./guide.ts";

export { CARD_CHEATSHEET_EN, CARD_CHEATSHEET_ZH } from "./cheatsheet.ts";
export { CARD_GUIDE_EN, CARD_GUIDE_ZH } from "./guide.ts";

export type CardPromptLocale = "en" | "zh";

/** Returns the concise system-prompt card cheatsheet in the requested language. */
export function getCardCheatsheet(locale: CardPromptLocale = "en"): string {
  return locale === "zh" ? CARD_CHEATSHEET_ZH : CARD_CHEATSHEET_EN;
}

/** Returns the complete inline card authoring guide in the requested language. */
export function getCardGuide(locale: CardPromptLocale = "en"): string {
  return locale === "zh" ? CARD_GUIDE_ZH : CARD_GUIDE_EN;
}
