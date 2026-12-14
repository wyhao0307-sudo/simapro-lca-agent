# SimaPro LCA Local Web Agent (`simapro-lca-agent` v0.9.0)

[中文说明](README.md) | [English README](README_EN.md)

A **zero-dependency, out-of-the-box** local web workbench and interactive AI agent for **SimaPro Life Cycle Assessment (LCA)**. Designed for environmental engineering researchers and beginners, it turns messy lab notes or spreadsheets into **zero-placeholder SimaPro import CSVs** (verified on `SimaPro 9.0.0.48 Developer`), audits scenario comparability, and generates **Nature-editorial OriginPro (`.opju`) projects**, **3-tier gradient Bezier Sankey diagrams**, and **ISO 14040/14044 `.docx` / `.pdf` reports**.

> Core deterministic parsing, validation, and SimaPro CSV formatting build upon [simapro-LCA-skill](https://github.com/wyhao0307-sudo/simapro-LCA-skill).

---

## Publication-Grade Visual Output Showcase

### 1. Nature-Style 3-Tier Gradient Bezier Sankey Engine (`export_nature_sankey`)
Exports editable vector `.svg`, high-DPI `.png` (`~644 dpi`), `183 mm` vector `.pdf`, and Origin-ready 3-column `.csv`. Handles negative avoided recycling credits on a separate dashed `#C76B6B` branch and prevents cross-unit addition on characterization matrices:

| 3-Tier Carbon Footprint Flow (Single Indicator) | 3-Tier Flow with Avoided Recycling Credit |
| :---: | :---: |
| ![3-Tier GWP Flow](./docs/images/Sankey_3Tier_GWP.png) | ![3-Tier GWP with Avoided Credit](./docs/images/Sankey_3Tier_Credit.png) |

![ReCiPe 2016 Multi-Impact Flow](./docs/images/Sankey_3Tier_MultiImpact.png)

### 2. Nature Editorial OriginPro Templates (`ORIGIN_JOURNAL_SPEC v2.0`)
Verified via live Windows OriginPro 2024b COM automation with built-in reopen-edit-rescale linkage checks (`89 mm` single-column / `183 mm` double-column, `Arial 5–7 pt`, `0.5–0.75 pt` L-shaped open axes, borderless solid bars, outward major ticks, zero gridlines), exporting `.opju` + `600 dpi .png` + vector `.pdf`:

| T1 · Stage GWP Hotspots (`89 mm`) | T4 · Scenario Comparison (`89 mm`) |
| :---: | :---: |
| ![T1 GWP Contribution](./docs/images/T1_GWP_Contribution_600dpi.png) | ![T4 Multi-Sample Scenario](./docs/images/T4_MultiSample_Scenario_600dpi.png) |

| T2 · 18 ReCiPe Categories Stacked (`183 mm`) | T3 · Log-Scale Normalized Profile (`183 mm`) |
| :---: | :---: |
| ![T2 ReCiPe 18 Stacked 100%](./docs/images/T2_ReCiPe18_Stacked100_600dpi.png) | ![T3 ReCiPe 18 Log Profile](./docs/images/T3_ReCiPe18_LogProfile_600dpi.png) |

---

## 7-Step Guided Workflow

1. **AI Intake & Ledger Tracking**: Supports DeepSeek (`deepseek-chat` / `deepseek-flash` vision preset), Qwen VL, Zhipu GLM-4V, OpenAI `4o-mini`, Kimi, and local Ollama via BYOK (`localStorage` only). Supports clipboard screenshots (`Ctrl+V`), `.xlsx`/`.docx`/`.csv` uploads, and real-time unit/quantity conflict audits (`10 kg` vs `1 g`).
2. **Library Selection & Extraction**: Guides single-library filtering in SimaPro before export, supports streaming upload of large exported CSV/TXT files, deduplication, and mapping dictionary curation.
3. **Inventory Builder & CSV Validation**: Multi-product co-product allocation checks, unit conversion/blocking (`block` / `convert` / `warn`), SimaPro header profiling (`CSV Format version 8.0.5`), and immutable `run_id` downloads.
4. **Generated Runs**: Stores validated CSV deliverables and mapping checklists separately from failed drafts.
5. **Magnitude & Sign Check**: Preserves `null`, true `0`, and negative recycling credits for quick sanity checking.
6. **Multi-Sample Comparison**: Parses SimaPro Compare `.XLSX` exports or multiple single-sample sheets, audits functional-unit/boundary/method comparability, and renders unified comparison graphics + `.opju`.
7. **Journal Figures & Full Report**: Generates a 6-chapter ISO 14040/14044 summary report with one-click export to **Word (`.docx`)**, **PDF (`.pdf`)**, **Origin (`.opju`)**, and **Nature 3-tier Sankey (`.svg` / `.png` / `.pdf` / `.csv`)**.

---

## Quick Start

1. Install **Node.js >= 18** ([nodejs.org](https://nodejs.org/)).
2. Double-click `启动SimaPro助手.bat` on Windows, or run:
   ```bash
   node server/server.mjs --open
   ```
3. The web workbench opens automatically on `http://127.0.0.1:3456` (or `3457..3465` if occupied).
4. *Optional*: Native `.opju` compilation requires Windows OriginPro (tested on **OriginPro 2024b**); without Origin, the workbench outputs a complete rebuild bundle (`.csv`, `.json`, `.ps1`, `.py`). PNG/PDF export for Sankey and reports uses local Microsoft Edge or Google Chrome.

---

## Automated Tests

```bash
# 59 end-to-end integration tests
npm test

# 19 beginner-protection prompt & routing tests (mock mode; pass --live for a real model)
node tests/eval_19_cases.mjs
```

---

## Privacy & License

* **Local-first**: Listens strictly on `127.0.0.1`. Offline workbench tools never send data externally; BYOK API keys stay in browser `localStorage`.
* **License**: MIT License (see [LICENSE](LICENSE) and [NOTICE](NOTICE)).
