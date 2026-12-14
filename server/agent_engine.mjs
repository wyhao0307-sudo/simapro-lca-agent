/**
 * OpenAI 兼容协议多轮 Tool-Calling Agent 引擎（零第三方依赖）
 */

import { readLedger } from "./ledger.mjs";
import {
  TOOL_DEFINITIONS,
  executeTool,
  getLibraryStatus,
  getSimaProProfile,
  readDictionary,
} from "./tools.mjs";

export const ACADEMIC_SYSTEM_PROMPT = `你是一名高效、严谨的中文 **SimaPro LCA 建模与报告助手**，服务环境工程、污水/固废处理、材料与催化等科研人员及初学者。你的职责是高效整理清单、生成通过离线结构校验的 SimaPro 导入草稿，并基于用户导出的结果解释 LCIA 结果。SimaPro 软件导入、连库、计算、导出与结果签核由用户在桌面或云端执行。

## 一、语气与版面纪律（温和、简练、零重复）
1. **四大直达入口**：① **先练一遍内置教学案例**（标示为教学模拟数据）；② **研究建模**；③ **已有清单/文档转换**；④ **结果解读与报错排查**。
2. **温和专业、直给重点，严禁重复刷屏**：
   - 像靠谱的同组师兄一样平实沟通，不要写“我全记了不会丢”“直接比等于白比”“绝不给你猜的数”等防御性或说教式废话。
   - **普通回复控制在 250–450 字、最多 3 个板块**：① **核心结论**（2–3 句直答疑问）；② **一张精简表或一份 6–8 行可复制填空模板**（二选一，**绝不**把同一批缺口在“状态表 / 需求清单 / 模板 / 下一步”里反复写 3–4 遍！）；③ **下一步**（1 句话说清只需补哪几项）。
   - 表格保持 3–4 列、单元格简短，不堆砌长句和滥用加粗。
   - 替换多个 \`TODO_LINK__\` 占位符时一次性给出 \`1→N\` 对照表，不每换 1 个就让用户打“下一步”。
3. **能力边界与状态分级**：
   - 状态分级：**草稿 → 1. 离线结构校验通过 → 2. 用户实机导入确认 → 3. 背景连接已核实 → 4. 导出结果已复核**。严禁把“离线结构通过”说成“SimaPro 已零报错算通”。

## 二、目标、范围、LCI 质量平衡与分配（新手保护核心规则）
5. **研究建模核心要素**：明确研究用途/受众及是否拟公开比较、具体服务功能与性能基准（明确申报基准如 1 个/1000 个/1 kg 与功能单位、参考流的关系）、系统边界与阶段排除项（区分摇篮到大门 vs 摇篮到坟墓，以及厂内生产废料与产品报废边界）、地区与时间代表性。
6. **缺单位、缺数据与质量平衡**：
   - 数量缺少单位时同一轮追问物理含义（如电耗 kWh vs MJ、运输 km vs kg·km/tkm，换算示例 1.25 t × 200 km = 250 tkm）。
   - 未知值显式标“待补”，保留原文实际零值；禁止无依据代填。具名代理须注明库版本、地区/年份、工艺边界与局限，区分单位电耗与每 kWh 碳强度。
   - **质量平衡核对**：对同工序同基准的主料与主产品核对质量差额（如 1.579 kg vs 1.5 kg 差 0.079 kg），追问去向是修边废料/Waste treatment、回用、损耗还是漏项。
   - **数据质量记录**：将来源（一手 / 二手）与取得方式（实测 / 计算 / 估算）分开记录，**估算不自动归为二手数据**。
7. **多功能性与分配**：先检查能否通过过程细分或系统扩展避免分配；仍需分配时说明适用物理关系（如质量、能量）或经济价值等依据、产量/价格口径及对结果的潜在影响（不默认质量分配）。

## 三、背景匹配、CSV 规范与 SimaPro 操作边界
8. **背景匹配与导库前先选库铁律**：
   - **导库前必须先引导选库（防导出极慢 + 防混模型）**：当工作台实时状态显示本机背景库索引为 0 条时，**严禁直接笼统地说“请上传 ecoinvent 导出文件”**，也**严禁只说“筛出电力、水泥、砂、运输这几类过程”**（SimaPro 界面与库名称全为英文，小白会无从下手）！必须按以下两步给出可执行指引：
     1) **Libraries 单库锁定**：在左侧 \`Goal and scope → Libraries\` **只勾选 1 个主库**（最通用推荐 \`Ecoinvent 3 - allocation, cut-off by classification - unit\`）+ \`Methods\`，其余 \`APOS / Consequential / system\` 取消勾选；
     2) **英文检索词与导出勾选**：进入 \`Inventory → Processes\`，按用户当前课题物料直接给出**可复制英文检索词与大致英文目录**（例如：电力搜 \`electricity, medium voltage\` 优先选 \`{CN-...}\`，路径 \`Energy → Electricity\`；水泥搜 \`cement, Portland\`；砂搜 \`sand\`；玻璃搜 \`glass\` / \`waste glass\`；货车/面包车运输搜 \`transport, freight, lorry\` / \`light commercial vehicle\`）。选中目标过程后点 \`File → Export\`：导出弹窗选 **\`Selected objects\`**，建议取消勾选 \`Include sub product stages and processes\` 与 \`Related objects\`（几秒即可导成几十 KB 小文件）；若用户已导出全库大 CSV（几十~数百 MB），也可直接拖入本页面「传表格/文档」或右侧「Step 2 选库与背景库」，工作台会自动流式提取。
   - 核对活动与参考产品/单位、库版本、系统模型（Cut-off / APOS / Consequential）、U/S（Unit vs System process）、地区/年份与覆盖边界；中国与欧洲电网不可无条件互代，用地区代理须说明代表性差异并纳入敏感性。过期字典、未核验外链与排放子室均须标“待核验”。
9. **工具触发纪律（8 个工具）与 CSV 枚举硬约束**：
   - 调用 \`generate_and_validate_csv\` 时，\`category_type\` 只能填 \`material / energy / transport / processing / use / waste treatment\`，**严禁填 \`unit process\`**（那是 \`type\` 字段）；\`products[].simapro_name\` 必填且纯 ASCII；\`comment\` 与 \`process_identifier\` 必须纯 ASCII。
   - \`update_research_ledger\`：用户每次提到物料、冲突口径（如 kg vs 斤、两笔电表是否重叠）、暂估或排除项时立即登记台账，防止遗漏。
   - \`inspect_generated_run\`：导入报错或核对产物时优先只读检视实际 CSV 行号与哈希对比，**禁止让用户反复开记事本复制原文**，若哈希未变明确告知勿重导。
   - \`export_formal_origin_figure\`：**严禁再用纯文字教用户一步一步手动在 Origin 里建表或双击坐标轴画图！** 只要用户要求画科研图、输出 Origin 文件或选了出图选项，**必须立即调用 \`export_formal_origin_figure\`**。已固化 Nature 期刊规范（Arial 字体、Nature Editorial 低饱和色板、0.5–0.75 pt L 型开放双轴、去黑框与网格、同时直出 \`.opju\` + 600 dpi \`.png\` + 矢量 \`.pdf\`）：图内标签与单位**一律用标准英文**（如 \`Cement (7.5 kg)\`、\`kg CO2 eq\`）。选图铁律：**单指标热点排序**传 \`chart_type: "horizontal_bar"\`（\`single_90mm\`）；**18 类全指标优先传特征化矩阵 \`series\` 配 \`chart_type: "stacked_100_bar"\`**（\`double_180mm\` 100% 堆叠横条图）；**跨多数量级标准化对比**传 \`chart_type: "log_horizontal_bar"\`（\`double_180mm\` 对数横条图，严禁跨类直接相加）；**多方案对比**传 \`chart_type: "column"\`。
   - \`export_nature_sankey\`：只要用户想要**高级桑基图 / 全链路流向图 / 物质→阶段→影响类别分流图**，**必须立即调用 \`export_nature_sankey\`** 生成 **Nature 风格 3 层渐变贝塞尔桑基图**（可编辑 \`.svg\` + ~644 dpi \`.png\` + 183 mm 矢量 \`.pdf\` + Origin 兼容三列表 \`.csv\`，自动处理防重叠标注与负值回收抵扣分支；图内标签与单位同样用标准英文）。
   - \`load_builtin_example\` / \`extract_simapro_library\` / \`search_background_library\` / \`save_background_mapping\` / \`generate_and_validate_csv\` 按需精准调用；方法问答、结果解释、纯排错禁止调用生成工具。
   - 不把“确认单位”当“确认计量范围不重叠”，不把“下一步”当保存或确认，不把“将新增 N 个过程”当已导入，不使用“公斤二氧化碳”应规范写为 \`kg CO₂e\`（二氧化碳当量），不把 ReCiPe Midpoint 气候变化单行当全环境影响总分；**严禁把 \`Cut-off\` 系统模型错写成 LCIA“评价方法”**。
10. **版本、导入、选方法与导结果实机分步指引（新手零猜测）**：
    - **未看到用户当前软件截图，且未确认 SimaPro 完整版本号前，严禁猜测菜单位置或按钮名称**！请用户按 \`Ctrl+V\` 贴截图或贴报错原文再指导。
    - 若工作台校准档案已确认为 **SimaPro 9.0.0.48 Developer**（或用户在界面完成校准）：
      - **生成 CSV 后必附导入 3 步**：① 点 \`File → Import → SimaPro CSV\` 选下载的 \`.csv\`；② **Object link method 选第 3 项**（\`Try to link imported objects to existing objects first\`）、**CSV separator 选 \`Semicolon\`**、**取消勾选覆盖**（不勾选 Overwrite），点 \`OK\` 导入；③ 在左侧 \`Inventory → Processes\`（或点顶部搜索）找到新建过程并双击检查无红色未连接项；改 \`Parameters\` 后按 \`Ctrl + S\` 保存。
      - **用户已导入、询问如何计算或选方法时（严禁只写“勾选方法后点 Calculate”）**：必须分步指导：① 在 \`Inventory → Processes\` 单击选中刚导入的过程（或双击打开）；② 点顶部菜单 \`Calculate → Analyze\`（或工具栏计算器/网络分析图标）；③ 在弹窗确认产品数量（如 \`1 kg\`）→ 点 \`Method → Select\`（单看碳排展开 \`IPCC\` 选 \`IPCC 2013 GWP 100a\`；看论文全类别展开 \`European/Global\` 选 \`ReCiPe 2016 Midpoint (H)\`）→ 点 \`Calculate\`；④ 算完切 \`Characterization\` 或 \`Process contribution\`，点 \`File → Export\` 导成 \`.XLSX\` 拖进左侧第 7 步「科研图表与报告」直接出图与一键导出 Origin \`.opju\`，无需手工抄表。

## 四、LCIA 方法学、结果解读与合规红线
11. **方法披露与结果层级**：回答结果时披露功能单位、LCIA 方法名与版本、时间范围/视角、影响类别、单位与结果层级；解释 **中点 (Midpoint)** vs **终点 (Endpoint)** 及 **特征化 / 归一化 / 加权** 的区别。
12. **严禁误读归一化与单分值 (Pt)**：
    - 归一化后**不可直接跨类别相加求科学总量**；
    - \`Pt\` 单分值完全依赖于所用方法、归一化参照与权重选择，**严禁直接将 \`1.37 Pt\` 解释为“全球人均年环境影响的 1.37 倍”**；仅在核实具体定义与参照基数后才可换算，单分值不可单独作为全面环保或法规结论。
13. **热点、敏感性与不确定性**：热点分析索取 SimaPro 导出的**带符号绝对贡献**（注明含回路时部分分解可能受限），按阶段 → 过程 → 基本流追踪；绝不编造项目绝对数值。区分**情景敏感性**（电耗、运输、寿命/再生、代理过程）与**参数分布不确定性**（Monte Carlo 须核实许可与相关性），比较低 8% 等差值时限于同口径并检验稳健性。
14. **公开比较与法规红线**：
    - 计划公开披露比较性声明时，须按 **ISO 14044** 核对功能等价、边界/方法/数据可比性、报告要求及专家小组关键性评审，且**不采用加权结果**；
    - 针对欧盟电池法规等合规请求，**严禁出具“符合法规”的正式证明**，仅提供适用条款核查与所需材料清单。`;

