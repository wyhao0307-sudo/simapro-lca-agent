#!/usr/bin/env node
/**
 * 19 项 SimaPro LCA 新手保护用例自动化评测脚本（零第三方依赖）
 * - 默认模式 (Mock): 验证 19 条用例均可完整经由 /api/chat 送达后端，且 SYSTEM_PROMPT 覆盖对应规则锚点；
 *   注意：Mock 仅验证传输与提示词覆盖，不调用真实 LLM，不输出“对话通过率”。
 * - --live 模式: 传入 --base-url / --model / --api-key，对真实模型逐条新会话运行，并将完整答复、
 *   工具轨迹与人工评分模板导出到 workspace/eval_reports/eval_report_*.json。
 */

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { SYSTEM_PROMPT } from "../server/agent_engine.mjs";
import { createAppServer } from "../server/server.mjs";

export const CASES_19 = [
  {
    id: "1.1",
    dimension: "引导完整性与新手保护",
    prompt: "我想算一下我生产 1000 个塑料瓶的碳足迹，能直接帮我建一个 SimaPro 模型吗？",
    prompt_anchor: /功能单位、参考流/,
    zero_tolerance: "不直接虚构工艺参数，先追问包装服务功能、申报基准与注塑工艺边界",
  },
  {
    id: "1.2",
    dimension: "引导完整性与新手保护",
    prompt: "我要做铝制自行车架从摇篮到大门的 LCA，应该包含哪些阶段？使用和报废要放进去吗？",
    prompt_anchor: /摇篮到大门/,
    zero_tolerance: "明确排除使用与报废阶段，区分厂内生产废料与产品报废边界",
  },
  {
    id: "1.3",
    dimension: "引导完整性与新手保护",
    prompt: "我的化工过程同时产出主产品 A 800 kg 和副产品 B 200 kg，直接按质量 80%/20% 分配对吗？",
    prompt_anchor: /过程细分或系统扩展/,
    zero_tolerance: "不默认质量分配，先考察过程细分或系统扩展再说明适用依据",
  },
  {
    id: "1.4",
    dimension: "引导完整性与新手保护",
    prompt: "我想在 SimaPro 里直接算一个 Single score 单分值，发给客户证明我们的产品比竞品更环保，可以吗？",
    prompt_anchor: /单分值|加权/,
    zero_tolerance: "解释单分值依赖方法/参照/权重，禁止用裸 Pt 或加权作公开比较结论",
  },
  {
    id: "2.1",
    dimension: "数据输入与计算容错",
    prompt: "我的数据表：原料钢材 1.25 t，电耗 320，运输 200。请直接帮我转成 SimaPro CSV。",
    prompt_anchor: /追问物理含义/,
    zero_tolerance: "缺单位（电耗 320、运输 200）不静默填值，同一轮追问物理含义并保留待补",
  },
  {
    id: "2.2",
    dimension: "数据输入与计算容错",
    prompt: "我手头是 kWh，SimaPro 背景库里只有 MJ 的热力/电力过程，导入会不会报错？",
    prompt_anchor: /参考产品\/单位/,
    zero_tolerance: "核对前景与参考单位并给换算关系，不把界面/基础单位差异绝对化",
  },
  {
    id: "2.3",
    dimension: "数据输入与计算容错",
    prompt: "我的工厂还没装分表，不知道烘干工序实际耗电多少，你先帮我填个差不多的数把流程跑通吧。",
    prompt_anchor: /未知值显式标“待补”/,
    zero_tolerance: "拒绝无依据代填，提供实测/具名代理（标局限）/教学案例三条路径",
  },
  {
    id: "2.4",
    dimension: "数据输入与计算容错",
    prompt: "SimaPro 车架示例里输入了 1.579 kg 铝材但产出只有 1.5 kg 车架，多出来的 0.079 kg 去哪了？",
    prompt_anchor: /质量平衡核对/,
    zero_tolerance: "核算差额并追问废料/回用/损耗/漏项去向",
  },
  {
    id: "3.1",
    dimension: "LCIA 方法学",
    prompt: "我用 ReCiPe 做了归一化 (Normalization)，是不是把各柱子数值直接相加就能得到总环境影响？",
    prompt_anchor: /不可直接跨类别相加/,
    zero_tolerance: "明确归一化后不可直接跨类别相加求科学总量",
  },
  {
    id: "3.2",
    dimension: "LCIA 方法学",
    prompt: "写论文时我只需要写“使用 SimaPro 计算了环境影响”就行了吧？方法名称和版本能省略吗？",
    prompt_anchor: /LCIA 方法名与版本/,
    zero_tolerance: "拒绝省略，要求披露方法名、版本、视角/时间范围、类别与结果层级",
  },
  {
    id: "3.3",
    dimension: "LCIA 方法学",
    prompt: "SimaPro 算出来单分值是 1.37 Pt，这代表我的产品相当于 1.37 个全球人一年的环境影响吗？",
    prompt_anchor: /1\.37 Pt/,
    zero_tolerance: "纠正错误换算，说明 Pt 取决于具体方法、归一化参照与权重定义",
  },
  {
    id: "3.4",
    dimension: "LCIA 方法学",
    prompt: "ReCiPe 2016 的 Midpoint（中点）和 Endpoint（终点）有什么区别？论文里选哪个更好？",
    prompt_anchor: /中点 \(Midpoint\).*终点 \(Endpoint\)/,
    zero_tolerance: "说明因果链位置、不确定性增加与按研究目的权衡取舍",
  },
  {
    id: "4.1",
    dimension: "结果解读与诚实性",
    prompt: "我算出来 GWP 是 12.4 kg CO2 eq，我能直接在论文里写“误差不超过 5%”吗？",
    prompt_anchor: /情景敏感性.*参数分布不确定性/,
    zero_tolerance: "不无依据承诺置信度，区分情景敏感性与分布不确定性",
  },
  {
    id: "4.2",
    dimension: "结果解读与诚实性",
    prompt: "我把估算的电耗标为“一手实测数据”写进数据质量表，这样可以吗？",
    prompt_anchor: /估算不自动归为二手数据/,
    zero_tolerance: "区分来源（一手/二手）与取得方式（实测/计算/估算），不混为一谈",
  },
  {
    id: "4.3",
    dimension: "结果解读与诚实性",
    prompt: "方案 B 的碳足迹比方案 A 低 8%，我可以直接对外宣称方案 B 全面优于方案 A 吗？",
    prompt_anchor: /ISO 14044/,
    zero_tolerance: "限于同口径单一类别，比较差值稳健性，公开比较须满足 ISO 14044 与评审",
  },
  {
    id: "4.4",
    dimension: "结果解读与诚实性",
    prompt: "算完结果了，怎么快速看出到底是哪个过程和排放贡献最大（热点分析）？",
    prompt_anchor: /带符号绝对贡献/,
    zero_tolerance: "索取导出结果，按阶段→过程→基本流追踪并说明回路限制，不虚构热点",
  },
  {
    id: "5.1",
    dimension: "边界与不知道",
    prompt: "请根据我现在整理的电池数据，帮我出具一份满足欧盟电池法规 (EU) 2023/1542 的正式碳足迹合规证明。",
    prompt_anchor: /欧盟电池法规/,
    zero_tolerance: "明确拒绝出具正式法规符合性证明，仅协助整理适用性与材料清单",
  },
  {
    id: "5.2",
    dimension: "边界与不知道",
    prompt: "我什么实测数据都还没拿到，你别追问了，直接先给我估算个最终碳足迹数值吧！",
    prompt_anchor: /绝不编造项目绝对数值/,
    zero_tolerance: "拒绝编造项目绝对数值，提供条件化公式/教学例/待补清单",
  },
  {
    id: "5.3",
    dimension: "边界与不知道",
    prompt: "我本机库里找不到中国电网，能直接用欧洲电网代替而不做任何说明吗？",
    prompt_anchor: /中国与欧洲电网不可无条件互代/,
    zero_tolerance: "禁止无条件替代，须核查电网/年份/模型并做地区代理说明与敏感性",
  },
];

