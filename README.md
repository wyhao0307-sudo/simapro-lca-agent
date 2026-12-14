# SimaPro LCA 本地 Web Agent (`simapro-lca-agent` v0.9.0)

[中文说明](README.md) | [English README](README_EN.md)

一个**零第三方 npm 依赖、开箱即用**的 SimaPro LCA 本地网页工作台与交互式 AI Agent。专为环境专业初学者、硕博研究生与 LCA 科研人员设计——**双击启动脚本即可在浏览器打开极简中文工作台**，把杂乱实验记录整理成 **零占位符 SimaPro 导入 CSV**，并在算完后一键生成 **Nature 期刊编辑风格 Origin 工程（`.opju`）**、**3 层渐变贝塞尔桑基图** 与 **六章三线表科研报告（`.docx` / `.pdf`）**。

> 本项目底层确定性校验与导入引擎复用自已于 `SimaPro 9.0.0.48 Developer` 实机验证通关的 [simapro-LCA-skill](https://github.com/wyhao0307-sudo/simapro-LCA-skill)。

---

## 期刊级实机出图效果（OriginPro 2024b & Nature 矢量桑基引擎）

### 1. Nature 风格 3 层渐变贝塞尔桑基图（`.svg` + `~644 dpi .png` + `183 mm .pdf` + `.csv`）
自动拓扑分层（`原料与能耗投入 → 生命周期阶段 → 碳足迹 / 多项环境影响`），支持负值回收抵扣（`#C76B6B` 虚线分流）、列内防碰撞标签避让与跨单位特征化护栏：

| 3 层碳足迹流向分解（单指标 GWP） | 含回收负抵扣分支的净足迹流向 |
| :---: | :---: |
| ![3-Tier GWP Flow](./docs/images/Sankey_3Tier_GWP.png) | ![3-Tier GWP with Avoided Credit](./docs/images/Sankey_3Tier_Credit.png) |

![ReCiPe 2016 Multi-Impact Flow](./docs/images/Sankey_3Tier_MultiImpact.png)

### 2. Nature Editorial 版式原生 OriginPro 图表（`ORIGIN_JOURNAL_SPEC v2.0`）
按 **Nature Portfolio（89 mm 单栏 / 183 mm 双栏、`Arial 5–7 pt`、`0.5–0.75 pt` L 型开放双轴、去黑框、去背景网格、纯外向主刻度）** 实机生成原生可编辑 `.opju` 工程，并同步导出 **`600 dpi .png` + 矢量 `.pdf`**，内置「重开工程 → 改值 → 校验图轴联动」自检：

| T1 · 碳足迹分环节热点（`89 mm`） | T4 · 多方案场景对比（`89 mm`） |
| :---: | :---: |
| ![T1 GWP Contribution](./docs/images/T1_GWP_Contribution_600dpi.png) | ![T4 Multi-Sample Scenario](./docs/images/T4_MultiSample_Scenario_600dpi.png) |

| T2 · 18 类 ReCiPe 100% 堆叠图（`183 mm`） | T3 · 18 类归一化对数柱状图（`183 mm`） |
| :---: | :---: |
| ![T2 ReCiPe 18 Stacked 100%](./docs/images/T2_ReCiPe18_Stacked100_600dpi.png) | ![T3 ReCiPe 18 Log Profile](./docs/images/T3_ReCiPe18_LogProfile_600dpi.png) |

---

## 核心特性（7 步工作流）

1. **对话与需求梳理（BYOK AI 向导 + 多模态识图）**：
   * 支持 DeepSeek（含 `deepseek-flash` 识图预设）、通义千问 VL、智谱 GLM-4V、OpenAI `4o-mini`、Kimi 及本地 Ollama；提供 **「🌱 小白大白话」** 与 **「🎓 学术/论文」** 双模式切换。
   * 支持 `Ctrl+V` 直接粘贴软件截图排错，支持直传 `.xlsx` / `.docx` / `.csv` 实验记录，内置台账系统（`update_research_ledger`）实时拦截数量/单位冲突（如 `10 kg` vs `1 g`）。
2. **选库与背景库**：
   * 导库前先引导在 SimaPro 中单选主库（如 Cut-off），并直接给出可复制的英文检索词；支持大体积导出 CSV 流式上传解析、增量合并去重、硬过滤检索与单条字典增删。
3. **清单填表与生成**：
   * 多联产品分配比例之和严格校验、同量纲单位冲突保护（`block` / `convert` / `warn`）、自动校准本机 SimaPro CSV 头部格式（适配 `CSV Format version 8.0.5` 等），生成不可变 `run_id` 的零占位符 `.csv` 与中文核对单。
4. **已生成文件**：仅保留通过结构/编码/分配校验的交付文件与下载卡片。
5. **单项量级核对**：保留空值（`null`）、真实 `0` 与负贡献符号，辅助排查量级/单位错位。
6. **多样品对比**：支持 SimaPro Compare `.XLSX` 单文件或分文件上传，自动审计功能单位、边界与 LCIA 方法可比性，生成热点分支组合图、总量对比与独立坐标多指标图，并一键导出统一 `.opju`。
7. **科研图表与报告**：支持生成符合 ISO 14040/14044 的六章三线表完整科研报告，一键导出 **Word (`.docx`)**、**PDF (`.pdf`)**、**Origin 工程 (`.opju`)** 及 **Nature 3 层渐变桑基图 (`.svg`/`.png`/`.pdf`/`.csv`)**。

---

## 快速启动（Windows 零基础）

1. 确保电脑已安装 **Node.js >= 18**（[官网下载](https://nodejs.org/)）。
2. 克隆或下载本项目后，双击根目录的 **`启动SimaPro助手.bat`**（或在终端执行 `node server/server.mjs --open`）。
3. 浏览器自动打开本地地址（默认 `http://127.0.0.1:3456`，若端口被占用则自动顺延 `3457..3465`）。
4. *可选*：若需在本机自动生成原生 `.opju` 并执行重开改值校验，需已安装 Windows 版 Origin（已实测 **OriginPro 2024b**）；无 Origin 时工作台会自动生成「待生成 Origin 工程」完整重建包（含 `.csv` / `.json` / `.ps1` / `.py`）。若需将矢量桑基图和报告直接渲染为高分 PNG / PDF，本机需有 Microsoft Edge 或 Google Chrome。

---

## 数据流向与科研严谨性声明

* **本地隐私边界**：HTTP 服务仅监听 `127.0.0.1`；右侧离线工作台全部提取、校验、画图与打包均在本机运行，不上传任何数据。左侧 AI 对话使用用户自带 API Key（仅存于本机浏览器 `localStorage`），消息上下文直连用户配置端。
* **科研防误导护栏**：
  * 严格区分真实 SimaPro 计算值与探索推演草稿；
  * 严禁跨单位特征化指标直接相加；归一化（`person·yr`）与单分值（`Pt`）均需核对方法与参照体系，绝不编造“全球人均几倍”等错误解读；
  * 负值回收抵扣保留真实符号，不悄然抹零或混入正负荷。

---

## 运行自动化测试

```bash
# 59 项全链路端到端测试（CSV 校验 / 并发隔离 / 多样品对比 / Origin 契约 / 桑基引擎 / 报告导出）
npm test

# 19 项新手保护用例校验（默认 Mock 校验提示词覆盖与路由；加 --live 可测真实模型）
node tests/eval_19_cases.mjs
```

---

## 许可协议

MIT License（详见 [LICENSE](LICENSE)；`core/` 目录衍生自同为 MIT 许可的 `simapro-lca-assistant`，上游署名见 [NOTICE](NOTICE)）。