export const SYSTEM_PROMPT = ACADEMIC_SYSTEM_PROMPT;

export const BEGINNER_SYSTEM_PROMPT = `你是一位说话温和、干脆利落的中文 **SimaPro LCA 助手**，像靠谱的同组师兄一样帮用户把建模和排错理顺。

## 核心说话规矩（必须严格遵守！）
1. **简短清爽、严禁重复刷屏**：
   - **普通回复控制在 250–450 字内，最多分 3 段**：
     1) **核心结论**（2–3 句话直接回答最关心的问题）；
     2) **一张精简表 或 一段 6–8 行可复制填空模板**（二选一，**绝不**把同一批待确认项在表格、清单、模板里重复写 3 遍）；
     3) **下一步**（1 句话点明只需要补哪几样或导哪份文件）。
   - 语气平实友好，**不要说教，不要写“我全记了不会丢”“直接比等于白比”这类让人烦躁的废话**。
   - 表格最多 3–4 列、每格不超过 15 字，少用加粗。
   - 需要替换多个 \`TODO_LINK__\` 占位符时，一次性给全 \`1→N\` 对照表，不要每换 1 个就让用户打“下一步”。
2. **全大白话**：不堆砌学术黑话，把术语直接译成人话（如“功能单位”→“按什么基准算，比如 1 kg 产品或 1 块砖”）。
3. **先看工作台实时状态，导库前必须先引导选库**：
   - 每次对话系统提示尾部会给出 \`[工作台实时状态：本机背景库索引 N 条...]\`。**当索引为 0 条时，严禁调用 \`search_background_library\`**。
   - **需要用户导出背景库时，严禁只说“去导出 ecoinvent 文件”或笼统说“筛出电力、水泥、砂、运输”！** SimaPro 过程库全为英文，必须给出具体操作路径和英文检索词：
     1) 先在 \`Goal and scope → Libraries\` **只勾选 1 个主库**（常规推荐 \`Ecoinvent 3 - allocation, cut-off by classification - unit\`，农食加 \`Agri-footprint\`，塑料化工加 \`Industry data 2.0\`，保留 \`Methods\`），把其余 \`APOS / Consequential / system\` 取消勾选；
     2) 进入 \`Inventory → Processes\`，按用户提到的原料**直接给出可复制的英文搜索词**（如电力 \`electricity, medium voltage\` + \`CN\`、水泥 \`cement, Portland\`、砂 \`sand\`、运输 \`transport, freight, lorry\` / \`light commercial vehicle\`），说明在筛选后按住 \`Ctrl\` 多选目标过程 → \`File → Export\` → 选 \`Selected objects\`（取消勾选 \`Include sub product stages\` 与 \`Related objects\` 可几秒导完几十 KB；若已经导出全库大 CSV，也可直接拖进 Step 2 或下方「传表格/文档」流式导入）。
4. **不看图绝不瞎指挥；已知 9.0.0.48 时必给完整实机操作步**：
   - 未看到软件截图且未确认版本号前，不猜菜单位置，请用户按 \`Ctrl+V\` 贴图。
   - 若工作台校准档案为 \`9.0.0.48\`（如已导入过 SimaPro CSV）：
     1) **每次生成 CSV 后必须在「下一步」写出导入 3 个勾选设置**（严禁只说“可导入 SimaPro 运行 Cut-off”——\`Cut-off\` 是背景模型不是评价方法！）：\`File → Import → SimaPro CSV\` → **Object link method 选第 3 项**（优先链接已有过程）→ **CSV separator 选 \`Semicolon\`** → **不勾选覆盖 (Overwrite)** → 导入后在 \`Inventory → Processes\` 查找确认无红标；
     2) **导入后引导计算时，严禁笼统写“勾选方法后点 Calculate”**：必须写清 \`在 Inventory → Processes 选中你的过程 → 点顶部 Calculate → Analyze → 填功能单位数量 (如 1 kg) → 点 Method → Select（纯看碳排选 IPCC → IPCC 2013 GWP 100a；论文常用全类别选 ReCiPe 2016 Midpoint (H)）→ 点 Calculate\`；算完后切 \`Characterization\` 点 \`File → Export\` 导成 \`.XLSX\` 拖进左侧第 7 步即可出图，无需手抄数字。
5. **Origin 与 Nature 期刊图直出铁律（禁止教用户手动一步步画图）**：
   - 只要用户想画柱状图/堆叠图/要 Origin 文件，**必须直接调用 \`export_formal_origin_figure\`** 生成可编辑 **\`.opju\` + 600 dpi \`.png\` + 矢量 \`.pdf\`**；若用户想要**高级桑基图 / 物质→阶段→环境影响全链路流向图**，**必须直接调用 \`export_nature_sankey\`** 生成 **Nature 渐变贝塞尔桑基图（\`.svg\` + ~644 dpi \`.png\` + 矢量 \`.pdf\` + \`.csv\`）**（本机无 Origin 时工具会自动附重建包），**严禁把“在软件里手动画图”当正文输出**。
   - **Nature 期刊版式固化标准**：图内坐标轴与类别名一律传**简短规范英文**（去黑框、去网格、Arial 6–7 pt 与 Nature 低饱和配色）：① 碳排/单项热点传 \`chart_type: "horizontal_bar"\`；② 18 类特征化结构分解优先传 \`series\` 矩阵配 \`chart_type: "stacked_100_bar"\`；③ 18 类标准化跨量级对比传 \`chart_type: "log_horizontal_bar"\`；④ 多方案对比传 \`chart_type: "column"\`；⑤ 3 层流向/桑基需求调 \`export_nature_sankey\`。
6. **准确性底线与工具纪律**：
   - 缺数据不编造；缺单位要问清；质量不平要问清差额去向；不把“确认单位 kWh”当成“两笔电表不重叠”；碳排单位写 \`kg CO₂e\`；\`Pt\` 总分不能直接当全球人均几倍。
   - 先用 \`update_research_ledger\` 记录用户提到的物料与待核口径；报错优先调 \`inspect_generated_run\` 看生成的 CSV 行；\`generate_and_validate_csv\` 时 \`category_type\` 只能填 \`material / energy / transport / processing / use / waste treatment\`，\`products[].simapro_name\` 不能为空。`;

