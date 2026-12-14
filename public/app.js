const STORAGE_KEY = "simapro_lca_agent_byok_v1";
const TARGET_DIR_KEY = "simapro_lca_target_dir_v1";
const CHAT_MODE_KEY = "simapro_lca_chat_mode_v1";
const PREFERRED_LIB_KEY = "simapro_preferred_lib_v1";

const PRESETS = {
  deepseek_flash: { baseUrl: "https://api.deepseek.com/v1", model: "deepseek-flash" },
  deepseek: { baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  qwen_vl: { baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-vl-plus" },
  glm_vl: { baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4v-plus" },
  kimi: { baseUrl: "https://api.moonshot.cn/v1", model: "moonshot-v1-8k" },
  openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  ollama: { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5:14b" },
};

let chatMessages = [];
let pendingImages = [];
let chatMode = localStorage.getItem(CHAT_MODE_KEY) === "academic" ? "academic" : "beginner";
let busy = false;
let pendingTsvPreview = [];
let cumulativeTokens = 0;
let parsedReportData = null;
let builtReportBundle = null;
let aiReportNarrative = "";
let compareSamples = [];
let lastCompareResult = null;
let lastReportOriginExport = null;

function createEmptyProcess(idx = 1) {
  return {
    zh_name: `新建过程 ${idx}`,
    simapro_name: `Process_${idx}_CN`,
    category_type: "processing",
    type: "Unit process",
    status: "To be reviewed",
    geography: "CN",
    time_period: "2024",
    allocation_rules: "",
    products: [
      {
        simapro_name: `Product_${idx}`,
        unit: "kg",
        amount: 1,
        allocation: "100%",
        waste_type: "not defined",
        category: "Others",
      },
    ],
    materials_fuels: [],
    electricity_heat: [],
    waste_to_treatment: [],
    emissions_air: [],
    emissions_water: [],
    input_parameters: [],
    calculated_parameters: [],
  };
}

let lciState = {
  project: "未命名 LCA 项目",
  functional_unit: "",
  processes: [createEmptyProcess(1)],
};
let activeProcIdx = 0;

let verifyRows = [
  {
    name: "电力消耗（示例）",
    amount: 0.3675,
    unit: "kWh",
    factor: 0.58,
    simapro_contrib: 0.213,
  },
  {
    name: "聚合氯化铝（示例）",
    amount: 0.025,
    unit: "kg",
    factor: 1.4,
    simapro_contrib: 0.035,
  },
];

function loadConfig() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") || {};
  } catch {
    return {};
  }
}

function saveConfig(cfg) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  updateStatusPill();
}

function updateStatusPill() {
  const cfg = loadConfig();
  const pill = document.getElementById("model-status");
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)/i.test(cfg.baseUrl || "");
  if (cfg.apiKey || isLocal) {
    pill.textContent = `已配置：${cfg.model || "自定义模型"}`;
  } else {
    pill.textContent = "未配置 Key（可用右侧离线工作台）";
  }
}

async function apiJson(url, options = {}) {
  const resp = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await resp.json();
  if (!resp.ok || data.ok === false) {
    throw new Error(data.error || `请求失败 (${resp.status})`);
  }
  return data;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function parseAmountOrExpr(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }
  return s;
}

function getTargetDir() {
  const input = document.getElementById("simapro-target-dir");
  const val = (input?.value || localStorage.getItem(TARGET_DIR_KEY) || "D:\\SimaPro\\Userdata\\CSV").trim();
  if (val) localStorage.setItem(TARGET_DIR_KEY, val);
  return val;
}

function updateModeButtons() {
  const b1 = document.getElementById("btn-mode-beginner");
  const b2 = document.getElementById("btn-mode-academic");
  if (!b1 || !b2) return;
  b1.classList.toggle("active", chatMode === "beginner");
  b2.classList.toggle("active", chatMode === "academic");
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || "");
      const idx = res.indexOf(",");
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(new Error("读取本地文件失败"));
    reader.readAsDataURL(file);
  });
}

function compressImageFileToDataUrl(file, maxSide = 1600) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => resolve(String(reader.result));
      img.onload = () => {
        const w = img.width;
        const h = img.height;
        if (w <= maxSide && h <= maxSide) {
          resolve(String(reader.result));
          return;
        }
        const scale = Math.min(maxSide / w, maxSide / h);
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(w * scale);
        canvas.height = Math.round(h * scale);
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", 0.86));
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

function openImageLightbox(src) {
  const box = document.getElementById("image-lightbox");
  const img = document.getElementById("lightbox-img");
  if (!box || !img || !src) return;
  img.src = src;
  box.classList.remove("hidden");
}

function renderPendingImages() {
  const bar = document.getElementById("chat-attachments-bar");
  if (!bar) return;
  if (pendingImages.length === 0) {
    bar.classList.add("hidden");
    bar.innerHTML = "";
    return;
  }
  bar.classList.remove("hidden");
  bar.innerHTML = pendingImages
    .map(
      (src, idx) => `
      <div class="att-thumb">
        <img src="${src}" alt="待发送截图 ${idx + 1}" title="点击放大查看" />
        <button class="att-remove" data-idx="${idx}" type="button" title="移除截图">✕</button>
      </div>`
    )
    .join("");
  bar.querySelectorAll(".att-thumb img").forEach((imgEl) => {
    imgEl.addEventListener("click", () => openImageLightbox(imgEl.src));
  });
  bar.querySelectorAll(".att-remove").forEach((btn) => {
    btn.addEventListener("click", () => {
      pendingImages.splice(Number(btn.dataset.idx), 1);
      renderPendingImages();
    });
  });
}

function renderInlineMarkdown(escapedLine) {
  let s = escapedLine;
  const codeTokens = [];
  s = s.replace(/`([^`]+)`/g, (_, code) => {
    const idx = codeTokens.length;
    codeTokens.push(`<code class="md-inline-code">${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });
  // 容错加粗：**文字** 或 **文字 **
  s = s.replace(/\*\*([^*\n]+?)\*\*/g, (_, inner) => `<strong>${inner.trim()}</strong>`);
  s = s.replace(/(^|[\s(（])\*([^*\n]+?)\*(?=[\s.,;:!?)）]|$)/g, "$1<em>$2</em>");
  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeTokens[Number(idx)] || "");
  return s;
}

function splitMdTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((c) => c.trim());
}

function isMdTableDivider(line) {
  const cells = splitMdTableRow(line);
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function renderSafeMarkdown(rawText) {
  const text = String(rawText ?? "").replace(/\r\n/g, "\n");
  if (!text.trim()) return "";

  // 1) 提取 fenced code blocks，避免内部符号被表格/标题规则误解析
  const codeBlocks = [];
  const withPlaceholders = text.replace(/```([A-Za-z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push({ lang: lang || "text", code: code.replace(/\n$/, "") });
    return `\n\u0000CODEBLOCK_${idx}\u0000\n`;
  });

  const lines = withPlaceholders.split("\n");
  const htmlParts = [];
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    const cbMatch = trimmed.match(/^\u0000CODEBLOCK_(\d+)\u0000$/);
    if (cbMatch) {
      const blk = codeBlocks[Number(cbMatch[1])];
      htmlParts.push(
        `<div class="md-code-block"><div class="md-code-head"><span>${escapeHtml(
          blk.lang === "text" ? "可复制模板 / 文本" : blk.lang
        )}</span><button type="button" class="btn-copy-code">复制</button></div><pre><code>${escapeHtml(
          blk.code
        )}</code></pre></div>`
      );
      i++;
      continue;
    }

    // 水平分割线
    if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
      htmlParts.push('<hr class="md-hr" />');
      i++;
      continue;
    }

    // 标题
    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const level = Math.min(5, hMatch[1].length + 2);
      htmlParts.push(`<h${level} class="md-h">${renderInlineMarkdown(escapeHtml(hMatch[2]))}</h${level}>`);
      i++;
      continue;
    }

    // GFM 表格：当前行含 | 且下一行是 |---|---|
    if (trimmed.includes("|") && i + 1 < lines.length && isMdTableDivider(lines[i + 1])) {
      const headers = splitMdTableRow(trimmed);
      const aligns = splitMdTableRow(lines[i + 1]).map((c) => {
        if (c.startsWith(":") && c.endsWith(":")) return "center";
        if (c.endsWith(":")) return "right";
        return "left";
      });
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].trim().includes("|") && !lines[i].trim().startsWith("```")) {
        bodyRows.push(splitMdTableRow(lines[i]));
        i++;
      }
      const thead = `<thead><tr>${headers
        .map(
          (h, cIdx) =>
            `<th style="text-align:${aligns[cIdx] || "left"}">${renderInlineMarkdown(escapeHtml(h))}</th>`
        )
        .join("")}</tr></thead>`;
      const tbody = `<tbody>${bodyRows
        .map(
          (row) =>
            `<tr>${headers
              .map(
                (_, cIdx) =>
                  `<td style="text-align:${aligns[cIdx] || "left"}">${renderInlineMarkdown(
                    escapeHtml(row[cIdx] ?? "")
                  )}</td>`
              )
              .join("")}</tr>`
        )
        .join("")}</tbody>`;
      htmlParts.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
      continue;
    }

    // 引用块
    if (trimmed.startsWith(">")) {
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(renderInlineMarkdown(escapeHtml(lines[i].trim().replace(/^>\s?/, ""))));
        i++;
      }
      htmlParts.push(`<blockquote class="md-quote">${quoteLines.join("<br />")}</blockquote>`);
      continue;
    }

    // 无序列表
    if (/^[-*•]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
        items.push(
          `<li>${renderInlineMarkdown(escapeHtml(lines[i].trim().replace(/^[-*•]\s+/, "")))}</li>`
        );
        i++;
      }
      htmlParts.push(`<ul class="md-list">${items.join("")}</ul>`);
      continue;
    }

    // 有序列表
    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(
          `<li>${renderInlineMarkdown(escapeHtml(lines[i].trim().replace(/^\d+\.\s+/, "")))}</li>`
        );
        i++;
      }
      htmlParts.push(`<ol class="md-list">${items.join("")}</ol>`);
      continue;
    }

    // 普通段落（合并连续非空普通行）
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,4}\s+|[-*•]\s+|\d+\.\s+|>\s?|-{3,}$|\*{3,}$|\u0000CODEBLOCK_)/.test(lines[i].trim()) &&
      !(lines[i].trim().includes("|") && i + 1 < lines.length && isMdTableDivider(lines[i + 1]))
    ) {
      paraLines.push(renderInlineMarkdown(escapeHtml(lines[i].trim())));
      i++;
    }
    if (paraLines.length > 0) {
      htmlParts.push(`<p class="md-p">${paraLines.join("<br />")}</p>`);
    }
  }

  return htmlParts.join("");
}

function setHeroVisible(visible) {
  const hero = document.getElementById("chat-welcome-hero");
  if (hero) hero.classList.toggle("hidden", !visible);
}

function setQuickEntriesCollapsed(collapsed) {
  const wrap = document.getElementById("quick-entries-wrap");
  const toggleBtn = document.getElementById("btn-toggle-quick-entries");
  if (!wrap) return;
  wrap.classList.toggle("collapsed", collapsed);
  if (toggleBtn) {
    toggleBtn.textContent = collapsed ? "展开快捷入口 ▾" : "收起快捷入口 ▴";
  }
}

function appendMessage({ role, content, images = [], toolTrace = [], artifacts = [], isError = false }) {
  setHeroVisible(false);
  const box = document.getElementById("chat-messages");
  const div = document.createElement("div");
  div.className = `msg ${
    isError ? "msg-error" : role === "user" ? "msg-user" : "msg-assistant"
  }`;

  const meta = document.createElement("div");
  meta.className = "msg-meta";
  meta.textContent = role === "user" ? "你" : isError ? "提示" : "SimaPro LCA 助手";
  div.appendChild(meta);

  const body = document.createElement("div");
  body.className = role === "assistant" && !isError ? "msg-body md-body" : "msg-body";
  if (role === "assistant" && !isError) {
    body.innerHTML = renderSafeMarkdown(content);
    body.querySelectorAll(".btn-copy-code").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const codeEl = btn.closest(".md-code-block")?.querySelector("code");
        if (!codeEl) return;
        try {
          await navigator.clipboard.writeText(codeEl.textContent || "");
          btn.textContent = "已复制 ✓";
          setTimeout(() => {
            btn.textContent = "复制";
          }, 1600);
        } catch {
          btn.textContent = "请手动复制";
        }
      });
    });
  } else {
    body.textContent = content;
  }
  div.appendChild(body);

  if (Array.isArray(images) && images.length > 0) {
    const imgWrap = document.createElement("div");
    imgWrap.className = "msg-images";
    for (const src of images) {
      const img = document.createElement("img");
      img.src = src;
      img.alt = "已上传截图";
      img.title = "点击放大查看";
      img.addEventListener("click", () => openImageLightbox(src));
      imgWrap.appendChild(img);
    }
    div.appendChild(imgWrap);
  }

  if (Array.isArray(toolTrace) && toolTrace.length > 0) {
    const details = document.createElement("details");
    details.className = "trace-details";
    const summary = document.createElement("summary");
    const okCount = toolTrace.filter((t) => t.ok).length;
    summary.textContent = `后台执行 ${toolTrace.length} 次工具（成功 ${okCount} / 失败 ${
      toolTrace.length - okCount
    }）`;
    details.appendChild(summary);
    const list = document.createElement("ul");
    list.style.margin = "6px 0 0 16px";
    list.style.padding = "0";
    for (const tr of toolTrace) {
      const li = document.createElement("li");
      li.textContent = `${tr.ok ? "✅" : "❌"} ${tr.tool}：${tr.summary}`;
      list.appendChild(li);
    }
    details.appendChild(list);
    div.appendChild(details);
  }

  if (Array.isArray(artifacts) && artifacts.length > 0) {
    const row = document.createElement("div");
    row.className = "artifact-row";
    for (const art of artifacts) {
      if (art.kind === "origin_project") {
        if (art.opju_download_url) {
          const aOpju = document.createElement("a");
          aOpju.className = "artifact-link";
          aOpju.href = `${art.opju_download_url}?download=1`;
          aOpju.textContent = `⬇ Origin 工程 (${art.opju_file})`;
          row.appendChild(aOpju);
        }
        if (art.png_download_url) {
          const aPng = document.createElement("a");
          aPng.className = "artifact-link secondary";
          aPng.href = `${art.png_download_url}?download=1`;
          aPng.textContent = `🖼️ 600 dpi 投稿图 (.png)`;
          row.appendChild(aPng);
        }
        if (art.pdf_download_url) {
          const aPdf = document.createElement("a");
          aPdf.className = "artifact-link secondary";
          aPdf.href = `${art.pdf_download_url}?download=1`;
          aPdf.textContent = `📄 矢量图 (.pdf)`;
          row.appendChild(aPdf);
        }
        if (art.summary_csv_download_url) {
          const aCsv = document.createElement("a");
          aCsv.className = "artifact-link secondary";
          aCsv.href = `${art.summary_csv_download_url}?download=1`;
          aCsv.textContent = `📊 绘图数据 (.csv)`;
          row.appendChild(aCsv);
        }
        const badge = document.createElement("span");
        badge.className = art.status === "generated_verified" ? "badge-ok" : "badge-warn";
        badge.textContent = `${art.status_label || art.status} | 快照 ${art.snapshot_id || "-"}`;
        row.appendChild(badge);
        if (art.png_download_url) {
          const prevWrap = document.createElement("div");
          prevWrap.className = "msg-images";
          prevWrap.style.width = "100%";
          prevWrap.style.marginTop = "8px";
          const prevImg = document.createElement("img");
          prevImg.src = art.png_download_url;
          prevImg.alt = "Origin 600 dpi 成图预览（点击放大）";
          prevImg.title = "点击放大查看期刊版式成图";
          prevImg.style.width = "220px";
          prevImg.style.height = "auto";
          prevImg.style.maxWidth = "260px";
          prevImg.style.maxHeight = "180px";
          prevImg.style.border = "1px solid var(--border)";
          prevImg.addEventListener("click", () => openImageLightbox(art.png_download_url));
          prevWrap.appendChild(prevImg);
          row.appendChild(prevWrap);
        }
        continue;
      }

      if (art.kind === "nature_sankey") {
        if (art.png_download_url) {
          const aPng = document.createElement("a");
          aPng.className = "artifact-link";
          aPng.href = `${art.png_download_url}?download=1`;
          aPng.textContent = `🌊 高清桑基图 (.png)`;
          row.appendChild(aPng);
        }
        if (art.pdf_download_url) {
          const aPdf = document.createElement("a");
          aPdf.className = "artifact-link secondary";
          aPdf.href = `${art.pdf_download_url}?download=1`;
          aPdf.textContent = `📄 矢量图 (.pdf)`;
          row.appendChild(aPdf);
        }
        if (art.svg_download_url) {
          const aSvg = document.createElement("a");
          aSvg.className = "artifact-link secondary";
          aSvg.href = `${art.svg_download_url}?download=1`;
          aSvg.textContent = `✏️ 可编辑矢量 (.svg)`;
          row.appendChild(aSvg);
        }
        if (art.csv_download_url) {
          const aCsv = document.createElement("a");
          aCsv.className = "artifact-link secondary";
          aCsv.href = `${art.csv_download_url}?download=1`;
          aCsv.textContent = `📊 流向源数据 (.csv)`;
          row.appendChild(aCsv);
        }
        const badge = document.createElement("span");
        badge.className = "badge-ok";
        badge.textContent = `${art.layers_count || 3} 层桑基 | ${art.nodes_count || 0} 节点 · ${art.links_count || 0} 流带`;
        row.appendChild(badge);
        const previewSrc = art.png_download_url || art.svg_download_url;
        if (previewSrc) {
          const prevWrap = document.createElement("div");
          prevWrap.className = "msg-images";
          prevWrap.style.width = "100%";
          prevWrap.style.marginTop = "8px";
          const prevImg = document.createElement("img");
          prevImg.src = previewSrc;
          prevImg.alt = "Nature 期刊级桑基图预览（点击放大）";
          prevImg.title = "点击放大查看高清桑基图";
          prevImg.style.width = "320px";
          prevImg.style.height = "auto";
          prevImg.style.maxWidth = "100%";
          prevImg.style.maxHeight = "200px";
          prevImg.style.border = "1px solid var(--border)";
          prevImg.addEventListener("click", () => openImageLightbox(previewSrc));
          prevWrap.appendChild(prevImg);
          row.appendChild(prevWrap);
        }
        continue;
      }

      const a1 = document.createElement("a");
      a1.className = "artifact-link";
      a1.href = `${art.csv_download_url}?download=1`;
      a1.textContent = `⬇ 下载 ${art.csv_file}`;
      row.appendChild(a1);

      const a2 = document.createElement("a");
      a2.className = "artifact-link secondary";
      a2.href = `${art.checklist_download_url}?download=1`;
      a2.textContent = `📋 下载中文核对单`;
      row.appendChild(a2);

      const metaBadge = document.createElement("span");
      metaBadge.className = "badge-muted";
      const prodNames = (art.csv_summary?.processes || [])
        .map((p) => (p.products || []).map((x) => x.product_name).join("/"))
        .filter(Boolean)
        .join(", ");
      const relLabel =
        art.release_status === "ready_for_import_check" ? "可导入复核" : "演练草稿";
      metaBadge.textContent = `Run #${art.run_id || "-"} | ${relLabel}${
        prodNames ? ` | 产品: ${prodNames}` : ""
      } | 占位 ${art.placeholder_count ?? 0}${
        art.unchanged_from_previous ? " | ⚠️ 与上一版内容相同" : ""
      }`;
      row.appendChild(metaBadge);
    }
    div.appendChild(row);
  }

  box.appendChild(div);
  const scrollWrap = box.closest(".chat-scroll-wrap") || box;
  scrollWrap.scrollTop = scrollWrap.scrollHeight;
}

