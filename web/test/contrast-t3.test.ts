import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../..");
const styles = readFileSync(path.join(root, "web/src/styles.css"), "utf8");
const pluginsCss = readFileSync(path.join(root, "web/src/components/plugins.css"), "utf8");

type RGB = { r: number; g: number; b: number };

function parseHex(s: string): RGB {
  const clean = s.trim();
  const full = /^#[0-9a-f]{3}$/i.test(clean)
    ? `#${clean[1]}${clean[1]}${clean[2]}${clean[2]}${clean[3]}${clean[3]}`
    : clean;
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(full);
  if (!m) throw new Error(`Unsupported color token: ${s}`);
  return { r: parseInt(m[1]!, 16), g: parseInt(m[2]!, 16), b: parseInt(m[3]!, 16) };
}

function mix(fg: RGB, bg: RGB, weight: number): RGB {
  return {
    r: Math.round(fg.r * weight + bg.r * (1 - weight)),
    g: Math.round(fg.g * weight + bg.g * (1 - weight)),
    b: Math.round(fg.b * weight + bg.b * (1 - weight)),
  };
}

function luminance(c: RGB): number {
  const ch = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b);
}

function contrastRatio(a: RGB, b: RGB): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

function stripCommentsAndMedia(css: string): string {
  const noComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  let out = "";
  let i = 0;
  while (i < noComments.length) {
    const idx = noComments.indexOf("@media", i);
    if (idx === -1) {
      out += noComments.slice(i);
      break;
    }
    out += noComments.slice(i, idx);
    const open = noComments.indexOf("{", idx);
    if (open === -1) break;
    let depth = 1;
    let j = open + 1;
    while (j < noComments.length && depth > 0) {
      if (noComments[j] === "{") depth++;
      else if (noComments[j] === "}") depth--;
      j++;
    }
    i = j;
  }
  return out;
}

const noMedia = stripCommentsAndMedia(styles);

type RuleEntry = {
  selector: string;
  specificity: number; // (ids * 10000) + (classes/attrs/pseudos * 100) + elements
  order: number;
  decls: Record<string, string>;
};

const ROOT_RULE_SELECTORS = new Set<string>([
  ":root",
  ".dark",
  "html.dark",
  'html[data-palette="ocean"]',
  'html[data-palette="forest"]',
  'html[data-palette="dusk"]',
  'html[data-palette="rose"]',
  'html.dark[data-palette="ocean"]',
  'html.dark[data-palette="forest"]',
  'html.dark[data-palette="dusk"]',
  'html.dark[data-palette="rose"]',
]);

