/**
 * SimaPro LCA 本地 Web Agent HTTP 服务器（零第三方依赖）
 * 严格绑定 127.0.0.1，数据与背景库均留存在本地 workspaceDir。
 */

import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { enhanceReportNarrative, runAgentTurn, testModelConnection } from "./agent_engine.mjs";
import { parseUploadedDocument } from "./doc_parser.mjs";
import { getDemoLcaResults, parseSimaProResultsInput } from "./lca_result_parser.mjs";
import { auditLciAgainstLedger, clearLedger, readLedger, upsertLedgerItems } from "./ledger.mjs";
import { computeMultiSampleComparison, getDemoMultiSampleDataset, parseMultiSampleInputs } from "./multi_sample.mjs";
import { buildMultiSampleFiguresAndSnapshot } from "./multi_sample_charts.mjs";
import { exportUnifiedOriginProject, probeOriginEnvironment } from "./origin_exporter.mjs";
import { exportNatureSankeyPackage } from "./sankey_builder.mjs";
import { buildDocxReportFile, buildReportBundle, exportReportToPdf } from "./report_builder.mjs";
import {
  addMapping,
  clearLibraryIndex,
  clearSimaProProfile,
  deleteMapping,
  ensureWorkspace,
  exportOutputToLocalDir,
  extractLibrary,
  extractLibraryFromRawFile,
  generateAndValidate,
  getLibraryStatus,
  getSimaProProfile,
  inspectGeneratedRun,
  listExamples,
  listOutputs,
  loadExample,
  readDictionary,
  resolveSafeOutputFile,
  resolveSafeRunFile,
  saveSimaProProfile,
  searchLibrary,
} from "./tools.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "../public");
const DEFAULT_WORKSPACE = path.resolve(__dirname, "../workspace");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=latin1",
  ".md": "text/markdown; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pdf": "application/pdf",
  ".py": "text/x-python; charset=utf-8",
  ".ps1": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".opju": "application/octet-stream",
  ".oggu": "application/octet-stream",
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let oversized = false;
    req.on("data", (chunk) => {
      if (oversized) return;
      total += chunk.length;
      if (total > maxBytes) {
        oversized = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (oversized) {
        const err = new Error(
          `请求体过大（超过 ${Math.round(maxBytes / (1024 * 1024))}MB 限制）。若是 SimaPro 背景库导出 CSV，请在「Step 2 选库与背景库」直接拖入上传（支持流式解析数百 MB 大文件）。`
        );
        err.statusCode = 413;
        reject(err);
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("请求体不是合法 JSON。"));
      }
    });
    req.on("error", (err) => reject(err));
  });
}

async function streamLibraryUploadToDisk(req, rawPath, maxBytes = 512 * 1024 * 1024) {
  await fs.mkdir(path.dirname(rawPath), { recursive: true });
  return new Promise((resolve, reject) => {
    const out = createWriteStream(rawPath);
    let total = 0;
    let oversized = false;
    const headChunks = [];
    let headBytes = 0;

    req.on("data", (chunk) => {
      if (oversized) return;
      total += chunk.length;
      if (total > maxBytes) {
        oversized = true;
        out.destroy();
        return;
      }
      if (headBytes < 16384) {
        headChunks.push(chunk);
        headBytes += chunk.length;
      }
      if (!out.write(chunk)) {
        req.pause();
        out.once("drain", () => req.resume());
      }
    });

    req.on("end", () => {
      if (oversized) {
        const err = new Error(`上传文件超过 ${Math.round(maxBytes / (1024 * 1024))}MB 上限。`);
        err.statusCode = 413;
        reject(err);
        return;
      }
      out.end(() => {
        const headBuf = Buffer.concat(headChunks).subarray(0, 16384);
        resolve({ total, headerSnippet: headBuf.toString("latin1") });
      });
    });

    req.on("error", (err) => {
      out.destroy();
      reject(err);
    });
    out.on("error", (err) => reject(err));
  });
}

async function serveStatic(res, reqPath) {
  const rel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
  if (rel.includes("..")) {
    sendJson(res, 403, { ok: false, error: "Forbidden" });
    return;
  }
  const target = path.resolve(PUBLIC_DIR, rel);
  if (!target.startsWith(PUBLIC_DIR + path.sep) && target !== path.join(PUBLIC_DIR, "index.html")) {
    sendJson(res, 403, { ok: false, error: "Forbidden" });
    return;
  }
  try {
    const content = await fs.readFile(target);
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    res.end(content);
  } catch (err) {
    if (err.code === "ENOENT") {
      sendJson(res, 404, { ok: false, error: "Not Found" });
    } else {
      sendJson(res, 500, { ok: false, error: err.message });
    }
  }
}