function renderChatHistory() {
  const box = document.getElementById("chat-messages");
  box.innerHTML = "";
  if (!chatMessages.length) {
    setHeroVisible(true);
    return;
  }
  setHeroVisible(false);
  for (const m of chatMessages) {
    if (m.role === "user" || (m.role === "assistant" && m.content)) {
      appendMessage({ role: m.role, content: m.content, images: m.images || [] });
    }
  }
}

async function sendChat(text) {
  const cleanText = String(text || "").trim();
  const imagesToSend = [...pendingImages];
  if (busy || (!cleanText && imagesToSend.length === 0)) return;
  busy = true;
  pendingImages = [];
  renderPendingImages();
  const btn = document.getElementById("btn-send-chat");
  btn.disabled = true;
  btn.textContent = "思考中...";

  const userDisplayText = cleanText || "请帮我看看这张 SimaPro 截图，下一步怎么操作或修改？";
  setQuickEntriesCollapsed(true);
  appendMessage({ role: "user", content: userDisplayText, images: imagesToSend });
  const userMsg = {
    role: "user",
    content: userDisplayText,
    ...(imagesToSend.length > 0 ? { images: imagesToSend } : {}),
  };
  const nextMessages = [...chatMessages, userMsg];

  try {
    const cfg = loadConfig();
    const prefLib = document.getElementById("lib-primary-select")?.value || localStorage.getItem(PREFERRED_LIB_KEY) || "";
    const res = await apiJson("/api/chat", {
      method: "POST",
      body: JSON.stringify({ messages: nextMessages, config: cfg, mode: chatMode, preferred_library: prefLib }),
    });
    chatMessages = res.updated_messages || nextMessages;
    if (res.token_usage) {
      const turnTok = res.token_usage.total_tokens || 0;
      cumulativeTokens += turnTok;
      const meter = document.getElementById("token-meter");
      if (meter) {
        meter.textContent = `本轮 ${turnTok} · 累计 ${cumulativeTokens} tok`;
        meter.title = `已省流：剥离旧图 ${res.token_usage.pruned_images || 0} 张，压缩历史 ${
          res.token_usage.compacted_count || 0
        } 条`;
      }
    }
    if (res.synced_lci && Array.isArray(res.synced_lci.processes) && res.synced_lci.processes.length > 0) {
      lciState = res.synced_lci;
      activeProcIdx = 0;
      renderLciForm();
    }
    appendMessage({
      role: "assistant",
      content: res.reply,
      toolTrace: res.tool_trace,
      artifacts: res.artifacts,
    });
    refreshOutputs();
    refreshDict();
    refreshLibStatus();
    refreshSimaProProfile();
  } catch (err) {
    appendMessage({ role: "assistant", content: err.message, isError: true });
  } finally {
    busy = false;
    btn.disabled = false;
    btn.textContent = "发送";
  }
}

async function refreshLibStatus() {
  try {
    const st = await apiJson("/api/library/status");
    document.getElementById("lib-index-badge").textContent = `当前累计索引：${st.count} 条`;
    const navBadge = document.getElementById("nav-lib-badge");
    if (navBadge) navBadge.textContent = String(st.count ?? 0);
  } catch {
    // ignore
  }
}

async function refreshDict() {
  try {
    const data = await apiJson("/api/dict");
    document.getElementById("dict-count").textContent = data.count;
    const wrap = document.getElementById("dict-table-wrap");
    if (!data.entries || data.entries.length === 0) {
      wrap.className = "table-wrap muted-empty";
      wrap.textContent = "暂无映射条目。";
      return;
    }
    wrap.className = "table-wrap";
    wrap.innerHTML = `
      <table>
        <thead><tr><th>中文别名</th><th>SimaPro 精确全称</th><th>单位</th><th>来源库</th><th>索引状态</th><th>操作</th></tr></thead>
        <tbody>
          ${data.entries
            .map(
              (e) =>
                `<tr>
                  <td>${escapeHtml(e.alias_zh)}</td>
                  <td><code>${escapeHtml(e.simapro_exact_name)}</code></td>
                  <td>${escapeHtml(e.unit)}</td>
                  <td>${escapeHtml(e.source_library)}</td>
                  <td>${
                    e.stale
                      ? '<span class="badge-warn" title="本机索引已清空或变更，请重新检索核实">索引已变更·待重核</span>'
                      : '<span class="badge-ok">已核验</span>'
                  }</td>
                  <td><button class="btn btn-chip btn-danger-text btn-del-dict" data-alias="${escapeHtml(
                    e.alias_zh
                  )}" type="button">删除</button></td>
                </tr>`
            )
            .join("")}
        </tbody>
      </table>`;

    wrap.querySelectorAll(".btn-del-dict").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await apiJson("/api/dict/delete", {
          method: "POST",
          body: JSON.stringify({ alias_zh: btn.dataset.alias }),
        });
        refreshDict();
      });
    });
  } catch {
    // ignore
  }
}

async function exportFileToSimaProDir(fileName, statusEl, runId = "") {
  const targetDir = getTargetDir();
  statusEl.style.color = "var(--muted)";
  statusEl.textContent = "正在写入本机 SimaPro 目录...";
  try {
    const res = await apiJson("/api/files/export-local", {
      method: "POST",
      body: JSON.stringify({ file_name: fileName, target_dir: targetDir, run_id: runId }),
    });
    statusEl.style.color = "var(--ok)";
    statusEl.textContent = `✅ 已保存至：${res.saved_path}`;
  } catch (err) {
    statusEl.style.color = "var(--danger)";
    statusEl.textContent = `❌ ${err.message}`;
  }
}

async function refreshOutputs() {
  try {
    const data = await apiJson("/api/outputs");
    document.getElementById("output-count").textContent = data.files.length;
    const wrap = document.getElementById("outputs-list");
    if (!data.files.length) {
      wrap.className = "table-wrap muted-empty";
      wrap.textContent = "暂无生成文件。";
      return;
    }
    wrap.className = "table-wrap";
    wrap.innerHTML = `
      <table>
        <thead><tr><th>文件名</th><th>大小</th><th>操作</th></tr></thead>
        <tbody>
          ${data.files
            .map(
              (f) => `
              <tr>
                <td><code>${escapeHtml(f.name)}</code></td>
                <td>${f.size} B</td>
                <td class="row-inline">
                  <button class="btn btn-chip btn-preview" data-url="${escapeHtml(
                    f.download_url
                  )}" data-name="${escapeHtml(f.name)}" type="button">预览</button>
                  <a class="btn btn-chip" style="text-decoration:none" href="${escapeHtml(
                    f.download_url
                  )}?download=1">下载</a>
                  ${
                    f.name.endsWith(".csv")
                      ? `<button class="btn btn-chip btn-save-local" data-name="${escapeHtml(
                          f.name
                        )}" type="button">直存SimaPro</button>`
                      : ""
                  }
                </td>
              </tr>`
            )
            .join("")}
        </tbody>
      </table>`;

    wrap.querySelectorAll(".btn-preview").forEach((b) => {
      b.addEventListener("click", async () => {
        const resp = await fetch(b.dataset.url);
        const txt = await resp.text();
        document.getElementById("preview-title").textContent = `预览：${b.dataset.name}`;
        document.getElementById("preview-content").textContent = txt;
        document.getElementById("preview-card").classList.remove("hidden");
      });
    });

    wrap.querySelectorAll(".btn-save-local").forEach((b) => {
      b.addEventListener("click", () => {
        const statusEl = document.getElementById("outputs-export-status");
        exportFileToSimaProDir(b.dataset.name, statusEl);
      });
    });
  } catch {
    // ignore
  }
}

/* ==================== Tab 2 可视化表单与 JSON 双向同步 ==================== */

function getCurrentProcess() {
  if (!Array.isArray(lciState.processes) || lciState.processes.length === 0) {
    lciState.processes = [createEmptyProcess(1)];
  }
  if (activeProcIdx >= lciState.processes.length) activeProcIdx = 0;
  return lciState.processes[activeProcIdx];
}

function syncJsonEditor() {
  const editor = document.getElementById("json-editor");
  if (editor) {
    editor.value = JSON.stringify(lciState, null, 2);
  }
}

function renderProcessTabs() {
  const container = document.getElementById("proc-tabs");
  container.innerHTML = lciState.processes
    .map(
      (p, i) =>
        `<button class="proc-tab-btn ${i === activeProcIdx ? "active" : ""}" data-idx="${i}" type="button">${escapeHtml(
          p.zh_name || p.simapro_name || `过程 ${i + 1}`
        )}</button>`
    )
    .join("");
  container.querySelectorAll(".proc-tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeProcIdx = Number(btn.dataset.idx);
      renderLciForm();
    });
  });
}

function renderOutputsTable() {
  const proc = getCurrentProcess();
  const isWaste = proc.category_type === "waste treatment";
  const targetKey = isWaste ? "waste_treatment" : "products";
  if (!Array.isArray(proc[targetKey]) || proc[targetKey].length === 0) {
    proc[targetKey] = [
      {
        simapro_name: "Product_1",
        unit: isWaste ? "kg" : "m3",
        amount: 1,
        ...(isWaste ? { waste_type: "All waste types" } : { allocation: "100%", waste_type: "not defined" }),
        category: "Others",
      },
    ];
  }
  const list = proc[targetKey];
  const wrap = document.getElementById("table-outputs");

  wrap.innerHTML = `
    <table class="compact-table">
      <thead>
        <tr>
          <th style="min-width:160px">英文名 (ASCII)</th>
          <th style="width:90px">数量 (&gt;0)</th>
          <th style="width:74px">单位</th>
          ${isWaste ? `<th style="width:110px">Waste type</th>` : `<th style="width:96px">分配比例</th>`}
          <th style="width:100px">分类 (Category)</th>
          <th style="width:52px">操作</th>
        </tr>
      </thead>
      <tbody>
        ${list
          .map(
            (o, idx) => `
          <tr>
            <td><input class="out-field" data-idx="${idx}" data-field="simapro_name" value="${escapeHtml(
              o.simapro_name || ""
            )}" placeholder="Treated wastewater" /></td>
            <td><input class="out-field" data-idx="${idx}" data-field="amount" value="${escapeHtml(
              o.amount ?? ""
            )}" /></td>
            <td><input class="out-field" data-idx="${idx}" data-field="unit" value="${escapeHtml(
              o.unit || ""
            )}" /></td>
            ${
              isWaste
                ? `<td><input class="out-field" data-idx="${idx}" data-field="waste_type" value="${escapeHtml(
                    o.waste_type || "All waste types"
                  )}" /></td>`
                : `<td><input class="out-field" data-idx="${idx}" data-field="allocation" value="${escapeHtml(
                    o.allocation ?? (list.length === 1 ? "100%" : "")
                  )}" placeholder="如 60%" /></td>`
            }
            <td><input class="out-field" data-idx="${idx}" data-field="category" value="${escapeHtml(
              o.category || "Others"
            )}" /></td>
            <td><button class="btn btn-chip btn-danger-text out-del" data-idx="${idx}" type="button" ${
              list.length <= 1 ? "disabled" : ""
            }>删</button></td>
          </tr>`
          )
          .join("")}
      </tbody>
    </table>`;

  wrap.querySelectorAll(".out-field").forEach((el) => {
    el.addEventListener("input", () => {
      const i = Number(el.dataset.idx);
      const f = el.dataset.field;
      list[i][f] = f === "amount" ? parseAmountOrExpr(el.value) : el.value;
      syncJsonEditor();
    });
  });

  wrap.querySelectorAll(".out-del").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (list.length <= 1) return;
      list.splice(Number(btn.dataset.idx), 1);
      renderOutputsTable();
      syncJsonEditor();
    });
  });
}

function renderTechnosphereTable(containerId, listKey, placeholderZh) {
  const proc = getCurrentProcess();
  if (!Array.isArray(proc[listKey])) proc[listKey] = [];
  const items = proc[listKey];
  const wrap = document.getElementById(containerId);

  if (items.length === 0) {
    wrap.innerHTML = `<div class="muted-empty" style="font-size:12px">暂无条目，点击右上角按钮添加，或使用上方 Excel 粘贴导入。</div>`;
    return;
  }

  const baseSources = [
    "待标注",
    "实测",
    "文献",
    "代理",
    "假设",
    "实验室实测",
    "文献小试投加量",
  ];

  wrap.innerHTML = `
    <table class="compact-table">
      <thead>
        <tr>
          <th style="min-width:140px">中文名（用于匹配字典）</th>
          <th style="width:96px">数量/参数名</th>
          <th style="width:72px">单位</th>
          <th style="width:120px">数据来源</th>
          <th style="min-width:130px">精确名/内部引用(可选)</th>
          <th style="min-width:110px">英文备注(ASCII)</th>
          <th style="width:52px">操作</th>
        </tr>
      </thead>
      <tbody>
        ${items
          .map((it, idx) => {
            const ds = it.data_source || "待标注";
            const opts = baseSources.includes(ds) ? baseSources : [...baseSources, ds];
            return `
          <tr>
            <td><input data-field="zh_name" data-idx="${idx}" value="${escapeHtml(it.zh_name || "")}" placeholder="${escapeHtml(placeholderZh)}" /></td>
            <td><input data-field="amount" data-idx="${idx}" value="${escapeHtml(it.amount ?? "")}" placeholder="待填(不可留空生成)" /></td>
            <td><input data-field="unit" data-idx="${idx}" value="${escapeHtml(it.unit || "")}" placeholder="必填单位" /></td>
            <td>
              <select data-field="data_source" data-idx="${idx}">
                ${opts
                  .map(
                    (opt) =>
                      `<option value="${escapeHtml(opt)}" ${ds === opt ? "selected" : ""}>${escapeHtml(
                        opt
                      )}</option>`
                  )
                  .join("")}
              </select>
            </td>
            <td><input data-field="simapro_name" data-idx="${idx}" value="${escapeHtml(it.simapro_name || "")}" placeholder="留空则按字典/占位符" /></td>
            <td><input data-field="comment" data-idx="${idx}" value="${escapeHtml(it.comment || "")}" placeholder="仅英文 ASCII" /></td>
            <td><button class="btn btn-chip btn-danger-text btn-del-row" data-idx="${idx}" type="button">删</button></td>
          </tr>`;
          })
          .join("")}
      </tbody>
    </table>`;

  wrap.querySelectorAll("input, select").forEach((el) => {
    el.addEventListener("input", () => {
      const i = Number(el.dataset.idx);
      const field = el.dataset.field;
      const val = el.value;
      if (field === "amount") {
        items[i].amount = parseAmountOrExpr(val);
      } else if (field === "simapro_name") {
        if (val.trim()) items[i].simapro_name = val.trim();
        else delete items[i].simapro_name;
      } else {
        items[i][field] = val;
      }
      syncJsonEditor();
    });
  });

  wrap.querySelectorAll(".btn-del-row").forEach((btn) => {
    btn.addEventListener("click", () => {
      items.splice(Number(btn.dataset.idx), 1);
      renderTechnosphereTable(containerId, listKey, placeholderZh);
      syncJsonEditor();
    });
  });
}

