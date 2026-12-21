// Parsing and serialising cloud.dify.ai session cookies.
// Accepted login inputs: Netscape cookies.txt, a raw Cookie header, a browser
// cookie-array JSON export, or a plain { name: value } JSON object.

const REQUIRED = ["__Host-access_token", "__Host-refresh_token", "__Host-csrf_token"]

export function cookieHeader(cookies) {
  return Object.entries(cookies ?? {})
    .filter(([name, value]) => name && typeof value === "string" && value !== "")
    .map(([name, value]) => `${name}=${value}`)
    .join("; ")
}

function validate(cookies) {
  const missing = REQUIRED.filter((name) => !cookies[name])
  if (missing.length) {
    return {
      error: `缺少必要 cookie：${missing.join(", ")}。請從 cloud.dify.ai 匯入完整 cookies（Netscape cookies.txt、Cookie 標頭或 JSON 皆可）。`,
    }
  }
  return { cookies }
}

export function parseCookieInput(input) {
  if (typeof input !== "string" || !input.trim()) return { error: "請貼上 cloud.dify.ai 的 cookies。" }
  const text = input.trim()

  if (text.startsWith("{") || text.startsWith("[")) {
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      return { error: `JSON cookies 解析失敗：${error?.message ?? error}` }
    }
    const cookies = {}
    const add = (name, value) => {
      if (typeof name === "string" && name && typeof value === "string") cookies[name] = value
    }
    const addArray = (list) => {
      for (const item of list ?? []) {
        if (!item || typeof item.name !== "string") continue
        if (item.domain && !/dify\.ai$/i.test(String(item.domain).replace(/^\./, ""))) continue
        add(item.name, String(item.value ?? ""))
      }
    }
    if (Array.isArray(parsed)) addArray(parsed)
    else if (Array.isArray(parsed?.cookies)) addArray(parsed.cookies)
    else if (parsed?.cookies && typeof parsed.cookies === "object") {
      for (const [name, value] of Object.entries(parsed.cookies)) {
        if (typeof value === "string") add(name, value)
        else if (value && typeof value.value === "string") add(name, value.value)
      }
    } else if (parsed && typeof parsed === "object") {
      for (const [name, value] of Object.entries(parsed)) {
        if (typeof value === "string") add(name, value)
        else if (value && typeof value.value === "string") add(name, value.value)
      }
    }
    return validate(cookies)
  }

  const lines = text.split(/\r?\n/)
  const tabbed = lines.some((line) => line.replace(/^#HttpOnly_/, "").split("\t").length >= 7)
  if (tabbed) {
    const cookies = {}
    for (let line of lines) {
      if (!line.trim()) continue
      const httpOnly = line.startsWith("#HttpOnly_")
      if (line.startsWith("#") && !httpOnly) continue
      if (httpOnly) line = line.slice(9)
      const fields = line.split("\t")
      if (fields.length < 7) continue
      const domain = fields[0]
      if (domain && !/dify\.ai$/i.test(domain.replace(/^\./, ""))) continue
      const name = fields[5]
      const value = fields.slice(6).join("\t")
      if (name) cookies[name] = value
    }
    return validate(cookies)
  }

  const raw = text.replace(/^cookie:\s*/i, "")
  const cookies = {}
  for (const part of raw.split(";")) {
    const index = part.indexOf("=")
    if (index <= 0) continue
    const name = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (name) cookies[name] = value
  }
  return validate(cookies)
}

// Read rotated Set-Cookie cookies. Handles both fetch's getSetCookie() and a
// combined header, and drops cookies explicitly expired with Max-Age=0.
export function readSetCookies(headers) {
  const updates = {}
  const clears = []
  const list = typeof headers?.getSetCookie === "function" ? headers.getSetCookie() : null
  if (list) {
    for (const line of list) applySetCookie(String(line), updates, clears)
    return { updates, clears }
  }
  const combined = headers?.get?.("set-cookie") ?? ""
  // The cookies Dify sets are opaque tokens without commas or semicolons;
  // match each name=value pair across a combined header.
  for (const match of combined.matchAll(/(?:^|,\s*)([A-Za-z0-9_.-]+)=([^;,\s]*)/g)) {
    const name = match[1]
    const value = match[2]
    if (value) updates[name] = value
    else clears.push(name)
  }
  return { updates, clears }
}

function applySetCookie(line, updates, clears) {
  const parts = line.split(";")
  const first = parts[0] ?? ""
  const index = first.indexOf("=")
  if (index <= 0) return
  const name = first.slice(0, index).trim()
  const value = first.slice(index + 1).trim()
  const expired = parts.slice(1).some((attr) => {
    const [k, v] = attr.trim().split("=")
    const key = String(k).toLowerCase()
    if (key === "max-age") return Number(v) <= 0
    if (key === "expires") {
      const at = Date.parse(v)
      return Number.isFinite(at) && at <= Date.now()
    }
    return false
  })
  if (expired || value === "") clears.push(name)
  else updates[name] = value
}

export function applyCookieUpdates(cookies, { updates, clears }) {
  const next = { ...(cookies ?? {}) }
  for (const name of clears) delete next[name]
  for (const [name, value] of Object.entries(updates ?? {})) next[name] = value
  return next
}

export function jwtExpMs(token) {
  try {
    const parts = String(token).split(".")
    if (parts.length !== 3) return 0
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/")
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4)
    const json = typeof Buffer !== "undefined" ? Buffer.from(padded, "base64").toString("utf8") : atob(padded)
    const payload = JSON.parse(json)
    const exp = Number(payload?.exp)
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
  } catch {
    return 0
  }
}

export function accessExpiresAt(cookies) {
  return jwtExpMs(cookies?.["__Host-access_token"]) || jwtExpMs(cookies?.["__Host-csrf_token"]) || 0
}

export function parseAuthCookies(auth) {
  if (!auth) return null
  if (auth.access) {
    try {
      const parsed = JSON.parse(auth.access)
      if (parsed?.cookies && typeof parsed.cookies === "object" && !Array.isArray(parsed.cookies)) return parsed.cookies
    } catch {}
    if (typeof auth.access === "string" && auth.access.includes("=")) {
      const parsed = parseCookieInput(auth.access)
      if (parsed.cookies) return parsed.cookies
    }
  }
  if (auth.key) {
    const parsed = parseCookieInput(String(auth.key))
    if (parsed.cookies) return parsed.cookies
  }
  if (auth.metadata?.cookies && typeof auth.metadata.cookies === "object") return auth.metadata.cookies
  return null
}

export { REQUIRED }