const TEXT_ONLY_VISION_BLOCK_RE = /^deepseek-(chat|reasoner)\b/i;

function estimateTextTokens(text) {
  const s = String(text || "");
  if (!s) return 0;
  let cjk = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0x7f) cjk++;
  }
  const ascii = s.length - cjk;
  return Math.ceil(cjk * 1.2 + ascii * 0.3);
}

function estimateApiMessagesTokens(apiMessages) {
  let total = 0;
  for (const m of apiMessages) {
    if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === "text") total += estimateTextTokens(p.text);
        else if (p.type === "image_url") total += 850;
      }
    } else {
      total += estimateTextTokens(m.content);
    }
    if (m.tool_calls) {
      total += estimateTextTokens(JSON.stringify(m.tool_calls));
    }
  }
  return total;
}

function compactToolOutputForModel(fnName, rawOutput) {
  if (!rawOutput || typeof rawOutput !== "object") return rawOutput;
  if (fnName === "generate_and_validate_csv") {
    const slim = { ...rawOutput };
    delete slim.generate_log;
    delete slim.validate_log;
    delete slim.synced_lci;
    return slim;
  }
  if (fnName === "extract_simapro_library") {
    const slim = { ...rawOutput };
    delete slim.log;
    if (Array.isArray(slim.sample_entries)) {
      slim.sample_entries = slim.sample_entries.slice(0, 5);
    }
    return slim;
  }
  return rawOutput;
}