function renderEmissionsTable() {
  const proc = getCurrentProcess();
  if (!Array.isArray(proc.emissions_air)) proc.emissions_air = [];
  if (!Array.isArray(proc.emissions_water)) proc.emissions_water = [];

  const merged = [
    ...proc.emissions_air.map((e, i) => ({ medium: "air", idx: i, item: e })),
    ...proc.emissions_water.map((e, i) => ({ medium: "water", idx: i, item: e })),
  ];

  const wrap = document.getElementById("table-emissions");
  if (merged.length === 0) {
    wrap.innerHTML = `<div class="muted-empty" style="font-size:12px">暂无直接排放条目。</div>`;
    return;
  }

  wrap.innerHTML = `
    <table class="compact-table">
      <thead>
        <tr>
          <th style="width:84px">介质</th>
          <th style="min-width:150px">英文物质名 (ASCII)</th>
          <th style="width:96px">子室(须按库核实)</th>
          <th style="width:100px">数量/参数</th>
          <th style="width:70px">单位</th>
          <th style="min-width:110px">中文说明</th>
          <th style="width:52px">操作</th>
        </tr>
      </thead>
      <tbody>
        ${merged
          .map(
            (row, rowIdx) => `
          <tr>
            <td>
              <select class="em-medium" data-row="${rowIdx}">
                <option value="air" ${row.medium === "air" ? "selected" : ""}>空气</option>
                <option value="water" ${row.medium === "water" ? "selected" : ""}>水体</option>
              </select>
            </td>
            <td><input class="em-field" data-row="${rowIdx}" data-field="simapro_name" value="${escapeHtml(
              row.item.simapro_name || ""
            )}" placeholder="如 Carbon dioxide, fossil" /></td>
            <td><input class="em-field" data-row="${rowIdx}" data-field="sub_compartment" value="${escapeHtml(
              row.item.sub_compartment || ""
            )}" placeholder="留空或 river" /></td>
            <td><input class="em-field" data-row="${rowIdx}" data-field="amount" value="${escapeHtml(
              row.item.amount ?? ""
            )}" placeholder="待填" /></td>
            <td><input class="em-field" data-row="${rowIdx}" data-field="unit" value="${escapeHtml(
              row.item.unit || ""
            )}" placeholder="kg" /></td>
            <td><input class="em-field" data-row="${rowIdx}" data-field="zh_name" value="${escapeHtml(
              row.item.zh_name || ""
            )}" placeholder="中文备注" /></td>
            <td><button class="btn btn-chip btn-danger-text em-del" data-row="${rowIdx}" type="button">删</button></td>
          </tr>`
          )
          .join("")}
      </tbody>
    </table>`;

  wrap.querySelectorAll(".em-field").forEach((el) => {
    el.addEventListener("input", () => {
      const m = merged[Number(el.dataset.row)];
      const f = el.dataset.field;
      m.item[f] = f === "amount" ? parseAmountOrExpr(el.value) : el.value;
      syncJsonEditor();
    });
  });

  wrap.querySelectorAll(".em-medium").forEach((el) => {
    el.addEventListener("change", () => {
      const m = merged[Number(el.dataset.row)];
      const targetMedium = el.value;
      if (targetMedium === m.medium) return;
      const srcArr = m.medium === "air" ? proc.emissions_air : proc.emissions_water;
      const dstArr = targetMedium === "air" ? proc.emissions_air : proc.emissions_water;
      const [moved] = srcArr.splice(m.idx, 1);
      dstArr.push(moved);
      renderEmissionsTable();
      syncJsonEditor();
    });
  });

  wrap.querySelectorAll(".em-del").forEach((btn) => {
    btn.addEventListener("click", () => {
      const m = merged[Number(btn.dataset.row)];
      const arr = m.medium === "air" ? proc.emissions_air : proc.emissions_water;
      arr.splice(m.idx, 1);
      renderEmissionsTable();
      syncJsonEditor();
    });
  });
}

function renderParamsTable() {
  const proc = getCurrentProcess();
  if (!Array.isArray(proc.input_parameters)) proc.input_parameters = [];
  if (!Array.isArray(proc.calculated_parameters)) proc.calculated_parameters = [];

  const merged = [
    ...proc.input_parameters.map((p, i) => ({ kind: "input", idx: i, item: p })),
    ...proc.calculated_parameters.map((p, i) => ({ kind: "calc", idx: i, item: p })),
  ];

  const wrap = document.getElementById("table-params");
  if (merged.length === 0) {
    wrap.innerHTML = `<div class="muted-empty" style="font-size:12px">暂无参数条目（可选）。</div>`;
    return;
  }

  wrap.innerHTML = `
    <table class="compact-table">
      <thead>
        <tr>
          <th style="width:104px">类型</th>
          <th style="width:140px">参数名 (ASCII)</th>
          <th style="width:170px">数值 / 公式表达式</th>
          <th style="min-width:130px">中文说明</th>
          <th style="width:52px">操作</th>
        </tr>
      </thead>
      <tbody>
        ${merged
          .map(
            (row, rowIdx) => `
          <tr>
            <td>
              <select class="pm-kind" data-row="${rowIdx}">
                <option value="input" ${row.kind === "input" ? "selected" : ""}>输入参数</option>
                <option value="calc" ${row.kind === "calc" ? "selected" : ""}>计算公式</option>
              </select>
            </td>
            <td><input class="pm-field" data-row="${rowIdx}" data-field="name" value="${escapeHtml(
              row.item.name || ""
            )}" placeholder="elec_kwh" /></td>
            <td><input class="pm-field" data-row="${rowIdx}" data-field="valexpr" value="${escapeHtml(
              row.kind === "input" ? row.item.value ?? "" : row.item.expression ?? ""
            )}" placeholder="${row.kind === "input" ? "0.35" : "elec_kwh * 1.05"}" /></td>
            <td><input class="pm-field" data-row="${rowIdx}" data-field="zh_desc" value="${escapeHtml(
              row.item.zh_desc || ""
            )}" placeholder="参数含义" /></td>
            <td><button class="btn btn-chip btn-danger-text pm-del" data-row="${rowIdx}" type="button">删</button></td>
          </tr>`
          )
          .join("")}
      </tbody>
    </table>`;

  wrap.querySelectorAll(".pm-field").forEach((el) => {
    el.addEventListener("input", () => {
      const m = merged[Number(el.dataset.row)];
      const f = el.dataset.field;
      if (f === "valexpr") {
        if (m.kind === "input") {
          const s = el.value.trim();
          const n = Number(s);
          m.item.value = s !== "" && Number.isFinite(n) ? n : "";
        } else {
          m.item.expression = el.value;
        }
      } else {
        m.item[f] = el.value;
      }
      syncJsonEditor();
    });
  });

  wrap.querySelectorAll(".pm-kind").forEach((el) => {
    el.addEventListener("change", () => {
      const m = merged[Number(el.dataset.row)];
      const targetKind = el.value;
      if (targetKind === m.kind) return;
      if (targetKind === "calc") {
        const [moved] = proc.input_parameters.splice(m.idx, 1);
        proc.calculated_parameters.push({
          name: moved.name,
          expression: String(moved.value ?? ""),
          zh_desc: moved.zh_desc || "",
          comment: moved.comment || "",
        });
      } else {
        const [moved] = proc.calculated_parameters.splice(m.idx, 1);
        const s = String(moved.expression ?? "").trim();
        const n = Number(s);
        proc.input_parameters.push({
          name: moved.name,
          value: s !== "" && Number.isFinite(n) ? n : "",
          zh_desc: moved.zh_desc || "",
          comment: moved.comment || "",
        });
      }
      renderParamsTable();
      syncJsonEditor();
    });
  });

  wrap.querySelectorAll(".pm-del").forEach((btn) => {
    btn.addEventListener("click", () => {
      const m = merged[Number(btn.dataset.row)];
      const arr = m.kind === "input" ? proc.input_parameters : proc.calculated_parameters;
      arr.splice(m.idx, 1);
      renderParamsTable();
      syncJsonEditor();
    });
  });
}

function renderLciForm() {
  document.getElementById("lci-project-name").value = lciState.project || "";
  document.getElementById("lci-functional-unit").value = lciState.functional_unit || "";

  renderProcessTabs();
  const proc = getCurrentProcess();

  document.getElementById("proc-zh-name").value = proc.zh_name || "";
  document.getElementById("proc-simapro-name").value = proc.simapro_name || "";
  document.getElementById("proc-category-type").value = proc.category_type || "processing";
  document.getElementById("proc-geo").value = proc.geography || "CN";
  document.getElementById("proc-time").value = proc.time_period || "2024";
  document.getElementById("proc-allocation-rules").value = proc.allocation_rules || "";

  renderOutputsTable();
  renderTechnosphereTable("table-materials", "materials_fuels", "聚合氯化铝 / 去离子水 / 运输");
  renderTechnosphereTable("table-electricity", "electricity_heat", "电力 / 蒸汽");
  renderTechnosphereTable("table-waste", "waste_to_treatment", "脱水污泥焚烧");
  renderEmissionsTable();
  renderParamsTable();
  syncJsonEditor();
}

function parseTsvRows(rawText) {
  const lines = String(rawText || "").split(/\r?\n/);
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const cols = lines[i].split("\t").map((c) => c.trim());
    if (cols.length < 2) {
      rows.push({
        lineNo: i + 1,
        section: "invalid",
        name: trimmed,
        amount: "",
        unit: "",
        dataSource: "",
        noteRaw: "",
        gaps: ["列数不足（需使用 Tab 分隔，至少包含：类别 [Tab] 名称）"],
      });
      continue;
    }
    if (/^(类别|类型|type)$/i.test(cols[0]) && /^(名称|物质|name)$/i.test(cols[1])) continue;

    const kindRaw = cols[0] || "";
    const name = cols[1] || "";
    const amountRaw = cols[2] ?? "";
    const amount = amountRaw !== "" ? parseAmountOrExpr(amountRaw) : "";
    const unit = cols[3] ?? "";
    const dataSourceRaw = cols[4] ?? "";
    const noteRaw = cols[5] ?? "";

    const gaps = [];
    if (!name) gaps.push("缺名称");
    if (amount === "") gaps.push("缺数量(待补)");
    if (!unit) gaps.push("缺单位(待补)");
    if (!dataSourceRaw) gaps.push("缺数据来源(待标注)");

    let section = "materials_fuels";
    let sectionLabel = "原料/运输";
    if (/电|热|steam|elec|heat/i.test(kindRaw)) {
      section = "electricity_heat";
      sectionLabel = "电/热";
    } else if (/废.*处置|固废|污泥|waste|sludge/i.test(kindRaw)) {
      section = "waste_to_treatment";
      sectionLabel = "废物处置";
    } else if (/废气|大气|空气排放|emission.*air|^air$/i.test(kindRaw)) {
      section = "emissions_air";
      sectionLabel = "空气排放";
    } else if (/水排放|废水排放|出水排放|emission.*water/i.test(kindRaw)) {
      section = "emissions_water";
      sectionLabel = "水体排放";
    } else if (!/原料|材料|药剂|试剂|耗材|运输|物|material|fuel|transport/i.test(kindRaw)) {
      sectionLabel = `未识别(${kindRaw || "空"})→暂按原料`;
      gaps.push("未识别类别（暂按原料，请核对）");
    }

    rows.push({
      lineNo: i + 1,
      section,
      sectionLabel,
      name,
      amount,
      unit,
      dataSource: dataSourceRaw || "待标注",
      noteRaw,
      gaps,
    });
  }
  return rows;
}

function renderTsvPreview(rows) {
  pendingTsvPreview = rows;
  const wrap = document.getElementById("tsv-preview-wrap");
  if (!rows.length) {
    wrap.innerHTML = "";
    return;
  }
  wrap.innerHTML = `
    <table class="compact-table">
      <thead>
        <tr>
          <th>行号</th><th>归属区块</th><th>名称</th><th>数量</th><th>单位</th><th>来源</th><th>缺口状态</th>
        </tr>
      </thead>
      <tbody>
        ${rows
          .map(
            (r) => `
          <tr>
            <td>${r.lineNo}</td>
            <td>${escapeHtml(r.sectionLabel || r.section)}</td>
            <td>${escapeHtml(r.name || "-")}</td>
            <td>${r.amount === "" ? '<span class="badge-warn">待补</span>' : escapeHtml(r.amount)}</td>
            <td>${r.unit ? escapeHtml(r.unit) : '<span class="badge-warn">待补</span>'}</td>
            <td>${escapeHtml(r.dataSource || "待标注")}</td>
            <td>${
              r.gaps.length
                ? `<span class="badge-warn">${escapeHtml(r.gaps.join("；"))}</span>`
                : `<span class="badge-ok">完整</span>`
            }</td>
          </tr>`
          )
          .join("")}
      </tbody>
    </table>`;
}

function applyTsvRowsToProcess(rows) {
  const valid = rows.filter((r) => r.section !== "invalid" && r.name);
  if (!valid.length) throw new Error("没有可导入的有效行（至少需包含：类别 [Tab] 名称）。");

  const proc = getCurrentProcess();
  for (const r of valid) {
    const hasNonAscii = /[^\x20-\x7e]/.test(r.noteRaw);
    const comment = hasNonAscii ? "" : r.noteRaw;
    const dataSource = hasNonAscii && r.noteRaw ? `${r.dataSource}（${r.noteRaw}）` : r.dataSource;

    if (r.section === "emissions_air") {
      proc.emissions_air = proc.emissions_air || [];
      proc.emissions_air.push({
        simapro_name: r.name,
        sub_compartment: "",
        amount: r.amount,
        unit: r.unit,
        data_source: dataSource,
        zh_name: r.noteRaw,
      });
    } else if (r.section === "emissions_water") {
      proc.emissions_water = proc.emissions_water || [];
      proc.emissions_water.push({
        simapro_name: r.name,
        sub_compartment: "",
        amount: r.amount,
        unit: r.unit,
        data_source: dataSource,
        zh_name: r.noteRaw,
      });
    } else {
      proc[r.section] = proc[r.section] || [];
      proc[r.section].push({
        zh_name: r.name,
        amount: r.amount,
        unit: r.unit,
        data_source: dataSource,
        comment,
      });
    }
  }
  return valid.length;
}

/* ==================== Tab 4 单项量级核对计算器（修复 M6） ==================== */

