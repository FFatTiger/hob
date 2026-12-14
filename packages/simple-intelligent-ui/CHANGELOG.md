# Changelog

All notable changes to `simple-intelligent-ui` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-14

### Added

- **Core parser, validator, and chart preprocessors (`simple-intelligent-ui`)**:
  - Forgiving streaming `<card>` parser (`parseReply`) splitting Markdown replies into ordered `text` and `card` segments, with graceful degradation and structured `issues` diagnostics.
  - Card schema validation (`validateCard`, `formatCardIssues`), value/state helpers, chart data preprocessors (`share`, `trend`, `bars`), and plain-text exporters (`cardToPlainText`, `cardResultToPlainText`).
  - Zero runtime, DOM, or Node.js dependencies.
- **React renderer (`simple-intelligent-ui/react`)**:
  - `<InlineCardMessage />` and `<CardView />` supporting all display components (`<card>`, `<stat>`, `<badge>`, `<item>`, `<progress>`, `<share>`, `<trend>`, `<bars>`, `<timeline>`, `<callout>`, `<columns>`, `<details>`, plus Markdown tables, dividers, and images) and interactive components (`<input>`, `<choice>`, `<date>`, `<time>`, `<datetime>`, `<toggle>`, `<button>`).
  - Two-stage interaction model (`onValuesChange` for silent draft edits and `onAction` for snapshot submission & card freeze), live-checklist cards without buttons, and single-choice quick-reply mode.
  - Built-in English (`DEFAULT_CARD_MESSAGES`) and Chinese (`ZH_CARD_MESSAGES`) UI strings and bundled monochrome SVG icons.
- **Scoped stylesheet (`simple-intelligent-ui/styles.css`)**:
  - Self-contained `.hc`-scoped styles with `--siu-*` light and dark CSS custom properties (`.dark` / `[data-theme="dark"]`), mobile-first touch targets, bottom sheets for long selects, and sticky first columns on wide tables.
- **LLM prompt kit (`simple-intelligent-ui/prompt`)**:
  - Concise system-prompt cheatsheets (`CARD_CHEATSHEET_EN`, `CARD_CHEATSHEET_ZH`, `getCardCheatsheet`) and full authoring guides (`CARD_GUIDE_EN`, `CARD_GUIDE_ZH`, `getCardGuide`).
- **Interactive playground (`demo/`)**:
  - Vite + React demo with live Markdown + `<card>` editor, streaming simulator, six multi-domain presets, light/dark toggle, 390 px mobile preview, docked callback inspector, and static build support (`npm run demo:build`).
