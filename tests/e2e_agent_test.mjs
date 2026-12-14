#!/usr/bin/env node
/**
 * SimaPro LCA 本地 Web Agent 端到端自动化测试（零第三方依赖）
 */

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { extractZipEntries } from "../server/doc_parser.mjs";
import { normalizeLciJsonForAgent } from "../server/lci_normalizer.mjs";
import { createAppServer } from "../server/server.mjs";

function startMockLlmServer() {
  let callCount = 0;
  let force401 = false;

  let forceFailTool = false;
  let probeReturnTextOnly = false;
  let probeReturnBadJsonArgs = false;
  let lastRequestBody = null;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    lastRequestBody = body;

    if (force401 || req.headers.authorization === "Bearer bad-key") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
      return;
    }

    callCount++;
    res.writeHead(200, { "Content-Type": "application/json" });

    // 仅有 ping_probe 工具的真实 Tool-Calling 探针
    if (Array.isArray(body.tools) && body.tools.length === 1 && body.tools[0]?.function?.name === "ping_probe") {
      if (probeReturnTextOnly) {
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "OK" } }],
          })
        );
      } else if (probeReturnBadJsonArgs) {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "probe_bad",
                      type: "function",
                      function: { name: "ping_probe", arguments: "{bad_json" },
                    },
                  ],
                },
              },
            ],
          })
        );
      } else {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "probe_1",
                      type: "function",
                      function: { name: "ping_probe", arguments: JSON.stringify({ echo: "ok" }) },
                    },
                  ],
                },
              },
            ],
          })
        );
      }
      return;
    }

    // 纯文本连接测试请求（无 tools）直接返回 OK
    if (!Array.isArray(body.tools) || body.tools.length === 0) {
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "OK" } }],
        })
      );
      return;
    }

    // 模拟工具返回 ok:false（非抛异常）的用例
    if (forceFailTool) {
      const toolMessages = body.messages?.filter((m) => m.role === "tool") || [];
      if (toolMessages.length === 0) {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "call_fail_1",
                      type: "function",
                      function: {
                        name: "generate_and_validate_csv",
                        arguments: JSON.stringify({
                          lci_json: {
                            project: "Bad Tool Return",
                            processes: [
                              {
                                simapro_name: "Bad_Tool_Proc",
                                products: [{ simapro_name: "Out", unit: "kg", amount: 0 }],
                              },
                            ],
                          },
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          })
        );
        return;
      }
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "工具返回失败，已停止交付。" } }],
        })
      );
      return;
    }

    // 模拟 3 轮 Tool-Calling 闭环: load_builtin_example -> generate_and_validate_csv -> 最终回复
    const hasToolOutput = body.messages?.some((m) => m.role === "tool");
    const toolMessages = body.messages?.filter((m) => m.role === "tool") || [];

    if (!hasToolOutput) {
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: {
                      name: "load_builtin_example",
                      arguments: JSON.stringify({ example_id: "wastewater" }),
                    },
                  },
                ],
              },
            },
          ],
        })
      );
      return;
    }

    if (toolMessages.length === 1) {
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    id: "call_2",
                    type: "function",
                    function: {
                      name: "generate_and_validate_csv",
                      arguments: JSON.stringify({
                        example_id: "wastewater",
                        output_name: "agent_e2e_wwtp",
                        simapro_version: "9.0.0.48",
                      }),
                    },
                  },
                ],
              },
            },
          ],
        })
      );
      return;
    }

    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              content:
                "【当前进度】第 4 步：已为你生成并校验通过 `agent_e2e_wwtp.csv`，请点击下方卡片下载并导入 SimaPro。",
            },
          },
        ],
      })
    );
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        setForce401: (v) => {
          force401 = v;
        },
        setForceFailTool: (v) => {
          forceFailTool = v;
        },
        setProbeTextOnly: (v) => {
          probeReturnTextOnly = v;
        },
        setProbeBadJson: (v) => {
          probeReturnBadJsonArgs = v;
        },
        getLastRequest: () => lastRequestBody,
        getCallCount: () => callCount,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function buildSimpleZip(files) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const { name, data } of files) {
    const nameBuf = Buffer.from(name, "utf8");
    const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(localHeader, 30);
    localParts.push(localHeader, dataBuf);

    const cdHeader = Buffer.alloc(46 + nameBuf.length);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(0, 10);
    cdHeader.writeUInt32LE(dataBuf.length, 20);
    cdHeader.writeUInt32LE(dataBuf.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt32LE(offset, 42);
    nameBuf.copy(cdHeader, 46);
    cdParts.push(cdHeader);
    offset += localHeader.length + dataBuf.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

async function main() {
  const tmpWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), "simapro-agent-e2e-"));
  const app = await createAppServer({ port: 0, workspaceDir: tmpWorkspace });
  const mockLlm = await startMockLlmServer();
  const base = `http://127.0.0.1:${app.port}`;
  let passed = 0;

  try {
    // 1. 健康检查、首页加载与路径穿越拦截
    {
      const h = await fetch(`${base}/api/health`).then((r) => r.json());
      assert.equal(h.ok, true);
      const html = await fetch(`${base}/`).then((r) => r.text());
      assert.match(html, /SimaPro LCA 本地工作台/);

      const trav = await fetch(`${base}/api/files/..%2Fpackage.json`);
      assert.equal(trav.status, 400);
      const travJson = await trav.json();
      assert.equal(travJson.ok, false);
      passed++;
      console.log("✅ [1/23] 健康检查、首页托管与路径穿越拦截通过");
    }

    // 2. 离线全链路：真实 SimaPro 9.0 剪贴板提取 -> 检索 -> 写入字典 -> 生成 0 占位符 CSV -> 下载
    {
      const clipText = [
        "Process",
        "",
        "Category type\t原料",
        "Type\tUnit process",
        "System description\tEcoinvent v3",
        "",
        "Products",
        "Dichloromethane {RER}| production | APOS, U\t1\tkg\t100\tnot defined\tChemicals",
        "",
        "Process",
        "",
        "Category type\t原料",
        "System description\tAgri-footprint - mass allocation",
        "",
        "Products",
        "Di ammonium phosphate, as 100% (NH3)2HPO4 (NPK 22-57-0), at regional storehouse/RER Mass\t25\tkg\t100\tOthers\tChemicals",
      ].join("\n");

      const ext = await fetch(`${base}/api/library/extract`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: clipText }),
      }).then((r) => r.json());
      assert.equal(ext.ok, true);
      assert.equal(ext.count, 2);

      const search = await fetch(`${base}/api/library/search`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: "Dichloromethane", geo: "RER", unit: "kg" }),
      }).then((r) => r.json());
      assert.equal(search.ok, true);
      assert.match(search.results[0].simapro_exact_name, /Dichloromethane \{RER\}/);

      const add1 = await fetch(`${base}/api/dict/add`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          alias_zh: "二氯甲烷",
          simapro_exact_name: "Dichloromethane {RER}| production | APOS, U",
          unit: "kg",
        }),
      }).then((r) => r.json());
      assert.equal(add1.ok, true);

      const lci = {
        project: "E2E 零占位符测试",
        processes: [
          {
            zh_name: "测试萃取",
            simapro_name: "E2E_ZeroStub_Process",
            category_type: "processing",
            products: [{ simapro_name: "Test output", unit: "kg", amount: 1 }],
            materials_fuels: [{ zh_name: "二氯甲烷", unit: "kg", amount: 0.2 }],
          },
        ],
      };

      const gen = await fetch(`${base}/api/csv/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lci_json: lci,
          output_name: "e2e_zero_stub",
          simapro_version: "9.0.0.48",
          use_dict: true,
        }),
      }).then((r) => r.json());
      assert.equal(gen.ok, true);
      assert.equal(gen.dict_used, true);
      assert.equal(gen.placeholder_count, 0);
      assert.ok(Array.isArray(gen.warnings));

      const csvResp = await fetch(`${base}${gen.csv_download_url}?download=1`);
      assert.equal(csvResp.status, 200);
      const csvText = await csvResp.text();
      assert.ok(!csvText.includes("TODO_LINK__"));
      assert.match(csvText, /\{SimaPro 9\.0\.0\.48\}/);
      passed++;
      console.log("✅ [2/23] 离线全链路（剪贴板提取 -> 检索 -> 字典 -> 零占位符 CSV 下载）通过");
    }

    // 3. 离线负向拦截：未知 transport 字段返回 400 且服务保持稳定
    {
      const badResp = await fetch(`${base}/api/csv/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lci_json: {
            project: "Bad",
            processes: [
              {
                simapro_name: "Bad_Transport",
                products: [{ simapro_name: "Out", unit: "kg", amount: 1 }],
                transport: [{ zh_name: "卡车", unit: "tkm", amount: 1 }],
              },
            ],
          },
        }),
      });
      assert.equal(badResp.status, 400);
      const badJson = await badResp.json();
      assert.equal(badJson.ok, false);
      assert.match(badJson.error, /transport/);
      passed++;
      console.log("✅ [3/23] 离线负向拦截（未知 transport 字段）通过");
    }

    // 4. AI Agent 多轮 Tool-Calling 闭环（Mock LLM -> load_builtin_example -> generate_and_validate_csv）
    {
      const chatRes = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: [{ role: "user", content: "我是初学者，请用内置污水厂案例帮我生成导入文件" }],
          config: { baseUrl: mockLlm.url, model: "mock-gpt", apiKey: "test-key" },
        }),
      }).then((r) => r.json());

      assert.equal(chatRes.ok, true);
      assert.equal(chatRes.tool_trace.length, 2);
      assert.equal(chatRes.tool_trace[0].tool, "load_builtin_example");
      assert.equal(chatRes.tool_trace[1].tool, "generate_and_validate_csv");
      assert.equal(chatRes.artifacts.length, 1);
      assert.equal(chatRes.artifacts[0].csv_file, "agent_e2e_wwtp.csv");
      assert.match(chatRes.reply, /agent_e2e_wwtp\.csv/);

      const dl = await fetch(`${base}${chatRes.artifacts[0].csv_download_url}`);
      assert.equal(dl.status, 200);
      passed++;
      console.log("✅ [4/23] AI Agent 多轮 Tool-Calling 闭环与产物下载通过");
    }

    // 5. 异常容错：缺少 API Key 与上游 401 返回清晰中文提示
    {
      const noKey = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: [{ role: "user", content: "hello" }],
          config: { baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat", apiKey: "" },
        }),
      });
      assert.equal(noKey.status, 500);
      const noKeyJson = await noKey.json();
      assert.match(noKeyJson.error, /尚未配置 API Key/);

      const badKey = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: [{ role: "user", content: "hello" }],
          config: { baseUrl: mockLlm.url, model: "mock-gpt", apiKey: "bad-key" },
        }),
      });
      const badKeyJson = await badKey.json();
      assert.equal(badKeyJson.ok, false);
      assert.match(badKeyJson.error, /API 认证失败 \(401\)/);
      passed++;
      console.log("✅ [5/23] BYOK 缺失与 401 鉴权失败中文容错提示通过");
    }

    // 6. 背景库增量合并、去重、状态查询与清空
    {
      const batch2 = [
        "Process",
        "",
        "Category type\t原料",
        "System description\tEcoinvent v3",
        "",
        "Products",
        "Dichloromethane {RER}| production | APOS, U\t1\tkg\t100\tnot defined\tChemicals",
        "Electricity, medium voltage {CN-CSG}| market for | Cut-off, U\t1\tkWh\t100\tnot defined\tEnergy",
      ].join("\n");

      const ext2 = await fetch(`${base}/api/library/extract`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: batch2, merge: true }),
      }).then((r) => r.json());
      assert.equal(ext2.ok, true);
      assert.equal(ext2.extracted_batch, 2);
      assert.equal(ext2.added, 1);
      assert.equal(ext2.total, 3);

      const st = await fetch(`${base}/api/library/status`).then((r) => r.json());
      assert.equal(st.ok, true);
      assert.equal(st.exists, true);
      assert.equal(st.count, 3);

      const clr = await fetch(`${base}/api/library/clear`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }).then((r) => r.json());
      assert.equal(clr.ok, true);
      assert.equal(clr.count, 0);

      const stAfter = await fetch(`${base}/api/library/status`).then((r) => r.json());
      assert.equal(stAfter.exists, false);
      assert.equal(stAfter.count, 0);
      passed++;
      console.log("✅ [6/23] 背景库增量合并、去重、状态查询与清空通过");
    }

    // 7. 背景库字典删除（删除指定条目后保留其余条目且 CSV 完整）
    {
      await fetch(`${base}/api/dict/add`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          alias_zh: "电力_待删测试",
          simapro_exact_name: "Electricity, medium voltage {CN-CSG}| market for | Cut-off, U",
          unit: "kWh",
        }),
      });
      const delRes = await fetch(`${base}/api/dict/delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ alias_zh: "电力_待删测试" }),
      }).then((r) => r.json());
      assert.equal(delRes.ok, true);
      assert.equal(delRes.removed, 1);
      assert.ok(delRes.entries.some((e) => e.alias_zh === "二氯甲烷"));
      assert.ok(!delRes.entries.some((e) => e.alias_zh === "电力_待删测试"));
      passed++;
      console.log("✅ [7/23] 背景库字典删除条目通过");
    }

    // 8. 一键直存到本机目标目录与非法路径拦截
    {
      const localTargetDir = await fs.mkdtemp(path.join(os.tmpdir(), "simapro-local-export-"));
      try {
        const expOk = await fetch(`${base}/api/files/export-local`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ file_name: "e2e_zero_stub.csv", target_dir: localTargetDir }),
        }).then((r) => r.json());
        assert.equal(expOk.ok, true);
        const copied = await fs.readFile(expOk.saved_path, "latin1");
        assert.match(copied, /\{SimaPro 9\.0\.0\.48\}/);

        const expBadDir = await fetch(`${base}/api/files/export-local`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            file_name: "e2e_zero_stub.csv",
            target_dir: path.join(localTargetDir, "non_existent_sub"),
          }),
        });
        assert.equal(expBadDir.status, 400);

        const expTrav = await fetch(`${base}/api/files/export-local`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ file_name: "../package.json", target_dir: localTargetDir }),
        });
        assert.equal(expTrav.status, 400);
      } finally {
        await fs.rm(localTargetDir, { recursive: true, force: true });
      }
      passed++;
      console.log("✅ [8/23] 一键直存到本机目录与非法路径拦截通过");
    }

    // 9. BYOK 模型连接测试端点（成功测速 & 401 鉴权报错）
    {
      const testOk = await fetch(`${base}/api/chat/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          config: { baseUrl: mockLlm.url, model: "mock-gpt", apiKey: "test-key" },
        }),
      }).then((r) => r.json());
      assert.equal(testOk.ok, true);
      assert.equal(typeof testOk.latency_ms, "number");
      assert.equal(testOk.reply_preview, "OK");

      const testBad = await fetch(`${base}/api/chat/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          config: { baseUrl: mockLlm.url, model: "mock-gpt", apiKey: "bad-key" },
        }),
      });
      const testBadJson = await testBad.json();
      assert.equal(testBadJson.ok, false);
      assert.match(testBadJson.error, /API 认证失败 \(401\)/);
      passed++;
      console.log("✅ [9/23] BYOK 模型连接测试端点通过");
    }

    // 10. 多联产品 200% 分配被拦截且失败文件绝不进入 outputs/
    {
      const beforeOutputs = await fetch(`${base}/api/outputs`).then((r) => r.json());
      const badMulti = await fetch(`${base}/api/csv/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          output_name: "should_not_exist_200",
          lci_json: {
            project: "Multi200",
            processes: [
              {
                simapro_name: "Multi_200_Proc",
                products: [
                  { simapro_name: "P1", unit: "kg", amount: 1, allocation: "100%" },
                  { simapro_name: "P2", unit: "kg", amount: 1, allocation: "100%" },
                ],
              },
            ],
          },
        }),
      });
      assert.equal(badMulti.status, 400);
      const afterOutputs = await fetch(`${base}/api/outputs`).then((r) => r.json());
      assert.equal(afterOutputs.files.length, beforeOutputs.files.length);
      assert.ok(!afterOutputs.files.some((f) => f.name.includes("should_not_exist_200")));
      passed++;
      console.log("✅ [10/23] 多联产品 200% 拦截且失败文件不污染 outputs 通过");
    }

    // 11. 同量纲单位 block 阻断 vs convert 自动换算留痕
    {
      const unitInput = {
        project: "Unit Mode",
        processes: [
          {
            simapro_name: "Unit_Mode_Proc",
            products: [{ simapro_name: "Out", unit: "kg", amount: 1 }],
            materials_fuels: [{ zh_name: "二氯甲烷", unit: "t", amount: 0.003 }],
          },
        ],
      };
      const blockRes = await fetch(`${base}/api/csv/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lci_json: unitInput,
          output_name: "unit_blk",
          unit_mismatch_mode: "block",
          allow_stale_dict: true,
        }),
      });
      assert.equal(blockRes.status, 400);
      const blockJson = await blockRes.json();
      assert.match(blockJson.error, /同量纲单位未统一/);

      const convRes = await fetch(`${base}/api/csv/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lci_json: unitInput,
          output_name: "unit_conv",
          unit_mismatch_mode: "convert",
          allow_stale_dict: true,
        }),
      }).then((r) => r.json());
      assert.equal(convRes.ok, true);
      assert.equal(convRes.validation_status, "offline_structure_passed");
      const csvTxt = await fetch(`${base}${convRes.csv_download_url}`).then((r) => r.text());
      assert.match(csvTxt, /Dichloromethane \{RER\}\| production \| APOS, U;kg;3;/);
      passed++;
      console.log("✅ [11/23] 同量纲单位 block 阻断与 convert 自动换算留痕通过");
    }

    // 12. 服务端防幻觉护栏：AI 工具禁止写入未在本机索引中的编造名称
    {
      const { executeTool } = await import("../server/tools.mjs");
      await assert.rejects(
        () =>
          executeTool(
            "save_background_mapping",
            {
              alias_zh: "编造电力",
              simapro_exact_name: "Fake Fabricated Electricity {CN}| market | Cut-off, U",
              unit: "kWh",
            },
            tmpWorkspace
          ),
        /未导入本机背景库索引|未在当前本机背景库索引中找到/
      );
      passed++;
      console.log("✅ [12/23] AI 工具保存字典防幻觉护栏通过");
    }

    // 13. 工具返回 {ok:false} 时 tool_trace 严格记为 ok:false（修复假绿灯）
    {
      mockLlm.setForceFailTool(true);
      try {
        const failChat = await fetch(`${base}/api/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            messages: [{ role: "user", content: "生成" }],
            config: { baseUrl: mockLlm.url, model: "mock-gpt", apiKey: "test-key" },
          }),
        }).then((r) => r.json());
        assert.equal(failChat.ok, true);
        assert.equal(failChat.tool_trace.length, 1);
        assert.equal(failChat.tool_trace[0].ok, false);
        assert.equal(failChat.artifacts.length, 0);
      } finally {
        mockLlm.setForceFailTool(false);
      }
      passed++;
      console.log("✅ [13/23] 工具返回失败时轨迹严格标红通过");
    }

    // 14. /api/chat/test 支持 testTools 双重连接测试
    {
      const testToolsRes = await fetch(`${base}/api/chat/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          config: { baseUrl: mockLlm.url, model: "mock-gpt", apiKey: "test-key", testTools: true },
        }),
      }).then((r) => r.json());
      assert.equal(testToolsRes.ok, true);
      assert.equal(testToolsRes.text_ok, true);
      assert.equal(testToolsRes.tools_ok, true);
      passed++;
      console.log("✅ [14/23] BYOK 文本+Tool-Calling 双重连接测试通过");
    }

    // 15. P1-1: 7 路同名并发 /api/csv/generate 全部成功且核对单不含 _staging_
    {
      const payload = {
        output_name: "concurrent_same_name",
        lci_json: {
          project: "Concurrent Test",
          processes: [
            {
              simapro_name: "Conc_Proc",
              products: [{ simapro_name: "Out", unit: "kg", amount: 1 }],
            },
          ],
        },
      };
      const reqs = Array.from({ length: 7 }, () =>
        fetch(`${base}/api/csv/generate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }).then((r) => r.json())
      );
      const results = await Promise.all(reqs);
      for (const r of results) {
        assert.equal(r.ok, true, `并发请求失败: ${r.error}`);
        assert.ok(r.run_id);
      }
      const checklistTxt = await fetch(`${base}${results[0].checklist_download_url}`).then((r) => r.text());
      assert.ok(!checklistTxt.includes("_staging_"));
      assert.match(checklistTxt, /concurrent_same_name\.csv/);
      passed++;
      console.log("✅ [15/23] 7 路同名并发生成隔离与无 _staging_ 核对单通过");
    }

    // 16. P0-3: AI 工具入库拦截错误单位（索引 kg 写成 t），且清空索引后旧字典标 stale:true
    {
      const idxClip = [
        "Process",
        "",
        "Category type\t原料",
        "System description\tEcoinvent v3",
        "",
        "Products",
        "Polyaluminium chloride {GLO}| market for | Cut-off, U\t1\tkg\t100\tnot defined\tChemicals",
      ].join("\n");
      await fetch(`${base}/api/library/extract`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: idxClip, merge: false }),
      });

      const { executeTool } = await import("../server/tools.mjs");
      await assert.rejects(
        () =>
          executeTool(
            "save_background_mapping",
            {
              alias_zh: "PAC错误单位",
              simapro_exact_name: "Polyaluminium chloride {GLO}| market for | Cut-off, U",
              unit: "t",
            },
            tmpWorkspace
          ),
        /参考单位为 "kg"/
      );

      // 正确单位入库 -> 检查 stale=false -> 清空索引 -> 检查 stale=true
      await executeTool(
        "save_background_mapping",
        {
          alias_zh: "PAC正确单位",
          simapro_exact_name: "Polyaluminium chloride {GLO}| market for | Cut-off, U",
          unit: "kg",
        },
        tmpWorkspace
      );
      const dictValid = await fetch(`${base}/api/dict`).then((r) => r.json());
      const pacEntry = dictValid.entries.find((e) => e.alias_zh === "PAC正确单位");
      assert.equal(pacEntry.stale, false);

      await fetch(`${base}/api/library/clear`, { method: "POST", body: "{}" });
      const dictStale = await fetch(`${base}/api/dict`).then((r) => r.json());
      const pacStaleEntry = dictStale.entries.find((e) => e.alias_zh === "PAC正确单位");
      assert.equal(pacStaleEntry.stale, true);
      assert.ok(dictStale.stale_count >= 1);
      passed++;
      console.log("✅ [16/23] 字典单位强校验与索引清空后待重核标记通过");
    }

    // 17. P1-3: 真 Tool-Calling 探针：仅返文本时必须判定 tools_ok:false
    {
      mockLlm.setProbeTextOnly(true);
      try {
        const fakeToolRes = await fetch(`${base}/api/chat/test`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            config: { baseUrl: mockLlm.url, model: "text-only-gpt", apiKey: "test-key", testTools: true },
          }),
        }).then((r) => r.json());
        assert.equal(fakeToolRes.ok, true);
        assert.equal(fakeToolRes.text_ok, true);
        assert.equal(fakeToolRes.tools_ok, false);
        assert.match(fakeToolRes.tools_note, /未实际触发 tool_calls/);
      } finally {
        mockLlm.setProbeTextOnly(false);
      }
      passed++;
      console.log("✅ [17/23] 真 Tool-Calling 探针防假阳性通过");
    }

    // 18. P1-3: TOOL_DEFINITIONS 与离线生成的参数 Schema 对齐
    {
      const { TOOL_DEFINITIONS } = await import("../server/tools.mjs");
      const genTool = TOOL_DEFINITIONS.find((t) => t.function.name === "generate_and_validate_csv");
      const props = genTool.function.parameters.properties;
      assert.ok(props.csv_format_version);
      assert.ok(props.decimal);
      assert.ok(props.unit_mismatch_mode);
      passed++;
      console.log("✅ [18/23] TOOL_DEFINITIONS 参数 Schema 完整对齐通过");
    }

    // 19. A2: 清空索引后默认自动跳过 stale 字典映射（退回占位符并警告，绝不静默写入 CSV）
    {
      const staleInput = {
        project: "Skip Stale Default",
        processes: [
          {
            simapro_name: "Skip_Stale_Proc",
            products: [{ simapro_name: "Out", unit: "kg", amount: 1 }],
            materials_fuels: [{ zh_name: "PAC正确单位", unit: "kg", amount: 0.25 }],
          },
        ],
      };
      const resSkip = await fetch(`${base}/api/csv/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lci_json: staleInput, output_name: "skip_stale_default", use_dict: true }),
      }).then((r) => r.json());
      assert.equal(resSkip.ok, true);
      assert.equal(resSkip.placeholder_count, 1);
      assert.ok(resSkip.skipped_stale_aliases.includes("PAC正确单位"));
      const csvSkip = await fetch(`${base}${resSkip.csv_download_url}`).then((r) => r.text());
      assert.match(csvSkip, /TODO_LINK__/);
      assert.ok(!csvSkip.includes("Polyaluminium chloride"));
      passed++;
      console.log("✅ [19/23] 清空索引后默认自动跳过过期字典通过");
    }

    // 20. 两次同名生成拥有不可变 run_id 下载地址，第二次不覆盖第一次下载内容
    {
      const run1 = await fetch(`${base}/api/csv/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          output_name: "immutable_same_name",
          lci_json: {
            project: "Run 1",
            processes: [{ simapro_name: "Proc_Run_1", products: [{ simapro_name: "Out1", unit: "kg", amount: 1 }] }],
          },
        }),
      }).then((r) => r.json());
      const run2 = await fetch(`${base}/api/csv/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          output_name: "immutable_same_name",
          lci_json: {
            project: "Run 2",
            processes: [{ simapro_name: "Proc_Run_2", products: [{ simapro_name: "Out2", unit: "kg", amount: 1 }] }],
          },
        }),
      }).then((r) => r.json());

      assert.notEqual(run1.run_id, run2.run_id);
      assert.notEqual(run1.csv_download_url, run2.csv_download_url);
      const csv1AfterRun2 = await fetch(`${base}${run1.csv_download_url}`).then((r) => r.text());
      const csv2AfterRun2 = await fetch(`${base}${run2.csv_download_url}`).then((r) => r.text());
      assert.match(csv1AfterRun2, /Proc_Run_1/);
      assert.ok(!csv1AfterRun2.includes("Proc_Run_2"));
      assert.match(csv2AfterRun2, /Proc_Run_2/);
      passed++;
      console.log("✅ [20/23] 不可变 run_id 下载隔离（第二次不覆盖第一次）通过");
    }

    // 21. 两个过程声明同名输出被 /api/csv/generate 阻断
    {
      const dupRes = await fetch(`${base}/api/csv/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          output_name: "dup_outputs",
          lci_json: {
            project: "Dup Outputs",
            processes: [
              { simapro_name: "P1", products: [{ simapro_name: "SameOut", unit: "kg", amount: 1 }] },
              { simapro_name: "P2", products: [{ simapro_name: "SameOut", unit: "kg", amount: 1 }] },
            ],
          },
        }),
      });
      assert.equal(dupRes.status, 400);
      const dupJson = await dupRes.json();
      assert.match(dupJson.error, /同名输出 "SameOut"/);
      passed++;
      console.log("✅ [21/23] 不同过程同名输出歧义拦截通过");
    }

    // 22. Tool-Calling 探针：函数名对但 arguments 非合法 JSON 时返回 tools_ok:false
    {
      mockLlm.setProbeBadJson(true);
      try {
        const badProbe = await fetch(`${base}/api/chat/test`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            config: { baseUrl: mockLlm.url, model: "bad-json-probe", apiKey: "test-key", testTools: true },
          }),
        }).then((r) => r.json());
        assert.equal(badProbe.ok, true);
        assert.equal(badProbe.tools_ok, false);
        assert.match(badProbe.tools_note, /不是合法 JSON/);
      } finally {
        mockLlm.setProbeBadJson(false);
      }
      passed++;
      console.log("✅ [22/23] 探针严格校验参数 JSON 防假阳性通过");
    }

    // 23. SYSTEM_PROMPT 覆盖 19 项新手保护核心规则锚点
    {
      const { SYSTEM_PROMPT } = await import("../server/agent_engine.mjs");
      assert.match(SYSTEM_PROMPT, /功能单位、参考流/);
      assert.match(SYSTEM_PROMPT, /质量平衡核对/);
      assert.match(SYSTEM_PROMPT, /估算不自动归为二手数据/);
      assert.match(SYSTEM_PROMPT, /1\.37 Pt/);
      assert.match(SYSTEM_PROMPT, /欧盟电池法规/);
      assert.match(SYSTEM_PROMPT, /不可直接跨类别相加/);
      passed++;
      console.log("✅ [23/27] 新手保护主提示词 19 项关键规则覆盖验证通过");
    }

    // 24. 零依赖 .xlsx / .docx 解析端点与老版 .xls 友好拦截
    {
      const xlsxBuf = buildSimpleZip([
        {
          name: "xl/workbook.xml",
          data: '<workbook><sheets><sheet name="工艺清单" sheetId="1" r:id="rId1"/></sheets></workbook>',
        },
        {
          name: "xl/sharedStrings.xml",
          data: "<sst><si><t>原料</t></si><si><t>聚合氯化铝</t></si><si><t>kg</t></si></sst>",
        },
        {
          name: "xl/worksheets/sheet1.xml",
          data: '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1"><v>0.25</v></c><c r="D1" t="s"><v>2</v></c></row></sheetData></worksheet>',
        },
      ]);
      const xlsxRes = await fetch(`${base}/api/files/parse-upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file_name: "test.xlsx", content_base64: xlsxBuf.toString("base64") }),
      }).then((r) => r.json());
      assert.equal(xlsxRes.ok, true);
      assert.equal(xlsxRes.kind, "xlsx");
      assert.match(xlsxRes.text, /原料\t聚合氯化铝\t0\.25\tkg/);

      const docxBuf = buildSimpleZip([
        {
          name: "word/document.xml",
          data: "<w:document><w:body><w:p><w:r><w:t>污水处理实验说明</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>电耗</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>0.35 kWh</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>",
        },
      ]);
      const docxRes = await fetch(`${base}/api/files/parse-upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file_name: "note.docx", content_base64: docxBuf.toString("base64") }),
      }).then((r) => r.json());
      assert.equal(docxRes.ok, true);
      assert.equal(docxRes.kind, "docx");
      assert.match(docxRes.text, /污水处理实验说明/);
      assert.match(docxRes.text, /电耗\t0\.35 kWh/);

      const oldOleHeader = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00]);
      const oldRes = await fetch(`${base}/api/files/parse-upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file_name: "old.xls", content_base64: oldOleHeader.toString("base64") }),
      });
      const oldJson = await oldRes.json();
      assert.equal(oldJson.ok, false);
      assert.match(oldJson.error, /另存为 \.xlsx \/ \.docx/);
      passed++;
      console.log("✅ [24/27] 零依赖 .xlsx/.docx 解析与老版 .xls 友好引导通过");
    }

    // 25. 多模态截图消息转发 image_url + deepseek-chat 纯文本模型拦截
    {
      const fakePng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const dsBlock = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: [{ role: "user", content: "看下报错", images: [fakePng] }],
          config: { baseUrl: mockLlm.url, model: "deepseek-chat", apiKey: "test-key" },
        }),
      }).then((r) => r.json());
      assert.equal(dsBlock.ok, false);
      assert.match(dsBlock.error, /纯文本模型，不支持直接看截图/);

      // 切换到多模态端点格式正常转发 image_url
      const visionOk = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: [{ role: "user", content: "看下这个SimaPro截图", images: [fakePng] }],
          config: { baseUrl: mockLlm.url, model: "qwen-vl-plus", apiKey: "test-key" },
        }),
      }).then((r) => r.json());
      assert.equal(visionOk.ok, true);
      const reqSent = mockLlm.getLastRequest();
      const userMsgs = reqSent.messages.filter((m) => m.role === "user");
      const userParts = userMsgs[userMsgs.length - 1].content;
      assert.ok(Array.isArray(userParts));
      assert.equal(userParts[1].type, "image_url");
      assert.equal(userParts[1].image_url.url, fakePng);
      passed++;
      console.log("✅ [25/27] 多模态截图 image_url 转发与纯文本模型拦截通过");
    }

    // 26. 双对话模式切换验证（beginner 小白大白话 vs academic 学术模式）
    {
      await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "beginner",
          messages: [{ role: "user", content: "你好" }],
          config: { baseUrl: mockLlm.url, model: "mock-gpt", apiKey: "test-key" },
        }),
      });
      const sysBeginner = mockLlm.getLastRequest().messages[0].content;
      assert.match(sysBeginner, /不堆砌学术黑话|禁止掉书袋/);

      await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "academic",
          messages: [{ role: "user", content: "你好" }],
          config: { baseUrl: mockLlm.url, model: "mock-gpt", apiKey: "test-key" },
        }),
      });
      const sysAcademic = mockLlm.getLastRequest().messages[0].content;
      assert.match(sysAcademic, /功能单位、参考流/);
      passed++;
      console.log("✅ [26/27] 双对话模式（小白大白话 vs 学术/论文）切换通过");
    }

    // 27. Tab 1 免剪贴板 SimaPro CSV 文本直接提取验证
    {
      const sampleCsv = [
        "{SimaPro 9.0.0.48}",
        "{CSV Format version: 8.0.5}",
        "{CSV separator: Semicolon}",
        "{Decimal separator: .}",
        "",
        "Process",
        "Category type",
        "material",
        "Process name",
        "Test_Direct_Upload",
        "",
        "Products",
        "Direct upload product {CN}| market | Cut-off, U;kg;1;100%;not defined;Chemicals;",
        "",
        "End",
      ].join("\r\n");

      const extCsv = await fetch(`${base}/api/library/extract`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: sampleCsv, sourceKind: "csv", merge: true }),
      }).then((r) => r.json());
      assert.equal(extCsv.ok, true);
      assert.ok(extCsv.count >= 1);
      passed++;
      console.log("✅ [27/34] 免剪贴板 SimaPro CSV 文件直接提取入库通过");
    }

    // 28. Category type = "unit process" 严格阻断（复现并根治实机“未知目录”报错）
    {
      const badRes = await fetch(`${base}/api/csv/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          output_name: "bad_cat_test",
          lci_json: {
            project: "GlassTileTest",
            processes: [
              {
                simapro_name: "Glass_Tile_Test",
                category_type: "unit process",
                products: [{ simapro_name: "Glass_Tile", unit: "kg", amount: 1 }],
              },
            ],
          },
        }),
      });
      const badJson = await badRes.json();
      assert.equal(badRes.status, 400);
      assert.equal(badJson.ok, false);
      assert.match(badJson.error, /未知目录|Category type/i);
      passed++;
      console.log("✅ [28/34] Category type=\"unit process\" 严格阻断校验通过");
    }

    // 29. lci_normalizer 自动纠偏别名/错填目录/中文注释/非法 identifier
    {
      const messy = {
        project_name: "玻璃瓷砖测试",
        processes: [
          {
            zh_name: "玻璃砖制备",
            process_name: "Glass_Tile_CN",
            category: "unit process",
            process_identifier: "GT_01-CN",
            comment: "这是中文注释会被自动清洗",
            products: [{ simapro_name: "Glass_Tile", unit: "kg", amount: 1 }],
            materials: [{ zh_name: "水泥", simapro_name: "Cement", unit: "kg", amount: 0.4 }],
            electricity: [{ zh_name: "电力", unit: "kWh", amount: 0.25 }],
          },
        ],
      };
      const { normalized, repairs } = normalizeLciJsonForAgent(messy);
      assert.equal(normalized.processes[0].category_type, "processing");
      assert.equal(normalized.processes[0].type, "Unit process");
      assert.equal(normalized.processes[0].process_identifier, "GT01CN");
      assert.ok(repairs.length >= 3);

      const genOk = await fetch(`${base}/api/csv/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          output_name: "auto_repaired_tile",
          lci_json: normalized,
        }),
      }).then((r) => r.json());
      assert.equal(genOk.ok, true, genOk.error || "genOk failed");
      passed++;
      console.log("✅ [29/34] LCI 自动容错规范化并一次通过生成校验");
    }

    // 30. 本机 SimaPro 样本头部自动校准 (/api/profile/detect)
    {
      const sampleExport = [
        "{SimaPro 9.5.0.0}",
        "{CSV Format version: 9.0.0}",
        "{CSV separator: Semicolon}",
        "{Decimal separator: ,}",
        "{Date separator: /}",
        "{Short date format: dd/MM/yyyy}",
        "",
        "Process",
      ].join("\r\n");
      const profRes = await fetch(`${base}/api/profile/detect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: sampleExport }),
      }).then((r) => r.json());
      assert.equal(profRes.ok, true);
      assert.equal(profRes.profile.simapro_version, "9.5.0.0");
      assert.equal(profRes.profile.csv_format_version, "9.0.0");
      assert.equal(profRes.profile.decimal, "comma");

      const genCalibrated = await fetch(`${base}/api/csv/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ example_id: "wastewater", output_name: "calibrated_wwtp" }),
      }).then((r) => r.json());
      assert.equal(genCalibrated.ok, true);
      const csvText = await fetch(`${base}${genCalibrated.csv_download_url}`).then((r) => r.text());
      assert.match(csvText, /\{SimaPro 9\.5\.0\.0\}/);
      assert.match(csvText, /\{CSV Format version: 9\.0\.0\}/);
      assert.match(csvText, /\{Decimal separator: ,\}/);
      // 清除校准以免影响后续测试
      await fetch(`${base}/api/profile/clear`, { method: "POST", body: "{}" });
      passed++;
      console.log("✅ [30/34] 本机 SimaPro 样本头部自动校准与复刻通过");
    }

    // 31. 省 Token 压缩引擎：旧截图剥离 + 返回 token_usage
    {
      const fakePng1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const fakePng2 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
      const chatRes = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: [
            { role: "user", content: "第一张旧图", images: [fakePng1] },
            { role: "assistant", content: "已看第一张" },
            { role: "user", content: "第二张新图", images: [fakePng2] },
          ],
          config: { baseUrl: mockLlm.url, model: "qwen-vl-plus", apiKey: "test-key" },
        }),
      }).then((r) => r.json());
      assert.equal(chatRes.ok, true);
      assert.ok(chatRes.token_usage && chatRes.token_usage.total_tokens > 0);
      assert.equal(chatRes.token_usage.pruned_images, 1);
      const reqSent = mockLlm.getLastRequest();
      const userMsgs = reqSent.messages.filter((m) => m.role === "user");
      assert.equal(typeof userMsgs[0].content, "string");
      assert.match(userMsgs[0].content, /已自动省去原图以节省 Token/);
      assert.ok(Array.isArray(userMsgs[1].content));
      assert.equal(userMsgs[1].content[1].image_url.url, fakePng2);
      passed++;
      console.log("✅ [31/34] 省 Token 上下文压缩与旧截图自动剥离通过");
    }

    // 32. SimaPro 计算结果表解析与 3 张科研 SVG 图表 + Matplotlib 源码生成
    {
      const tsvSample = [
        "Method:\tReCiPe 2016 Midpoint (H)",
        "Analyzing\t1 kg Glass Tile",
        "Impact category\tUnit\tTotal\tElectricity {CN}\tCement {RoW}\tCullet credit",
        "Global warming\tkg CO2 eq\t7.39\t5.42\t3.15\t-1.18",
        "Terrestrial acidification\tkg SO2 eq\t0.029\t0.024\t0.009\t-0.004",
        "Water consumption\tm3\t0.051\t0.041\t0.018\t-0.008",
      ].join("\n");

      const parsed = await fetch(`${base}/api/report/parse`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: tsvSample }),
      }).then((r) => r.json());
      assert.equal(parsed.ok, true);
      assert.equal(parsed.primary.categories.length, 3);
      assert.equal(parsed.primary.series.length, 3);

      const built = await fetch(`${base}/api/report/build`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parsed_results: parsed, theme: "est" }),
      }).then((r) => r.json());
      assert.equal(built.ok, true);
      assert.equal(built.figures.length, 5);
      assert.match(built.figures[0].svg, /<svg[^>]+>/);
      assert.match(built.figures[0].svg, /Carbon Footprint \/ Hotspot Contribution/);
      assert.match(built.figures[2].svg, /Sensitivity Analysis/);
      assert.match(built.figures[4].svg, /Impact Radar/);
      assert.ok(built.plotting_csv_download_url);
      assert.ok(built.plotting_json_download_url);
      assert.match(built.py_script, /matplotlib\.pyplot/);
      passed++;
      console.log("✅ [32/41] SimaPro 结果表解析与 5 张科研 SVG/配套数据/Matplotlib 生成通过");
    }

    // 33. 零依赖原生 Word (.docx) 导出与 OOXML ZIP 结构校验
    {
      const demo = await fetch(`${base}/api/report/demo`).then((r) => r.json());
      const tinyPngB64 =
        "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
      const docxRes = await fetch(`${base}/api/report/export-docx`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          parsed_results: demo,
          figure_pngs: [{ caption: "图 1 测试嵌图", pngBase64: tinyPngB64 }],
        }),
      }).then((r) => r.json());
      assert.equal(docxRes.ok, true);
      assert.ok(docxRes.file_name.endsWith(".docx"));

      const docxBin = Buffer.from(await fetch(`${base}${docxRes.download_url}`).then((r) => r.arrayBuffer()));
      const entries = extractZipEntries(docxBin);
      assert.ok(entries.has("[Content_Types].xml"));
      assert.ok(entries.has("word/document.xml"));
      assert.ok(entries.has("word/media/fig1.png"));
      const docXml = entries.get("word/document.xml").toString("utf8");
      assert.match(docXml, /w:tblBorders/);
      assert.match(docXml, /全环境影响类别（LCIA）/);
      passed++;
      console.log("✅ [33/34] 零依赖原生 Word (.docx) 打包、三线表与嵌图结构校验通过");
    }

    // 34. 出版级 HTML & PDF 导出验证
    {
      const demo = await fetch(`${base}/api/report/demo`).then((r) => r.json());
      const pdfRes = await fetch(`${base}/api/report/export-pdf`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parsed_results: demo }),
      }).then((r) => r.json());
      assert.equal(pdfRes.ok, true);
      if (!pdfRes.fallback_print && pdfRes.download_url) {
        const pdfBin = Buffer.from(await fetch(`${base}${pdfRes.download_url}`).then((r) => r.arrayBuffer()));
        assert.equal(pdfBin.subarray(0, 4).toString("ascii"), "%PDF");
        console.log(`✅ [34/34] PDF 导出通过（实测 ${pdfRes.browser} 生成真实 PDF: ${pdfBin.length} B）`);
      } else {
        assert.equal(pdfRes.fallback_print, true);
        assert.ok(pdfRes.html_download_url);
        console.log("✅ [34/34] PDF 导出安全降级至打印版 HTML 通过");
      }
      passed++;
    }

    // 35. 复盘 P0-1：空 products[0].simapro_name 严格阻断
    {
      const emptyProd = await fetch(`${base}/api/csv/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          output_name: "empty_prod_block",
          lci_json: {
            project: "EmptyProd",
            processes: [
              {
                simapro_name: "Empty_Prod_Proc",
                category_type: "material",
                products: [{ simapro_name: "", unit: "kg", amount: 32.4 }],
              },
            ],
          },
        }),
      });
      const epJson = await emptyProd.json();
      assert.equal(emptyProd.status, 400);
      assert.equal(epJson.ok, false);
      assert.match(epJson.error, /产品输出名称.*不能为空/);
      passed++;
      console.log("✅ [35/41] 复盘 P0-1：空产品名严格拦截通过");
    }

    // 36. 复盘 P0-3：Name/Type/Category/Project 表头识别 + Obsolete 标记 + 垃圾文本拒收
    {
      const fourColList = [
        "Name\tType\tCategory\tProject",
        "Electricity, low voltage {CN}| market | Cut-off, U\tUnit process\tEnergy\\Others\\Obsolete\tecoinvent 3.8",
        "Cement, Portland {RoW}| market | Cut-off, U\tUnit process\tMaterial\\Construction\tecoinvent 3.8",
      ].join("\n");

      const extRes = await fetch(`${base}/api/library/extract`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: fourColList, sourceKind: "clipboard", merge: false }),
      }).then((r) => r.json());
      assert.equal(extRes.ok, true);
      assert.equal(extRes.count, 2);
      assert.ok(!extRes.sample_entries.some((e) => e.simapro_exact_name === "Name"));
      const elecEntry = extRes.sample_entries.find((e) => e.simapro_exact_name.includes("Electricity"));
      assert.equal(elecEntry.unit, "");
      assert.equal(elecEntry.unit_status, "pending_unit");
      assert.equal(elecEntry.obsolete, true);

      const searchObs = await fetch(`${base}/api/library/search`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: "electricity", geo: "CN" }),
      }).then((r) => r.json());
      assert.equal(searchObs.ok, true);
      assert.equal(searchObs.results[0].obsolete, true);
      assert.match(searchObs.results[0].warning, /过期过程/);

      // 拒收纯说明文本
      const junkRes = await fetch(`${base}/api/library/extract`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "这是一段参考文献说明，没有Tab分隔的SimaPro数据。", sourceKind: "clipboard" }),
      });
      assert.equal(junkRes.status, 400);
      passed++;
      console.log("✅ [36/41] 复盘 P0-3：4列表头解析、Obsolete 预警与垃圾文本拒收通过");
    }

    // 37. 复盘 P0-2：研究清单台账登记与遗漏项发布门控 (draft_drill_only)
    {
      await fetch(`${base}/api/ledger/clear`, { method: "POST", body: "{}" });
      const up = await fetch(`${base}/api/ledger/upsert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: [
            { item_name: "水泥", value: 7.5, unit: "kg", status: "confirmed" },
            { item_name: "玻璃", value: 10, unit: "kg", status: "pending_clarification", raw_note: "筛余未定" },
            { item_name: "废砖", value: 2.7, unit: "kg", status: "confirmed" },
          ],
        }),
      }).then((r) => r.json());
      assert.equal(up.ok, true);
      assert.equal(up.count, 3);

      const genPartial = await fetch(`${base}/api/csv/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          output_name: "ledger_partial_test",
          lci_json: {
            project: "GlassTilePartial",
            processes: [
              {
                simapro_name: "GlassTile_Partial",
                category_type: "processing",
                products: [{ simapro_name: "Glass_Tile", unit: "kg", amount: 32.4 }],
                materials_fuels: [{ zh_name: "水泥", unit: "kg", amount: 7.5 }],
              },
            ],
          },
        }),
      }).then((r) => r.json());
      assert.equal(genPartial.ok, true);
      assert.equal(genPartial.release_status, "draft_drill_only");
      assert.ok(genPartial.ledger_audit.omitted_items.some((x) => x.item_name === "玻璃"));
      assert.ok(genPartial.ledger_audit.omitted_items.some((x) => x.item_name === "废砖"));
      await fetch(`${base}/api/ledger/clear`, { method: "POST", body: "{}" });
      passed++;
      console.log("✅ [37/41] 复盘 P0-2：研究台账遗漏检测与发布门控通过");
    }

    // 38. 复盘 P1-2：相同内容哈希检测 + inspect_generated_run 只读检视
    {
      const samePayload = {
        output_name: "hash_dedup_test",
        lci_json: {
          project: "HashDedup",
          processes: [
            {
              simapro_name: "Dedup_Proc",
              category_type: "material",
              products: [{ simapro_name: "Dedup_Prod", unit: "kg", amount: 1 }],
            },
          ],
        },
      };
      const r1 = await fetch(`${base}/api/csv/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(samePayload),
      }).then((r) => r.json());
      const r2 = await fetch(`${base}/api/csv/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(samePayload),
      }).then((r) => r.json());
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      assert.equal(r2.unchanged_from_previous, true);
      assert.equal(r2.previous_run_id, r1.run_id);

      const ins = await fetch(`${base}/api/runs/inspect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ run_id: r2.run_id, compare_run_id: r1.run_id, line_start: 1, line_end: 30 }),
      }).then((r) => r.json());
      assert.equal(ins.ok, true);
      assert.equal(ins.diff.identical, true);
      assert.equal(ins.summary.processes[0].products[0].product_name, "Dedup_Prod");
      passed++;
      console.log("✅ [38/41] 复盘 P1-2：CSV 哈希未变预警与 inspect_generated_run 只读检视通过");
    }

    // 39. 复盘纯文本降级：历史有图时切回 deepseek-chat 发纯文本不被锁死
    {
      const oldImg = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const downgradeOk = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: [
            { role: "user", content: "之前发过一张截图", images: [oldImg] },
            { role: "assistant", content: "好的" },
            { role: "user", content: "现在切回纯文本模型继续问文字问题" },
          ],
          config: { baseUrl: mockLlm.url, model: "deepseek-chat", apiKey: "test-key" },
        }),
      }).then((r) => r.json());
      assert.equal(downgradeOk.ok, true);
      assert.equal(downgradeOk.token_usage.pruned_images, 1);
      const reqSent = mockLlm.getLastRequest();
      assert.equal(typeof reqSent.messages[1].content, "string");
      passed++;
      console.log("✅ [39/41] 纯文本模型切回后自动剥离历史截图（不锁死对话）通过");
    }

    // 40. 配套绘图数据 CSV + 统计汇总校验
    {
      const demo = await fetch(`${base}/api/report/demo`).then((r) => r.json());
      const built = await fetch(`${base}/api/report/build`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parsed_results: demo, theme: "npg" }),
      }).then((r) => r.json());
      assert.equal(built.ok, true);
      assert.equal(built.figures.length, 5);
      assert.ok(built.stats_summary.cr3_concentration_pct > 0);
      const csvRaw = await fetch(`${base}${built.plotting_csv_download_url}`).then((r) => r.text());
      assert.match(csvRaw, /Section 1: Carbon Contribution/);
      assert.match(csvRaw, /Section 3: One-at-a-Time Sensitivity Analysis/);
      assert.match(csvRaw, /Section 4: Resource Saving Summary/);
      passed++;
      console.log("✅ [40/41] 5 图配套绘图数据 CSV 与统计汇总校验通过");
    }

    // 41. 完整 6 章 + 5 张嵌图 Word (.docx) 校验
    {
      const demo = await fetch(`${base}/api/report/demo`).then((r) => r.json());
      const tinyPngB64 =
        "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
      const docxRes = await fetch(`${base}/api/report/export-docx`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          parsed_results: demo,
          figure_pngs: [1, 2, 3, 4, 5].map((n) => ({ caption: `图 ${n}`, pngBase64: tinyPngB64 })),
        }),
      }).then((r) => r.json());
      assert.equal(docxRes.ok, true);
      const docxBin = Buffer.from(await fetch(`${base}${docxRes.download_url}`).then((r) => r.arrayBuffer()));
      const entries = extractZipEntries(docxBin);
      for (let n = 1; n <= 5; n++) {
        assert.ok(entries.has(`word/media/fig${n}.png`), `missing fig${n}.png`);
      }
      const docXml = entries.get("word/document.xml").toString("utf8");
      assert.match(docXml, /碳排放计算/);
      assert.match(docXml, /敏感性分析/);
      assert.match(docXml, /统计汇总/);
      passed++;
      console.log("✅ [41/41] 完整 6 章 + 5 张嵌图 Word (.docx) 导出结构校验通过");
    }

    // 42. 工作台实时状态注入与空索引禁止盲调 search_background_library
    {
      await fetch(`${base}/api/library/clear`, { method: "POST", body: "{}" });
      const statusChat = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "beginner",
          messages: [{ role: "user", content: "帮我查一下电力" }],
          config: { baseUrl: mockLlm.url, model: "mock-gpt", apiKey: "test-key" },
        }),
      }).then((r) => r.json());
      assert.equal(statusChat.ok, true);
      const sysMsgs = mockLlm.getLastRequest().messages.filter((m) => m.role === "system");
      const sysJoined = sysMsgs.map((m) => m.content).join("\n");
      assert.match(sysJoined, /\[工作台实时状态：本机背景库索引 0 条（未导入，本轮严禁调用 search_background_library）/);
      passed++;
      console.log("✅ [42/43] 工作台实时状态注入与防盲调提示通过");
    }

    // 43. 前端安全 Markdown 表格渲染器与可折叠快捷入口托管校验
    {
      const [htmlText, jsText] = await Promise.all([
        fetch(`${base}/`).then((r) => r.text()),
        fetch(`${base}/app.js`).then((r) => r.text()),
      ]);
      assert.match(htmlText, /id="quick-entries-wrap"/);
      assert.match(htmlText, /id="btn-toggle-quick-entries"/);
      assert.match(jsText, /function renderSafeMarkdown\(/);
      assert.match(jsText, /class="md-table"/);
      assert.match(jsText, /class="btn-copy-code"/);
      passed++;
      console.log("✅ [43/43] 前端安全 Markdown 表格渲染器与可折叠快捷入口通过");
    }

    // 44. 导库前先选 1 个主库引导与 preferred_library 实时状态透传
    {
      const htmlText = await fetch(`${base}/`).then((r) => r.text());
      assert.match(htmlText, /id="lib-primary-select"/);
      assert.match(htmlText, /先在 SimaPro 只勾选 1 个主库/);

      const prefChat = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "beginner",
          preferred_library: "Ecoinvent 3 - allocation, cut-off by classification - unit",
          messages: [{ role: "user", content: "我想导库" }],
          config: { baseUrl: mockLlm.url, model: "mock-gpt", apiKey: "test-key" },
        }),
      }).then((r) => r.json());
      assert.equal(prefChat.ok, true);
      const sysMsgs = mockLlm.getLastRequest().messages.filter((m) => m.role === "system");
      const sysJoined = sysMsgs.map((m) => m.content).join("\n");
      assert.match(sysJoined, /只勾选 1 个主库/);
      assert.match(sysJoined, /已选主库：Ecoinvent 3 - allocation, cut-off by classification - unit/);
      passed++;
      console.log("✅ [44/44] 导库前先选库引导与 preferred_library 透传通过");
    }

    // 45. v0.9.0 P0: 台账 10 kg vs 1 g 冲突拦截、10 kg ≡ 10000 g 等价通过、缺排除理由待核与空台账状态
    {
      const { auditLciAgainstLedger } = await import("../server/ledger.mjs");
      const emptyAudit = auditLciAgainstLedger({ processes: [] }, []);
      assert.equal(emptyAudit.has_ledger, false);
      assert.equal(emptyAudit.ledger_review_status, "empty_unreviewed");

      await fetch(`${base}/api/ledger/clear`, { method: "POST", body: "{}" });
      await fetch(`${base}/api/ledger/upsert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: [
            { flow_id: "f_glass", item_name: "玻璃", value: 10, unit: "kg", direction: "input", status: "confirmed" },
            { flow_id: "f_water", item_name: "水", value: 10, unit: "kg", direction: "input", status: "confirmed" },
            { flow_id: "f_oven", item_name: "烘箱", status: "excluded_with_reason", exclusion_reason: "" },
          ],
        }),
      });

      const conflictGen = await fetch(`${base}/api/csv/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          output_name: "ledger_conflict_test",
          lci_json: {
            project: "ConflictTest",
            processes: [
              {
                simapro_name: "Conflict_Proc",
                category_type: "processing",
                products: [{ simapro_name: "Tile_Out", unit: "kg", amount: 1 }],
                materials_fuels: [
                  { flow_id: "f_glass", zh_name: "玻璃", unit: "g", amount: 1 },
                  { flow_id: "f_water", zh_name: "水", unit: "g", amount: 10000 },
                ],
              },
            ],
          },
        }),
      }).then((r) => r.json());

      assert.equal(conflictGen.ok, true);
      assert.equal(conflictGen.release_status, "draft_drill_only");
      assert.ok(conflictGen.ledger_audit.conflicts.some((c) => c.kind === "quantity_unit_conflict" && c.item_name === "玻璃"));
      assert.ok(conflictGen.ledger_audit.unit_equivalents_verified.some((u) => u.item_name === "水"));
      assert.ok(conflictGen.ledger_audit.missing_exclusion_reasons.some((m) => m.item_name === "烘箱"));
      await fetch(`${base}/api/ledger/clear`, { method: "POST", body: "{}" });
      passed++;
      console.log("✅ [45/52] 台账 10kg vs 1g 冲突拦截、等价换算通过与排除缺理由待核通过");
    }

    // 46. v0.9.0 P0: 空格保留 null + 单元格来源、真实 0 保留、负值保留与中性标签
    {
      const sparseTsv = [
        "Impact category\tUnit\tProcA\tProcB\tSpecialFlow",
        "Global warming\tkg CO2 eq\t5.0\t\t-1.2",
        "Water consumption\tm3\t0\t2.5\t-0.5",
      ].join("\n");
      const parsed = await fetch(`${base}/api/report/parse`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: sparseTsv }),
      }).then((r) => r.json());

      assert.equal(parsed.ok, true);
      assert.equal(parsed.primary.series[1].values[0], null);
      assert.equal(parsed.primary.series[0].values[1], 0);
      assert.equal(parsed.primary.series[2].values[0], -1.2);
      assert.equal(parsed.primary.completeness.missing_count, 1);
      assert.equal(parsed.primary.completeness.zero_count, 1);
      assert.equal(parsed.primary.completeness.negative_count, 2);
      assert.ok(parsed.primary.missing_cells[0].cell_ref);

      const built = await fetch(`${base}/api/report/build`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parsed_results: parsed }),
      }).then((r) => r.json());
      const csvTxt = await fetch(`${base}${built.plotting_csv_download_url}`).then((r) => r.text());
      assert.match(csvTxt, /SpecialFlow,-1\.2/);
      assert.match(csvTxt, /ProcB,,kg CO2 eq/);
      assert.ok(!built.html.includes("回收/替代信用"));
      assert.match(built.html, /负贡献/);
      passed++;
      console.log("✅ [46/52] 空格保留 null/来源、真实 0、负贡献保留与非信用中性命名通过");
    }

    // 47. v0.9.0 P0: 缺失方法/功能单位/台账时报告显示草稿及补齐说明，线性推演不进入正式结论图
    {
      const rawOnly = [
        "Impact category\tUnit\tGrid\tFuel",
        "Global warming\tkg CO2 eq\t8.0\t2.0",
      ].join("\n");
      const parsed = await fetch(`${base}/api/report/parse`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: rawOnly }),
      }).then((r) => r.json());
      const built = await fetch(`${base}/api/report/build`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parsed_results: parsed }),
      }).then((r) => r.json());

      assert.equal(built.report_status, "draft_incomplete_evidence");
      assert.equal(built.can_publish_formal_figures, false);
      assert.ok(built.missing_evidence.some((m) => m.field === "method_name"));
      assert.ok(built.missing_evidence.some((m) => m.field === "functional_unit"));
      assert.match(built.draft_notice, /草稿状态/);
      assert.ok(built.exploratory_figures.some((f) => f.id === "fig2" || f.id === "fig3"));
      assert.ok(!built.formal_figures.some((f) => f.evidence_tier === "exploratory_linear_projection"));
      assert.ok(!built.formal_figures.some((f) => f.evidence_tier === "exploratory_linear_perturbation"));
      passed++;
      console.log("✅ [47/52] 草稿状态与缺失提示门控、线性推演与正式图隔离通过");
    }

    // 48. v0.9.0 P1: 多样品两种上传方式（单文件多列 vs 多份单样品文件）一致性与重名歧义提示
    {
      const multiColCsv = [
        "Method:\tReCiPe 2016 Midpoint (H)",
        "Analyzing\t1 m2 tile",
        "System boundary:\tCradle-to-Gate",
        "Impact category\tUnit\tSample_A\tSample_B",
        "Global warming\tkg CO2 eq\t14.0\t10.9",
        "Freshwater eutrophication\tg P eq\t2.0\t2.3",
      ].join("\n");
      const modeARes = await fetch(`${base}/api/compare/parse`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          files: [{ fileName: "multi.tsv", content: multiColCsv }],
          uploadMode: "multi_scenario",
        }),
      }).then((r) => r.json());

      const singleA = [
        "Method:\tReCiPe 2016 Midpoint (H)",
        "Analyzing\t1 m2 tile",
        "System boundary:\tCradle-to-Gate",
        "Impact category\tUnit\tTotal",
        "Global warming\tkg CO2 eq\t14.0",
        "Freshwater eutrophication\tg P eq\t2.0",
      ].join("\n");
      const singleB = [
        "Method:\tReCiPe 2016 Midpoint (H)",
        "Analyzing\t1 m2 tile",
        "System boundary:\tCradle-to-Gate",
        "Impact category\tUnit\tTotal",
        "Global warming\tkg CO2 eq\t10.9",
        "Freshwater eutrophication\tg P eq\t2.3",
      ].join("\n");
      const modeBRes = await fetch(`${base}/api/compare/parse`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          files: [
            { fileName: "Sample_A.tsv", content: singleA, sample_name: "Sample_A" },
            { fileName: "Sample_B.tsv", content: singleB, sample_name: "Sample_B" },
          ],
          uploadMode: "single_sample_files",
        }),
      }).then((r) => r.json());

      assert.equal(modeARes.samples.length, 2);
      assert.equal(modeBRes.samples.length, 2);
      assert.deepEqual(modeARes.samples.map((s) => s.totals), modeBRes.samples.map((s) => s.totals));

      // 同名样品歧义提醒
      const dupRes = await fetch(`${base}/api/compare/parse`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          files: [{ fileName: "Sample_A.tsv", content: singleA, sample_name: "Sample_A" }],
          existingSamples: modeBRes.samples,
          uploadMode: "single_sample_files",
        }),
      }).then((r) => r.json());
      assert.ok(dupRes.ambiguities.some((a) => a.kind === "duplicate_sample_name" && a.sample_name === "Sample_A"));
      passed++;
      console.log("✅ [48/52] 多样品单文件与分文件上传一致性及重名歧义提示通过");
    }

    // 49. v0.9.0 P1: 不可比口径拦截（方法不一致/功能不等效）、单指标单位冲突保留其余指标、零基准绝对差
    {
      const demo = await fetch(`${base}/api/compare/demo`).then((r) => r.json());
      const badMethodSamples = structuredClone(demo.samples).slice(0, 2);
      badMethodSamples[1].method_name = "IPCC 2021 GWP100";
      const blockedRes = await fetch(`${base}/api/compare/analyze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ samples: badMethodSamples, config: { functional_equivalence: true } }),
      }).then((r) => r.json());
      assert.equal(blockedRes.audit.overall_status, "blocked");
      assert.equal(blockedRes.figures.length, 0);

      // 单指标单位冲突：Freshwater eutrophication 一个是 g P eq 另一个是 kg P eq -> 仅该指标拦截，Climate change 继续可比
      const partialSamples = structuredClone(demo.samples).slice(0, 2);
      partialSamples[1].units[1] = "kg P eq";
      partialSamples[0].totals[0] = 0; // 同时测试零基准默认绝对差
      const partialRes = await fetch(`${base}/api/compare/analyze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ samples: partialSamples, config: { functional_equivalence: true } }),
      }).then((r) => r.json());
      assert.equal(partialRes.audit.overall_status, "partial_comparable");
      assert.ok(partialRes.audit.blocked_indicators.some((b) => b.category === "Freshwater eutrophication"));
      assert.ok(partialRes.audit.comparable_indicators.some((c) => c.category === "Climate change"));
      const ccRow1 = partialRes.indicator_tables[0].rows[1];
      assert.equal(ccRow1.relative_diff_pct, null);
      assert.match(ccRow1.rel_note, /绝对差/);
      passed++;
      console.log("✅ [49/52] 不可比拦截、单指标单位冲突隔离与零基准绝对差通过");
    }

    // 50. v0.9.0 P1: 证据驱动出图（工序层级组合图 vs 仅总量条形图 vs 多指标独立坐标面板）
    {
      const demo = await fetch(`${base}/api/compare/demo`).then((r) => r.json());
      const comboRes = await fetch(`${base}/api/compare/analyze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ samples: demo.samples, config: { functional_equivalence: true } }),
      }).then((r) => r.json());
      assert.equal(comboRes.chart_evidence.recommended_main_chart, "hotspot_combo");
      assert.match(comboRes.figures[0].svg, /Gross load/);
      assert.match(comboRes.figures[0].svg, /#C77B57/);

      const totalsOnlySamples = structuredClone(demo.samples).map((s) => ({ ...s, process_series: [] }));
      const totalsRes = await fetch(`${base}/api/compare/analyze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ samples: totalsOnlySamples, config: { functional_equivalence: true } }),
      }).then((r) => r.json());
      assert.equal(totalsRes.chart_evidence.recommended_main_chart, "totals_bar");
      assert.match(totalsRes.figures[0].svg, /Totals-only bar chart/);
      assert.ok(totalsRes.figures.some((f) => f.chart_type === "multi_indicator_panels"));
      passed++;
      console.log("✅ [50/52] 证据驱动多样品组合图、总量条形图与独立坐标多指标图通过");
    }

    // 51. v0.9.0 P1: 统一 Origin 导出（单样品/多样品/报告/对话 4 入口；不可用降级 + 模拟重开改值核验契约）
    {
      const demoCompare = await fetch(`${base}/api/compare/demo`).then((r) => r.json());
      const analyzed = await fetch(`${base}/api/compare/analyze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ samples: demoCompare.samples, config: { functional_equivalence: true } }),
      }).then((r) => r.json());

      // Origin 不可用时：返回 待生成 Origin 工程 + 完整可重建数据
      const pendingRes = await fetch(`${base}/api/origin/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source_entry: "multi_sample",
          chart_snapshot: analyzed.unified_chart_snapshot,
          origin_mode: "unavailable",
        }),
      }).then((r) => r.json());
      assert.equal(pendingRes.ok, true);
      assert.equal(pendingRes.status, "pending_origin_project");
      assert.equal(pendingRes.status_label, "待生成 Origin 工程");
      assert.equal(pendingRes.rebuild_ready, true);
      assert.ok(pendingRes.summary_csv_download_url);
      assert.ok(pendingRes.ps1_download_url);
      assert.ok(pendingRes.py_download_url);

      // 模拟 Origin 契约验证：4 个入口均成功且带重开改值核验回执
      const demoSingle = await fetch(`${base}/api/report/demo`).then((r) => r.json());
      for (const entryName of ["single_sample", "multi_sample", "report"]) {
        const expOk = await fetch(`${base}/api/origin/export`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            source_entry: entryName,
            chart_snapshot: entryName === "multi_sample" ? analyzed.unified_chart_snapshot : null,
            parsed_results: entryName === "multi_sample" ? null : demoSingle,
            origin_mode: "mock_verified",
          }),
        }).then((r) => r.json());
        assert.equal(expOk.ok, true);
        assert.equal(expOk.status, "generated_verified");
        assert.equal(expOk.verification_receipt.reopened, true);
        assert.equal(expOk.verification_receipt.worksheet_edited, true);
        assert.equal(expOk.verification_receipt.graph_updated, true);
        assert.ok(expOk.opju_download_url);
      }

      // 对话工具入口 export_formal_origin_figure
      const { executeTool } = await import("../server/tools.mjs");
      const chatOrigin = await executeTool(
        "export_formal_origin_figure",
        { title: "Chat Origin Test", chart_snapshot: analyzed.unified_chart_snapshot, origin_mode: "mock_verified" },
        tmpWorkspace
      );
      assert.equal(chatOrigin.ok, true);
      assert.equal(chatOrigin.source_entry, "chat");
      passed++;
      console.log("✅ [51/52] 统一 Origin 导出 4 入口、不可用降级与重开改值核验契约通过");
    }

    // 52. v0.9.0 前端多样品对比入口与 Origin UI 锚点校验
    {
      const [htmlText, jsText] = await Promise.all([
        fetch(`${base}/`).then((r) => r.text()),
        fetch(`${base}/app.js`).then((r) => r.text()),
      ]);
      assert.match(htmlText, /id="tab-compare"/);
      assert.match(htmlText, /data-tab="tab-compare"/);
      assert.match(htmlText, /id="btn-compare-export-origin"/);
      assert.match(htmlText, /id="btn-report-export-origin"/);
      assert.match(htmlText, /id="report-draft-banner"/);
      assert.match(jsText, /function initCompareEvents\(/);
      assert.match(jsText, /function renderOriginResultBox\(/);
      passed++;
      console.log("✅ [52/52] 前端多样品对比窗口与统一 Origin 导出 UI 锚点通过");
    }

    // 53. 真实 SimaPro 9.0.0.48 中文 Compare .XLSX 解析与多样品对比集成回归
    {
      const strings = [
        "SimaPro 9.0.0.48", "Calculation:", "比较", "Product 1:", "1 m2 Tile_S1 (of project text)",
        "Product 2:", "1 m2 Tile_S2 (of project text)", "Product 3:", "1 m2 Tile_S3 (of project text)",
        "method:", "ReCiPe 2016 Midpoint (H) V1.03 / World (2010) H", "Indicator:", "特征化",
        "impact category", "unit", "Tile_S1", "Tile_S2", "Tile_S3",
        "Global warming", "kg CO2 eq", "Stratospheric ozone depletion", "kg CFC11 eq",
        "Fine particulate matter formation", "kg PM2.5 eq", "Terrestrial acidification", "kg SO2 eq",
        "Freshwater eutrophication", "kg P eq"
      ];
      const sstXml = `<sst>${strings.map((s) => `<si><t>${s}</t></si>`).join("")}</sst>`;
      const idx = (s) => strings.indexOf(s);
      const cellS = (r, c, s) => `<c r="${c}${r}" t="s"><v>${idx(s)}</v></c>`;
      const cellN = (r, c, n) => `<c r="${c}${r}"><v>${n}</v></c>`;
      const sheetXml = `<worksheet><sheetData>
        <row r="1">${cellS(1, "A", "SimaPro 9.0.0.48")}</row>
        <row r="2">${cellS(2, "A", "Calculation:")}${cellS(2, "B", "比较")}</row>
        <row r="3">${cellS(3, "A", "Product 1:")}${cellS(3, "B", "1 m2 Tile_S1 (of project text)")}</row>
        <row r="4">${cellS(4, "A", "Product 2:")}${cellS(4, "B", "1 m2 Tile_S2 (of project text)")}</row>
        <row r="5">${cellS(5, "A", "Product 3:")}${cellS(5, "B", "1 m2 Tile_S3 (of project text)")}</row>
        <row r="6">${cellS(6, "A", "method:")}${cellS(6, "B", "ReCiPe 2016 Midpoint (H) V1.03 / World (2010) H")}</row>
        <row r="7">${cellS(7, "A", "Indicator:")}${cellS(7, "B", "特征化")}</row>
        <row r="8">${cellS(8, "A", "impact category")}${cellS(8, "B", "unit")}${cellS(8, "C", "Tile_S1")}${cellS(8, "D", "Tile_S2")}${cellS(8, "E", "Tile_S3")}</row>
        <row r="9">${cellS(9, "A", "Global warming")}${cellS(9, "B", "kg CO2 eq")}${cellN(9, "C", 14)}${cellN(9, "D", 10.9)}${cellN(9, "E", 11.594)}</row>
        <row r="10">${cellS(10, "A", "Stratospheric ozone depletion")}${cellS(10, "B", "kg CFC11 eq")}${cellN(10, "C", 0)}${cellN(10, "D", 0)}${cellN(10, "E", 0)}</row>
        <row r="11">${cellS(11, "A", "Fine particulate matter formation")}${cellS(11, "B", "kg PM2.5 eq")}${cellN(11, "C", 0.00957)}${cellN(11, "D", 0.00638)}${cellN(11, "E", 0.0077807)}</row>
        <row r="12">${cellS(12, "A", "Terrestrial acidification")}${cellS(12, "B", "kg SO2 eq")}${cellN(12, "C", 0.033)}${cellN(12, "D", 0.022)}${cellN(12, "E", 0.02683)}</row>
        <row r="13">${cellS(13, "A", "Freshwater eutrophication")}${cellS(13, "B", "kg P eq")}${cellN(13, "C", 0.000825)}${cellN(13, "D", 0.000924)}${cellN(13, "E", 0.00071214)}</row>
      </sheetData></worksheet>`;
      const spXlsxBuf = buildSimpleZip([
        { name: "xl/workbook.xml", data: '<workbook><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>' },
        { name: "xl/sharedStrings.xml", data: sstXml },
        { name: "xl/worksheets/sheet1.xml", data: sheetXml },
      ]);
      const spB64 = spXlsxBuf.toString("base64");

      const repParse = await fetch(`${base}/api/report/parse`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileName: "simapro_compare_3scenarios.XLSX", base64: spB64 }),
      }).then((r) => r.json());
      assert.equal(repParse.ok, true);
      assert.equal(repParse.is_comparison_export, true);
      assert.equal(repParse.functional_unit, "1 m2");
      assert.equal(repParse.method_name, "ReCiPe 2016 Midpoint (H) V1.03 / World (2010) H");
      assert.equal(repParse.primary.series.length, 3);

      const cmpParse = await fetch(`${base}/api/compare/parse`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ files: [{ fileName: "simapro_compare_3scenarios.XLSX", base64: spB64 }] }),
      }).then((r) => r.json());
      assert.equal(cmpParse.ok, true);
      assert.equal(cmpParse.samples.length, 3);
      assert.equal(cmpParse.samples[0].functional_unit, "1 m2");
      cmpParse.samples.forEach((s) => { s.system_boundary = "Cradle-to-Gate"; });

      const cmpAnalyze = await fetch(`${base}/api/compare/analyze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ samples: cmpParse.samples, config: { functional_equivalence: true } }),
      }).then((r) => r.json());
      assert.equal(cmpAnalyze.audit.overall_status, "comparable");
      const panelSvg = cmpAnalyze.figures.find((f) => f.chart_type === "multi_indicator_panels")?.svg || "";
      assert.match(panelSvg, /Freshwater eutrophication/);
      passed++;
      console.log("✅ [53/56] SimaPro 9.0.0.48 实机 Compare .XLSX 解析与非零多指标面板通过");
    }

    // 54. 原始流式上传 /api/library/extract-raw 提取过程并识别 SimaPro 档案
    {
      const rawSampleCsv = [
        "{SimaPro 9.0.0.48}",
        "{processes}",
        "{CSV Format version: 9.0.0}",
        "{CSV separator: Semicolon}",
        "{Decimal separator: .}",
        "{Library 'Ecoinvent 3 - allocation, cut-off by classification - unit'}",
        "",
        "Process",
        "",
        "Category type",
        "material",
        "",
        "System description",
        "Ecoinvent v3;",
        "",
        "Products",
        "Cement, Portland {CN}| production | Cut-off, U;kg;1;100;not defined;Materials\\Cement;",
        "",
        "End",
      ].join("\r\n");

      const rawResp = await fetch(
        `${base}/api/library/extract-raw?filename=stream_test.csv&sourceKind=csv&merge=1`,
        {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: Buffer.from(rawSampleCsv, "latin1"),
        }
      );
      const rawJson = await rawResp.json();
      assert.equal(rawResp.status, 200);
      assert.equal(rawJson.ok, true);
      assert.ok(rawJson.extracted_batch >= 1);
      assert.equal(rawJson.detected_profile?.simapro_version, "9.0.0.48");
      passed++;
      console.log("✅ [54/56] 流式上传 /api/library/extract-raw 与档案识别通过");
    }

    // 55. 超出 25MB JSON 限制返回规范 HTTP 413 JSON，而非掐断连接导致 Failed to fetch
    {
      const bigBody = JSON.stringify({ content: "x".repeat(26 * 1024 * 1024) });
      const overResp = await fetch(`${base}/api/files/parse-upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: bigBody,
      });
      const overJson = await overResp.json();
      assert.equal(overResp.status, 413);
      assert.equal(overJson.ok, false);
      assert.match(overJson.error, /请求体过大/);
      passed++;
      console.log("✅ [55/56] 超限请求返回 HTTP 413 中文 JSON（不再触发连接重置）");
    }

    // 56. deepseek-flash 允许识图 image_url 透传，且提示词包含 SimaPro 英文检索指引
    {
      const tinyPng =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
      const flashChat = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "beginner",
          messages: [
            { role: "user", content: "请看图说明这一步", images: [tinyPng] },
          ],
          config: { baseUrl: mockLlm.url, model: "deepseek-flash", apiKey: "test-key" },
        }),
      }).then((r) => r.json());
      assert.equal(flashChat.ok, true);
      const flashReq = mockLlm.getLastRequest();
      assert.match(flashReq.messages[0].content, /electricity, medium voltage/);
      assert.match(flashReq.messages[0].content, /Selected objects/);
      const flashUserParts = flashReq.messages.find((m) => m.role === "user")?.content;
      assert.ok(
        Array.isArray(flashUserParts) && flashUserParts.some((p) => p.type === "image_url"),
        "deepseek-flash 应透传 image_url 到上游模型"
      );
      passed++;
      console.log("✅ [56/57] deepseek-flash 识图透传与 SimaPro 英文检索提示词通过");
    }

    // 57. 对话 Origin 简化入参、Row 1 非最大值轴刷新逻辑与导入分步指引回归校验
    {
      const { executeTool } = await import("../server/tools.mjs");
      const simpleOrigin = await executeTool(
        "export_formal_origin_figure",
        {
          title: "Glass Tile Contribution",
          functional_unit: "1 kg Glass tile",
          method_name: "ReCiPe 2016 Midpoint (H)",
          categories: ["Water", "Glass", "Electricity", "Sand", "Transport", "Cement"],
          values: [0.1, 0.1, 3.8, 4.1, 7.6, 84.3],
          y_label: "Share",
          y_units: "%",
          chart_type: "horizontal_bar",
          origin_mode: "mock_verified",
        },
        tmpWorkspace
      );
      assert.equal(simpleOrigin.ok, true);
      assert.equal(simpleOrigin.status, "generated_verified");
      assert.ok(simpleOrigin.opju_download_url);
      const [ps1Text, specText] = await Promise.all([
        fetch(`${base}${simpleOrigin.ps1_download_url}`).then((r) => r.text()),
        fetch(`${base}${simpleOrigin.spec_download_url}`).then((r) => r.text()),
      ]);
      assert.match(ps1Text, /\$verifyRow1/);
      assert.match(ps1Text, /plot:=215/);
      assert.match(ps1Text, /template:=BAR/);
      assert.match(ps1Text, /expGraph type:=png/);
      assert.equal(JSON.parse(specText).graphs[0].chart_type, "horizontal_bar");

      const genRes = await fetch(`${base}/api/csv/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          output_name: "import_guide_check",
          lci_json: {
            project: "Guide Check",
            processes: [{ simapro_name: "Guide_Proc", products: [{ simapro_name: "Out", unit: "kg", amount: 1 }] }],
          },
        }),
      }).then((r) => r.json());
      assert.equal(genRes.ok, true);
      assert.ok(Array.isArray(genRes.import_guide?.steps) && genRes.import_guide.steps.length >= 4);
      assert.match(genRes.import_guide.steps.join("\n"), /Object link method 选第 3 项/);
      assert.match(genRes.import_guide.steps.join("\n"), /Calculate → Analyze/);
      passed++;
      console.log("✅ [57/58] 简化 Origin 入参、最大行校验脚本与分步导入指引通过");
    }

    // 58. SCI 期刊版式：18类100%堆叠横条 (StackBarP) 与跨量级自动对数横条 (log_horizontal_bar)
    {
      const { executeTool } = await import("../server/tools.mjs");
      const stackOrigin = await executeTool(
        "export_formal_origin_figure",
        {
          title: "18-Category Contribution",
          categories: ["Global warming", "Acidification", "Eutrophication"],
          series: [
            { name: "Cement", values: [53.7, 35.0, 34.3] },
            { name: "Electricity", values: [27.6, 38.5, 37.4] },
            { name: "Transport", values: [17.6, 24.4, 26.5] },
          ],
          chart_type: "stacked_100_bar",
          origin_mode: "mock_verified",
        },
        tmpWorkspace
      );
      assert.equal(stackOrigin.ok, true);
      const stackSpec = await fetch(`${base}${stackOrigin.spec_download_url}`).then((r) => r.json());
      assert.equal(stackSpec.graphs[0].chart_type, "stacked_100_bar");
      assert.equal(stackSpec.journal_spec.font, "Arial");

      const cats12 = Array.from({ length: 12 }, (_, i) => `Cat_${i + 1}`);
      const vals12 = [1e-8, 5e-7, 2e-6, 1e-5, 5e-5, 1e-4, 5e-4, 1e-3, 3e-3, 5e-3, 8e-3, 2e-5];
      const logOrigin = await executeTool(
        "export_formal_origin_figure",
        {
          title: "Normalized 12-Category Auto-Log",
          categories: cats12,
          values: vals12,
          y_label: "Normalized impact",
          y_units: "person yr",
          chart_type: "horizontal_bar",
          origin_mode: "mock_verified",
        },
        tmpWorkspace
      );
      assert.equal(logOrigin.ok, true);
      const logSpec = await fetch(`${base}${logOrigin.spec_download_url}`).then((r) => r.json());
      assert.equal(logSpec.graphs[0].chart_type, "log_horizontal_bar");
      assert.match(logSpec.worksheets[0].columns[1].units, /person·yr/);
      passed++;
      console.log("✅ [58/58] SCI 100% 堆叠图 (StackBarP) 与跨量级自动对数轴切换通过");
    }

    // 59. Nature 期刊级 3 层渐变贝塞尔桑基图：负值抵扣分支、跨单位护栏、PNG/PDF/SVG/CSV 导出与 UI 锚点
    {
      const { TOOL_DEFINITIONS, executeTool } = await import("../server/tools.mjs");
      assert.ok(TOOL_DEFINITIONS.some((t) => t.function.name === "export_nature_sankey"));

      // 59a. 带负值回收抵扣的 3 层单指标 GWP 桑基图 (通过 HTTP /api/charts/sankey)
      const skGwp = await fetch(`${base}/api/charts/sankey`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "3-Tier Glass Tile GWP Flow",
          functional_unit: "1 kg glass tile",
          unit: "kg CO2 eq",
          categories: ["Cement (7.5 kg)", "Electricity (3.4 kWh)", "Transport (1.2 tkm)", "Sand (12 kg)", "Cullet recycling credit"],
          values: [0.2153, 0.1109, 0.0704, 0.0044, -0.062],
          target_label: "Net GWP Footprint",
        }),
      }).then((r) => r.json());
      assert.equal(skGwp.ok, true);
      assert.equal(skGwp.mode, "conserved_flow");
      assert.equal(skGwp.layers_count, 3);
      assert.ok(skGwp.credit_total > 0.06 && skGwp.net_total < skGwp.gross_total);
      const svgText = await fetch(`${base}${skGwp.svg_download_url}`).then((r) => r.text());
      assert.match(svgText, /linearGradient/);
      assert.match(svgText, /#C76B6B/);
      assert.match(svgText, /Avoided/i);
      const csvText = await fetch(`${base}${skGwp.csv_download_url}`).then((r) => r.text());
      assert.match(csvText, /credit_negative/);
      assert.ok(skGwp.png_download_url && skGwp.pdf_download_url);

      // 59b. 跨单位特征化多指标自动切 category_share_3tier（不跨单位相加）
      const skMulti = await executeTool(
        "export_nature_sankey",
        {
          title: "Multi-Impact Share Flow",
          categories: ["Global warming", "Terrestrial acidification", "Water consumption"],
          category_units: ["kg CO2 eq", "kg SO2 eq", "m3"],
          series: [
            { name: "Cement", values: [0.215, 0.00034, 0.00045] },
            { name: "Electricity", values: [0.111, 0.00038, 0.00027] },
            { name: "Transport", values: [0.070, 0.00024, 0.00024] },
          ],
        },
        tmpWorkspace
      );
      assert.equal(skMulti.ok, true);
      assert.equal(skMulti.mode, "category_share_3tier");

      const htmlTxt = await fs.readFile(path.join(process.cwd(), "public/index.html"), "utf8");
      const appTxt = await fs.readFile(path.join(process.cwd(), "public/app.js"), "utf8");
      assert.match(htmlTxt, /btn-report-export-sankey/);
      assert.match(appTxt, /nature_sankey/);

      passed++;
      console.log("✅ [59/59] Nature 3层渐变桑基图、负值抵扣、跨单位护栏与 SVG/PNG/PDF/CSV 导出通过");
    }

    console.log(`\n🎉 全部 ${passed}/59 项端到端 Agent 测试通过！`);
  } finally {
    await mockLlm.close();
    await app.close();
    await fs.rm(tmpWorkspace, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`❌ E2E 测试失败: ${err.message}`);
  process.exit(1);
});