function renderVerifyCalculator() {
  const wrap = document.getElementById("verify-table-wrap");
  const indicator = document.getElementById("verify-indicator").value.trim() || "未填写方法与版本（记录前请补全）";
  const sysTotalRaw = document.getElementById("verify-system-total").value.trim();
  const sysTotal = sysTotalRaw !== "" ? Number(sysTotalRaw) : null;
  const warnRaw = document.getElementById("verify-warn-pct").value.trim();
  const errRaw = document.getElementById("verify-err-pct").value.trim();
  const warnNum = warnRaw === "" ? 15 : Number(warnRaw);
  const errNum = errRaw === "" ? 50 : Number(errRaw);
  const warnThreshold = Number.isFinite(warnNum) && warnNum >= 0 ? warnNum : 15;
  const errThreshold = Number.isFinite(errNum) && errNum >= warnThreshold ? errNum : Math.max(warnThreshold, 50);

  const hasNegativeFlow =
    (Number.isFinite(sysTotal) && sysTotal < 0) ||
    verifyRows.some((r) => Number(r.simapro_contrib) < 0 || Number(r.amount) < 0 || Number(r.factor) < 0);
  const isNearZeroSysTotal = Number.isFinite(sysTotal) && Math.abs(sysTotal) < 1e-6;

  const computed = verifyRows.map((r) => {
    const amt = Number(r.amount);
    const fac = Number(r.factor);
    const sim = Number(r.simapro_contrib);
    const validNums =
      String(r.amount).trim() !== "" &&
      String(r.factor).trim() !== "" &&
      String(r.simapro_contrib).trim() !== "" &&
      Number.isFinite(amt) &&
      Number.isFinite(fac) &&
      Number.isFinite(sim);

    const expected = validNums ? amt * fac : NaN;
    const absDiff = validNums ? sim - expected : NaN;
    const isNearZeroExpected = validNums && Math.abs(expected) < 1e-12;
    const relErrPct = validNums && !isNearZeroExpected ? ((sim - expected) / Math.abs(expected)) * 100 : null;
    const sharePct =
      validNums && Number.isFinite(sysTotal) && !isNearZeroSysTotal ? (sim / sysTotal) * 100 : null;

    let status = "ok";
    let statusText = "🟢 量级一致";
    let note = "单项手算与 SimaPro 贡献量级一致（提示：仅代表该项单耗与因子口径核对，不替代完整模型验证）";

    if (!validNums) {
      status = "warn";
      statusText = "🟡 待填数值";
      note = "请填写有效数字";
    } else if (isNearZeroExpected) {
      if (Math.abs(absDiff) <= 1e-12) {
        status = "ok";
        statusText = "🟢 均为零";
        note = "手算预期与 SimaPro 贡献均为 0";
      } else {
        status = "err";
        statusText = "🔴 预期为零异常";
        note = `手算预期为 0，但 SimaPro 实际贡献为 ${sim}（绝对差 ${absDiff.toPrecision(4)}），请核对是否误填投入量、参数未保存或选错过程`;
      }
    } else if (Math.abs(relErrPct) > errThreshold) {
      status = "err";
      statusText = "🔴 量级异常";
      note = `偏差超过 ${errThreshold}%（常见原因：kg/t、kWh/MJ 换算错误或选错背景过程）`;
    } else if (Math.abs(relErrPct) > warnThreshold) {
      status = "warn";
      statusText = "🟡 偏差预警";
      note = `偏差 ${warnThreshold}%~${errThreshold}%，请核查系统模型(Cut-off/APOS)、区域或参数是否 Ctrl+S 保存`;
    } else if (Number.isFinite(sysTotal) && !hasNegativeFlow && sysTotal >= 0 && sim > sysTotal * 1.001) {
      status = "warn";
      statusText = "🟡 超过净总量";
      note = "纯正值模式下单项贡献高于系统净总量，请核对口径或是否存在未填的回收负信用";
    } else if (Number.isFinite(sysTotal) && hasNegativeFlow && sim > sysTotal * 1.001) {
      note = `占净总量 ${sharePct?.toFixed(1) ?? "-"}%（系统含负贡献/回收抵扣，保留正负号属正常现象）`;
    }

    return { ...r, expected, absDiff, isNearZeroExpected, relErrPct, sharePct, status, statusText, note };
  });

  wrap.innerHTML = `
    <table class="compact-table">
      <thead>
        <tr>
          <th style="min-width:140px">主要投入项</th>
          <th style="width:88px">投入量</th>
          <th style="width:62px">单位</th>
          <th style="width:94px">单位因子</th>
          <th style="width:94px">手算预期</th>
          <th style="width:104px">SimaPro贡献</th>
          <th style="width:92px">偏差(%/绝对)</th>
          <th style="width:104px">判定</th>
          <th style="width:46px">删</th>
        </tr>
      </thead>
      <tbody>
        ${computed
          .map((r, idx) => {
            const errDisplay =
              r.relErrPct !== null
                ? `${r.relErrPct >= 0 ? "+" : ""}${r.relErrPct.toFixed(1)}%`
                : Number.isFinite(r.absDiff)
                ? `Δ=${r.absDiff.toPrecision(3)}`
                : "-";
            return `
          <tr>
            <td><input class="vf-input" data-idx="${idx}" data-field="name" value="${escapeHtml(r.name)}" /></td>
            <td><input class="vf-input" data-idx="${idx}" data-field="amount" type="number" step="any" value="${escapeHtml(r.amount)}" /></td>
            <td><input class="vf-input" data-idx="${idx}" data-field="unit" value="${escapeHtml(r.unit)}" /></td>
            <td><input class="vf-input" data-idx="${idx}" data-field="factor" type="number" step="any" value="${escapeHtml(r.factor)}" /></td>
            <td><strong>${Number.isFinite(r.expected) ? r.expected.toPrecision(4) : "-"}</strong></td>
            <td><input class="vf-input" data-idx="${idx}" data-field="simapro_contrib" type="number" step="any" value="${escapeHtml(r.simapro_contrib)}" /></td>
            <td>${errDisplay}</td>
            <td><span class="badge-${r.status}" title="${escapeHtml(r.note)}">${r.statusText}</span></td>
            <td><button class="btn btn-chip btn-danger-text vf-del" data-idx="${idx}" type="button">删</button></td>
          </tr>`;
          })
          .join("")}
      </tbody>
    </table>`;

  wrap.querySelectorAll(".vf-input").forEach((el) => {
    el.addEventListener("change", () => {
      const i = Number(el.dataset.idx);
      const f = el.dataset.field;
      verifyRows[i][f] = f === "amount" || f === "factor" || f === "simapro_contrib" ? el.value : el.value;
      renderVerifyCalculator();
    });
  });

  wrap.querySelectorAll(".vf-del").forEach((btn) => {
    btn.addEventListener("click", () => {
      verifyRows.splice(Number(btn.dataset.idx), 1);
      renderVerifyCalculator();
    });
  });

  const reportLines = [
    `【SimaPro 单项量级核对记录（非完整模型验证）】`,
    `核对口径（指标/方法/版本）：${indicator}`,
    ...(Number.isFinite(sysTotal) ? [`SimaPro 系统净总结果：${sysTotal}`] : []),
    ...computed.map((r) => {
      const expStr = Number.isFinite(r.expected) ? r.expected.toPrecision(4) : "-";
      const errStr =
        r.relErrPct !== null
          ? `相对偏差 ${r.relErrPct >= 0 ? "+" : ""}${r.relErrPct.toFixed(1)}%`
          : Number.isFinite(r.absDiff)
          ? `绝对差 ${r.absDiff.toPrecision(4)}`
          : "-";
      const shareStr = r.sharePct !== null ? `，占净总量 ${r.sharePct.toFixed(1)}%` : "";
      return `- ${r.name}：投入 ${r.amount} ${r.unit} × 因子 ${r.factor} = 手算 ${expStr}；SimaPro 单项 ${r.simapro_contrib}${shareStr}；${errStr} → ${r.statusText}（${r.note}）`;
    }),
  ];
  document.getElementById("verify-report-preview").textContent = reportLines.join("\n");
}

