# Docling 文档转换工作台

工作台复用 Docling Serve 的异步文件转换接口。将本地文档拖到页面，设置 OCR 和表格识别，再预览或下载 Markdown 与 JSON。

## 启动

在仓库根目录运行。下面的命令使用已安装 Docling Serve 的 Conda 环境。

```bash
conda activate docling-serve
DOCLING_DEVICE=cpu DOCLING_SERVE_ENABLE_REMOTE_SERVICES=false \
  python -m uvicorn web.serve:create_workspace --factory --host 127.0.0.1 --port 5002
```

用浏览器打开 <http://127.0.0.1:5002/workspace/>。

## 转换状态

页面显示排队、转换、结果读取和完成状态，以及已用时间。Docling Serve 的接口提供文档级状态和计数。停止等待会暂停网页查询，可用「继续查看进度」恢复查询。

## OCR 原图对照

在 `docling-serve` 环境中装好 RapidOCR、PyTorch 和 `pypdfium2`，然后下载本地模型。

```bash
docling-tools models download rapidocr --rapidocr-backend-lang torch:ch \
  -o "$HOME/.cache/docling/models"
```

按「启动」中的命令启动工作台，点击顶部的「OCR 对照」，或打开 <http://127.0.0.1:5002/workspace/ocr.html>。如果同一个工作台启动在 `5003`，将链接端口改为 `5003`。模型保存在其他目录时，启动前将 `DOCLING_WEB_OCR_ARTIFACTS_DIR` 设为包含 `RapidOcr` 子目录的路径。

选择或拖入不超过 20 MB 的 PNG、JPEG、WebP 或 PDF 文件，页面会识别第一页。左侧显示原图和识别框，右侧显示识别文字。点击任一侧可选中并定位另一侧的对应区域。PDF 可以翻页逐页识别。点击「复制所选」复制当前条目，未选择时可复制本页文字。

右侧默认使用「按语义合并」。页面结合标点、行距和对齐判断跨行续句。配置 `DOCLING_WEB_EMBEDDING_DIR` 后，位置上可能相连的行还会用 Word 分片的本地模型比较语义。一个合并条目可对应多个原始识别框。切换「逐行显示」可以核对 OCR 原始行。

HTTP 接口 `POST /api/ocr/page?page=1` 接收文件的二进制请求体。返回的 `lines` 包含 OCR 原始行，每行含 `left`、`top`、`right` 和 `bottom`，坐标以预览左上角为原点，并按图像宽高归一化到 `0` 到 `1`。合并后的 `segments` 包含 `text` 和从零开始的原始行索引 `line_indexes`。

### OCR 分片校对

