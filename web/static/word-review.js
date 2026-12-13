"use strict";

const byId = (id) => document.getElementById(id);
const paper = byId("review-paper");
const view = byId("review-view");
const list = byId("review-list");
const status = byId("review-status");
const pageSize = 100;
const maxChunks = 500;
const maxChunkChars = 12000;

let analysis;
let filename;
let ranges = [];
let saved = null;
let savedRanges = "";
let undo = [];
let redo = [];
let active = null;
let editing = null;
let picking = false;
let anchor = null;
let selection = null;
let page = 0;
let marks = [];
let busy = false;

function node(tag, className, text = "") {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

function reportError(message = "") {
  const error = byId("review-error");
  error.hidden = !message;
  error.textContent = message;
}

async function request(url, options, allowMissing = false) {
  const response = await fetch(url, options);
  if (allowMissing && response.status === 404) return null;
  const result = await response.json();
  if (!response.ok) throw new Error(typeof result.detail === "string" ? result.detail : "工作台请求失败。");
  return result;
}

function rangeText([start, end]) {
  return analysis.sentences.slice(start - 1, end).map((sentence, index) =>
    (index ? sentence.separator : "") + sentence.text).join("");
}

function owners() {
  const owned = new Map();
  for (const range of ranges) {
    for (let id = range[0]; id <= range[1]; id++) owned.set(id, range);
  }
  return owned;
}

function dirty() {
  return analysis && JSON.stringify(ranges) !== savedRanges;
}

function leaveWarning(event) {
  event.preventDefault();
  event.returnValue = "";
}

function clearSelection() {
  picking = false;
  anchor = null;
  selection = null;
  editing = null;
}

function setRanges(next, record = true) {
  if (record) {
    undo.push(ranges);
    redo = [];
  }
  ranges = next;
  clearSelection();
  render();
}

function activate(id) {
  const range = owners().get(id);
  if (!picking && range) {
    active = range[0];
  } else {
    picking = true;
    if (anchor === null) {
      anchor = id;
      selection = [id, id];
    } else {
      selection = [Math.min(anchor, id), Math.max(anchor, id)];
      anchor = null;
    }
  }
  reportError();
  render();
}

function pagesInView() {
  return view.value === "layout" ? analysis.pages.length : Math.ceil(analysis.sentences.length / pageSize);
}

function showSource() {
  paper.replaceChildren();
  marks = [];
  byId("review-page").textContent = `${page + 1} / ${pagesInView()}`;
  byId("review-prev").disabled = page <= 0 || busy;
  byId("review-next").disabled = page >= pagesInView() - 1 || busy;
  if (view.value === "text") {
    const text = node("div", "review-source-text");
    for (const sentence of analysis.sentences.slice(page * pageSize, (page + 1) * pageSize)) {
      text.append(makeMark(sentence.id, "review-sentence", sentence.text, true));
    }
    paper.append(text);
    return;
  }
  const sheet = analysis.pages[page];
  const figure = node("figure", "review-image");
  const image = node("img", "");
  image.width = sheet.width;
  image.height = sheet.height;
  image.alt = `Word 原文第 ${sheet.page} 页`;
  image.src = `data:image/png;base64,${sheet.image}`;
  const overlay = node("div", "review-overlay");
  for (const item of sheet.regions ?? []) {
    for (const [index, box] of item.boxes.entries()) {
      const button = makeMark(item.sentence, "review-mark", "", index === 0);
      button.style.left = `${100 * box.left}%`;
      button.style.top = `${100 * box.top}%`;
      button.style.width = `${100 * (box.right - box.left)}%`;
      button.style.height = `${100 * (box.bottom - box.top)}%`;
      overlay.append(button);
    }
  }
  figure.append(image, overlay);
  paper.append(figure);
}

function makeMark(id, className, text, focusable) {
  const button = node("button", className, text);
  button.type = "button";
  const label = `第 ${id} 句 ${analysis.sentences[id - 1].text.slice(0, 60)}`;
  button.setAttribute("aria-label", label);
  button.title = label;
  if (!focusable) button.tabIndex = -1;
  button.addEventListener("click", () => activate(id));
  marks.push({ id, button });
  return button;
}

function locate(id) {
  if (view.value === "layout") {
    const index = analysis.pages.findIndex((sheet) => sheet.regions?.some((item) => item.sentence === id));
    if (index >= 0) page = index;
  } else {
    page = Math.floor((id - 1) / pageSize);
  }
  showSource();
  const target = marks.find((mark) => mark.id === id)?.button;
  target?.scrollIntoView({ block: "nearest" });
}

function sidebar(owned) {
  const gaps = byId("review-gaps").checked;
  const focused = list.contains(document.activeElement) ? document.activeElement.dataset.entry : null;
  const entries = [];
  if (gaps) {
    let start = null;
    for (let id = 1; id <= analysis.sentences.length + 1; id++) {
      if (id <= analysis.sentences.length && !owned.has(id)) {
        start ??= id;
      } else if (start !== null) {
        entries.push([start, id - 1]);
        start = null;
      }
    }
  } else {
    entries.push(...ranges);
  }

  list.replaceChildren();
  if (!entries.length) {
    list.append(node("li", "review-empty", gaps ? "原文已全部分片。" : "当前没有分片。可从原文选句。"));
    return;
  }
  for (const range of entries) {
    const [start, end] = range;
    const item = node("li", "");
    const button = node("button", "review-item");
    button.type = "button";
    button.dataset.entry = `${gaps}-${start}`;
    button.setAttribute("aria-pressed", String(!gaps && start === active));
    const label = start === end ? `第 ${start} 句` : `第 ${start}–${end} 句`;
    button.append(node("strong", "", gaps ? `未分片 · ${label}` : `分片 ${start} · ${label}`),
      node("span", "", gaps ? analysis.sentences[start - 1].text : rangeText(range)));
    button.addEventListener("click", () => {
      if (!gaps) {
        active = start;
        clearSelection();
      }
      locate(start);
      render();
    });
    item.append(button);
    list.append(item);
    if (focused === button.dataset.entry) button.focus({ preventScroll: true });
  }
}

function render() {
  if (!analysis) return;
  const owned = owners();
  const labeled = new Set();
  for (const { id, button } of marks) {
    const group = owned.get(id);
    const picked = Boolean(selection && id >= selection[0] && id <= selection[1]);
    const highlighted = Boolean(group && group[0] === active);
    button.dataset.gap = String(!group);
    button.dataset.active = String(highlighted);
    button.dataset.picked = String(picked);
    button.dataset.color = group ? String(group[0] % 3) : "";
    button.dataset.label = group && !labeled.has(group[0]) ? String(group[0]) : "";
    if (group) labeled.add(group[0]);
    button.setAttribute("aria-pressed", String(picking ? picked : highlighted));
    button.disabled = busy;
  }
  sidebar(owned);
  byId("review-count").textContent = `${ranges.length} 个分片 · ${analysis.sentences.length - owned.size} 句未分片`;
  byId("review-guide").textContent = picking
    ? (anchor === null && selection ? "已选定范围。可确认分片，或重新选择起止句。" : "在原文中点选起止句。选一句时可直接确认。")
    : "点击原文或右侧列表选中分片。";
  const preview = byId("review-picked");
  preview.hidden = !selection;
  preview.textContent = selection
    ? `第 ${selection[0]}–${selection[1]} 句\n${rangeText(selection).slice(0, maxChunkChars)}`
    : "";
  byId("review-pick").textContent = picking ? "取消选句" : "从原文选句";
  const confirm = byId("review-confirm");
  confirm.hidden = !picking;
  confirm.disabled = busy || !selection;
  confirm.textContent = editing === null ? "生成新分片" : "应用新范围";
  byId("review-delete").disabled = busy || picking || active === null;
  byId("review-adjust").disabled = busy || picking || active === null;
  byId("review-undo").disabled = busy || !undo.length;
  byId("review-redo").disabled = busy || !redo.length;
  byId("review-save").disabled = busy;
  byId("review-pick").disabled = busy;
  byId("review-open").disabled = busy;
  byId("review-file").disabled = busy;
  byId("review-prev").disabled = busy || page <= 0;
  byId("review-next").disabled = busy || page >= pagesInView() - 1;
  byId("review-export").hidden = !saved || dirty() || busy;
  const trace = byId("review-trace");
  trace.hidden = !saved || !saved.chunks.length || dirty() || busy;
  if (saved) trace.href = `./trace.html?review=${saved.document_id}`;
  if (dirty()) window.addEventListener("beforeunload", leaveWarning);
  else window.removeEventListener("beforeunload", leaveWarning);
}

function gotoPage(index) {
  page = index;
  paper.scrollTop = 0;
  showSource();
  render();
}

byId("review-prev").addEventListener("click", () => gotoPage(page - 1));
byId("review-next").addEventListener("click", () => gotoPage(page + 1));
view.addEventListener("change", () => gotoPage(0));
byId("review-gaps").addEventListener("change", render);
byId("review-pick").addEventListener("click", () => {
  if (picking) clearSelection();
  else picking = true;
  render();
});
byId("review-adjust").addEventListener("click", () => {
  editing = active;
  picking = true;
  selection = ranges.find(([start]) => start === active);
  render();
});
byId("review-confirm").addEventListener("click", () => {
  const [start, end] = selection;
  const remaining = ranges.filter(([first]) => first !== editing);
  if (remaining.some(([first, last]) => first <= end && last >= start)) {
    reportError("所选内容与已有分片重叠。请先删除冲突的分片，或缩小选区。");
    return;
  }
  if (remaining.length >= maxChunks || Array.from(rangeText(selection)).length > maxChunkChars) {
    reportError(`最多保存 ${maxChunks} 个分片，每片最多 ${maxChunkChars} 字。`);
    return;
  }
  active = start;
  reportError();
  setRanges([...remaining, selection].sort(([left], [right]) => left - right));
});
byId("review-delete").addEventListener("click", () => {
  const remaining = ranges.filter(([start]) => start !== active);
  active = null;
  reportError();
  setRanges(remaining);
});
byId("review-undo").addEventListener("click", () => {
  redo.push(ranges);
  active = null;
  reportError();
  setRanges(undo.pop(), false);
});
byId("review-redo").addEventListener("click", () => {
  undo.push(ranges);
  active = null;
  reportError();
  setRanges(redo.pop(), false);
});

byId("review-upload").addEventListener("submit", async (event) => {
  event.preventDefault();
  const file = byId("review-file").files[0];
  if (!file || busy || (dirty() && !window.confirm("当前修改尚未保存。打开其他文档？"))) return;
  busy = true;
  byId("review-open").disabled = true;
  byId("review-file").disabled = true;
  status.textContent = "正在拆句并定位原文。";
  reportError();
  render();
  try {
    const suffix = file.name.toLowerCase().endsWith(".doc") ? ".doc" : ".docx";
    const document = await request(`../api/semantic/analyze?suffix=${suffix}&editable=true`, {
      method: "POST", body: file,
    });
    const previous = await request(`../api/word-review/${document.document_id}`, undefined, true);
    analysis = document;
    filename = file.name;
    saved = previous;
    ranges = (saved?.chunks ?? analysis.chunks).map(({ start, end }) => [start, end]);
    savedRanges = JSON.stringify(ranges);
    active = null;
    clearSelection();
    undo = [];
    redo = [];
    byId("review-gaps").checked = false;
    byId("review-filename").textContent = filename;
    byId("review-app").hidden = false;
    view.options[0].disabled = !analysis.pages?.length;
    view.value = analysis.pages?.length ? "layout" : "text";
    gotoPage(0);
    const source = saved ? "已恢复上次保存的校对版本。" : "自动分片已就绪。";
    status.textContent = [source, analysis.layout_error].filter(Boolean).join(" ");
  } catch (error) {
    status.textContent = "";
    reportError(error.message);
  } finally {
    busy = false;
    byId("review-open").disabled = false;
    byId("review-file").disabled = false;
    render();
  }
});

byId("review-save").addEventListener("click", async () => {
  if (busy) return;
  busy = true;
  reportError();
  status.textContent = "正在保存校对结果和向量。";
  render();
  try {
    saved = await request("../api/word-review", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename, source_digest: analysis.source_digest, sentences: analysis.sentences, ranges, base_revision: saved?.revision }),
    });
    savedRanges = JSON.stringify(ranges);
    status.textContent = `已保存 ${saved.chunks.length} 个分片及其向量。`;
  } catch (error) {
    status.textContent = "";
    reportError(error.message);
  } finally {
    busy = false;
    render();
  }
});

byId("review-export").addEventListener("click", () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(saved, null, 2)], { type: "application/json" }));
  const link = node("a", "");
  link.href = url;
  link.download = filename.replace(/\.docx?$/i, "") + "-校对分片.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