function initEvents() {
  const savedDir = localStorage.getItem(TARGET_DIR_KEY);
  if (savedDir) document.getElementById("simapro-target-dir").value = savedDir;
  document.getElementById("simapro-target-dir").addEventListener("change", getTargetDir);

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-content").forEach((c) => c.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(btn.dataset.tab).classList.add("active");
      const titleEl = document.getElementById("stage-title");
      const subEl = document.getElementById("stage-subtitle");
      if (titleEl && btn.dataset.title) titleEl.textContent = btn.dataset.title;
      if (subEl && btn.dataset.subtitle) subEl.textContent = btn.dataset.subtitle;
      const chatControls = document.getElementById("chat-stage-controls");
      if (chatControls) chatControls.classList.toggle("hidden", btn.dataset.tab !== "tab-chat");
    });
  });

  const moreBtn = document.getElementById("btn-more-menu");
  const moreDropdown = document.getElementById("more-menu-dropdown");
  if (moreBtn && moreDropdown) {
    moreBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = moreDropdown.classList.contains("hidden");
      moreDropdown.classList.toggle("hidden", !willOpen);
      moreBtn.setAttribute("aria-expanded", String(willOpen));
    });
    moreDropdown.querySelectorAll(".dropdown-item").forEach((item) => {
      item.addEventListener("click", () => {
        moreDropdown.classList.add("hidden");
        moreBtn.setAttribute("aria-expanded", "false");
      });
    });
    document.addEventListener("click", (e) => {
      if (!moreDropdown.classList.contains("hidden") && !e.target.closest(".more-menu-wrap")) {
        moreDropdown.classList.add("hidden");
        moreBtn.setAttribute("aria-expanded", "false");
      }
    });
  }

  document.querySelectorAll(".entry-card").forEach((card) => {
    card.addEventListener("click", () => sendChat(card.dataset.prompt));
  });

  document.getElementById("btn-mode-beginner").addEventListener("click", () => {
    chatMode = "beginner";
    localStorage.setItem(CHAT_MODE_KEY, chatMode);
    updateModeButtons();
  });
  document.getElementById("btn-mode-academic").addEventListener("click", () => {
    chatMode = "academic";
    localStorage.setItem(CHAT_MODE_KEY, chatMode);
    updateModeButtons();
  });
  updateModeButtons();

  const chatInput = document.getElementById("chat-input");
  document.getElementById("chat-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const val = chatInput.value;
    chatInput.value = "";
    document.getElementById("chat-attach-status").textContent = "";
    sendChat(val);
  });
  chatInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      const val = chatInput.value;
      chatInput.value = "";
      document.getElementById("chat-attach-status").textContent = "";
      sendChat(val);
    }
  });

  // 仅当剪贴板中含图片时捕获截图；纯文本保持原生粘贴零干扰
  chatInput.addEventListener("paste", async (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const imgFiles = [];
    for (const it of items) {
      if (it.kind === "file" && it.type.startsWith("image/")) {
        const f = it.getAsFile();
        if (f) imgFiles.push(f);
      }
    }
    if (imgFiles.length === 0) return;
    e.preventDefault();
    for (const f of imgFiles) {
      const dataUrl = await compressImageFileToDataUrl(f);
      pendingImages.push(dataUrl);
    }
    renderPendingImages();
    document.getElementById("chat-attach-status").textContent =
      `🖼️ 已贴入 ${imgFiles.length} 张截图（支持点击缩略图放大；如切纯文本模型需切到 deepseek-flash / qwen-vl-plus 等看图模型）`;
  });

  // 拖拽图片进输入框
  chatInput.addEventListener("dragover", (e) => e.preventDefault());
  chatInput.addEventListener("drop", async (e) => {
    const files = [...(e.dataTransfer?.files || [])].filter((f) => f.type.startsWith("image/"));
    if (files.length === 0) return;
    e.preventDefault();
    for (const f of files) {
      pendingImages.push(await compressImageFileToDataUrl(f));
    }
    renderPendingImages();
  });

  const imgInput = document.getElementById("input-attach-image");
  document.getElementById("btn-attach-image").addEventListener("click", () => imgInput.click());
  imgInput.addEventListener("change", async () => {
    const files = [...(imgInput.files || [])];
    for (const f of files) {
      pendingImages.push(await compressImageFileToDataUrl(f));
    }
    renderPendingImages();
    if (files.length > 0) {
      document.getElementById("chat-attach-status").textContent =
        `🖼️ 已选择 ${files.length} 张截图（点击缩略图可放大；看图需用 deepseek-flash / qwen-vl-plus / glm-4v-plus / gpt-4o-mini）`;
    }
    imgInput.value = "";
  });

  async function uploadLibraryFileRaw(file) {
    const sourceKind = file.name.toLowerCase().endsWith(".csv") ? "csv" : "clipboard";
    const qs = new URLSearchParams({
      filename: file.name,
      sourceKind,
      merge: "1",
    });
    const resp = await fetch(`/api/library/extract-raw?${qs.toString()}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: file,
    });
    const data = await resp.json();
    if (!resp.ok || data.ok === false) {
      throw new Error(data.error || `导入失败 (${resp.status})`);
    }
    return data;
  }

  const attachInput = document.getElementById("input-attach-file");
  document.getElementById("btn-attach-file").addEventListener("click", () => attachInput.click());
  attachInput.addEventListener("change", async () => {
    const file = attachInput.files?.[0];
    if (!file) return;
    const attachStatus = document.getElementById("chat-attach-status");
    const sizeMB = (file.size / (1024 * 1024)).toFixed(1);
    attachStatus.textContent = `正在识别 ${file.name} (${sizeMB} MB)...`;
    try {
      const headText = await file.slice(0, 8192).text();
      const isSimaProExport =
        /^\s*\{SimaPro\b/i.test(headText) && /\{(processes|CSV separator:|Library)/i.test(headText);
      if (isSimaProExport) {
        attachStatus.textContent = `检测到 SimaPro 导出库文件 ${file.name}（${sizeMB} MB），正在流式提取本机背景库索引...`;
        const res = await uploadLibraryFileRaw(file);
        refreshLibStatus();
        refreshDict();
        refreshSimaProProfile();
        const prefix = chatInput.value.trim() ? `${chatInput.value.trim()}\n\n` : "";
        chatInput.value = `${prefix}我已将 SimaPro 背景库文件 "${file.name}"（${sizeMB} MB）流式导入本机背景库索引：本次提取 ${res.extracted_batch} 条过程（新增 ${res.added} 条），累计共 ${res.count} 条。请帮我检索并匹配需要用到的过程。`;
        attachStatus.textContent = `✅ 已自动将 ${file.name} 导入 Step 2 背景库索引（提取 ${res.extracted_batch} 条，累计 ${res.count} 条），可直接点发送！`;
        return;
      }

      if (file.size > 18 * 1024 * 1024) {
        throw new Error(
          `文件 "${file.name}" 体积达 ${sizeMB} MB，超过对话文档上传上限 (18 MB)。若它是 SimaPro 导出的背景库文件，请确保保留文件头后去「Step 2 选库与背景库」直接拖入导入。`
        );
      }

      const content_base64 = await readFileAsBase64(file);
      const parsed = await apiJson("/api/files/parse-upload", {
        method: "POST",
        body: JSON.stringify({ file_name: file.name, content_base64, max_chars: 16000 }),
      });
      const prefix = chatInput.value.trim() ? `${chatInput.value.trim()}\n\n` : "";
      chatInput.value = `${prefix}【已附文件 ${parsed.file_name}（${parsed.kind.toUpperCase()}，共 ${
        parsed.total_lines
      } 行，本次载入 ${parsed.kept_lines} 行）】\n${parsed.text}`;
      const sheetInfo =
        parsed.sheets?.length > 0
          ? `（工作表: ${parsed.sheets.map((s) => `${s.name}[${s.row_count}行]`).join(", ")}）`
          : "";
      attachStatus.textContent = parsed.truncated
        ? `⚠️ 已解析 ${parsed.file_name}${sheetInfo}：按整行保留前 ${parsed.kept_lines} 行，丢弃末尾 ${parsed.dropped_lines} 行。大表请用右侧 Tab 2 直接导入。`
        : `✅ 已成功解析 ${parsed.file_name}${sheetInfo}（共 ${parsed.total_lines} 行）`;
    } catch (err) {
      attachStatus.textContent = `❌ ${err.message}`;
    } finally {
      attachInput.value = "";
    }
  });

  document.getElementById("btn-toggle-quick-entries")?.addEventListener("click", () => {
    const wrap = document.getElementById("quick-entries-wrap");
    if (wrap) setQuickEntriesCollapsed(!wrap.classList.contains("collapsed"));
  });

  document.getElementById("btn-clear-chat").addEventListener("click", () => {
    chatMessages = [];
    cumulativeTokens = 0;
    const meter = document.getElementById("token-meter");
    if (meter) meter.textContent = "本轮 0 · 累计 0 tok";
    setQuickEntriesCollapsed(false);
    setHeroVisible(true);
    document.getElementById("chat-messages").innerHTML = "";
  });

  document.getElementById("btn-export-chat-md").addEventListener("click", () => {
    const lines = [
      `# SimaPro LCA Agent 完整对话与排错记录`,
      `- 导出时间：${new Date().toISOString()}`,
      `- 当前项目：${lciState.project || "未命名"}`,
      `- 对话模式：${chatMode === "academic" ? "学术/论文" : "小白大白话"}`,
      `- 累计估算 Token：${cumulativeTokens}`,
      "",
    ];
    for (const m of chatMessages) {
      if (m.role === "user") {
        lines.push(`## 用户`);
        if (m.images?.length) lines.push(`> [附带 ${m.images.length} 张截图，Markdown 导出已自动省去原图]`);
        lines.push(String(m.content || ""), "");
      } else if (m.role === "assistant" && (m.content || m.tool_calls?.length)) {
        lines.push(`## SimaPro LCA 向导`);
        if (m.tool_calls?.length) {
          lines.push(
            `- 工具调用：${m.tool_calls.map((tc) => tc.function?.name).filter(Boolean).join(", ")}`
          );
        }
        if (m.content) lines.push(String(m.content), "");
      } else if (m.role === "tool") {
        lines.push(`### 工具回执`, "```json", String(m.content || "").slice(0, 1200), "```", "");
      }
    }
    const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    triggerDownloadUrl(url, `simapro_chat_log_${Date.now()}.md`);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  });

  document.getElementById("btn-export-snapshot").addEventListener("click", () => {
    const blob = new Blob(
      [
        JSON.stringify(
          {
            version: 3,
            exported_at: new Date().toISOString(),
            messages: chatMessages,
            lci_data: lciState,
            gen_options: {
              output_name: document.getElementById("gen-output-name").value.trim(),
              simapro_version: document.getElementById("gen-version").value.trim(),
              csv_format_version: document.getElementById("gen-csv-format").value,
              decimal: document.getElementById("gen-decimal").value,
              unit_mismatch_mode: document.getElementById("gen-unit-mode").value,
              use_dict: document.getElementById("gen-use-dict").checked,
              allow_stale_dict: document.getElementById("gen-allow-stale-dict").checked,
            },
            verify_state: {
              indicator: document.getElementById("verify-indicator").value,
              system_total: document.getElementById("verify-system-total").value,
              warn_pct: document.getElementById("verify-warn-pct").value,
              err_pct: document.getElementById("verify-err-pct").value,
              rows: verifyRows,
            },
          },
          null,
          2
        ),
      ],
      { type: "application/json" }
    );
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `simapro_agent_snapshot_${Date.now()}.json`;
    a.click();
  });

  const importInput = document.getElementById("input-import-snapshot");
  document.getElementById("btn-import-snapshot").addEventListener("click", () => importInput.click());
  importInput.addEventListener("change", async () => {
    const file = importInput.files?.[0];
    if (!file) return;
    try {
      const snap = JSON.parse(await file.text());
      if (Array.isArray(snap.messages)) {
        chatMessages = snap.messages;
        renderChatHistory();
      }
      if (snap.lci_data && Array.isArray(snap.lci_data.processes)) {
        lciState = snap.lci_data;
        activeProcIdx = 0;
        renderLciForm();
      }
      const opts = snap.gen_options || {};
      if (opts.output_name || snap.output_name) {
        document.getElementById("gen-output-name").value = opts.output_name || snap.output_name;
      }
      if (opts.simapro_version || snap.simapro_version) {
        document.getElementById("gen-version").value = opts.simapro_version || snap.simapro_version;
      }
      if (opts.csv_format_version) document.getElementById("gen-csv-format").value = opts.csv_format_version;
      if (opts.decimal) document.getElementById("gen-decimal").value = opts.decimal;
      if (opts.unit_mismatch_mode) document.getElementById("gen-unit-mode").value = opts.unit_mismatch_mode;
      if (typeof opts.use_dict === "boolean") document.getElementById("gen-use-dict").checked = opts.use_dict;
      if (typeof opts.allow_stale_dict === "boolean") {
        document.getElementById("gen-allow-stale-dict").checked = opts.allow_stale_dict;
      }

      if (snap.verify_state) {
        if (snap.verify_state.indicator !== undefined) {
          document.getElementById("verify-indicator").value = snap.verify_state.indicator;
        }
        if (snap.verify_state.system_total !== undefined) {
          document.getElementById("verify-system-total").value = snap.verify_state.system_total;
        }
        if (snap.verify_state.warn_pct !== undefined) {
          document.getElementById("verify-warn-pct").value = snap.verify_state.warn_pct;
        }
        if (snap.verify_state.err_pct !== undefined) {
          document.getElementById("verify-err-pct").value = snap.verify_state.err_pct;
        }
        if (Array.isArray(snap.verify_state.rows)) {
          verifyRows = snap.verify_state.rows;
        }
        renderVerifyCalculator();
      }
      const legacyNote = !snap.gen_options ? "（旧版快照未含生成选项与复核设置，已保留当前默认值）" : "";
      appendMessage({
        role: "assistant",
        content: `✅ 已成功从快照文件 ${file.name} 恢复对话与表单进度${legacyNote}。`,
      });
    } catch (err) {
      appendMessage({ role: "assistant", content: `❌ 快照导入失败：${err.message}`, isError: true });
    } finally {
      importInput.value = "";
    }
  });

  // Settings Modal & Image Lightbox
  const lightbox = document.getElementById("image-lightbox");
  if (lightbox) {
    document.getElementById("btn-close-lightbox")?.addEventListener("click", () => {
      lightbox.classList.add("hidden");
    });
    lightbox.addEventListener("click", (e) => {
      if (e.target === lightbox) lightbox.classList.add("hidden");
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !lightbox.classList.contains("hidden")) {
        lightbox.classList.add("hidden");
      }
    });
  }

  const modal = document.getElementById("settings-modal");
  const testStatusEl = document.getElementById("settings-test-status");
  document.getElementById("btn-open-settings").addEventListener("click", () => {
    const cfg = loadConfig();
    document.getElementById("cfg-base-url").value = cfg.baseUrl || "https://api.deepseek.com/v1";
    document.getElementById("cfg-model").value = cfg.model || "deepseek-flash";
    document.getElementById("cfg-api-key").value = cfg.apiKey || "";
    testStatusEl.textContent = "";
    modal.classList.remove("hidden");
  });
  document.getElementById("btn-close-settings").addEventListener("click", () => modal.classList.add("hidden"));
  document.querySelectorAll("[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const p = PRESETS[btn.dataset.preset];
      if (!p) return;
      document.getElementById("cfg-base-url").value = p.baseUrl;
      document.getElementById("cfg-model").value = p.model;
    });
  });
  document.getElementById("btn-test-settings").addEventListener("click", async () => {
    testStatusEl.style.color = "var(--muted)";
    testStatusEl.textContent = "正在测试模型连接与工具调用能力...";
    try {
      const res = await apiJson("/api/chat/test", {
        method: "POST",
        body: JSON.stringify({
          config: {
            baseUrl: document.getElementById("cfg-base-url").value.trim(),
            model: document.getElementById("cfg-model").value.trim(),
            apiKey: document.getElementById("cfg-api-key").value.trim(),
            testTools: document.getElementById("cfg-test-tools").checked,
          },
        }),
      });
      const toolLabel =
        res.tools_ok === true
          ? " | 工具调用：✅ 已验证"
          : res.tools_ok === false
          ? ` | 工具调用：⚠️ ${res.tools_note}`
          : "";
      testStatusEl.style.color = res.tools_ok === false ? "#b45309" : "var(--ok)";
      testStatusEl.textContent = `✅ 文本连通 (${res.latency_ms} ms)${toolLabel}`;
    } catch (err) {
      testStatusEl.style.color = "var(--danger)";
      testStatusEl.textContent = `❌ ${err.message}`;
    }
  });
  document.getElementById("btn-save-settings").addEventListener("click", () => {
    saveConfig({
      baseUrl: document.getElementById("cfg-base-url").value.trim(),
      model: document.getElementById("cfg-model").value.trim(),
      apiKey: document.getElementById("cfg-api-key").value.trim(),
    });
    modal.classList.add("hidden");
  });
  document.getElementById("btn-clear-settings").addEventListener("click", () => {
    localStorage.removeItem(STORAGE_KEY);
    updateStatusPill();
    modal.classList.add("hidden");
  });

  // Tab 2: Extract (drag-and-drop + streaming upload + collapsible paste), Clear, Search
  async function handleLibraryFileUpload(file) {
    if (!file) return;
    const status = document.getElementById("lib-extract-status");
    const sizeMB = (file.size / (1024 * 1024)).toFixed(1);
    status.style.color = "var(--muted)";
    status.textContent = `正在流式上传并提取 ${file.name}（${sizeMB} MB）...`;
    try {
      const res = await uploadLibraryFileRaw(file);
      status.style.color = "var(--ok)";
      status.textContent = `✅ 已从文件 ${file.name} 解析 ${res.extracted_batch} 条（新增 ${res.added} 条），累计共 ${res.count} 条`;
      refreshLibStatus();
      refreshDict();
      refreshSimaProProfile();
    } catch (err) {
      status.style.color = "var(--danger)";
      status.textContent = `❌ ${err.message}`;
    }
  }

  const libFileInput = document.getElementById("input-upload-lib-file");
  document.getElementById("btn-upload-lib-file").addEventListener("click", (e) => {
    e.stopPropagation();
    libFileInput.click();
  });
  libFileInput.addEventListener("change", async () => {
    const file = libFileInput.files?.[0];
    await handleLibraryFileUpload(file);
    libFileInput.value = "";
  });

  const libDropzone = document.getElementById("lib-dropzone");
  if (libDropzone) {
    libDropzone.addEventListener("click", () => libFileInput.click());
    libDropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      libDropzone.classList.add("dragover");
    });
    libDropzone.addEventListener("dragleave", () => {
      libDropzone.classList.remove("dragover");
    });
    libDropzone.addEventListener("drop", async (e) => {
      e.preventDefault();
      libDropzone.classList.remove("dragover");
      const file = e.dataTransfer?.files?.[0];
      await handleLibraryFileUpload(file);
    });
  }

  const toggleLibPasteBtn = document.getElementById("btn-toggle-lib-paste");
  const libPasteWrap = document.getElementById("lib-paste-wrap");
  if (toggleLibPasteBtn && libPasteWrap) {
    toggleLibPasteBtn.addEventListener("click", () => {
      const isHidden = libPasteWrap.classList.toggle("hidden");
      toggleLibPasteBtn.textContent = isHidden ? "或粘贴少量过程文本 ▾" : "收起文本粘贴框 ▴";
    });
  }

  document.getElementById("btn-clear-lib-paste").addEventListener("click", () => {
    document.getElementById("lib-paste-input").value = "";
  });

  document.getElementById("btn-extract-lib").addEventListener("click", async () => {
    const status = document.getElementById("lib-extract-status");
    const pasteEl = document.getElementById("lib-paste-input");
    status.style.color = "var(--muted)";
    status.textContent = "提取并合并中...";
    try {
      const content = pasteEl.value;
      const res = await apiJson("/api/library/extract", {
        method: "POST",
        body: JSON.stringify({ content, merge: true }),
      });
      pasteEl.value = "";
      status.style.color = "var(--ok)";
      status.textContent = `✅ 本次解析 ${res.extracted_batch} 条（新增 ${res.added} 条），累计共 ${res.count} 条（已自动清空文本框）`;
      refreshLibStatus();
      refreshDict();
    } catch (err) {
      status.style.color = "var(--danger)";
      status.textContent = `❌ ${err.message}`;
    }
  });

  document.getElementById("btn-clear-lib").addEventListener("click", async () => {
    await apiJson("/api/library/clear", { method: "POST", body: "{}" });
    document.getElementById("lib-extract-status").textContent = "已清空本机索引。";
    refreshLibStatus();
    refreshDict();
  });

  document.getElementById("btn-search-lib").addEventListener("click", async () => {
    const wrap = document.getElementById("search-results");
    const noteEl = document.getElementById("search-filter-note");
    try {
      const query = document.getElementById("search-query").value;
      const geo = document.getElementById("search-geo").value;
      const model = document.getElementById("search-model").value;
      const unit = document.getElementById("search-unit").value;
      const res = await apiJson("/api/library/search", {
        method: "POST",
        body: JSON.stringify({ query, geo, model, unit, top: 8 }),
      });

      const fModel = res.filtered_out_by_model || 0;
      const fUnit = res.filtered_out_by_unit || 0;
      noteEl.textContent =
        fModel > 0 || fUnit > 0
          ? `硬过滤提示：已自动剔除 ${fModel} 条系统模型不符条目、${fUnit} 条单位不可换算条目。`
          : "";

      if (!res.results || res.results.length === 0) {
        wrap.className = "table-wrap muted-empty";
        wrap.textContent = "未命中符合系统模型与单位约束的匹配项，请核对关键词、模型或单位重试。";
        return;
      }
      wrap.className = "table-wrap";
      wrap.innerHTML = `
        <table>
          <thead><tr><th>SimaPro 精确全称</th><th>单位</th><th>地理/状态</th><th>模型/目录</th><th>中文别名并入库</th></tr></thead>
          <tbody>
            ${res.results
              .map(
                (r, idx) => `
              <tr>
                <td><code>${escapeHtml(r.simapro_exact_name)}</code></td>
                <td>${
                  r.unit
                    ? escapeHtml(r.unit)
                    : '<span class="badge-warn" title="请复制该过程的 Products 行核对单位">待核单位</span>'
                }</td>
                <td>${escapeHtml(r.geography || "-")}${
                  r.geo_match === "proxy_diff" ? ' <span class="badge-warn">代理</span>' : ""
                }${r.obsolete ? ' <span class="badge-obsolete">⚠️ 过期 Obsolete</span>' : ""}</td>
                <td>${escapeHtml(r.system_model || r.category || "-")}</td>
                <td>
                  <div class="inline-alias-box">
                    <input class="alias-input" data-idx="${idx}" type="text" placeholder="如：电力" />
                    <button class="btn btn-chip btn-add-map" data-idx="${idx}" type="button">+ 加入字典</button>
                  </div>
                </td>
              </tr>`
              )
              .join("")}
          </tbody>
        </table>`;
      wrap.querySelectorAll(".btn-add-map").forEach((b) => {
        b.addEventListener("click", async () => {
          const idx = Number(b.dataset.idx);
          const item = res.results[idx];
          const input = wrap.querySelector(`.alias-input[data-idx="${idx}"]`);
          const alias = (input?.value || "").trim();
          if (!alias) {
            input?.focus();
            return;
          }
          await apiJson("/api/dict/add", {
            method: "POST",
            body: JSON.stringify({
              alias_zh: alias,
              simapro_exact_name: item.simapro_exact_name,
              unit: item.unit,
              source_library: item.source_library || "本机 SimaPro 库",
              require_index_evidence: true,
            }),
          });
          input.value = "";
          refreshDict();
        });
      });
    } catch (err) {
      noteEl.textContent = "";
      wrap.className = "table-wrap muted-empty";
      wrap.textContent = `❌ ${err.message}`;
    }
  });

  // Tab 2: Form Bindings
  document.getElementById("lci-project-name").addEventListener("input", (e) => {
    lciState.project = e.target.value;
    syncJsonEditor();
  });
  document.getElementById("lci-functional-unit").addEventListener("input", (e) => {
    if (e.target.value.trim()) lciState.functional_unit = e.target.value;
    else delete lciState.functional_unit;
    syncJsonEditor();
  });

  document.getElementById("proc-zh-name").addEventListener("input", (e) => {
    getCurrentProcess().zh_name = e.target.value;
    renderProcessTabs();
    syncJsonEditor();
  });
  document.getElementById("proc-simapro-name").addEventListener("input", (e) => {
    getCurrentProcess().simapro_name = e.target.value;
    renderProcessTabs();
    syncJsonEditor();
  });
  document.getElementById("proc-category-type").addEventListener("change", (e) => {
    const proc = getCurrentProcess();
    const prevKey = proc.category_type === "waste treatment" ? "waste_treatment" : "products";
    const nextKey = e.target.value === "waste treatment" ? "waste_treatment" : "products";
    proc.category_type = e.target.value;
    if (prevKey !== nextKey && Array.isArray(proc[prevKey])) {
      proc[nextKey] = proc[prevKey];
      delete proc[prevKey];
    }
    renderOutputsTable();
    syncJsonEditor();
  });
  document.getElementById("proc-geo").addEventListener("input", (e) => {
    getCurrentProcess().geography = e.target.value;
    syncJsonEditor();
  });
  document.getElementById("proc-time").addEventListener("input", (e) => {
    getCurrentProcess().time_period = e.target.value;
    syncJsonEditor();
  });
  document.getElementById("proc-allocation-rules").addEventListener("input", (e) => {
    if (e.target.value.trim()) getCurrentProcess().allocation_rules = e.target.value;
    else delete getCurrentProcess().allocation_rules;
    syncJsonEditor();
  });

  document.getElementById("btn-add-output").addEventListener("click", () => {
    const proc = getCurrentProcess();
    const isWaste = proc.category_type === "waste treatment";
    const key = isWaste ? "waste_treatment" : "products";
    proc[key] = proc[key] || [];
    proc[key].push({
      simapro_name: `CoProduct_${proc[key].length + 1}`,
      unit: "kg",
      amount: 1,
      ...(isWaste ? { waste_type: "All waste types" } : { allocation: "", waste_type: "not defined" }),
      category: "Others",
    });
    renderOutputsTable();
    syncJsonEditor();
  });

  document.getElementById("btn-add-process").addEventListener("click", () => {
    lciState.processes.push(createEmptyProcess(lciState.processes.length + 1));
    activeProcIdx = lciState.processes.length - 1;
    renderLciForm();
  });
  document.getElementById("btn-del-process").addEventListener("click", () => {
    if (lciState.processes.length <= 1) return;
    lciState.processes.splice(activeProcIdx, 1);
    activeProcIdx = Math.max(0, activeProcIdx - 1);
    renderLciForm();
  });

  document.getElementById("btn-add-mat").addEventListener("click", () => {
    const p = getCurrentProcess();
    p.materials_fuels = p.materials_fuels || [];
    p.materials_fuels.push({ zh_name: "", amount: "", unit: "", data_source: "待标注", comment: "" });
    renderTechnosphereTable("table-materials", "materials_fuels", "聚合氯化铝 / 去离子水 / 运输");
    syncJsonEditor();
  });
  document.getElementById("btn-add-elec").addEventListener("click", () => {
    const p = getCurrentProcess();
    p.electricity_heat = p.electricity_heat || [];
    p.electricity_heat.push({ zh_name: "", amount: "", unit: "", data_source: "待标注", comment: "" });
    renderTechnosphereTable("table-electricity", "electricity_heat", "电力 / 蒸汽");
    syncJsonEditor();
  });
  document.getElementById("btn-add-waste").addEventListener("click", () => {
    const p = getCurrentProcess();
    p.waste_to_treatment = p.waste_to_treatment || [];
    p.waste_to_treatment.push({ zh_name: "", amount: "", unit: "", data_source: "待标注", comment: "" });
    renderTechnosphereTable("table-waste", "waste_to_treatment", "脱水污泥焚烧");
    syncJsonEditor();
  });
  document.getElementById("btn-add-emission").addEventListener("click", () => {
    const p = getCurrentProcess();
    p.emissions_air = p.emissions_air || [];
    p.emissions_air.push({ simapro_name: "", sub_compartment: "", amount: "", unit: "", zh_name: "" });
    renderEmissionsTable();
    syncJsonEditor();
  });
  document.getElementById("btn-add-param").addEventListener("click", () => {
    const p = getCurrentProcess();
    p.input_parameters = p.input_parameters || [];
    p.input_parameters.push({ name: "param_1", value: "", zh_desc: "" });
    renderParamsTable();
    syncJsonEditor();
  });

  const tsvFileInput = document.getElementById("input-upload-tsv-file");
  document.getElementById("btn-upload-tsv-file").addEventListener("click", () => tsvFileInput.click());
  tsvFileInput.addEventListener("change", async () => {
    const file = tsvFileInput.files?.[0];
    if (!file) return;
    const status = document.getElementById("tsv-import-status");
    status.style.color = "var(--muted)";
    status.textContent = `正在解析 ${file.name}...`;
    try {
      const content_base64 = await readFileAsBase64(file);
      const parsed = await apiJson("/api/files/parse-upload", {
        method: "POST",
        body: JSON.stringify({ file_name: file.name, content_base64, max_chars: 50000 }),
      });
      document.getElementById("tsv-paste-input").value = parsed.text;
      const rows = parseTsvRows(parsed.text);
      renderTsvPreview(rows);
      const gapRows = rows.filter((r) => r.gaps.length > 0).length;
      status.style.color = gapRows > 0 ? "#b45309" : "var(--ok)";
      status.textContent = `✅ 已读取 ${parsed.file_name}（${rows.length} 行，含待补行 ${gapRows} 条），请核对预览后点“确认追加”`;
    } catch (err) {
      status.style.color = "var(--danger)";
      status.textContent = `❌ ${err.message}`;
    } finally {
      tsvFileInput.value = "";
    }
  });

  document.getElementById("btn-preview-tsv").addEventListener("click", () => {
    const status = document.getElementById("tsv-import-status");
    const rows = parseTsvRows(document.getElementById("tsv-paste-input").value);
    renderTsvPreview(rows);
    const gapRows = rows.filter((r) => r.gaps.length > 0).length;
    status.style.color = gapRows > 0 ? "#b45309" : "var(--ok)";
    status.textContent = rows.length
      ? `已解析 ${rows.length} 行（含缺口/待补行 ${gapRows} 条，绝不自动伪造数值）`
      : "未检测到有效文本行";
  });

  document.getElementById("btn-import-tsv").addEventListener("click", () => {
    const status = document.getElementById("tsv-import-status");
    try {
      const rows = parseTsvRows(document.getElementById("tsv-paste-input").value);
      renderTsvPreview(rows);
      const count = applyTsvRowsToProcess(rows);
      renderLciForm();
      const gapRows = rows.filter((r) => r.gaps.length > 0).length;
      status.style.color = gapRows > 0 ? "#b45309" : "var(--ok)";
      status.textContent = `✅ 已追加 ${count} 行（其中 ${gapRows} 行保留空白/待标注缺口，请在下方补齐后再导出）`;
    } catch (err) {
      status.style.color = "var(--danger)";
      status.textContent = `❌ ${err.message}`;
    }
  });

  document.getElementById("btn-load-wwtp").addEventListener("click", async () => {
    const res = await apiJson("/api/examples/wastewater");
    lciState = res.data;
    activeProcIdx = 0;
    renderLciForm();
  });
  document.getElementById("btn-load-two").addEventListener("click", async () => {
    const res = await apiJson("/api/examples/two_process_catalyst");
    lciState = res.data;
    activeProcIdx = 0;
    renderLciForm();
  });
  document.getElementById("btn-reset-form").addEventListener("click", () => {
    lciState = { project: "未命名 LCA 项目", functional_unit: "", processes: [createEmptyProcess(1)] };
    activeProcIdx = 0;
    renderLciForm();
  });

  document.getElementById("btn-sync-from-json").addEventListener("click", () => {
    const st = document.getElementById("json-sync-status");
    try {
      const parsed = JSON.parse(document.getElementById("json-editor").value);
      if (!parsed || !Array.isArray(parsed.processes) || parsed.processes.length === 0) {
        throw new Error("JSON 必须包含非空的 processes 数组");
      }
      lciState = parsed;
      activeProcIdx = 0;
      renderLciForm();
      st.style.color = "var(--ok)";
      st.textContent = "✅ 已同步回表单";
    } catch (err) {
      st.style.color = "var(--danger)";
      st.textContent = `❌ ${err.message}`;
    }
  });

  const genBtn = document.getElementById("btn-generate-csv");
  genBtn.addEventListener("click", async () => {
    const box = document.getElementById("gen-result-box");
    genBtn.disabled = true;
    const origText = genBtn.textContent;
    genBtn.textContent = "生成与校验中...";
    box.className = "result-box";
    box.textContent = "正在生成并执行离线结构/编码/公式/分配校验...";
    try {
      const res = await apiJson("/api/csv/generate", {
        method: "POST",
        body: JSON.stringify({
          lci_json: lciState,
          output_name: document.getElementById("gen-output-name").value.trim(),
          simapro_version: document.getElementById("gen-version").value.trim(),
          csv_format_version: document.getElementById("gen-csv-format").value,
          decimal: document.getElementById("gen-decimal").value,
          use_dict: document.getElementById("gen-use-dict").checked,
          allow_stale_dict: document.getElementById("gen-allow-stale-dict").checked,
          unit_mismatch_mode: document.getElementById("gen-unit-mode").value,
        }),
      });

      const warnItems = [...(res.warnings || [])];
      if (res.placeholder_count > 0) {
        warnItems.unshift(
          `当前 CSV 含 ${res.placeholder_count} 个待替换占位符（TODO_LINK__），导入 SimaPro 后请按中文核对单逐项替换后再计算。`
        );
      }
      if (res.unverified_external_count > 0) {
        warnItems.unshift(
          `当前 CSV 含 ${res.unverified_external_count} 项未经本机背景库核验的外部过程名，尚不可视为“已核实连接”，导入后务必检查版本/模型/单位。`
        );
      }

      const warnHtml =
        warnItems.length > 0
          ? `<div class="warning-banner"><strong>⚠️ 导入与核算前必看预警（${warnItems.length} 条）：</strong><ul>${warnItems
              .map((w) => `<li>${escapeHtml(w)}</li>`)
              .join("")}</ul></div>`
          : "";

      const csvProcs = (res.csv_summary?.processes || [])
        .map((p) => `${p.process_name}(产品:${(p.products || []).map((x) => x.product_name).join("/")})`)
        .join(", ");
      const releaseTag =
        res.release_status === "ready_for_import_check" ? "可导入复核" : "演练草稿（含待补/遗漏或未核项）";
      box.className = "result-box ok";
      box.innerHTML = `
        <div><strong>✅ 离线结构校验通过（Run #${escapeHtml(res.run_id)} | 状态：${escapeHtml(releaseTag)}）</strong></div>
        <div class="hint-text" style="margin-top:4px">实际过程与产品：${escapeHtml(csvProcs || "-")}（共 ${
        res.csv_summary?.line_count ?? "-"
      } 行）</div>
        <div class="hint-text" style="margin-top:2px">交付计数：占位符 ${res.placeholder_count} | 未核验外链 ${
        res.unverified_external_count
      } | 直接排放/资源流 ${res.direct_emission_count ?? 0}${
        res.unchanged_from_previous ? " | ⚠️ 内容与上一版完全相同" : ""
      }${
        res.skipped_stale_aliases?.length > 0
          ? ` | 已自动跳过过期字典 ${res.skipped_stale_aliases.length} 项`
          : res.stale_matched_count > 0
          ? ` | ⚠️ 草稿沿用过期映射 ${res.stale_matched_count} 项`
          : ""
      }</div>
        <div class="row-actions" style="margin-top:8px">
          <a class="artifact-link" href="${escapeHtml(res.csv_download_url)}?download=1">⬇ 下载 ${escapeHtml(
        res.csv_file
      )}</a>
          <a class="artifact-link secondary" href="${escapeHtml(
            res.checklist_download_url
          )}?download=1">📋 下载中文核对单</a>
          <button id="btn-gen-save-local" class="btn btn-secondary" type="button">📁 一键保存到本机 SimaPro 目录</button>
        </div>
        <div id="gen-local-save-status" class="inline-status" style="margin-top:6px"></div>
        ${warnHtml}
        <pre style="margin-top:8px;white-space:pre-wrap;font-size:11.5px">${escapeHtml(
          res.validate_log
        )}</pre>`;

      document.getElementById("btn-gen-save-local").addEventListener("click", () => {
        exportFileToSimaProDir(
          res.csv_file,
          document.getElementById("gen-local-save-status"),
          res.run_id
        );
      });
      refreshOutputs();
    } catch (err) {
      box.className = "result-box err";
      box.textContent = `❌ ${String(err.message || err).replace(/^❌\s*/, "")}`;
    } finally {
      genBtn.disabled = false;
      genBtn.textContent = origText;
    }
  });

  document.getElementById("btn-refresh-outputs").addEventListener("click", refreshOutputs);
  document.getElementById("btn-close-preview").addEventListener("click", () => {
    document.getElementById("preview-card").classList.add("hidden");
  });

  // Tab 4: Verify Calculator
  ["verify-indicator", "verify-system-total", "verify-warn-pct", "verify-err-pct"].forEach((id) => {
    document.getElementById(id).addEventListener("input", renderVerifyCalculator);
  });
  document.getElementById("btn-run-verify").addEventListener("click", renderVerifyCalculator);
  document.getElementById("btn-add-verify-row").addEventListener("click", () => {
    verifyRows.push({ name: "新增核对项", amount: "", unit: "kg", factor: "", simapro_contrib: "" });
    renderVerifyCalculator();
  });
  document.getElementById("btn-copy-verify").addEventListener("click", async () => {
    const text = document.getElementById("verify-report-preview").textContent;
    const st = document.getElementById("verify-copy-status");
    try {
      await navigator.clipboard.writeText(text);
      st.style.color = "var(--ok)";
      st.textContent = "✅ 已复制到剪贴板";
    } catch {
      st.style.color = "var(--muted)";
      st.textContent = "请手动全选下方文本框复制";
    }
  });

  // Tab 2: 本机 SimaPro 样本校准
  const profInput = document.getElementById("input-upload-profile-csv");
  document.getElementById("btn-upload-profile-csv").addEventListener("click", () => profInput.click());
  profInput.addEventListener("change", async () => {
    const f = profInput.files?.[0];
    if (!f) return;
    try {
      const b64 = await readFileAsBase64(f);
      const res = await apiJson("/api/profile/detect", {
        method: "POST",
        body: JSON.stringify({ fileName: f.name, base64: b64 }),
      });
      applyProfileToUi(res.profile);
    } catch (err) {
      alert(`校准失败：${err.message}`);
    } finally {
      profInput.value = "";
    }
  });
  document.getElementById("btn-clear-profile").addEventListener("click", async () => {
    await apiJson("/api/profile/clear", { method: "POST", body: "{}" });
    applyProfileToUi(null);
  });

  // Tab 5: 科研报告与出图
  initReportEvents();

  // Tab 1: 第 0 步主库选择联动与持久化
  const libSel = document.getElementById("lib-primary-select");
  if (libSel) {
    const savedLib = localStorage.getItem(PREFERRED_LIB_KEY);
    if (savedLib && [...libSel.options].some((o) => o.value === savedLib)) {
      libSel.value = savedLib;
    }
    const syncModelFilter = () => {
      localStorage.setItem(PREFERRED_LIB_KEY, libSel.value);
      const opt = libSel.options[libSel.selectedIndex];
      const modelVal = opt?.dataset?.model || "";
      const modelInput = document.getElementById("search-model");
      if (modelInput && modelVal) modelInput.value = modelVal;
    };
    syncModelFilter();
    libSel.addEventListener("change", syncModelFilter);
  }
}