在 [OCR 对照页](http://127.0.0.1:5003/workspace/ocr.html) 上传图片或 PDF。校对按页保存，需要配置本地向量模型和 `qdrant-client>=1.10,<2`。

1. 点击原图的识别框或右侧文字，再点「删除选中分片」。虚线框表示尚未分片的文字。
2. 点击「多选识别框」，点选同页任意多个框，再点一次可以取消。预览按 OCR 阅读顺序排列。点击「生成新分片」后，选中的框会移入新分片，其余框留在原分片。可撤销或重做。
3. 点击「保存本页校对」后再翻页。再次打开原文件可恢复校对结果。原页、识别框、校对版本和本地 Qdrant 索引保存在 `DOCLING_WEB_TRACE_INDEX_DIR` 下的 `ocr-review/`。同一模型下复用内容相同的向量，每片最多 2400 字。
4. 点击「用校对证据溯源」，添加文书即可比对。也可在溯源页选择原文件或本页校对 JSON。单页校对直接使用已保存的索引。多页或多文件按页读取校对结果，再按整批证据建立检索索引。耗时对比里的即时计算仍按需计算证据向量。

API 使用 `POST /api/ocr/review` 保存。从识别页响应中取 `source_digest`、`page`、`page_count`、`width`、`height`、`image` 和 `lines`，加上文件名 `filename` 与识别框分组 `groups`。例如 `[[0,2],[3]]` 将第 1、3 框合并，第 4 框独立，第 2 框留空。更新时传入上次保存的 `base_revision`。通过 `GET /api/ocr/review/{document_id}` 获取当前版本。溯源接口可用 `ocr_review: {document_id, revision}` 代替 `evidence`，支持同时传入 Word 校对引用 `review`。

## 文书溯源

在同一工作台顶部打开「文书溯源」，或访问 <http://127.0.0.1:5003/workspace/trace.html>。上传一份 Word、语义分片 JSON 或纯文本作为文书。证据可多选图片、PDF、OCR JSON、Markdown 或纯文本，然后点击「开始比对」。OCR 对照页的「下载本页 JSON」会导出文字、原页和对应的识别框。

选择左侧条目，可查看右侧的证据原文、文件名和页码或行号。直接匹配的文字标为「原文命中」，语义相似或出现数字、否定表述差异时标为「待核对」。匹配结果用于定位和复核证据。导入 OCR 页 JSON 或证据原件时，可在预览中查看对应的识别框。导入 Markdown 或文本时，使用原文件的行号回查。

每次最多处理 500 条文书、3500 条证据文本和 30 页原图。原始 Word、图片和 PDF 单个文件最大 20 MB。解析结果文件单个最大 96 MB。较大的证据 PDF 可以先导出 OCR 解析文本再导入。Markdown 里的内嵌图片会在导入时略过。配置 `DOCLING_WEB_EMBEDDING_DIR` 后，页面会用本机语义模型查找需要人工核对的候选段落。

### 对比即时检索和持久化索引

先在工作台使用的 Python 环境安装 `qdrant-client>=1.10,<2`，配置 `DOCLING_WEB_EMBEDDING_DIR` 后重新启动工作台。在文书溯源页点击「对比检索耗时」。原有的「开始比对」继续运行即时检索。

首次比对会把证据分片的向量、原文、出处和识别框坐标写入本机 Qdrant。默认目录是 `~/.cache/docling/trace-qdrant`，可用 `DOCLING_WEB_TRACE_INDEX_DIR` 修改。再次导入同一批证据时，即使更换文书或重启工作台，也会复用已保存的证据向量。证据分片、出处或模型文件变化后会使用单独的索引。

页面分别显示即时检索、Qdrant 查询和索引准备的耗时，以及各阶段新算的向量数量。可切换两种结果并筛选「有差异」的条目。两种方式使用同一模型、同一套文字匹配和数字核对规则。此比较使用 Qdrant 的精确向量查询，主要观察持久化与复用的差异。

### 对比纯向量与 BM25 混合排序

使用相同的 Qdrant 和模型配置，导入文书与 OCR 证据后点击「对比向量与混合排序」。选择一条文书分片，即可并排查看纯向量与混合检索各自排在前五的证据。列表会标记升降或新进入前五的证据。「有差异」筛选出前五名单或顺序有变化的文书分片。点击任一侧的证据可查看出处，有原图和识别坐标时会定位对应的识别框。

两种排序使用同一批 OCR 分片和同一份持久化向量索引。BM25 每次对比时在内存建立索引，中文按相邻双字切分，英文与数字保留完整词项。混合检索从向量和 BM25 各取最多 25 条候选，通过倒数排名融合（RRF，`k=60`）重新排序。该视图展示检索结果，证据仍需结合原文核对。

API 为 `POST /api/trace/ranking`，使用与 `/api/trace/compare` 相同的 `statements` 和 `evidence` 请求字段。每条文书分片返回 `vector`、`hybrid` 和 `changed`，其中 `evidence_index` 指向原始请求中的证据分片。

## Word 文档语义分片

工作台顶部的「语义分片」打开 `/workspace/semantic.html`。上传 Word 并处理后，默认显示带分片框的 Word 页面。跨页的同一分片使用相同编号。可切换到分片文本、句子框和正文，并下载 Markdown 或 JSON。

### 准备本地模型

在仓库根目录激活 `docling-serve` 环境，再下载本地模型。网页、Python 函数和 HTTP API 都使用同一份模型。

```bash
conda activate docling-serve
hf download intfloat/multilingual-e5-small \
  --revision 614241f622f53c4eeff9890bdc4f31cfecc418b3 \
  --include config.json tokenizer_config.json tokenizer.json model.safetensors \
  --local-dir "$HOME/.cache/docling-web/multilingual-e5-small"
```

### 打开网页

启动工作台。`DOCLING_WEB_ENABLE_WORD_LAYOUT=1` 启用原版式预览，需要本机安装 LibreOffice 和 Python 包 `pypdfium2`。`DOCLING_WEB_ENABLE_LEGACY_WORD=1` 启用旧版 `.doc` 转换。原版式在本机渲染，分页和字形取决于 LibreOffice 与本机字体。请给 LibreOffice 配置文档语言所需的字体。单独的无界面 LibreOffice 可通过 `FONTCONFIG_FILE` 指定字体配置。

```bash
DOCLING_WEB_EMBEDDING_DIR="$HOME/.cache/docling-web/multilingual-e5-small" \
  DOCLING_WEB_ENABLE_LEGACY_WORD=1 \
  DOCLING_WEB_ENABLE_WORD_LAYOUT=1 \
  DOCLING_DEVICE=cpu DOCLING_SERVE_ENABLE_REMOTE_SERVICES=false \
  DOCLING_SERVE_LOAD_MODELS_AT_BOOT=false \
  python -m uvicorn web.serve:create_workspace --factory --host 127.0.0.1 --port 5003
```

打开 <http://127.0.0.1:5003/workspace/semantic.html>，选择或拖入不超过 20 MB 的 Word 文档，再点击「开始拆句与合并」。文档内容和向量计算留在本机。Word 正文处理不包含图片 OCR。

原版式预览最多支持 30 页。渲染失败或无法在页面上定位每个分片时，页面提示原因，并显示文本结果。

相似度阈值默认为 `0.84`，分片字符上限默认为 `600`。每个候选句会与上一句和当前分片的平均向量比较。段落之间可以合并，章节边界和表格会结束当前分片。超长单句和表格保留在独立分片中。模型在计算单句向量时最多读取 512 个 token，导出的原文保留完整内容。

### 用 Python 函数获得相同分片

从仓库根目录运行以下代码，将 `document.docx` 改为你的文件路径。纯文本分片可以直接调用函数，无需启动网页服务。旧版 `.doc` 文件需将 `allow_legacy` 设为 `True`，并安装 LibreOffice。

```python
from dataclasses import asdict
from pathlib import Path

from web.semantic import analyze, get_encoder, merge_sentences, read_word

source = Path("document.docx")
model_dir = Path.home() / ".cache" / "docling-web" / "multilingual-e5-small"

document = read_word(
    source.read_bytes(), suffix=source.suffix.lower(), allow_legacy=False
)
sentences = analyze(document)
vectors = get_encoder(model_dir).encode(sentences)
chunks = merge_sentences(sentences, vectors, threshold=0.84, max_chars=600)

for chunk in chunks:
    print(asdict(chunk))
```

`sentences` 包含拆出的语句和原文编号。每个 `chunk` 包含 `id`、`text`、`headings`、`start` 和 `end`。`start` 和 `end` 都包含在该分片的原文编号范围内。

### 用 HTTP API 获得相同分片

按「打开网页」中的命令启动服务。用 `POST /api/semantic/analyze`，把文件以二进制请求体发送。将 `suffix` 改为文件的实际扩展名。支持 `.docx` 和已启用旧版转换时的 `.doc`。

```bash
curl --fail-with-body --noproxy 127.0.0.1 \
  -H 'Content-Type: application/octet-stream' \
  --data-binary '@document.docx' \
  'http://127.0.0.1:5003/api/semantic/analyze?suffix=.docx&threshold=0.84&max_chars=600' \
  -o chunks.json
```

返回的 `sentences` 是拆句结果，`chunks` 是合并结果。要与网页得到相同的语义分片，请使用相同的输入文件、模型、`threshold` 和 `max_chars`。

要同时取得网页使用的带框页面，在 URL 末尾加上 `&include_layout=true`，并在启动服务时启用 `DOCLING_WEB_ENABLE_WORD_LAYOUT=1`。成功时，`pages` 中每项包含页码 `page`、图片尺寸 `width` 和 `height`、页内分片编号 `chunks`，以及 Base64 编码的 PNG `image`。渲染或定位失败时，`layout_error` 说明原因，文本分片仍会返回。

## Word 分片校对

在工作台顶部打开「Word 分片校对」，或访问 <http://127.0.0.1:5003/workspace/word-review.html>。沿用语义分片的本地模型、Word 预览配置和溯源页的 `qdrant-client>=1.10,<2` 依赖。

1. 上传 Word 并点击「打开文档」。第一次打开使用自动分片。再次上传原文件可恢复上次保存的校对结果。
2. 在原文或右侧列表选中分片，点击「删除选中分片」或「调整选中分片」。也可点击「从原文选句」，依次点选起止句，预览后生成新分片。选择范围可跨段、跨页。启用「仅看未分片」可定位待补的语句。原版式无法定位时可切换到「原文句子」。
3. 点击「保存校对结果」。同一模型下复用正文相同的分片向量，只计算新增或修改的正文。每次保存最多 500 个分片，每片最多 12,000 字。模型更换后，重新保存即可为当前分片建立新向量。
4. 点击「用校对结果溯源」，再添加 OCR 证据。也可下载校对 JSON 后在同一工作台的文书溯源页导入。三种检索方式都读取保存版本的分片和文书向量。旧版本的 JSON 需更新后再导入。

校对版本文件和本地 Qdrant 数据保存在 `DOCLING_WEB_TRACE_INDEX_DIR` 下的 `word-review/`，默认位于 `~/.cache/docling/trace-qdrant/word-review/`。JSON 记录分片正文、句子范围、文档编号和版本；向量保存在本地 Qdrant。

API 使用 `POST /api/semantic/analyze?suffix=.docx&editable=true` 解析 Word。随后向 `POST /api/word-review` 提交 `filename`、返回的 `source_digest` 和 `sentences`、起止句编号数组 `ranges`，以及已有的 `base_revision`。`GET /api/word-review/{document_id}` 读取当前保存版本。溯源的三个接口可用 `review: {document_id, revision}` 代替 `statements`，`evidence` 字段用法不变。

### 测试

从仓库根目录运行 `python -m unittest web.test_semantic web.test_word_layout` 可以验证拆句、合并、Word 文档提取和页面标注。