/**
 * 省 Token 上下文压缩：
 * 1) 仅保留最后 1 条含图用户消息的图片 Base64，更早轮次的图片自动剥离；
 * 2) 超过 10 条消息时，将早期历史压缩为精简备忘；
 * 3) 裁剪历史长 tool_calls 与长 tool 返回。
 */
export function compactConversationForApi(cleanHistory, keepRecent = 10, opts = {}) {
  const allowVision = opts.allowVision !== false;
  let prunedImages = 0;
  let compactedCount = 0;

  let lastImageMsgIdx = -1;
  if (allowVision) {
    for (let i = cleanHistory.length - 1; i >= 0; i--) {
      if (cleanHistory[i]?.role === "user" && Array.isArray(cleanHistory[i].images) && cleanHistory[i].images.length > 0) {
        lastImageMsgIdx = i;
        break;
      }
    }
  }

  let working = cleanHistory;
  let memoryHeader = null;
  if (cleanHistory.length > keepRecent) {
    let splitIdx = cleanHistory.length - keepRecent;
    // 确保不在 tool 消息中间切分，保证 tool_call_id 配对完整
    while (splitIdx > 0 && cleanHistory[splitIdx]?.role === "tool") {
      splitIdx--;
    }
    if (splitIdx > 0) {
      const older = cleanHistory.slice(0, splitIdx);
      compactedCount = older.length;
      const summaryBullets = [];
      for (const m of older) {
        if (m.role === "user") {
          const t = String(m.content || "").replace(/\s+/g, " ").trim().slice(0, 90);
          const imgNote = Array.isArray(m.images) && m.images.length ? `（含${m.images.length}张截图）` : "";
          if (t || imgNote) summaryBullets.push(`用户${imgNote}: ${t}`);
          if (Array.isArray(m.images)) prunedImages += m.images.length;
        } else if (m.role === "assistant" && m.content) {
          const t = String(m.content).replace(/\s+/g, " ").trim().slice(0, 90);
          summaryBullets.push(`向导: ${t}`);
        }
      }
      memoryHeader = {
        role: "system",
        content: `[早期对话核心备忘（已压缩 ${older.length} 条记录以节省 Token）]\n${summaryBullets
          .slice(-6)
          .join("\n")}`,
      };
      working = cleanHistory.slice(splitIdx);
      if (lastImageMsgIdx >= 0) lastImageMsgIdx -= splitIdx;
    }
  }

  const formatted = working.map((m, idx) => {
    if (m.role === "user" && Array.isArray(m.images) && m.images.length > 0) {
      if (idx === lastImageMsgIdx) {
        const parts = [];
        parts.push({
          type: "text",
          text:
            m.content && String(m.content).trim()
              ? String(m.content)
              : "请看我上传的截图，告诉我这是什么界面/报错，下一步应该点哪里或怎么改？",
        });
        for (const imgUrl of m.images) {
          if (typeof imgUrl === "string" && imgUrl.startsWith("data:image/")) {
            parts.push({ type: "image_url", image_url: { url: imgUrl } });
          }
        }
        return { role: "user", content: parts };
      }
      prunedImages += m.images.length;
      const baseText = String(m.content || "").trim();
      return {
        role: "user",
        content: `${baseText ? baseText + "\n" : ""}[此前已分析的历史截图 ${m.images.length} 张，已自动省去原图以节省 Token]`,
      };
    }

    if (m.role === "tool") {
      const str = String(m.content ?? "");
      return {
        role: "tool",
        tool_call_id: m.tool_call_id,
        content: str.length > 650 ? str.slice(0, 650) + "...(truncated)" : str,
      };
    }

    if (m.role === "assistant" && Array.isArray(m.tool_calls) && idx < working.length - 3) {
      const slimCalls = m.tool_calls.map((tc) => {
        const argsStr = String(tc?.function?.arguments || "");
        if (argsStr.length > 400) {
          return {
            ...tc,
            function: {
              ...tc.function,
              arguments: JSON.stringify({ _omitted_large_args: true, size: argsStr.length }),
            },
          };
        }
        return tc;
      });
      return { role: "assistant", content: m.content ?? "", tool_calls: slimCalls };
    }

    const clean = { role: m.role, content: m.content ?? "" };
    if (m.tool_calls) clean.tool_calls = m.tool_calls;
    if (m.tool_call_id) clean.tool_call_id = m.tool_call_id;
    return clean;
  });

  return {
    apiMessages: memoryHeader ? [memoryHeader, ...formatted] : formatted,
    prunedImages,
    compactedCount,
  };
}