function applyProfileToUi(profile) {
  const badge = document.getElementById("profile-status-badge");
  if (!badge) return;
  if (!profile) {
    badge.className = "badge-muted";
    badge.textContent = "未校准（默认 9.0.0.48 / 8.0.5）";
    return;
  }
  badge.className = "badge-ok";
  badge.textContent = `已校准：SimaPro ${profile.simapro_version} | CSV ${profile.csv_format_version} | ${profile.delimiter} | ${profile.decimal}`;
  const verEl = document.getElementById("gen-version");
  const fmtEl = document.getElementById("gen-csv-format");
  const decEl = document.getElementById("gen-decimal");
  if (verEl && profile.simapro_version) verEl.value = profile.simapro_version;
  if (fmtEl && profile.csv_format_version) {
    if (![...fmtEl.options].some((o) => o.value === profile.csv_format_version)) {
      const opt = document.createElement("option");
      opt.value = profile.csv_format_version;
      opt.textContent = `${profile.csv_format_version} (本机样本校准)`;
      fmtEl.appendChild(opt);
    }
    fmtEl.value = profile.csv_format_version;
  }
  if (decEl && profile.decimal) decEl.value = profile.decimal;
}

async function refreshSimaProProfile() {
  try {
    const res = await apiJson("/api/profile");
    applyProfileToUi(res.exists ? res.profile : null);
  } catch {
    // ignore
  }
}

function svgToPngDataUrl(svgMarkup, scale = 3) {
  return new Promise((resolve, reject) => {
    const blob = new Blob([svgMarkup], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      try {
        const w = img.naturalWidth || 900;
        const h = img.naturalHeight || 480;
        const canvas = document.createElement("canvas");
        canvas.width = w * scale;
        canvas.height = h * scale;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.scale(scale, scale);
        ctx.drawImage(img, 0, 0, w, h);
        URL.revokeObjectURL(url);
        resolve(canvas.toDataURL("image/png"));
      } catch (e) {
        URL.revokeObjectURL(url);
        reject(e);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("SVG 转 PNG 渲染失败"));
    };
    img.src = url;
  });
}