export async function createAppServer({ port = 3456, workspaceDir = DEFAULT_WORKSPACE } = {}) {
  await ensureWorkspace(workspaceDir);

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = urlObj.pathname;

    try {
      if (req.method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          service: "simapro-lca-agent",
          node: process.version,
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/examples") {
        sendJson(res, 200, { ok: true, examples: await listExamples() });
        return;
      }

      if (req.method === "GET" && pathname.startsWith("/api/examples/")) {
        const id = decodeURIComponent(pathname.slice("/api/examples/".length));
        const ex = await loadExample(id);
        sendJson(res, 200, { ok: true, ...ex });
        return;
      }

      if (req.method === "GET" && pathname === "/api/library/status") {
        const st = await getLibraryStatus(workspaceDir);
        sendJson(res, 200, st);
        return;
      }

      if (req.method === "POST" && pathname === "/api/library/clear") {
        const resClear = await clearLibraryIndex(workspaceDir);
        sendJson(res, 200, resClear);
        return;
      }

      if (req.method === "POST" && pathname === "/api/library/extract") {
        const body = await readJsonBody(req);
        const result = await extractLibrary(workspaceDir, body);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/library/extract-raw") {
        const fileName = String(urlObj.searchParams.get("filename") || "uploaded_library.csv");
        const sourceKindParam = String(urlObj.searchParams.get("sourceKind") || "").toLowerCase();
        const merge = urlObj.searchParams.get("merge") !== "0";
        const looksCsvName = fileName.toLowerCase().endsWith(".csv");
        const tempPath = path.join(workspaceDir, "library", "_stream_upload.tmp");
        const { total, headerSnippet } = await streamLibraryUploadToDisk(req, tempPath);
        if (total === 0) {
          await fs.rm(tempPath, { force: true });
          throw new Error("上传的 SimaPro 文件内容为空。");
        }
        const isCsv =
          sourceKindParam === "csv" ||
          looksCsvName ||
          (/^\s*\{SimaPro\b/i.test(headerSnippet) && headerSnippet.includes("{CSV separator:"));
        const rawPath = path.join(
          workspaceDir,
          "library",
          isCsv ? "uploaded_library.csv" : "pasted_library.txt"
        );
        await fs.rename(tempPath, rawPath);
        const result = await extractLibraryFromRawFile(workspaceDir, {
          rawPath,
          headerSnippet,
          isCsv,
          merge,
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/library/search") {
        const body = await readJsonBody(req);
        const result = await searchLibrary(workspaceDir, body);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (req.method === "GET" && pathname === "/api/dict") {
        const dict = await readDictionary(workspaceDir);
        sendJson(res, 200, { ok: true, ...dict });
        return;
      }

      if (req.method === "POST" && pathname === "/api/dict/add") {
        const body = await readJsonBody(req);
        const result = await addMapping(workspaceDir, {
          ...body,
          require_index_evidence: body.require_index_evidence === true,
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/dict/delete") {
        const body = await readJsonBody(req);
        const result = await deleteMapping(workspaceDir, body.alias_zh);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/csv/generate") {
        const body = await readJsonBody(req);
        const result = await generateAndValidate(workspaceDir, body);
        sendJson(res, result.ok ? 200 : 400, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/files/parse-upload") {
        const body = await readJsonBody(req);
        const result = parseUploadedDocument(body);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/files/export-local") {
        const body = await readJsonBody(req);
        const result = await exportOutputToLocalDir(workspaceDir, body);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "GET" && pathname === "/api/profile") {
        const resProfile = await getSimaProProfile(workspaceDir);
        sendJson(res, 200, resProfile);
        return;
      }

      if (req.method === "POST" && pathname === "/api/profile/detect") {
        const body = await readJsonBody(req);
        const rawText = body.base64
          ? Buffer.from(String(body.base64), "base64").toString("latin1")
          : String(body.content || "");
        const resProfile = await saveSimaProProfile(workspaceDir, rawText);
        sendJson(res, 200, resProfile);
        return;
      }

      if (req.method === "POST" && pathname === "/api/profile/clear") {
        const resProfile = await clearSimaProProfile(workspaceDir);
        sendJson(res, 200, resProfile);
        return;
      }

      if (req.method === "GET" && pathname === "/api/report/demo") {
        sendJson(res, 200, getDemoLcaResults());
        return;
      }

      if (req.method === "GET" && pathname === "/api/compare/demo") {
        sendJson(res, 200, getDemoMultiSampleDataset());
        return;
      }

      if (req.method === "POST" && pathname === "/api/compare/parse") {
        const body = await readJsonBody(req);
        const parsed = parseMultiSampleInputs(body);
        sendJson(res, 200, parsed);
        return;
      }

      if (req.method === "POST" && pathname === "/api/compare/analyze") {
        const body = await readJsonBody(req);
        const comparison = computeMultiSampleComparison({
          samples: body.samples || [],
          config: body.config || {},
        });
        const chartBundle = buildMultiSampleFiguresAndSnapshot(comparison, {
          title: body.title || "",
          functional_unit: body.functional_unit || body.samples?.[0]?.functional_unit || "",
        });
        const stamp = Date.now();
        const csvName = `compare_plotting_${stamp}.csv`;
        const jsonName = `compare_snapshot_${stamp}.json`;
        await Promise.all([
          fs.writeFile(path.join(workspaceDir, "outputs", csvName), chartBundle.plotting_csv, "utf8"),
          fs.writeFile(path.join(workspaceDir, "outputs", jsonName), chartBundle.plotting_json, "utf8"),
        ]);
        sendJson(res, 200, {
          ...comparison,
          ...chartBundle,
          plotting_csv_file: csvName,
          plotting_csv_download_url: `/api/files/${encodeURIComponent(csvName)}`,
          plotting_json_file: jsonName,
          plotting_json_download_url: `/api/files/${encodeURIComponent(jsonName)}`,
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/origin/status") {
        const mode = urlObj.searchParams.get("mode") || "";
        sendJson(res, 200, await probeOriginEnvironment({ mode }));
        return;
      }

      if (req.method === "POST" && pathname === "/api/origin/export") {
        const body = await readJsonBody(req);
        const result = await exportUnifiedOriginProject({
          workspaceDir,
          source_entry: body.source_entry || "report",
          meta: body.meta || {},
          chart_snapshot: body.chart_snapshot || null,
          parsed_results: body.parsed_results || null,
          formal_only: Boolean(body.formal_only),
          origin_mode: body.origin_mode || "",
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/charts/sankey") {
        const body = await readJsonBody(req);
        const result = await exportNatureSankeyPackage({
          workspaceDir,
          input: body || {},
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/report/parse") {
        const body = await readJsonBody(req);
        const parsed = parseSimaProResultsInput(body);
        sendJson(res, 200, parsed);
        return;
      }

      if (req.method === "POST" && pathname === "/api/report/enhance-text") {
        const body = await readJsonBody(req);
        const resAi = await enhanceReportNarrative({
          config: body.config || {},
          summaryPayload: body.summary_payload || {},
        });
        sendJson(res, 200, resAi);
        return;
      }

      if (req.method === "GET" && pathname === "/api/ledger") {
        sendJson(res, 200, await readLedger(workspaceDir));
        return;
      }

      if (req.method === "POST" && pathname === "/api/ledger/upsert") {
        const body = await readJsonBody(req);
        sendJson(res, 200, await upsertLedgerItems(workspaceDir, body.items || []));
        return;
      }

      if (req.method === "POST" && pathname === "/api/ledger/clear") {
        sendJson(res, 200, await clearLedger(workspaceDir));
        return;
      }

      if (req.method === "POST" && pathname === "/api/runs/inspect") {
        const body = await readJsonBody(req);
        sendJson(res, 200, await inspectGeneratedRun(workspaceDir, body));
        return;
      }

      if (req.method === "POST" && pathname === "/api/report/build") {
        const body = await readJsonBody(req);
        const ledger = await readLedger(workspaceDir);
        const ledgerAudit = auditLciAgainstLedger(body.lci_data || null, ledger.items);
        const bundle = buildReportBundle({
          parsedResults: body.parsed_results,
          lciData: body.lci_data || null,
          meta: body.meta || {},
          theme: body.theme || "npg",
          categoryIndex: Number.isInteger(body.category_index) ? body.category_index : -1,
          aiNarrative: body.ai_narrative || "",
          ledgerAudit,
          originExportRef: body.origin_export_ref || null,
        });
        const stamp = Date.now();
        const htmlName = `lca_report_${stamp}.html`;
        const pyName = `plot_figures_${stamp}.py`;
        const csvName = `plotting_and_stats_data_${stamp}.csv`;
        const jsonName = `plotting_data_${stamp}.json`;
        await Promise.all([
          fs.writeFile(path.join(workspaceDir, "outputs", htmlName), bundle.html, "utf8"),
          fs.writeFile(path.join(workspaceDir, "outputs", pyName), bundle.py_script, "utf8"),
          fs.writeFile(path.join(workspaceDir, "outputs", csvName), bundle.plotting_csv, "utf8"),
          fs.writeFile(path.join(workspaceDir, "outputs", jsonName), bundle.plotting_json, "utf8"),
        ]);
        sendJson(res, 200, {
          ...bundle,
          html_file: htmlName,
          html_download_url: `/api/files/${encodeURIComponent(htmlName)}`,
          py_file: pyName,
          py_download_url: `/api/files/${encodeURIComponent(pyName)}`,
          plotting_csv_file: csvName,
          plotting_csv_download_url: `/api/files/${encodeURIComponent(csvName)}`,
          plotting_json_file: jsonName,
          plotting_json_download_url: `/api/files/${encodeURIComponent(jsonName)}`,
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/report/export-docx") {
        const body = await readJsonBody(req);
        const ledger = await readLedger(workspaceDir);
        const ledgerAudit = auditLciAgainstLedger(body.lci_data || null, ledger.items);
        const bundle = buildReportBundle({
          parsedResults: body.parsed_results,
          lciData: body.lci_data || null,
          meta: body.meta || {},
          theme: body.theme || "npg",
          categoryIndex: Number.isInteger(body.category_index) ? body.category_index : -1,
          aiNarrative: body.ai_narrative || "",
          ledgerAudit,
          originExportRef: body.origin_export_ref || null,
        });
        const docxBuf = buildDocxReportFile(bundle.report, body.figure_pngs || []);
        const fileName = `LCA_Report_${Date.now()}.docx`;
        await fs.writeFile(path.join(workspaceDir, "outputs", fileName), docxBuf);
        sendJson(res, 200, {
          ok: true,
          file_name: fileName,
          size: docxBuf.length,
          download_url: `/api/files/${encodeURIComponent(fileName)}`,
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/report/export-pdf") {
        const body = await readJsonBody(req);
        const ledger = await readLedger(workspaceDir);
        const ledgerAudit = auditLciAgainstLedger(body.lci_data || null, ledger.items);
        const bundle = buildReportBundle({
          parsedResults: body.parsed_results,
          lciData: body.lci_data || null,
          meta: body.meta || {},
          theme: body.theme || "npg",
          categoryIndex: Number.isInteger(body.category_index) ? body.category_index : -1,
          aiNarrative: body.ai_narrative || "",
          ledgerAudit,
          originExportRef: body.origin_export_ref || null,
        });
        const stamp = Date.now();
        const htmlName = `LCA_Report_${stamp}.html`;
        const pdfName = `LCA_Report_${stamp}.pdf`;
        const htmlPath = path.join(workspaceDir, "outputs", htmlName);
        const pdfPath = path.join(workspaceDir, "outputs", pdfName);
        await fs.writeFile(htmlPath, bundle.html, "utf8");
        const pdfRes = await exportReportToPdf({ htmlPath, outPdfPath: pdfPath });
        if (pdfRes.ok) {
          sendJson(res, 200, {
            ok: true,
            fallback_print: false,
            file_name: pdfName,
            size: pdfRes.size,
            browser: pdfRes.browser,
            download_url: `/api/files/${encodeURIComponent(pdfName)}`,
          });
        } else {
          sendJson(res, 200, {
            ok: true,
            fallback_print: true,
            reason: pdfRes.reason,
            html_file: htmlName,
            html_download_url: `/api/files/${encodeURIComponent(htmlName)}`,
          });
        }
        return;
      }

      if (req.method === "POST" && pathname === "/api/chat/test") {
        const body = await readJsonBody(req);
        const result = await testModelConnection(body.config || body);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "GET" && pathname === "/api/outputs") {
        const files = await listOutputs(workspaceDir);
        sendJson(res, 200, { ok: true, files });
        return;
      }

      if (req.method === "GET" && pathname.startsWith("/api/runs/")) {
        const rest = pathname.slice("/api/runs/".length);
        const slashIdx = rest.indexOf("/");
        if (slashIdx <= 0) {
          throw new Error("非法运行产物路径。");
        }
        const runId = decodeURIComponent(rest.slice(0, slashIdx));
        const rawName = decodeURIComponent(rest.slice(slashIdx + 1));
        const filePath = resolveSafeRunFile(workspaceDir, runId, rawName);
        const content = await fs.readFile(filePath);
        const ext = path.extname(filePath).toLowerCase();
        const isDownload = urlObj.searchParams.get("download") === "1";
        const headers = {
          "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
          "Cache-Control": "no-store",
        };
        if (isDownload) {
          headers["Content-Disposition"] = `attachment; filename="${path.basename(filePath)}"`;
        }
        res.writeHead(200, headers);
        res.end(content);
        return;
      }

      if (req.method === "GET" && pathname.startsWith("/api/files/")) {
        const rawName = decodeURIComponent(pathname.slice("/api/files/".length));
        const filePath = resolveSafeOutputFile(workspaceDir, rawName);
        const content = await fs.readFile(filePath);
        const ext = path.extname(filePath).toLowerCase();
        const isDownload = urlObj.searchParams.get("download") === "1";
        const headers = {
          "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
          "Cache-Control": "no-store",
        };
        if (isDownload) {
          headers["Content-Disposition"] = `attachment; filename="${path.basename(filePath)}"`;
        }
        res.writeHead(200, headers);
        res.end(content);
        return;
      }

      if (req.method === "POST" && pathname === "/api/chat") {
        const body = await readJsonBody(req);
        const result = await runAgentTurn({
          messages: body.messages || [],
          config: body.config || {},
          mode: body.mode || "beginner",
          preferredLibrary: body.preferred_library || "",
          workspaceDir,
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (req.method === "GET" && !pathname.startsWith("/api/")) {
        await serveStatic(res, pathname);
        return;
      }

      sendJson(res, 404, { ok: false, error: "接口不存在" });
    } catch (err) {
      const status =
        err.statusCode ||
        (/非法|不存在|未找到|不能为空|过大|超过.*限制|不是目录|未能从|无效|请勿粘贴|检测到无表头/.test(
          err.message
        )
          ? 400
          : 500);
      sendJson(res, status, { ok: false, error: err.message });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  return {
    server,
    port: typeof addr === "object" && addr ? addr.port : port,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

const isEntry =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

async function checkExistingAgent(port) {
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/api/health`);
    const data = await resp.json();
    return data?.ok === true && data?.service === "simapro-lca-agent";
  } catch {
    return false;
  }
}

function openBrowserUrl(url) {
  if (process.platform === "win32") {
    const child = spawn("cmd", ["/c", "start", "", url], {
      windowsHide: true,
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  }
}

async function startWithPortFallback(basePort, shouldOpen = false) {
  for (let p = basePort; p <= basePort + 9; p++) {
    try {
      const { port: boundPort } = await createAppServer({ port: p });
      const url = `http://127.0.0.1:${boundPort}`;
      console.log(`✅ SimaPro LCA 本地 Web Agent 已启动: ${url}`);
      if (shouldOpen) openBrowserUrl(url);
      return;
    } catch (err) {
      if (err.code === "EADDRINUSE") {
        if (p === basePort && (await checkExistingAgent(p))) {
          const url = `http://127.0.0.1:${p}`;
          console.log(`ℹ️ 检测到 SimaPro LCA Web Agent 已在 ${url} 运行，直接复用该实例。`);
          if (shouldOpen) openBrowserUrl(url);
          return;
        }
        continue;
      }
      throw err;
    }
  }
  throw new Error(`端口 ${basePort}-${basePort + 9} 均被占用。`);
}

if (isEntry) {
  const port = Number(process.env.PORT || 3456);
  const shouldOpen = process.argv.includes("--open");
  startWithPortFallback(port, shouldOpen).catch((err) => {
    console.error(`❌ 启动失败: ${err.message}`);
    process.exit(1);
  });
}