function selectorSpecificity(sel: string): number {
  if (sel === ":root" || sel === ".dark") return 100; // (0,1,0)
  if (sel === "html.dark") return 101; // (0,1,1)
  if (/^html\[data-palette="[^"]+"\]$/.test(sel)) return 101; // (0,1,1)
  if (/^html\.dark\[data-palette="[^"]+"\]$/.test(sel)) return 201; // (0,2,1)
  throw new Error(`Unexpected selector: ${sel}`);
}

function parseRootRules(): RuleEntry[] {
  const entries: RuleEntry[] = [];
  let order = 0;
  const re = /(?:^|\n)([^\n{]+?)\s*\{([^{}]*)\}/g;
  for (const m of noMedia.matchAll(re)) {
    const sel = m[1]!.trim();
    if (!ROOT_RULE_SELECTORS.has(sel)) continue;
    const decls: Record<string, string> = {};
    for (const line of m[2]!.split("\n")) {
      const h = /^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/.exec(line);
      if (h) decls[h[1]!.slice(2)] = h[2]!.trim();
    }
    if (Object.keys(decls).length > 0) {
      entries.push({
        selector: sel,
        specificity: selectorSpecificity(sel),
        order: order++,
        decls,
      });
    }
  }
  return entries;
}

const ALL_ROOT_RULES = parseRootRules();

function matchingSelectors(palette: string, dark: boolean): Set<string> {
  const s = new Set<string>([":root"]);
  if (palette !== "default") s.add(`html[data-palette="${palette}"]`);
  if (dark) {
    s.add(".dark");
    s.add("html.dark");
    if (palette !== "default") s.add(`html.dark[data-palette="${palette}"]`);
  }
  return s;
}

/** Strict CSS cascade by (specificity, source order) matching real browser behavior. */
function resolveCascade(palette: string, dark: boolean): Record<string, string> {
  const match = matchingSelectors(palette, dark);
  const winning: Record<string, { value: string; spec: number; order: number }> = {};
  for (const rule of ALL_ROOT_RULES) {
    if (!match.has(rule.selector)) continue;
    for (const [k, v] of Object.entries(rule.decls)) {
      const prev = winning[k];
      if (!prev || rule.specificity > prev.spec || (rule.specificity === prev.spec && rule.order >= prev.order)) {
        winning[k] = { value: v, spec: rule.specificity, order: rule.order };
      }
    }
  }
  return Object.fromEntries(Object.entries(winning).map(([k, w]) => [k, w.value]));
}

function resolveVar(val: string, vars: Record<string, string>, seen = new Set<string>()): string {
  const m = /^var\(--([a-z0-9-]+)\)$/.exec(val.trim());
  if (!m) return val;
  const key = m[1]!;
  if (seen.has(key) || !(key in vars)) throw new Error(`Cannot resolve var(--${key})`);
  seen.add(key);
  return resolveVar(vars[key]!, vars, seen);
}

function evalColor(expr: string, vars: Record<string, string>): RGB {
  const trimmed = expr.trim();
  if (/^var\(--/.test(trimmed)) return evalColor(resolveVar(trimmed, vars), vars);
  const mixMatch = /^color-mix\(\s*in\s+srgb\s*,\s*(.+?)\s+([\d.]+)%\s*,\s*(.+?)\s*\)$/.exec(trimmed);
  if (mixMatch) {
    const a = evalColor(mixMatch[1]!, vars);
    const weight = parseFloat(mixMatch[2]!) / 100;
    const b = evalColor(mixMatch[3]!, vars);
    return mix(a, b, weight);
  }
  return parseHex(trimmed);
}

function parseRuleColor(selector: string): string {
  const re = /(?:^|\n)([^{}]+?)\s*\{([^{}]*)\}/g;
  for (const m of noMedia.matchAll(re)) {
    const selectors = m[1]!.split(",").map((s) => s.replace(/\s+/g, " ").trim());
    if (!selectors.includes(selector)) continue;
    const cm = /(?:^|[\s;])color\s*:\s*([^;]+);/.exec(m[2]!);
    if (cm) return cm[1]!.trim();
  }
  throw new Error(`Missing CSS rule for ${selector}`);
}

const PALETTE_IDS = ["default", "ocean", "forest", "dusk", "rose"] as const;
const SURFACES = ["bg", "side", "panel", "field", "bubble", "card", "sel", "seg-thumb", "stage"] as const;
const DERIVED_TEXT_TOKENS = ["accent-text", "ok-text", "danger-text", "warn-text", "live-text"] as const;
const DARK_HLJS_SELECTORS = [
  ".dark .hljs-comment",
  ".dark .hljs-keyword",
  ".dark .hljs-string",
  ".dark .hljs-deletion",
  ".dark .hljs-number",
  ".dark .hljs-title",
  ".dark .hljs-type",
] as const;

describe("T3 readability, contrast, typography, and accessibility media preferences", () => {
  it("keeps dark derived tokens isolated from light palette overrides (B1 cascade guard)", () => {
    const derivedBlockRules = ALL_ROOT_RULES.filter((r) => !("bg" in r.decls));
    const lightDefault = resolveCascade("default", false);

    for (const name of PALETTE_IDS) {
      if (name === "default") continue;
      const lightSel = `html[data-palette="${name}"]`;
      const darkSel = `html.dark[data-palette="${name}"]`;
      const lightDerivedKeys = new Set(
        derivedBlockRules.filter((r) => r.selector === lightSel).flatMap((r) => Object.keys(r.decls)),
      );
      const darkDerivedKeys = new Set(
        derivedBlockRules.filter((r) => r.selector === darkSel).flatMap((r) => Object.keys(r.decls)),
      );

      for (const key of lightDerivedKeys) {
        expect(
          darkDerivedKeys.has(key),
          `${darkSel} must explicitly override --${key} because ${lightSel} overrides it`,
        ).toBe(true);
      }

      const lightV = resolveCascade(name, false);
      const darkV = resolveCascade(name, true);
      for (const token of DERIVED_TEXT_TOKENS) {
        expect(
          darkV[token],
          `${name}-D --${token} must not fall back to light ${name}-L value`,
        ).not.toBe(lightV[token]);
        expect(
          darkV[token],
          `${name}-D --${token} must not fall back to light default value`,
        ).not.toBe(lightDefault[token]);
      }
    }
  });

  it("meets >= 4.5:1 across all 10 theme variants using real CSS specificity cascade", () => {
    const failures: string[] = [];

    for (const name of PALETTE_IDS) {
      for (const dark of [false, true] as const) {
        const mode = dark ? "D" : "L";
        const key = `${name}-${mode}`;
        const v = resolveCascade(name, dark);
        const surf: Record<string, RGB> = {};
        for (const s of SURFACES) surf[s] = evalColor(v[s]!, v);
        surf.ask = mix(evalColor(v.accent!, v), surf.bg!, dark ? 0.105 : 0.075);
        surf.errField = mix(evalColor(v.danger!, v), surf.field!, 0.1);
        surf.errCard = mix(evalColor(v.danger!, v), surf.card!, 0.1);
        surf.stopBubble = mix(evalColor(v.danger!, v), surf.bubble!, 0.12);
        surf.liveField = mix(evalColor(v.live!, v), surf.field!, 0.15);
        surf.codeBubble = mix(evalColor(v.text!, v), surf.bubble!, 0.04);

        const assertMin = (label: string, fg: RGB, bgKeys: string[], threshold = 4.5) => {
          for (const bgKey of bgKeys) {
            const r = contrastRatio(fg, surf[bgKey]!);
            if (r < threshold) {
              failures.push(`${key} ${label} on ${bgKey} = ${r.toFixed(2)}`);
            }
          }
        };

        assertMin("text", evalColor(v.text!, v), [...SURFACES]);
        assertMin("text2", evalColor(v.text2!, v), [...SURFACES, "ask", "errField"]);
        assertMin("text3", evalColor(v.text3!, v), [...SURFACES, "ask"]);
        assertMin("accent-text", evalColor(v["accent-text"]!, v), [...SURFACES, "ask"]);
        assertMin("ok-text", evalColor(v["ok-text"]!, v), [...SURFACES]);
        assertMin("danger-text", evalColor(v["danger-text"]!, v), [...SURFACES, "errField", "errCard", "stopBubble"]);
        assertMin("warn-text", evalColor(v["warn-text"]!, v), [...SURFACES]);
        assertMin("live-text", evalColor(v["live-text"]!, v), [...SURFACES, "liveField"]);

        const badgeA = contrastRatio(evalColor(v["badge-accent-fg"]!, v), evalColor(v["badge-accent-bg"]!, v));
        const badgeO = contrastRatio(evalColor(v["badge-ok-fg"]!, v), evalColor(v.ok!, v));
        if (badgeA < 4.5) failures.push(`${key} badge-accent = ${badgeA.toFixed(2)}`);
        if (badgeO < 4.5) failures.push(`${key} badge-ok = ${badgeO.toFixed(2)}`);

        const dangerBtnBg = dark ? mix(evalColor(v.danger!, v), parseHex("#000000"), 0.76) : evalColor(v.danger!, v);
        const dangerBtn = contrastRatio(parseHex("#ffffff"), dangerBtnBg);
        if (dangerBtn < 4.5) failures.push(`${key} danger-btn = ${dangerBtn.toFixed(2)}`);

        if (!dark) {
          for (const tk of ["hljs-comment", "hljs-keyword", "hljs-string", "hljs-deletion", "hljs-number", "hljs-title", "hljs-type"]) {
            assertMin(tk, evalColor(v[tk]!, v), ["codeBubble"]);
          }
        } else {
          for (const sel of DARK_HLJS_SELECTORS) {
            const rawColor = parseRuleColor(sel);
            const fg = evalColor(rawColor, v);
            const r = contrastRatio(fg, surf.codeBubble!);
            if (r < 4.5) failures.push(`${key} ${sel} (${rawColor}) = ${r.toFixed(2)}`);
          }
        }
      }
    }

    expect(failures).toEqual([]);
  });

  it("keeps file type tile icons readable at >= 4.5:1 in light and dark modes", () => {
    const baseFg = parseHex(parseRuleColor(".run-ft"));
    const lightOtherFg = parseHex(parseRuleColor(".run-ft.other"));
    const darkOtherFg = parseHex(parseRuleColor(".dark .run-ft.other"));

    for (const [mode, dark, otherFg] of [
      ["L", false, lightOtherFg],
      ["D", true, darkOtherFg],
    ] as const) {
      const v = resolveCascade("default", dark);
      for (const kind of ["doc", "table", "code", "img", "other"] as const) {
        const bg = evalColor(v[`ft-${kind}`]!, v);
        const fg = kind === "other" ? otherFg : baseFg;
        expect(contrastRatio(fg, bg), `${mode} ft-${kind}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("removes literal px font declarations from styles.css and plugins.css", () => {
    for (const [file, css] of [["styles.css", styles], ["plugins.css", pluginsCss]] as const) {
      const hits = css
        .split("\n")
        .map((line, idx) => ({ line, idx: idx + 1 }))
        .filter(({ line }) => /font-size:\s*[0-9.]+px|font:\s*[^;]*[0-9.]+px/.test(line));
      expect(hits, file).toEqual([]);
    }
  });

  it("defines reduced-transparency, increased-contrast (including dark overrides), and stops spin under reduced motion", () => {
    const contrastBlock = styles.slice(styles.indexOf("@media (prefers-contrast: more)"));
    expect(contrastBlock).toContain(".dark .mtabs");
    expect(contrastBlock).toContain(".dark .ccap-pill");

    const rtBlock = styles.slice(styles.indexOf("@media (prefers-reduced-transparency: reduce)"));
    for (const sel of [".mtabs", ".comp", ".mcomp", ".now-live", ".now-btn"]) {
      expect(rtBlock).toContain(sel);
    }
    expect(rtBlock).toContain("-webkit-backdrop-filter: none");
    expect(rtBlock).toContain("backdrop-filter: none");

    const rmStart = styles.indexOf("/* 减少动态效果：不做位移");
    const rmEnd = styles.indexOf("@media (prefers-reduced-motion: reduce) and (hover: hover)", rmStart);
    const rmBlock = styles.slice(rmStart, rmEnd);
    expect(rmBlock).not.toMatch(/\.spin\s*\{[^}]*animation\s*:/);
  });
});