function triggerDownloadUrl(url, fileName) {
  const a = document.createElement("a");
  a.href = url;
  if (fileName) a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function applyParsedReportMeta(parsed) {
  parsedReportData = parsed;
  const sel = document.getElementById("rep-hotspot-cat");
  sel.innerHTML = '<option value="-1">自动优先全球变暖 (GWP)</option>';
  (parsed.primary?.categories || []).forEach((cat, idx) => {
    const opt = document.createElement("option");
    opt.value = String(idx);
    opt.textContent = `${cat} (${parsed.primary.units?.[idx] || "-"})`;
    sel.appendChild(opt);
  });
  if (parsed.method_name && !document.getElementById("rep-method").value.trim()) {
    document.getElementById("rep-method").value = parsed.method_name;
  }
  if (parsed.functional_unit && !document.getElementById("rep-fu").value.trim()) {
    document.getElementById("rep-fu").value = parsed.functional_unit;
  }
}

function renderOriginResultBox(boxEl, res) {
  if (!boxEl) return;
  boxEl.classList.remove("hidden");
  const isOk = res.status === "generated_verified";
  boxEl.className = `origin-status-box ${isOk ? "" : "pending"}`;
  const links = [];
  if (res.opju_download_url) {
    links.push(`<a class="artifact-link" href="${escapeHtml(res.opju_download_url)}?download=1">⬇ 下载 Origin 工程 (${escapeHtml(res.opju_file)})</a>`);
  }
  if (res.png_download_url) {
    links.push(`<a class="artifact-link secondary" href="${escapeHtml(res.png_download_url)}?download=1">🖼️ 600 dpi 投稿图 (.png)</a>`);
  }
  if (res.pdf_download_url) {
    links.push(`<a class="artifact-link secondary" href="${escapeHtml(res.pdf_download_url)}?download=1">📄 矢量图 (.pdf)</a>`);
  }
  if (res.summary_csv_download_url) {
    links.push(`<a class="btn btn-chip" style="text-decoration:none" href="${escapeHtml(res.summary_csv_download_url)}?download=1">汇总数据 (.csv)</a>`);
  }
  if (res.links_csv_download_url) {
    links.push(`<a class="btn btn-chip" style="text-decoration:none" href="${escapeHtml(res.links_csv_download_url)}?download=1">工序分支数据 (.csv)</a>`);
  }
  if (res.spec_download_url) {
    links.push(`<a class="btn btn-chip" style="text-decoration:none" href="${escapeHtml(res.spec_download_url)}?download=1">工程配置 (.json)</a>`);
  }
  if (res.ps1_download_url) {
    links.push(`<a class="btn btn-chip" style="text-decoration:none" href="${escapeHtml(res.ps1_download_url)}?download=1">重建脚本 (.ps1)</a>`);
  }
  if (res.py_download_url) {
    links.push(`<a class="btn btn-chip" style="text-decoration:none" href="${escapeHtml(res.py_download_url)}?download=1">Python 脚本 (.py)</a>`);
  }
  if (res.captions_download_url) {
    links.push(`<a class="btn btn-chip" style="text-decoration:none" href="${escapeHtml(res.captions_download_url)}?download=1">图注说明 (.md)</a>`);
  }
  boxEl.innerHTML = `
    <div><strong>Origin 导出状态：${escapeHtml(res.status_label || res.status)}</strong>（快照 ID：<code>${escapeHtml(res.snapshot_id)}</code> | 入口：${escapeHtml(res.source_entry)}）</div>
    ${
      res.blocker_reason
        ? `<div class="hint-text" style="margin-top:4px;color:var(--warn)">本机未直接调用 Origin：${escapeHtml(res.blocker_reason)}。已保留全部可重建数据与脚本，可在装有可用 Origin 的电脑运行重建。</div>`
        : `<div class="hint-text" style="margin-top:4px;color:var(--ok)">已完成生成并执行重开工程、修改工作表与图形联动验证。</div>`
    }
    <div class="row-actions" style="margin-top:8px">${links.join("")}</div>
  `;
}

function renderReportBundlePreview(bundle) {
  builtReportBundle = bundle;
  const draftBanner = document.getElementById("report-draft-banner");
  if (draftBanner) {
    if (bundle.draft_notice) {
      draftBanner.classList.remove("hidden");
      draftBanner.innerHTML = `<strong>${escapeHtml(bundle.draft_notice)}</strong>`;
    } else {
      draftBanner.classList.add("hidden");
      draftBanner.innerHTML = "";
    }
  }

  const figCard = document.getElementById("report-figures-card");
  const figList = document.getElementById("report-figures-list");
  figCard.classList.remove("hidden");
  figList.innerHTML = (bundle.figures || [])
    .map(
      (f, idx) => `
      <div class="svg-card">
        <div class="svg-card-head">
          <div class="row-inline">
            <strong>${escapeHtml(f.title)}</strong>
            <span class="fig-tier-badge ${f.is_exploratory_preview ? "exploratory" : "formal"}">${
              f.is_exploratory_preview ? "探索性线性推演预览" : f.publication_ready ? "正式结论候选图" : "教学示例"
            }</span>
          </div>
          <div class="row-inline">
            <button class="btn btn-chip btn-dl-svg" data-idx="${idx}" type="button">⬇ SVG 矢量图</button>
            <button class="btn btn-chip btn-dl-png" data-idx="${idx}" type="button">⬇ 300 DPI PNG</button>
          </div>
        </div>
        <div class="svg-stage">${f.svg}</div>
        <div class="hint-text" style="margin-top:6px">${escapeHtml(f.caption)}</div>
      </div>`
    )
    .join("");

  figList.querySelectorAll(".btn-dl-svg").forEach((b) => {
    b.addEventListener("click", () => {
      const f = builtReportBundle.figures[Number(b.dataset.idx)];
      const blob = new Blob([f.svg], { type: "image/svg+xml;charset=utf-8" });
      const u = URL.createObjectURL(blob);
      triggerDownloadUrl(u, f.file_name);
      setTimeout(() => URL.revokeObjectURL(u), 2000);
    });
  });

  figList.querySelectorAll(".btn-dl-png").forEach((b) => {
    b.addEventListener("click", async () => {
      const f = builtReportBundle.figures[Number(b.dataset.idx)];
      const pngUrl = await svgToPngDataUrl(f.svg, 3);
      triggerDownloadUrl(pngUrl, f.file_name.replace(/\.svg$/i, "_300dpi.png"));
    });
  });

  const expCard = document.getElementById("report-export-card");
  const prevBox = document.getElementById("report-preview-box");
  expCard.classList.remove("hidden");

  const r = bundle.report;
  const renderHtmlTable = (tbl) => {
    if (!tbl) return "";
    return `
      <div style="margin:10px 0">
        <div style="text-align:center;font-weight:600;font-size:12px;margin-bottom:4px">${escapeHtml(tbl.caption)}</div>
        <table class="three-line">
          <thead><tr>${tbl.headers.map((h, i) => `<th class="${i > 0 ? "num" : ""}">${escapeHtml(h)}</th>`).join("")}</tr></thead>
          <tbody>${tbl.rows
            .map((row) => `<tr>${row.map((c, i) => `<td class="${i > 0 ? "num" : ""}">${escapeHtml(c)}</td>`).join("")}</tr>`)
            .join("")}</tbody>
        </table>
      </div>`;
  };

  prevBox.innerHTML = `
    <h3 style="text-align:center;margin:0 0 6px">${escapeHtml(r.title)}</h3>
    <p style="text-align:center;color:var(--muted);font-size:12px;margin-bottom:12px">
      功能单位：${escapeHtml(r.functional_unit)} | 方法学：${escapeHtml(r.method_name)}
    </p>
    ${(r.sections || [])
      .map(
        (s) =>
          `<h4>${escapeHtml(s.heading)}</h4>${(s.paragraphs || [])
            .map((p) => `<p>${escapeHtml(p)}</p>`)
            .join("")}${renderHtmlTable(s.table)}`
      )
      .join("")}`;

  const htmlLink = document.getElementById("link-export-html");
  const pyLink = document.getElementById("link-export-py");
  const csvLink = document.getElementById("link-export-plotting-csv");
  const jsonLink = document.getElementById("link-export-plotting-json");
  if (bundle.html_download_url) {
    htmlLink.href = bundle.html_download_url;
    htmlLink.classList.remove("hidden");
  }
  if (bundle.py_download_url) {
    pyLink.href = `${bundle.py_download_url}?download=1`;
    pyLink.classList.remove("hidden");
  }
  if (bundle.plotting_csv_download_url) {
    csvLink.href = `${bundle.plotting_csv_download_url}?download=1`;
    csvLink.classList.remove("hidden");
  }
  if (bundle.plotting_json_download_url) {
    jsonLink.href = `${bundle.plotting_json_download_url}?download=1`;
    jsonLink.classList.remove("hidden");
  }

  const statsStrip = document.getElementById("report-stats-summary");
  if (statsStrip && bundle.stats_summary) {
    const st = bundle.stats_summary;
    statsStrip.classList.remove("hidden");
    statsStrip.innerHTML = `
      <div class="stat-item"><div class="stat-label">碳排放净总计</div><div class="stat-val">${Number(
        st.carbon_net_total || 0
      ).toPrecision(4)} ${escapeHtml(st.carbon_unit || "")}</div></div>
      <div class="stat-item"><div class="stat-label">主导热点 (Top-1)</div><div class="stat-val">${escapeHtml(
        String(st.top1_hotspot || "-").slice(0, 22)
      )} (${Number(st.top1_pct || 0).toFixed(1)}%)</div></div>
      <div class="stat-item"><div class="stat-label">热点集中度 (CR3)</div><div class="stat-val">${Number(
        st.cr3_concentration_pct || 0
      ).toFixed(1)}%</div></div>
      <div class="stat-item"><div class="stat-label">单因素 20% 最大减排</div><div class="stat-val">-${Number(
        st.max_single_reduction_pct || 0
      ).toFixed(2)}%</div></div>`;
  }
}

function initReportEvents() {
  const fileInput = document.getElementById("input-upload-report-file");
  const parseStatus = document.getElementById("report-parse-status");
  const buildStatus = document.getElementById("report-build-status");
  const exportStatus = document.getElementById("report-export-status");

  document.getElementById("btn-upload-report-file").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", async () => {
    const f = fileInput.files?.[0];
    if (!f) return;
    parseStatus.style.color = "var(--muted)";
    parseStatus.textContent = "解析结果表中...";
    try {
      const b64 = await readFileAsBase64(f);
      const res = await apiJson("/api/report/parse", {
        method: "POST",
        body: JSON.stringify({ fileName: f.name, base64: b64 }),
      });
      applyParsedReportMeta(res);
      parseStatus.style.color = "var(--ok)";
      parseStatus.textContent = `✅ 已识别 ${res.primary.categories.length} 个指标 × ${res.primary.series.length} 个过程/方案`;
      document.getElementById("btn-build-report").click();
    } catch (err) {
      parseStatus.style.color = "var(--danger)";
      parseStatus.textContent = `❌ ${err.message}`;
    } finally {
      fileInput.value = "";
    }
  });

  document.getElementById("btn-parse-report-paste").addEventListener("click", async () => {
    const raw = document.getElementById("report-paste-input").value.trim();
    parseStatus.style.color = "var(--muted)";
    parseStatus.textContent = "解析粘贴表格中...";
    try {
      const res = await apiJson("/api/report/parse", {
        method: "POST",
        body: JSON.stringify({ content: raw }),
      });
      applyParsedReportMeta(res);
      parseStatus.style.color = "var(--ok)";
      parseStatus.textContent = `✅ 已识别 ${res.primary.categories.length} 个指标 × ${res.primary.series.length} 个过程/方案`;
      document.getElementById("btn-build-report").click();
    } catch (err) {
      parseStatus.style.color = "var(--danger)";
      parseStatus.textContent = `❌ ${err.message}`;
    }
  });

  document.getElementById("btn-load-demo-report").addEventListener("click", async () => {
    const demo = await apiJson("/api/report/demo");
    applyParsedReportMeta(demo);
    parseStatus.style.color = "var(--warn)";
    parseStatus.textContent = "已加载【教学模拟示例数据】用于排版预览";
    document.getElementById("btn-build-report").click();
  });

  document.getElementById("btn-sync-meta-from-lci").addEventListener("click", () => {
    if (lciState.project) document.getElementById("rep-title").value = `${lciState.project} — 生命周期评价报告`;
    if (lciState.functional_unit) document.getElementById("rep-fu").value = lciState.functional_unit;
  });

  const getReportPayload = () => ({
    parsed_results: parsedReportData,
    lci_data: lciState,
    meta: {
      title: document.getElementById("rep-title").value.trim(),
      functional_unit: document.getElementById("rep-fu").value.trim(),
      system_boundary: document.getElementById("rep-boundary").value.trim(),
      method_name: document.getElementById("rep-method").value.trim(),
    },
    theme: document.getElementById("rep-theme").value,
    category_index: Number(document.getElementById("rep-hotspot-cat").value),
    ai_narrative: aiReportNarrative,
  });

  document.getElementById("btn-build-report").addEventListener("click", async () => {
    if (!parsedReportData) {
      buildStatus.style.color = "var(--danger)";
      buildStatus.textContent = "请先上传/粘贴 SimaPro 计算结果表，或点右上角“加载教学示例”。";
      return;
    }
    buildStatus.style.color = "var(--muted)";
    buildStatus.textContent = "生成图表与报告中...";
    try {
      const bundle = await apiJson("/api/report/build", {
        method: "POST",
        body: JSON.stringify(getReportPayload()),
      });
      renderReportBundlePreview(bundle);
      buildStatus.style.color = "var(--ok)";
      buildStatus.textContent = `✅ 已生成 ${bundle.figures?.length || 5} 张科研图表与完整三线表报告`;
      refreshOutputs();
    } catch (err) {
      buildStatus.style.color = "var(--danger)";
      buildStatus.textContent = `❌ ${err.message}`;
    }
  });

  document.getElementById("btn-ai-narrative").addEventListener("click", async () => {
    if (!parsedReportData) {
      buildStatus.style.color = "var(--danger)";
      buildStatus.textContent = "请先导入计算结果表。";
      return;
    }
    buildStatus.style.color = "var(--muted)";
    buildStatus.textContent = "正在调用模型撰写学术讨论...";
    try {
      const cfg = loadConfig();
      const summary = {
        method: parsedReportData.method_name,
        categories: parsedReportData.primary.categories.slice(0, 6),
        totals: parsedReportData.primary.totals.slice(0, 6),
        series: parsedReportData.primary.series.slice(0, 6).map((s) => ({
          name: s.name,
          first_pct: Number((s.pcts?.[0] || 0).toFixed(1)),
        })),
      };
      const res = await apiJson("/api/report/enhance-text", {
        method: "POST",
        body: JSON.stringify({ config: cfg, summary_payload: summary }),
      });
      aiReportNarrative = res.narrative || "";
      document.getElementById("btn-build-report").click();
    } catch (err) {
      buildStatus.style.color = "var(--danger)";
      buildStatus.textContent = `❌ ${err.message}`;
    }
  });

  document.getElementById("btn-export-docx").addEventListener("click", async () => {
    if (!builtReportBundle) return;
    exportStatus.style.color = "var(--muted)";
    exportStatus.textContent = "正在渲染 300 DPI 图表并打包 Word (.docx)...";
    try {
      const figurePngs = [];
      for (const f of builtReportBundle.figures || []) {
        try {
          const pngBase64 = await svgToPngDataUrl(f.svg, 3);
          figurePngs.push({ caption: f.caption, pngBase64 });
        } catch {
          // skip failed image
        }
      }
      const res = await apiJson("/api/report/export-docx", {
        method: "POST",
        body: JSON.stringify({
          ...getReportPayload(),
          figure_pngs: figurePngs,
          origin_export_ref: lastReportOriginExport,
        }),
      });
      exportStatus.style.color = "var(--ok)";
      exportStatus.textContent = `✅ Word 已导出：${res.file_name}`;
      triggerDownloadUrl(`${res.download_url}?download=1`, res.file_name);
      refreshOutputs();
    } catch (err) {
      exportStatus.style.color = "var(--danger)";
      exportStatus.textContent = `❌ ${err.message}`;
    }
  });

  document.getElementById("btn-export-pdf").addEventListener("click", async () => {
    if (!builtReportBundle) return;
    exportStatus.style.color = "var(--muted)";
    exportStatus.textContent = "正在导出出版级 PDF...";
    try {
      const res = await apiJson("/api/report/export-pdf", {
        method: "POST",
        body: JSON.stringify(getReportPayload()),
      });
      if (!res.fallback_print && res.download_url) {
        exportStatus.style.color = "var(--ok)";
        exportStatus.textContent = `✅ PDF 已导出 (${res.browser || "Browser"})：${res.file_name}`;
        triggerDownloadUrl(`${res.download_url}?download=1`, res.file_name);
        refreshOutputs();
      } else if (res.html_download_url) {
        exportStatus.style.color = "var(--warn)";
        exportStatus.textContent = "本机未检测到 Edge/Chrome 静默渲染，已打开打印视图，请选“另存为 PDF”。";
        const w = window.open(res.html_download_url, "_blank");
        if (w) setTimeout(() => w.print(), 600);
      }
    } catch (err) {
      exportStatus.style.color = "var(--danger)";
      exportStatus.textContent = `❌ ${err.message}`;
    }
  });

  document.getElementById("btn-report-export-origin")?.addEventListener("click", async () => {
    if (!builtReportBundle?.unified_chart_snapshot) {
      exportStatus.style.color = "var(--danger)";
      exportStatus.textContent = "请先生成科研图表后再导出 Origin 工程。";
      return;
    }
    const originBox = document.getElementById("report-origin-box");
    exportStatus.style.color = "var(--muted)";
    exportStatus.textContent = "正在生成统一 Origin 工程与可重建数据包...";
    try {
      const res = await apiJson("/api/origin/export", {
        method: "POST",
        body: JSON.stringify({
          source_entry: "report",
          chart_snapshot: builtReportBundle.unified_chart_snapshot,
        }),
      });
      lastReportOriginExport = res;
      renderOriginResultBox(originBox, res);
      exportStatus.style.color = res.status === "generated_verified" ? "var(--ok)" : "var(--warn)";
      exportStatus.textContent = `Origin 状态：${res.status_label}`;
      refreshOutputs();
    } catch (err) {
      exportStatus.style.color = "var(--danger)";
      exportStatus.textContent = `❌ ${err.message}`;
    }
  });

  document.getElementById("btn-report-export-sankey")?.addEventListener("click", async () => {
    const snap = builtReportBundle?.unified_chart_snapshot;
    const contribRows = snap?.summary_rows || [];
    if (!contribRows.length) {
      exportStatus.style.color = "var(--danger)";
      exportStatus.textContent = "请先生成科研图表后再导出 Nature 桑基图。";
      return;
    }
    const originBox = document.getElementById("report-origin-box");
    exportStatus.style.color = "var(--muted)";
    exportStatus.textContent = "正在生成 Nature 3层渐变桑基图 (.svg/.png/.pdf/.csv)...";
    try {
      const carbonTitle = snap.primary_indicator || "Climate change";
      const carbonUnit = snap.primary_unit || "kg CO2 eq";
      const res = await apiJson("/api/charts/sankey", {
        method: "POST",
        body: JSON.stringify({
          title: `${carbonTitle} Contribution Flow`,
          functional_unit: snap.functional_unit || parsedReportData?.functional_unit || "",
          method_name: snap.method_name || parsedReportData?.method_name || "",
          unit: carbonUnit,
          y_label: carbonTitle,
          categories: contribRows.map((r) => r.Sample),
          values: contribRows.map((r) => r.Value),
        }),
      });
      if (originBox) {
        originBox.classList.remove("hidden");
        originBox.className = "origin-status-box";
        const links = [];
        if (res.png_download_url) links.push(`<a class="artifact-link" href="${escapeHtml(res.png_download_url)}?download=1">🌊 高清桑基图 (.png)</a>`);
        if (res.pdf_download_url) links.push(`<a class="artifact-link secondary" href="${escapeHtml(res.pdf_download_url)}?download=1">📄 矢量图 (.pdf)</a>`);
        if (res.svg_download_url) links.push(`<a class="artifact-link secondary" href="${escapeHtml(res.svg_download_url)}?download=1">✏️ 可编辑 SVG (.svg)</a>`);
        if (res.csv_download_url) links.push(`<a class="btn btn-chip" style="text-decoration:none" href="${escapeHtml(res.csv_download_url)}?download=1">三列表源数据 (.csv)</a>`);
        originBox.innerHTML = `
          <div><strong>Nature 3层桑基图已生成</strong>（${escapeHtml(String(res.layers_count || 3))} 层 | ${escapeHtml(String(res.nodes_count || 0))} 节点 · ${escapeHtml(String(res.links_count || 0))} 流带）</div>
          <div class="row-actions" style="margin-top:8px">${links.join("")}</div>
        `;
      }
      exportStatus.style.color = "var(--ok)";
      exportStatus.textContent = "✅ 已生成 Nature 高级桑基图（.svg / ~644 dpi .png / 矢量 .pdf / .csv）";
      refreshOutputs();
    } catch (err) {
      exportStatus.style.color = "var(--danger)";
      exportStatus.textContent = `❌ ${err.message}`;
    }
  });

  document.getElementById("btn-send-report-to-compare")?.addEventListener("click", async () => {
    if (!parsedReportData) {
      buildStatus.style.color = "var(--danger)";
      buildStatus.textContent = "请先在上方导入 SimaPro 计算结果或加载示例。";
      return;
    }
    const res = await apiJson("/api/compare/parse", {
      method: "POST",
      body: JSON.stringify({ parsedResult: parsedReportData, existingSamples: compareSamples }),
    });
    compareSamples = res.samples || [];
    renderCompareState(res.ambiguities || []);
    document.querySelector('.nav-step[data-tab="tab-compare"]')?.click();
  });
}

