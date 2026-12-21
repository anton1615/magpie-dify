import { describe, expect, test } from "bun:test"
import {
  accessExpiresAt,
  applyCookieUpdates,
  cookieHeader,
  jwtExpMs,
  parseAuthCookies,
  parseCookieInput,
  readSetCookies,
} from "../src/cookies.mjs"

const ACCESS = "access-token-value"
const REFRESH = "refresh-token-value"
const CSRF = "csrf-token-value"

function b64url(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function fakeJwt(payload) {
  return `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(payload)}.sig`
}

describe("cookie parsing", () => {
  test("parses Netscape cookies.txt, skipping other domains and comments", () => {
    const jar = [
      "# Netscape HTTP Cookie File",
      "",
      `#HttpOnly_cloud.dify.ai\tFALSE\t/\tTRUE\t2000000000\t__Host-refresh_token\t${REFRESH}`,
      `#HttpOnly_cloud.dify.ai\tFALSE\t/\tTRUE\t2000000000\t__Host-access_token\t${ACCESS}`,
      `cloud.dify.ai\tFALSE\t/\tTRUE\t2000000000\t__Host-csrf_token\t${CSRF}`,
      `example.com\tFALSE\t/\tFALSE\t2000000000\t__Host-access_token\twrong`,
      "# a comment",
    ].join("\n")
    const parsed = parseCookieInput(jar)
    expect(parsed.error).toBeUndefined()
    expect(parsed.cookies).toEqual({
      "__Host-refresh_token": REFRESH,
      "__Host-access_token": ACCESS,
      "__Host-csrf_token": CSRF,
    })
  })

  test("parses raw Cookie headers and JSON exports", () => {
    const header = `Cookie: __Host-access_token=${ACCESS}; __Host-refresh_token=${REFRESH}; __Host-csrf_token=${CSRF}`
    expect(parseCookieInput(header).cookies["__Host-csrf_token"]).toBe(CSRF)
    const jsonArray = JSON.stringify([
      { name: "__Host-access_token", value: ACCESS, domain: "cloud.dify.ai" },
      { name: "__Host-refresh_token", value: REFRESH, domain: ".dify.ai" },
      { name: "__Host-csrf_token", value: CSRF, domain: "cloud.dify.ai" },
      { name: "__Host-access_token", value: "ignored", domain: "evil.example" },
    ])
    expect(parseCookieInput(jsonArray).cookies["__Host-access_token"]).toBe(ACCESS)
    const jsonMap = JSON.stringify({
      "__Host-access_token": ACCESS,
      "__Host-refresh_token": REFRESH,
      "__Host-csrf_token": CSRF,
    })
    expect(parseCookieInput(jsonMap).cookies["__Host-refresh_token"]).toBe(REFRESH)
  })

  test("reports missing required cookies", () => {
    expect(parseCookieInput(`__Host-access_token=${ACCESS}`).error).toContain("__Host-refresh_token")
    expect(parseCookieInput("").error).toBeTruthy()
    expect(parseCookieInput("{bad json").error).toContain("JSON")
  })

  test("serialises cookie and auth payloads", () => {
    const cookies = { a: "1", b: "2" }
    expect(cookieHeader(cookies)).toBe("a=1; b=2")
    expect(parseAuthCookies({ access: JSON.stringify({ cookies }) })).toEqual(cookies)
    expect(parseAuthCookies({ metadata: { cookies } })).toEqual(cookies)
    expect(parseAuthCookies(null)).toBeNull()
  })
})

describe("Set-Cookie and JWT helpers", () => {
  test("reads multiple set-cookie headers and clears expired cookies", () => {
    const headers = {
      getSetCookie: () => [
        `__Host-access_token=new-access; Path=/; Secure; HttpOnly`,
        `__Host-refresh_token=new-refresh; Path=/; Secure; Max-Age=2592000`,
        `__Host-csrf_token=new-csrf; Path=/; Secure`,
        `old=gone; Path=/; Max-Age=0`,
      ],
    }
    const rotated = readSetCookies(headers)
    expect(rotated.updates).toEqual({
      "__Host-access_token": "new-access",
      "__Host-refresh_token": "new-refresh",
      "__Host-csrf_token": "new-csrf",
    })
    expect(rotated.clears).toEqual(["old"])
    expect(applyCookieUpdates({ old: "x", a: "1" }, rotated)).toEqual({
      a: "1",
      "__Host-access_token": "new-access",
      "__Host-refresh_token": "new-refresh",
      "__Host-csrf_token": "new-csrf",
    })
  })

  test("reads a combined Set-Cookie header without getSetCookie", () => {
    const headers = { get: () => "__Host-access_token=a; Path=/, __Host-csrf_token=c; Path=/" }
    expect(readSetCookies(headers).updates).toEqual({ "__Host-access_token": "a", "__Host-csrf_token": "c" })
  })

  test("decodes JWT exp and chooses access expiry", () => {
    const exp = 2_000_000_000
    const token = fakeJwt({ exp, sub: "x" })
    expect(jwtExpMs(token)).toBe(exp * 1000)
    expect(jwtExpMs("not-a-jwt")).toBe(0)
    expect(accessExpiresAt({ "__Host-access_token": token })).toBe(exp * 1000)
    expect(accessExpiresAt({ "__Host-csrf_token": token })).toBe(exp * 1000)
  })
})