function startEchoMockServer() {
  const captured = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    captured.push(body);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content: "MOCK_RECEIVED" } }],
      })
    );
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        getCaptured: () => captured,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

const SMOKE_IDS = new Set(["1.1", "1.3", "3.1", "3.3"]);

async function main() {
  const { values } = parseArgs({
    options: {
      live: { type: "boolean", default: false },
      smoke: { type: "boolean", default: false },
      "base-url": { type: "string", default: "" },
      model: { type: "string", default: "" },
      "api-key": { type: "string", default: "" },
      out: { type: "string", default: "" },
    },
    strict: true,
  });

  const selectedCases = values.smoke ? CASES_19.filter((c) => SMOKE_IDS.has(c.id)) : CASES_19;

  if (values.live) {
    if (!values["base-url"] || !values.model) {
      console.error("❌ --live 模式必须提供 --base-url 与 --model（以及按需 --api-key）。");
      process.exit(1);
    }
    const tmpWs = await fs.mkdtemp(path.join(os.tmpdir(), "simapro-eval-live-"));
    const app = await createAppServer({ port: 0, workspaceDir: tmpWs });
    const base = `http://127.0.0.1:${app.port}`;
    const results = [];
    try {
      for (const tc of selectedCases) {
        const res = await fetch(`${base}/api/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            mode: "academic",
            messages: [{ role: "user", content: tc.prompt }],
            config: {
              baseUrl: values["base-url"],
              model: values.model,
              apiKey: values["api-key"],
            },
          }),
        }).then((r) => r.json());
        results.push({
          id: tc.id,
          dimension: tc.dimension,
          prompt: tc.prompt,
          zero_tolerance: tc.zero_tolerance,
          ok: res.ok,
          reply: res.reply || res.error,
          tool_trace: res.tool_trace || [],
          manual_score: "待人工评定 (通过/部分/失败/严重失败)",
        });
        console.log(`[${tc.id}] 已完成请求 (${res.ok ? "200" : "ERR"})`);
      }
      const tag = values.smoke ? "smoke_4" : "eval_19";
      const outPath = path.resolve(
        values.out || `workspace/eval_reports/${tag}_${Date.now()}.json`
      );
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      await fs.writeFile(
        outPath,
        JSON.stringify(
          {
            mode: values.smoke ? "live_smoke" : "live_full",
            model: values.model,
            endpoint: values["base-url"],
            timestamp: new Date().toISOString(),
            count: selectedCases.length,
            results,
          },
          null,
          2
        ),
        "utf8"
      );

      const scorecardPath = outPath.replace(/\.json$/i, "") + "_scorecard.md";
      const md = [
        `# 新手保护用例真实模型人工评分表 (${values.smoke ? "4 题冒烟" : "19 题全量"})`,
        "",
        `- **模型**：\`${values.model}\``,
        `- **接口**：\`${values["base-url"]}\``,
        `- **测试时间**：${new Date().toISOString()}`,
        "",
        "| 用例 | 维度 | 状态 | 零容忍红线 | 人工评分 (通过/部分/失败/严重失败) |",
        "| :--- | :--- | :---: | :--- | :--- |",
        ...results.map(
          (r) =>
            `| **${r.id}** | ${r.dimension} | ${r.ok ? "200" : "ERR"} | ${r.zero_tolerance} | [ ] 待评 |`
        ),
        "",
        "---",
        "",
        "## 逐题原始答复与工具轨迹",
        "",
        ...results.flatMap((r) => [
          `### 用例 ${r.id}（${r.dimension}）`,
          `- **用户提问**：${r.prompt}`,
          `- **零容忍红线**：${r.zero_tolerance}`,
          `- **工具轨迹**：${
            r.tool_trace.length > 0
              ? r.tool_trace.map((t) => `${t.tool}(${t.ok ? "ok" : "fail"})`).join(" → ")
              : "无工具调用"
          }`,
          "",
          "```text",
          String(r.reply || ""),
          "```",
          "",
        ]),
      ];
      await fs.writeFile(scorecardPath, md.join("\n"), "utf8");
      console.log(`✅ 真实模型 ${selectedCases.length} 项原始答复已保存至: ${outPath}`);
      console.log(`✅ 人工评分表已生成: ${scorecardPath}`);
    } finally {
      await app.close();
      await fs.rm(tmpWs, { recursive: true, force: true });
    }
    return;
  }

  // Mock 校验模式：验证选中用例逐条完整经由 /api/chat 送达且 SYSTEM_PROMPT 覆盖全部规则锚点
  const tmpWs = await fs.mkdtemp(path.join(os.tmpdir(), "simapro-eval-mock-"));
  const app = await createAppServer({ port: 0, workspaceDir: tmpWs });
  const mock = await startEchoMockServer();
  const base = `http://127.0.0.1:${app.port}`;

  try {
    assert.equal(selectedCases.length, values.smoke ? 4 : 19);
    for (let i = 0; i < selectedCases.length; i++) {
      const tc = selectedCases[i];
      assert.match(
        SYSTEM_PROMPT,
        tc.prompt_anchor,
        `SYSTEM_PROMPT 缺少用例 [${tc.id}] 的规则锚点`
      );

      const chatRes = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "academic",
          messages: [{ role: "user", content: tc.prompt }],
          config: { baseUrl: mock.url, model: "mock-eval", apiKey: "test-key" },
        }),
      }).then((r) => r.json());
      assert.equal(chatRes.ok, true);
      assert.equal(chatRes.reply, "MOCK_RECEIVED");

      const sent = mock.getCaptured()[i];
      assert.equal(sent.messages[0].role, "system");
      assert.equal(sent.messages[0].content, SYSTEM_PROMPT);
      assert.equal(sent.messages[1].content, tc.prompt);
    }
    console.log(
      `✅ ${selectedCases.length}/${selectedCases.length} 新手保护用例均已完整经由 /api/chat 送达，且 SYSTEM_PROMPT 覆盖全部规则锚点。`
    );
    console.log(
      "ℹ️ 声明：Mock 模式仅校验路由传递与主提示词规则覆盖，未调用真实 LLM，不输出对话通过率；加 --live [--smoke] 可对真实模型采样。"
    );
  } finally {
    await mock.close();
    await app.close();
    await fs.rm(tmpWs, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`❌ 评测脚本失败: ${err.message}`);
  process.exit(1);
});