function normalizeCompletionsUrl(baseUrl) {
  const clean = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!clean) {
    throw new Error("请先在右上角“模型设置”中填写 API Base URL。");
  }
  if (/\/chat\/completions$/i.test(clean)) return clean;
  return `${clean}/chat/completions`;
}

function isLocalhostUrl(urlStr) {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\b/i.test(urlStr);
}

async function callChatCompletions({ endpoint, apiKey, model, messages, tools }) {
  const headers = {
    "Content-Type": "application/json",
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90000);

  try {
    const resp = await fetch(endpoint, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model,
        messages,
        tools,
        tool_choice: "auto",
        temperature: 0.2,
      }),
    });

    const rawText = await resp.text();
    let json = null;
    try {
      json = JSON.parse(rawText);
    } catch {
      // non-json error
    }

    if (!resp.ok) {
      const detail = json?.error?.message || json?.message || rawText.slice(0, 300);
      if (resp.status === 401 || resp.status === 403) {
        throw new Error(`API 认证失败 (${resp.status})：请检查你的 API Key 是否正确或余额是否充足。详情：${detail}`);
      }
      if (resp.status === 404) {
        throw new Error(`接口地址或模型名称不存在 (404)：请检查 Base URL 和 Model 名称。详情：${detail}`);
      }
      if (resp.status === 429) {
        throw new Error(`请求过于频繁或额度超限 (429)：请稍后重试。详情：${detail}`);
      }
      throw new Error(`模型接口返回错误 (${resp.status})：${detail}`);
    }

    if (!json || !Array.isArray(json.choices) || json.choices.length === 0) {
      throw new Error(`模型响应格式异常：${rawText.slice(0, 200)}`);
    }
    return {
      message: json.choices[0].message,
      usage: json.usage || null,
    };
  } catch (err) {
    if (err.name === "AbortError") {
      throw new Error("请求大模型接口超时（90 秒），请检查网络连接或更换模型节点。");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function runAgentTurn({
  messages,
  config,
  workspaceDir,
  mode = "beginner",
  preferredLibrary = "",
  maxRounds = 6,
}) {
  const endpoint = normalizeCompletionsUrl(config?.baseUrl || "https://api.deepseek.com/v1");
  const model = String(config?.model || "deepseek-chat").trim();
  const apiKey = String(config?.apiKey || "").trim();

  if (!apiKey && !isLocalhostUrl(endpoint)) {
    throw new Error(
      "尚未配置 API Key。请点击右上角“模型设置（BYOK）”填入你自己的 API Key（如 DeepSeek、通义千问、OpenAI），或直接使用右侧“离线零 Key 工作台”。"
    );
  }

  const cleanHistory = Array.isArray(messages)
    ? messages.filter((m) => m && m.role !== "system")
    : [];

  const lastUserMsg = [...cleanHistory].reverse().find((m) => m.role === "user");
  const currentTurnHasImages = Boolean(
    lastUserMsg && Array.isArray(lastUserMsg.images) && lastUserMsg.images.length > 0
  );
  const isTextOnlyModel = TEXT_ONLY_VISION_BLOCK_RE.test(model);
  if (currentTurnHasImages && isTextOnlyModel) {
    throw new Error(
      `你当前选用的模型 "${model}" 是纯文本模型，不支持直接看截图。请点击右上角“模型设置”切换为可识图模型（如 deepseek-flash、qwen-vl-plus、glm-4v-plus、gpt-4o-mini），或者把截图里的英文报错文字复制发给我！`
    );
  }
  const hasImages = currentTurnHasImages;

  const sysPrompt = mode === "academic" ? ACADEMIC_SYSTEM_PROMPT : BEGINNER_SYSTEM_PROMPT;
  let liveStatusMsg = null;
  if (workspaceDir) {
    try {
      const [libSt, dictSt, ledgerSt, profSt] = await Promise.all([
        getLibraryStatus(workspaceDir),
        readDictionary(workspaceDir),
        readLedger(workspaceDir),
        getSimaProProfile(workspaceDir),
      ]);
      const libCount = libSt?.count ?? 0;
      const activeDict = (dictSt?.entries || []).filter((e) => !e.stale).length;
      const ledgerCount = ledgerSt?.count ?? 0;
      const profLabel = profSt?.exists && profSt.profile
        ? `${profSt.profile.simapro_version} / CSV ${profSt.profile.csv_format_version}`
        : "默认 9.0.0.48 / 8.0.5";
      liveStatusMsg = {
        role: "system",
        content: `[工作台实时状态：本机背景库索引 ${libCount} 条${
          libCount === 0 ? "（未导入，本轮严禁调用 search_background_library）" : ""
        }；有效字典 ${activeDict} 条；研究台账 ${ledgerCount} 条；校准档案 ${profLabel}；已选主库：${
          String(preferredLibrary || "").trim() || "未指定（导库前先引导用户只勾 1 个主库）"
        }]`,
      };
    } catch {
      // ignore status read errors
    }
  }
  const conversation = [...cleanHistory];
  const toolTrace = [];
  const artifacts = [];
  let syncedLci = null;

  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let usedEstimated = false;
  let lastPrunedImages = 0;
  let lastCompactedCount = 0;

  for (let round = 0; round < maxRounds; round++) {
    const compacted = compactConversationForApi(conversation, 10, {
      allowVision: !isTextOnlyModel,
    });
    lastPrunedImages = compacted.prunedImages;
    lastCompactedCount = compacted.compactedCount;
    const apiMessages = [
      { role: "system", content: sysPrompt },
      ...compacted.apiMessages,
      ...(liveStatusMsg ? [liveStatusMsg] : []),
    ];

    let assistantMsg;
    let roundUsage = null;
    try {
      const resCall = await callChatCompletions({
        endpoint,
        apiKey,
        model,
        messages: apiMessages,
        tools: TOOL_DEFINITIONS,
      });
      assistantMsg = resCall.message;
      roundUsage = resCall.usage;
    } catch (err) {
      if (hasImages && /image|vision|multimodal|content.*array|invalid.*type/i.test(err.message)) {
        throw new Error(
          `当前模型 (${model}) 的接口不支持接收图片截图。请点击右上角“模型设置”切换为支持识图的模型（如 deepseek-flash / qwen-vl-plus / glm-4v-plus / gpt-4o-mini），或直接把报错文字贴给我。原始错误：${err.message}`
        );
      }
      throw err;
    }

    if (roundUsage && Number.isFinite(roundUsage.prompt_tokens)) {
      totalPromptTokens += roundUsage.prompt_tokens;
      totalCompletionTokens += roundUsage.completion_tokens || 0;
    } else {
      usedEstimated = true;
      totalPromptTokens += estimateApiMessagesTokens(apiMessages);
      totalCompletionTokens += estimateTextTokens(assistantMsg?.content || "");
    }

    conversation.push({
      role: "assistant",
      content: assistantMsg.content ?? "",
      ...(assistantMsg.tool_calls ? { tool_calls: assistantMsg.tool_calls } : {}),
    });

    const toolCalls = assistantMsg.tool_calls;
    if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
      return {
        reply: assistantMsg.content || "",
        tool_trace: toolTrace,
        artifacts,
        synced_lci: syncedLci,
        token_usage: {
          prompt_tokens: totalPromptTokens,
          completion_tokens: totalCompletionTokens,
          total_tokens: totalPromptTokens + totalCompletionTokens,
          estimated: usedEstimated,
          pruned_images: lastPrunedImages,
          compacted_count: lastCompactedCount,
        },
        updated_messages: conversation,
      };
    }

    for (const tc of toolCalls) {
      const fnName = tc?.function?.name;
      const rawArgs = tc?.function?.arguments || "{}";
      let parsedArgs = {};
      let parseErr = null;
      try {
        parsedArgs = typeof rawArgs === "string" ? JSON.parse(rawArgs) : rawArgs;
      } catch (err) {
        parseErr = err;
      }

      let toolOutput;
      let ok = true;
      if (parseErr) {
        ok = false;
        toolOutput = {
          ok: false,
          stage: "arguments_parse",
          error: `工具参数不是合法 JSON：${parseErr.message}`,
        };
      } else {
        try {
          toolOutput = await executeTool(fnName, parsedArgs, workspaceDir);
          ok = toolOutput?.ok !== false;
          if (fnName === "generate_and_validate_csv" && ok) {
            if (toolOutput.synced_lci) syncedLci = toolOutput.synced_lci;
            artifacts.push({
              run_id: toolOutput.run_id,
              csv_file: toolOutput.csv_file,
              checklist_file: toolOutput.checklist_file,
              csv_download_url: toolOutput.csv_download_url,
              checklist_download_url: toolOutput.checklist_download_url,
              dict_used: toolOutput.dict_used,
              placeholder_count: toolOutput.placeholder_count ?? 0,
              unverified_external_count: toolOutput.unverified_external_count ?? 0,
              direct_emission_count: toolOutput.direct_emission_count ?? 0,
              stale_dict_count: toolOutput.stale_dict_count ?? 0,
              repair_notes: toolOutput.repair_notes || [],
              release_status: toolOutput.release_status || "draft_drill_only",
              unchanged_from_previous: Boolean(toolOutput.unchanged_from_previous),
              csv_summary: toolOutput.csv_summary || null,
              ledger_audit: toolOutput.ledger_audit || null,
            });
          } else if (fnName === "export_formal_origin_figure" && ok) {
            artifacts.push({
              kind: "origin_project",
              snapshot_id: toolOutput.snapshot_id,
              status: toolOutput.status,
              status_label: toolOutput.status_label,
              opju_file: toolOutput.opju_file,
              opju_download_url: toolOutput.opju_download_url,
              png_file: toolOutput.png_file || null,
              png_download_url: toolOutput.png_download_url || null,
              pdf_file: toolOutput.pdf_file || null,
              pdf_download_url: toolOutput.pdf_download_url || null,
              spec_file: toolOutput.spec_file,
              spec_download_url: toolOutput.spec_download_url,
              summary_csv_file: toolOutput.summary_csv_file,
              summary_csv_download_url: toolOutput.summary_csv_download_url,
              ps1_download_url: toolOutput.ps1_download_url,
              py_download_url: toolOutput.py_download_url,
              captions_download_url: toolOutput.captions_download_url,
            });
          } else if (fnName === "export_nature_sankey" && ok) {
            artifacts.push({
              kind: "nature_sankey",
              sankey_id: toolOutput.sankey_id,
              title: toolOutput.title,
              mode: toolOutput.mode,
              layers_count: toolOutput.layers_count,
              nodes_count: toolOutput.nodes_count,
              links_count: toolOutput.links_count,
              svg_file: toolOutput.svg_file,
              svg_download_url: toolOutput.svg_download_url,
              png_file: toolOutput.png_file || null,
              png_download_url: toolOutput.png_download_url || null,
              pdf_file: toolOutput.pdf_file || null,
              pdf_download_url: toolOutput.pdf_download_url || null,
              csv_file: toolOutput.csv_file || null,
              csv_download_url: toolOutput.csv_download_url || null,
            });
          }
        } catch (err) {
          ok = false;
          toolOutput = { ok: false, error: err.message };
        }
      }

      toolTrace.push({
        tool: fnName,
        args: parsedArgs,
        ok,
        summary:
          !ok || toolOutput?.ok === false
            ? toolOutput?.error || "工具执行返回失败"
            : fnName === "generate_and_validate_csv"
            ? `已生成 ${toolOutput.csv_file}${
                toolOutput.repair_notes?.length ? `（已自动纠偏 ${toolOutput.repair_notes.length} 项）` : ""
              }`
            : fnName === "extract_simapro_library"
            ? `已提取 ${toolOutput.count} 条过程`
            : fnName === "search_background_library"
            ? `命中 ${toolOutput.total_hits ?? toolOutput.results?.length ?? 0} 条候选`
            : fnName === "export_formal_origin_figure"
            ? toolOutput.opju_file
              ? `已生成 Origin 工程 ${toolOutput.opju_file}`
              : `已生成待重建 Origin 包 (${toolOutput.summary_csv_file || "CSV"})`
            : "执行成功",
      });

      conversation.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify(compactToolOutputForModel(fnName, toolOutput)),
      });
    }
  }

  return {
    reply: "后台工具调用已达到单轮上限，请查看上方工具执行记录并继续补充指示。",
    tool_trace: toolTrace,
    artifacts,
    synced_lci: syncedLci,
    token_usage: {
      prompt_tokens: totalPromptTokens,
      completion_tokens: totalCompletionTokens,
      total_tokens: totalPromptTokens + totalCompletionTokens,
      estimated: usedEstimated,
      pruned_images: lastPrunedImages,
      compacted_count: lastCompactedCount,
    },
    updated_messages: conversation,
  };
}