function renderCompareState(ambiguities = []) {
  const badge = document.getElementById("nav-compare-badge");
  if (badge) badge.textContent = String(compareSamples.length);

  const ambBanner = document.getElementById("compare-ambiguity-banner");
  if (ambBanner) {
    if (ambiguities.length > 0) {
      ambBanner.classList.remove("hidden");
      ambBanner.innerHTML = `<strong>⚠️ 样品名歧义提醒：</strong>${ambiguities.map((a) => escapeHtml(a.message)).join("；")}`;
    } else {
      ambBanner.classList.add("hidden");
      ambBanner.innerHTML = "";
    }
  }

  const wrap = document.getElementById("compare-samples-wrap");
  const baseSel = document.getElementById("compare-baseline-select");
  const indSel = document.getElementById("compare-primary-indicator");
  if (!wrap) return;

  if (compareSamples.length === 0) {
    wrap.className = "table-wrap muted-empty";
    wrap.textContent = "请先上传样品文件或加载 3 方案教学示例。";
    if (baseSel) baseSel.innerHTML = '<option value="none">无基准（横向比较）</option>';
    if (indSel) indSel.innerHTML = '<option value="">自动优先气候变化 / GWP</option>';
    return;
  }

  const prevBase = baseSel?.value || "";
  if (baseSel) {
    baseSel.innerHTML =
      '<option value="none">无基准（横向比较）</option>' +
      compareSamples
        .map((s) => `<option value="${escapeHtml(s.sample_id)}">${escapeHtml(s.sample_name)}</option>`)
        .join("");
    if ([...baseSel.options].some((o) => o.value === prevBase)) {
      baseSel.value = prevBase;
    } else {
      baseSel.value = compareSamples[0].sample_id;
    }
  }

  const cats = [];
  const seen = new Set();
  for (const s of compareSamples) {
    for (const c of s.categories || []) {
      if (!seen.has(c)) {
        seen.add(c);
        cats.push(c);
      }
    }
  }
  if (indSel) {
    const prevInd = indSel.value || "";
    indSel.innerHTML =
      '<option value="">自动优先气候变化 / GWP</option>' +
      cats.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("");
    if ([...indSel.options].some((o) => o.value === prevInd)) indSel.value = prevInd;
  }

  wrap.className = "table-wrap";
  wrap.innerHTML = `
    <table class="compact-table">
      <thead>
        <tr>
          <th>样品/方案名</th>
          <th>来源文件 / 列</th>
          <th>功能单位</th>
          <th>系统边界</th>
          <th>LCIA 方法</th>
          <th>数据库/模型</th>
          <th>删</th>
        </tr>
      </thead>
      <tbody>
        ${compareSamples
          .map(
            (s, idx) => `
          <tr>
            <td><input class="tbl-input cmp-field" data-idx="${idx}" data-field="sample_name" value="${escapeHtml(s.sample_name)}" /></td>
            <td><span class="hint-text">${escapeHtml(s.source_file)} (${escapeHtml(s.source_column || "-")})</span></td>
            <td><input class="tbl-input cmp-field" data-idx="${idx}" data-field="functional_unit" value="${escapeHtml(s.functional_unit)}" placeholder="必填" /></td>
            <td><input class="tbl-input cmp-field" data-idx="${idx}" data-field="system_boundary" value="${escapeHtml(s.system_boundary)}" placeholder="必填" /></td>
            <td><input class="tbl-input cmp-field" data-idx="${idx}" data-field="method_name" value="${escapeHtml(s.method_name)}" placeholder="必填" /></td>
            <td><input class="tbl-input cmp-field" data-idx="${idx}" data-field="database" value="${escapeHtml([s.database, s.system_model].filter(Boolean).join(" / "))}" placeholder="库/模型" /></td>
            <td><button class="btn btn-chip btn-danger-text cmp-del" data-idx="${idx}" type="button">删</button></td>
          </tr>`
          )
          .join("")}
      </tbody>
    </table>`;

  wrap.querySelectorAll(".cmp-field").forEach((inp) => {
    inp.addEventListener("input", () => {
      const idx = Number(inp.dataset.idx);
      const field = inp.dataset.field;
      if (!compareSamples[idx]) return;
      compareSamples[idx][field] = inp.value;
    });
  });
  wrap.querySelectorAll(".cmp-del").forEach((btn) => {
    btn.addEventListener("click", () => {
      compareSamples.splice(Number(btn.dataset.idx), 1);
      renderCompareState([]);
    });
  });
}

function renderCompareAnalysisResult(res) {
  lastCompareResult = res;
  const auditWrap = document.getElementById("compare-audit-wrap");
  const audit = res.audit || {};
  if (auditWrap) {
    const statusBadge =
      audit.overall_status === "comparable"
        ? '<span class="badge-ok">通过：全部口径可比</span>'
        : audit.overall_status === "partial_comparable"
        ? '<span class="badge-warn">部分可比：已拦截冲突指标，其余指标可继续</span>'
        : '<span class="badge-err">已拦截：存在不可比关键口径</span>';
    auditWrap.innerHTML = `
      <div style="margin-bottom:8px"><strong>比较前口径核对结果：</strong>${statusBadge}</div>
      <table class="compact-table">
        <thead><tr><th>核对项</th><th>状态</th><th>说明</th></tr></thead>
        <tbody>
          ${(audit.global_checks || [])
            .map(
              (c) => `
            <tr>
              <td>${escapeHtml(c.label)}</td>
              <td><span class="badge-${c.status === "pass" ? "ok" : c.status === "blocked" ? "err" : "warn"}">${escapeHtml(c.status)}</span></td>
              <td>${escapeHtml(c.detail)}</td>
            </tr>`
            )
            .join("")}
          ${(audit.indicator_checks || [])
            .map(
              (ic) => `
            <tr>
              <td>指标：${escapeHtml(ic.category)}</td>
              <td><span class="badge-${ic.status === "comparable" ? "ok" : ic.status === "conflict_blocked" ? "err" : "warn"}">${
                ic.status === "comparable" ? "可比" : ic.status === "conflict_blocked" ? "冲突已拦截" : "含缺失值"
              }</span></td>
              <td>${escapeHtml(ic.reason)}</td>
            </tr>`
            )
            .join("")}
        </tbody>
      </table>`;
  }

  const resCard = document.getElementById("compare-results-card");
  const valsWrap = document.getElementById("compare-values-wrap");
  const figList = document.getElementById("compare-figures-list");
  if (!resCard) return;

  if (audit.overall_status === "blocked") {
    resCard.classList.add("hidden");
    return;
  }

  resCard.classList.remove("hidden");
  if (valsWrap) {
    valsWrap.innerHTML = (res.indicator_tables || [])
      .map(
        (tbl) => `
      <div style="margin-bottom:12px">
        <div style="font-weight:600;margin-bottom:4px">${escapeHtml(tbl.category)} (${escapeHtml(tbl.unit)})</div>
        <table class="three-line">
          <thead><tr><th>样品/方案</th><th class="num">数值 (${escapeHtml(tbl.unit)})</th><th class="num">绝对差 Δ</th><th class="num">相对差 (%)</th></tr></thead>
          <tbody>
            ${tbl.rows
              .map(
                (r) => `
              <tr>
                <td>${escapeHtml(r.sample_name)}${r.is_baseline ? " <strong>[基准]</strong>" : ""}</td>
                <td class="num">${r.value === null ? "缺失" : r.value}</td>
                <td class="num">${r.abs_diff === null ? "-" : Number(r.abs_diff.toPrecision(4))}</td>
                <td class="num">${
                  r.relative_diff_pct === null ? escapeHtml(r.rel_note || "-") : `${r.relative_diff_pct >= 0 ? "+" : ""}${r.relative_diff_pct.toFixed(1)}%`
                }</td>
              </tr>`
              )
              .join("")}
          </tbody>
        </table>
      </div>`
      )
      .join("");
  }

  if (figList) {
    figList.innerHTML = (res.figures || [])
      .map(
        (f, idx) => `
      <div class="svg-card">
        <div class="svg-card-head">
          <div class="row-inline">
            <strong>${escapeHtml(f.title)}</strong>
            <span class="fig-tier-badge ${f.is_exploratory_preview ? "exploratory" : "formal"}">${
              f.publication_ready ? "统一科研图" : "教学示例"
            }</span>
          </div>
          <div class="row-inline">
            <button class="btn btn-chip cmp-dl-svg" data-idx="${idx}" type="button">⬇ SVG 矢量图</button>
            <button class="btn btn-chip cmp-dl-png" data-idx="${idx}" type="button">⬇ 300 DPI PNG</button>
          </div>
        </div>
        <div class="svg-stage">${f.svg}</div>
        <div class="hint-text" style="margin-top:6px">${escapeHtml(f.caption)}</div>
      </div>`
      )
      .join("");

    figList.querySelectorAll(".cmp-dl-svg").forEach((b) => {
      b.addEventListener("click", () => {
        const f = lastCompareResult.figures[Number(b.dataset.idx)];
        const blob = new Blob([f.svg], { type: "image/svg+xml;charset=utf-8" });
        const u = URL.createObjectURL(blob);
        triggerDownloadUrl(u, f.file_name);
        setTimeout(() => URL.revokeObjectURL(u), 2000);
      });
    });
    figList.querySelectorAll(".cmp-dl-png").forEach((b) => {
      b.addEventListener("click", async () => {
        const f = lastCompareResult.figures[Number(b.dataset.idx)];
        const pngUrl = await svgToPngDataUrl(f.svg, 3);
        triggerDownloadUrl(pngUrl, f.file_name.replace(/\.svg$/i, "_300dpi.png"));
      });
    });
  }

  const csvLnk = document.getElementById("link-compare-csv");
  const jsonLnk = document.getElementById("link-compare-json");
  if (csvLnk && res.plotting_csv_download_url) {
    csvLnk.href = `${res.plotting_csv_download_url}?download=1`;
    csvLnk.classList.remove("hidden");
  }
  if (jsonLnk && res.plotting_json_download_url) {
    jsonLnk.href = `${res.plotting_json_download_url}?download=1`;
    jsonLnk.classList.remove("hidden");
  }
}

function initCompareEvents() {
  const statusEl = document.getElementById("compare-parse-status");
  const multiInput = document.getElementById("input-upload-compare-multi");
  const singleInput = document.getElementById("input-upload-compare-single");

  document.getElementById("btn-upload-compare-multi")?.addEventListener("click", () => multiInput?.click());
  multiInput?.addEventListener("change", async () => {
    const f = multiInput.files?.[0];
    if (!f) return;
    statusEl.textContent = "解析多方案对比表中...";
    try {
      const b64 = await readFileAsBase64(f);
      const res = await apiJson("/api/compare/parse", {
        method: "POST",
        body: JSON.stringify({
          files: [{ fileName: f.name, base64: b64 }],
          existingSamples: compareSamples,
          uploadMode: "multi_scenario",
        }),
      });
      compareSamples = res.samples || [];
      renderCompareState(res.ambiguities || []);
      statusEl.style.color = "var(--ok)";
      statusEl.textContent = `✅ 已载入 ${res.added_count} 个方案（共 ${compareSamples.length} 个）`;
    } catch (err) {
      statusEl.style.color = "var(--danger)";
      statusEl.textContent = `❌ ${err.message}`;
    } finally {
      multiInput.value = "";
    }
  });

  document.getElementById("btn-upload-compare-single")?.addEventListener("click", () => singleInput?.click());
  singleInput?.addEventListener("change", async () => {
    const fileList = [...(singleInput.files || [])];
    if (!fileList.length) return;
    statusEl.textContent = `正在批量解析 ${fileList.length} 份单样品文件...`;
    try {
      const filesPayload = [];
      for (const f of fileList) {
        filesPayload.push({ fileName: f.name, base64: await readFileAsBase64(f) });
      }
      const res = await apiJson("/api/compare/parse", {
        method: "POST",
        body: JSON.stringify({
          files: filesPayload,
          existingSamples: compareSamples,
          uploadMode: "single_sample_files",
        }),
      });
      compareSamples = res.samples || [];
      renderCompareState(res.ambiguities || []);
      statusEl.style.color = "var(--ok)";
      statusEl.textContent = `✅ 已载入 ${res.added_count} 个样品（共 ${compareSamples.length} 个）`;
    } catch (err) {
      statusEl.style.color = "var(--danger)";
      statusEl.textContent = `❌ ${err.message}`;
    } finally {
      singleInput.value = "";
    }
  });

  document.getElementById("btn-parse-compare-paste")?.addEventListener("click", async () => {
    const raw = document.getElementById("compare-paste-input")?.value.trim();
    if (!raw) return;
    try {
      const res = await apiJson("/api/compare/parse", {
        method: "POST",
        body: JSON.stringify({ text: raw, existingSamples: compareSamples }),
      });
      compareSamples = res.samples || [];
      renderCompareState(res.ambiguities || []);
      statusEl.style.color = "var(--ok)";
      statusEl.textContent = `✅ 已解析 ${res.added_count} 个样品`;
    } catch (err) {
      statusEl.style.color = "var(--danger)";
      statusEl.textContent = `❌ ${err.message}`;
    }
  });

  document.getElementById("btn-load-compare-demo")?.addEventListener("click", async () => {
    const res = await apiJson("/api/compare/demo");
    compareSamples = res.samples || [];
    renderCompareState([]);
    statusEl.style.color = "var(--muted)";
    statusEl.textContent = "已加载 3 方案教学示例（Baseline / Lower-carbon power / Lower firing demand）";
    document.getElementById("btn-run-compare")?.click();
  });

  document.getElementById("btn-import-compare-from-report")?.addEventListener("click", async () => {
    if (!parsedReportData) {
      statusEl.style.color = "var(--danger)";
      statusEl.textContent = "报告页尚未导入计算结果。";
      return;
    }
    const res = await apiJson("/api/compare/parse", {
      method: "POST",
      body: JSON.stringify({ parsedResult: parsedReportData, existingSamples: compareSamples }),
    });
    compareSamples = res.samples || [];
    renderCompareState(res.ambiguities || []);
    statusEl.style.color = "var(--ok)";
    statusEl.textContent = `✅ 已从报告页带入 ${res.added_count} 个样品`;
  });

  document.getElementById("btn-clear-compare")?.addEventListener("click", () => {
    compareSamples = [];
    lastCompareResult = null;
    renderCompareState([]);
    document.getElementById("compare-audit-wrap").innerHTML = "";
    document.getElementById("compare-results-card")?.classList.add("hidden");
    document.getElementById("compare-origin-box")?.classList.add("hidden");
    statusEl.textContent = "";
  });

  document.getElementById("btn-run-compare")?.addEventListener("click", async () => {
    if (!compareSamples.length) return;
    const baselineId = document.getElementById("compare-baseline-select")?.value || "none";
    const primaryInd = document.getElementById("compare-primary-indicator")?.value || "";
    const funcEquiv = Boolean(document.getElementById("compare-func-equiv")?.checked);
    const res = await apiJson("/api/compare/analyze", {
      method: "POST",
      body: JSON.stringify({
        samples: compareSamples,
        config: {
          baseline_sample_id: baselineId,
          primary_indicator: primaryInd,
          functional_equivalence: funcEquiv,
        },
      }),
    });
    renderCompareAnalysisResult(res);
  });

  document.getElementById("btn-compare-export-origin")?.addEventListener("click", async () => {
    if (!lastCompareResult?.unified_chart_snapshot) return;
    const box = document.getElementById("compare-origin-box");
    const res = await apiJson("/api/origin/export", {
      method: "POST",
      body: JSON.stringify({
        source_entry: "multi_sample",
        chart_snapshot: lastCompareResult.unified_chart_snapshot,
      }),
    });
    renderOriginResultBox(box, res);
    refreshOutputs();
  });
}

updateStatusPill();
initEvents();
initCompareEvents();
renderLciForm();
renderVerifyCalculator();
refreshLibStatus();
refreshDict();
refreshOutputs();
refreshSimaProProfile();
