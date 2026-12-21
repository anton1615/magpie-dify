# magpie-dify

> **Prototype / experimental (0.1.0)** — 這是研究與個人 sandbox 用的 prototype plugin，不是 production-ready 的 Dify client，也不是 Dify 官方 API。使用 Console session cookies 反代個人 workspace 可能違反 Dify 服務條款並導致帳號停權；cookies 等同完整帳號權限，請只在自己的 magpie host 使用，不要拿去多帳號池化或轉賣。尚未發佈到 npm；請從本 repo 原始碼安裝。

把 Dify Cloud（`cloud.dify.ai`）sandbox workspace 的 trial AI credits 接進 [magpie](https://github.com/magpie-community/plugins) 的 provider plugin：用 Dify Console session cookies 登入，以 OpenAI-compatible `/chat/completions` 暴露 workspace 的 23 個模型，支援串流、usage 卡片與**模擬** tool calls（非原生 function calling）。

## 為什麼要繞一層

實際 probe `cloud.dify.ai`（2026-12-21）與 Dify 1.21 原始碼的結論：

| 路徑 | 能不能帶 caller tools / 指定模型 | 結論 |
|---|---|---|
| Dify Service API `POST /v1/chat-messages`（app API key） | 不行。只吃 `inputs`、`query`、`files`、`conversation_id`；`model_config` 只在 debug 模式可覆寫，`tools` 會被忽略 | 只適合固定 app config |
| Dify Console debug `POST /console/api/apps/<app_id>/chat-messages`（cookies + `X-CSRF-Token`） | 可以。`model_config` 覆寫只允許 `InvokeFrom.DEBUGGER`，每次都完整驗證並取代 app 存的設定；`pre_prompt`、`prompt_type`、`completion_params`、模型都可逐次指定 | **本 plugin 採用這條** |
| Dify Agent / Agent App tools | 可以設 server-side tools，但只能引用 Dify 自己註冊的 provider（builtin/api/workflow/mcp），不是 caller 傳的 raw OpenAI tool schema | 不適合通用 agent tools |
| Dify OpenAI-compatible endpoint | 官方沒有 `/v1/chat/completions`；`oaicomp_dify_app` 外掛也只是包 app，不支援 caller tools | 不存在原生答案 |

所以 plugin 做兩件事：

1. 管理一個 Dify chat app（名稱 `magpie-dify`，沒有就建立，最多佔 workspace 5 個 app 裡的 1 個）與 console session cookies。
2. 把 OpenAI `/chat/completions` 轉成 Console debug 的 `model_config` 請求。**有 tools 時**把 messages 攤平成 transcript、把 tools JSON 塞進 `pre_prompt`，要求模型輸出一個 strict JSON wrapper（`type: "text" | "tool_calls"`、`content`、`tool_calls[]`），再翻譯回 OpenAI `tool_calls`。

## 已驗證的 live 行為（2026-12-21）

- Workspace：`sandbox` plan，trial credits `200` 一次用完、不重置（`next_credit_reset_date: 0`）；credits 由 OpenAI / Gemini / Tongyi 共用。`app_runs` 上限 `500`、`api_rate_limit` `5000`（此 workspace 的 reset 在 2027-01）。
- `usage` 端點 `GET /console/api/workspaces/current/model-providers/credits` 回傳：
  `pool_type: trial`、`quota_limit: 200`、`quota_used`、`remaining_credits`、`is_unlimited`、`is_exhausted`。
- 每次 Console debug LLM invocation 扣 1 credit（實測 `gpt-6-luna`、`gpt-4o-mini`、`gemini-3.5-flash-lite` 各扣 1；不同模型定價見 Dify pricing 表，可能 1/5/10 倍）。Console debug 內建 `auto_generate_name=false`，不會多扣命名那次。
- 實測可用：`gpt-6-luna`、`gpt-4o-mini`、`gpt-4.1`、`gemini-3.5-flash-lite` 等 OpenAI/Gemini 模型。
- **Tongyi 11 個模型目前在這 workspace 全部回 `completion_request_error` / `Incorrect API key provided`**（Dify 上游 provider 設定問題；失敗請求不扣 credits）。Catalog 仍列出它們，上游修好或自行配置 Tongyi key 後可直接用。
- Cookies：`__Host-access_token`（JWT，TTL 約 30 分鐘）、`__Host-csrf_token`（JWT，同 TTL）、`__Host-refresh_token`（約 30 天）。`POST /console/api/refresh-token`（帶 `X-CSRF-Token` 與 Cookie）會**同時輪替三個 cookies**，refresh token 輪替後舊值失效，所以 plugin 每次 refresh 都必須透過 `client.auth.set` 寫回；refresh 並發以單一 promise 序列化，401 會自動 refresh 後重試一次。
- 實跑 `probe/live-smoke.mjs`：
  - authorize 成功找到/建立 app；refresh 三個 cookies 全部輪替且 `client.auth.set` 寫回；usage 顯示 `credits / app runs / API requests`。
  - 非串流 `gpt-4o-mini` 回 `Pong.` + Dify usage。
  - `gpt-6-luna` 兩輪 tool：第 1 輪回 `tool_calls`（`get_weather({"city":"Taipei"})`），第 2 輪帶 tool result 後回 text `It’s currently sunny in Taipei, with a temperature of 25°C.`、`finish_reason=stop`。
  - 串流 `gemini-3.5-flash-lite` 回 `1 2 3`、usage chunk 與 `[DONE]`。
  - 4 次 LLM 呼叫共扣 4 credits（例如 `159 -> 155`）。

## 支援的模型（23）

Catalog 快照在 `probe/catalog-snapshot.json`，由 `scripts/build-catalog.mjs` 產生 `src/catalog.mjs`。全部 `attachment: false`、input/output text-only（反代不轉圖片）。

| Family | Models（context / output tokens） | Tools | Reasoning 對應 |
|---|---|---|---|
| OpenAI | `gpt-6-luna`、`gpt-5.6-luna`（1,050,000 / 128,000）；`gpt-5.4-mini`、`gpt-5.2`、`gpt-5.1`（400,000 / 128,000）；`gpt-4.1`、`gpt-4.1-mini-2025-04-14`（1,047,576 / 32,768）；`gpt-4o-mini`、`gpt-4o-mini-2024-07-18`（128,000 / 16,384） | 全部 true | `reasoning_effort` 直接透傳（`none/low/medium/high/xhigh/max`，視模型規則） |
| Gemini | `gemini-3.5-flash-lite`、`gemini-3.1-flash-lite`、`gemini-3-flash-preview`（1,048,576 / 65,536） | 全部 true | `reasoning_effort` 映射 `thinking_level`（Minimal/Low/Medium/High）；`max_output_tokens` 對應 `max_tokens` |
| Tongyi | `qwen3.7-max`、`qwen3.7-plus`（1,000,000 / 131,072）；`qwen3.6-plus`、`qwen3.6-flash`、`qwen3.5-plus`、`qwen3.5-flash`（1,000,000 / 65,536）；`qwen3-vl-plus`（262,144 / 32,768，無 tool-call 特性）；`qwen-plus-latest`、`qwen-plus`（1,000,000 / 32,768）；`qwen-max`（32,768 / 8,192）；`qwen-flash`（1,000,000 / 32,768） | 除 `qwen3-vl-plus` 外 true（但目前 Tongyi provider 全部上游 400） | `reasoning_effort` 非 `none` → `enable_thinking: true`、`none` → `false` |

Provider/model 對應與每個模型可接受的 completion params 都來自 live `parameter-rules` API。`response_format` 對應：

- OpenAI（及有 `response_format` + `json_schema` 的 Tongyi 3.7）：`response_format: "json_schema"` + `json_schema: "<JSON string>"`。
- Gemini：只送 `json_schema`（Gemini provider 的 parameter rules 沒有 `response_format`，實測單送 `json_schema` 可正常回 strict wrapper JSON）。
- 沒有 `json_schema` param 的 Tongyi（3.6/3.5/vl/plus/max/flash）：fallback `response_format: "json_object"`，schema 放在 prompt 裡。
- 非 tool 請求若 client 帶 `response_format`：支援的模型照傳；Gemini 的 `json_object` 改成 prompt 指示；模型不支援 `json_schema` 時回 400。

## Tool call 模擬細節

有 `tools` 且 `tool_choice !== "none"` 時，`pre_prompt` 包含：

- caller 的 system/developer 訊息；
- 呼叫規則、tool list JSON（name/description/parameters）與 wrapper JSON Schema；
- `tool_choice` 規則（`required`、指定 tool name、或 auto）。

Messages 攤平格式（query）：

```text
[user]
...
[assistant]
[assistant tool calls]
- get_weather({"city":"Taipei"}) id=call_1
[tool result name=get_weather id=call_1]
{"temperature_c":25,"condition":"sunny"}
[user]
...
```

Wrapper schema（strict，所有 object `additionalProperties:false`）：

```json
{
  "type": "object",
  "properties": {
    "type": { "type": "string", "enum": ["text", "tool_calls"] },
    "content": { "type": "string" },
    "tool_calls": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "id": { "type": "string" },
          "name": { "type": "string" },
          "arguments": { "type": "string" }
        },
        "required": ["id", "name", "arguments"],
        "additionalProperties": false
      }
    }
  },
  "required": ["type", "content", "tool_calls"],
  "additionalProperties": false
}
```

模型回 `tool_calls` → 轉成 OpenAI `message.tool_calls`（`finish_reason: "tool_calls"`）；回 `text` → 普通 message（`finish_reason: "stop"`）。Tool 模式會等 Dify 完整回覆（上游仍用 streaming 避免 edge timeout），所以 `stream: true` 時是 buffer 後一次送出 OpenAI SSE chunks；非 tool 的串流則是逐 token 轉發。JSON 解析失敗時 fallback 把原文當 text，不額外重試扣 credit。

Prompt 明確要求：已經有 `[tool result]` 時要用結果回 `text`，不要重複同一個 call（第一版沒有這句時 `gpt-6-luna` 第二輪會再 call 一次，加上後 live 驗證回 text）。

## 限制與風險

- **ToS / 帳號風險**：用 console cookies 與 debug 端點對外提供模型額度，可能違反 Dify 條款並導致 sandbox/帳號停權。這份 plugin 是為自己的 sandbox workspace 試驗；不要拿來多帳號池化或轉賣。
- **一次性的 200 credits**：sandbox trial credits 不重置；用完後 Dify 會回 quota 類錯誤（plugin 映射成 429 `quota_exceeded`）。`app_runs` 500、workspace 50 req/min 也可能先到。
- **Cookie 保管**：`__Host-refresh_token` 30 天有效且會輪替；plugin 在 refresh 後立即 `client.auth.set` 寫回，若 process 在輪替後、寫回前死掉，舊 refresh token 已失效，需要重新貼 cookies。`client.auth.set` 失敗會 log 到 stderr 但繼續用記憶體的新 cookies。
- **工具是模擬的**：不是 provider 原生 function calling，模型可能不遵守 wrapper（fallback 成文字）、會多花 prompt tokens，工具參數驗證由 caller agent 做。
- **圖片/檔案不支援**：`attachment:false`；multimodal content 裡的 `image_url` 會被換成 `[image omitted: magpie-dify only forwards text]`。
- **不支援 stop sequences**：Dify 這些 provider 的 parameter rules 沒有 `stop`；`seed`/`top_k` 只在模型支援時傳。
- **`reasoning_content` 不另外輸出**：Dify `message_end.metadata.reasoning` 可能有推理摘要，但目前只回正文與 usage；`reasoning_effort` 已映射到 OpenAI `reasoning_effort` / Gemini `thinking_level` / Tongyi `enable_thinking`。
- **多帳號**：`auth.single=false`，每個 Dify 帳號各自 cookie/app；`maxConcurrency: 1`，避免 trial credits 與 50 rpm 打架。
- **Console debug 會留下 app run 紀錄**：每次請求會在 `magpie-dify` app 產生一筆 debug 執行紀錄（`app_runs` 計數增加），用完 500 會受該 workspace quota 限制。
- **`model_config` 是整份取代**：plugin 每次都送完整的 `model_config`；若 Dify 改 validation/prompt 結構需更新。

## 檔案結構

```tree
dify/
  index.mjs                 # magpie plugin: config/provider/auth(loader, usage)
  src/
    catalog.mjs             # generated 23-model catalog + rows
    cookies.mjs             # Netscape/Cookie header/JSON parser, Set-Cookie/JWT helpers
    dify.mjs                # console client: refresh, 401 retry, app ensure, SSE chat, usage APIs
    prompt.mjs              # message flattening, tool wrapper schema/prompt, param mapping
    openai.mjs              # OpenAI completion / SSE responses
  probe/
    catalog-snapshot.json   # captured live model/rules metadata
    catalog-probe.mjs       # refresh snapshot (0 credits)
    live-smoke.mjs          # live acceptance (spends 4 credits)
  scripts/build-catalog.mjs # regenerate src/catalog.mjs from snapshot
  tests/                    # bun unit tests (mocked fetch)
  package.json
```

## 安裝與登入

從 GitHub repo 安裝（需要 Bun，magpie 本身會用/下載 Bun；這個 package 用 `bun test` 驗證過）：

```bash
git clone https://github.com/anton1615/magpie-dify.git
cd magpie-dify
bun test
magpie plugin add github:anton1615/magpie-dify
# 或從本機 clone 安裝：
# magpie plugin add ./
```

在 magpie UI 新增 provider **Dify Cloud** → 登入 → 貼上 cookies。接受三種格式：

1. **Netscape `cookies.txt`**（curl jar / 瀏覽器擴充套件匯出，推薦；包含 `#HttpOnly_cloud.dify.ai` 行）；
2. **Cookie header**：`__Host-access_token=...; __Host-refresh_token=...; __Host-csrf_token=...`；
3. **JSON**：`{ "__Host-access_token": "...", ... }` 或瀏覽器 cookie array JSON（`[{name,value,domain}]`）。

必須有 `__Host-access_token`、`__Host-refresh_token`、`__Host-csrf_token`。authorize 會打 `/console/api/account/profile` 驗證，並尋找/建立名為 `magpie-dify` 的 chat app；建立 app 不扣 credits。Plugin 不儲存任何檔案，只透過 magpie 的 `plugin-auth.json` 儲存 auth 記錄（access 內是 cookies JSON）。

`.env` / CLI 不需要 Dify API key；模型在 magpie 的名稱是 `dify/<model>`（例如 `dify/gpt-6-luna`、`dify/gemini-3.5-flash-lite`）。

## 開發/驗證指令

```bash
git clone https://github.com/anton1615/magpie-dify.git
cd magpie-dify

# 單元測試（mock fetch，不會連網、不扣 credits）
bun test                                   # 39 pass

# 選用：重抓模型與 parameter rules（0 credits）
DIFY_STATE_FILE=/tmp/magpie-dify-state.json bun probe/catalog-probe.mjs --write
node scripts/build-catalog.mjs

# Live acceptance（會輪替一次 cookies + 打 4 次 LLM = 4 credits）
DIFY_COOKIE_FILE=/tmp/dify_cookie_refreshed.txt \
DIFY_STATE_FILE=/tmp/magpie-dify-state.json \
bun probe/live-smoke.mjs
```

`probe/live-smoke.mjs` 需要 `DIFY_COOKIE_FILE`（raw Cookie header）或 `DIFY_COOKIES`；輪替後的 auth JSON 只寫到 `DIFY_STATE_FILE`（mode `0600`），不印出 cookie 值。若 cookies 已過期，先用瀏覽器重新匯出，或把 `DIFY_STATE_FILE` 的 `access` 內 cookies 轉回 Cookie header。