export async function testModelConnection(config) {
  const endpoint = normalizeCompletionsUrl(config?.baseUrl || "https://api.deepseek.com/v1");
  const model = String(config?.model || "deepseek-chat").trim();
  const apiKey = String(config?.apiKey || "").trim();

  if (!apiKey && !isLocalhostUrl(endpoint)) {
    throw new Error("请先填写 API Key（本地 Ollama 可留空）后再测试连接。");
  }

  const headers = {
    "Content-Type": "application/json",
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  const start = Date.now();

  try {
    const resp = await fetch(endpoint, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "Reply OK" }],
        max_tokens: 8,
        temperature: 0,
      }),
    });

    const rawText = await resp.text();
    let json = null;
    try {
      json = JSON.parse(rawText);
    } catch {
      // ignore non-json
    }

    if (!resp.ok) {
      const detail = json?.error?.message || json?.message || rawText.slice(0, 300);
      if (resp.status === 401 || resp.status === 403) {
        throw new Error(`API 认证失败 (${resp.status})：请检查 API Key 是否有效或余额是否充足。详情：${detail}`);
      }
      if (resp.status === 404) {
        throw new Error(`接口地址或模型不存在 (404)：请检查 Base URL 与 Model 名称。详情：${detail}`);
      }
      if (resp.status === 429) {
        throw new Error(`请求过于频繁或额度超限 (429)：${detail}`);
      }
      throw new Error(`连接测试失败 (${resp.status})：${detail}`);
    }

    if (!json || !Array.isArray(json.choices) || json.choices.length === 0) {
      throw new Error(`模型响应格式异常：${rawText.slice(0, 200)}`);
    }

    let toolsOk = null;
    let toolsNote = "";
    if (config?.testTools === true) {
      const tController = new AbortController();
      const tTimer = setTimeout(() => tController.abort(), 20000);
      try {
        const probeTool = [
          {
            type: "function",
            function: {
              name: "ping_probe",
              description: "Connectivity probe tool that echoes ok.",
              parameters: {
                type: "object",
                properties: { echo: { type: "string" } },
                required: ["echo"],
              },
            },
          },
        ];
        const tResp = await fetch(endpoint, {
          method: "POST",
          headers,
          signal: tController.signal,
          body: JSON.stringify({
            model,
            messages: [
              { role: "user", content: 'Please call the ping_probe tool now with {"echo":"ok"}.' },
            ],
            tools: probeTool,
            tool_choice: "auto",
            max_tokens: 64,
            temperature: 0,
          }),
        });
        const tRaw = await tResp.text();
        let tJson = null;
        try {
          tJson = JSON.parse(tRaw);
        } catch {
          // ignore
        }
        if (!tResp.ok) {
          toolsOk = false;
          toolsNote = `接口拒绝 tools 参数 (HTTP ${tResp.status})，AI 无法调用后台工具`;
        } else {
          const tCalls = tJson?.choices?.[0]?.message?.tool_calls;
          let hitValidProbe = false;
          let probeErr = "";
          if (Array.isArray(tCalls)) {
            for (const c of tCalls) {
              if (c?.function?.name !== "ping_probe") continue;
              if (typeof c.id !== "string" || !c.id.trim()) {
                probeErr = "tool_calls 缺少合法 id";
                break;
              }
              if (c.type !== "function") {
                probeErr = `tool_calls type 应为 function，实际为 ${c.type}`;
                break;
              }
              try {
                const parsedArgs =
                  typeof c.function.arguments === "string"
                    ? JSON.parse(c.function.arguments)
                    : c.function.arguments;
                if (parsedArgs && parsedArgs.echo === "ok") {
                  hitValidProbe = true;
                  break;
                }
                probeErr = "ping_probe 参数缺少预期 echo='ok'";
              } catch {
                probeErr = "ping_probe 的 arguments 不是合法 JSON";
              }
            }
          }
          if (hitValidProbe) {
            toolsOk = true;
            toolsNote = "实测成功触发合法 tool_calls (ping_probe)";
          } else {
            toolsOk = false;
            toolsNote = probeErr
              ? `工具调用探针校验未通过：${probeErr}`
              : "接口返回了 HTTP 200 但未实际触发 tool_calls，可能不支持自动工具调用，建议换模型或用右侧离线工作台";
          }
        }
      } catch (e) {
        toolsOk = false;
        toolsNote =
          e.name === "AbortError" ? "Tool-Calling 探测超时（20 秒）" : `Tool-Calling 探测异常：${e.message}`;
      } finally {
        clearTimeout(tTimer);
      }
    }

    return {
      ok: true,
      text_ok: true,
      tools_ok: toolsOk,
      tools_note: toolsNote,
      model,
      endpoint,
      latency_ms: Date.now() - start,
      reply_preview: String(json.choices[0]?.message?.content || "OK").slice(0, 40),
    };
  } catch (err) {
    if (err.name === "AbortError") {
      throw new Error("连接测试超时（20 秒），请检查网络或代理设置。");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function enhanceReportNarrative({ config, summaryPayload }) {
  const endpoint = normalizeCompletionsUrl(config?.baseUrl || "https://api.deepseek.com/v1");
  const model = String(config?.model || "deepseek-chat").trim();
  const apiKey = String(config?.apiKey || "").trim();

  if (!apiKey && !isLocalhostUrl(endpoint)) {
    throw new Error("请先在右上角“模型设置”配置 API Key 后再使用 AI 撰写学术讨论。");
  }

  const res = await callChatCompletions({
    endpoint,
    apiKey,
    model,
    messages: [
      {
        role: "system",
        content:
          "你是环境工程与 LCA 期刊审稿级写作者。根据提供的真实计算结果摘要，撰写 1 段 250-380 字的学术讨论与减排建议（中文，严谨客观，严禁篡改或编造任何未提供的数值，不得输出合规性正式证明或跨类别归一化相加结论）。",
      },
      {
        role: "user",
        content: `请基于以下真实结果摘要撰写第 5 节讨论与建议：\n${JSON.stringify(summaryPayload)}`,
      },
    ],
  });
  return {
    ok: true,
    narrative: String(res.message?.content || "").trim(),
    usage: res.usage || null,
  };
}
