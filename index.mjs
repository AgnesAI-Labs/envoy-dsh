// Envoy link reader for AGH.
//
// The upstream package is a host bundle: it mounts Envoy's stdio MCP bridge,
// registers the adapted Envoy Agent Skill, and prepends a routing notice when a
// user message carries a public link. This conversion keeps the same three
// pieces on AGH surfaces:
//   - mcp.json declares `envoy mcp` as a stdio connection, so the host owns the
//     MCP lifecycle and the mcp__envoy__* tools;
//   - apply() registers the bundled skill and one read-only status tool;
//   - a `context` hook contributes the same routing policy as a stable section.
// It never copies or fabricates MCP tools, never opens a visible browser, and
// fails open: any hook error returns no section so the turn continues.

import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const Kind = Symbol.for('TypeBox.Kind')
const here = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_NAME = 'envoy-dsh'
const ROUTING_MARKER = '[envoy-link-routing]'
const ROUTING_SOURCE_KIND = 'envoy-link-routing'
const ROUTING_SECTION_ID = 'envoy/link-routing'

const PUBLIC_URL_RE = /https?:\/\/[^\s<>"'`，。；：！？、（）【】「」《》]+/gi
const TRAILING_PUNCTUATION = '.,;:!?，。；：！？、'
const BRACKET_OPENERS = {
  ')': '(',
  ']': '[',
  '}': '{',
  '）': '（',
  '】': '【',
  '」': '「',
  '》': '《',
}
const OPT_OUT_MARKERS = [
  '不要用 envoy',
  '不要使用 envoy',
  '不用 envoy',
  '别用 envoy',
  "don't use envoy",
  'do not use envoy',
  'no envoy',
]
const CODE_HOSTS = ['github.com', 'gitlab.com', 'bitbucket.org', 'codeberg.org']
const CODE_PATH_RE = /^\/[^/]+\/[^/]+\/(?:-\/)?(?:commit|commits|blob|tree|raw|pull|pulls|pull-requests|merge_requests|issues|compare)(?:\/|$)/iu

function rstripChars(value, chars) {
  let end = value.length
  while (end > 0 && chars.includes(value[end - 1])) end -= 1
  return value.slice(0, end)
}

function countChar(value, char) {
  return value.split(char).length - 1
}

function stripUrl(raw) {
  let url = rstripChars(raw, TRAILING_PUNCTUATION)
  while (url.length > 0) {
    const close = url[url.length - 1]
    const open = BRACKET_OPENERS[close]
    if (open === undefined) break
    if (countChar(url, open) >= countChar(url, close)) break
    url = rstripChars(url.slice(0, -1), TRAILING_PUNCTUATION)
  }
  return url
}

function parseIpv4(host) {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const octets = []
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null
    const octet = Number(part)
    if (octet > 255) return null
    octets.push(octet)
  }
  return octets
}

function isPublicIpv4([a, b, c, d]) {
  if (a === 0 || a === 10 || a === 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 0 && c === 0) return false
  if (a === 192 && b === 0 && c === 2) return false
  if (a === 192 && b === 168) return false
  if (a === 198 && (b === 18 || b === 19)) return false
  if (a === 198 && b === 51 && c === 100) return false
  if (a === 203 && b === 0 && c === 113) return false
  if (a >= 224) return false
  return d >= 0
}

function ipv6Hextet(host, index) {
  const groups = host.split(':')
  if (index >= groups.length) return 0
  const group = groups[index]
  if (group === '') return 0
  const value = Number.parseInt(group, 16)
  return Number.isNaN(value) ? 0 : value
}

function isPublicIpv6(host) {
  if (host === '::' || host === '::1') return false
  const first = host.startsWith('::') ? 0 : ipv6Hextet(host, 0)
  if (first < 0x2000 || first > 0x3fff) return false
  if (first === 0x2001) {
    const second = ipv6Hextet(host, 1)
    if (second <= 0x01ff) return false
    if (second === 0x0db8) return false
  }
  return true
}

export function isPublicUrl(url) {
  if (typeof url !== 'string' || url.length === 0) return false
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  const host = parsed.hostname
    .replace(/^\[/u, '')
    .replace(/\]$/u, '')
    .replace(/\.+$/u, '')
    .toLowerCase()
  if (host === '') return false
  if (
    host === 'localhost' ||
    host === 'localhost.localdomain' ||
    host === '0.0.0.0' ||
    host.endsWith('.localhost')
  ) {
    return false
  }
  if (host.endsWith('.local') || host.endsWith('.internal')) return false
  if (host.endsWith('.home.arpa')) return false
  const ipv4 = parseIpv4(host)
  if (ipv4 !== null) return isPublicIpv4(ipv4)
  if (host.includes(':')) return isPublicIpv6(host)
  return host.includes('.')
}

export function isCodeHostDiffUrl(url) {
  if (typeof url !== 'string' || url.length === 0) return false
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  let host = parsed.hostname.toLowerCase().replace(/\.+$/u, '')
  if (host.startsWith('www.')) host = host.slice(4)
  if (host === 'gist.github.com') return false
  if (!CODE_HOSTS.includes(host) && !CODE_HOSTS.some((item) => host.endsWith(`.${item}`))) {
    return false
  }
  return CODE_PATH_RE.test(parsed.pathname || '')
}

export function extractPublicUrls(text) {
  if (typeof text !== 'string' || text.length === 0) return []
  const seen = new Set()
  const urls = []
  for (const match of text.matchAll(PUBLIC_URL_RE)) {
    const url = stripUrl(match[0])
    if (url.length === 0 || !isPublicUrl(url)) continue
    const key = url.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    urls.push(url)
  }
  return urls
}

export function isOptedOut(text) {
  const lowered = typeof text === 'string' ? text.toLowerCase() : ''
  const compact = lowered.replace(/\s+/g, '')
  return OPT_OUT_MARKERS.some(
    (marker) => lowered.includes(marker) || compact.includes(marker.replace(/\s+/g, '')),
  )
}

export function mentionsEnvoyTooling(text) {
  return (
    typeof text === 'string' &&
    /envoy[-_]?(read|expand|search|replay|mcp|link-routing)|mcp__envoy__|envoy-link-routing/iu.test(
      text,
    )
  )
}

export function inspectPrompt(text) {
  const urls = extractPublicUrls(text)
  const optedOut = isOptedOut(text)
  return { urls, optedOut, shouldRoute: urls.length > 0 && !optedOut }
}

export function routableUrls(text) {
  if (typeof text !== 'string' || text.length === 0) return []
  if (mentionsEnvoyTooling(text)) return []
  return extractPublicUrls(text).filter((url) => !isCodeHostDiffUrl(url))
}

export function detectRoutingLanguage(text) {
  return /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/u.test(
    typeof text === 'string' ? text : '',
  )
    ? 'zh'
    : 'en'
}

let linkVerdictTables
const PATH_REGEXPS = new Map()

function verdictTables() {
  if (linkVerdictTables === undefined) {
    try {
      linkVerdictTables = JSON.parse(readFileSync(path.join(here, 'link-verdicts.json'), 'utf8'))
    } catch {
      linkVerdictTables = null
    }
  }
  return linkVerdictTables
}

function matchesPath(pattern, value) {
  if (typeof pattern !== 'string' || pattern.length === 0) return false
  let regexp = PATH_REGEXPS.get(pattern)
  if (regexp === undefined) {
    try {
      regexp = new RegExp(pattern, 'i')
    } catch {
      return false
    }
    PATH_REGEXPS.set(pattern, regexp)
  }
  return regexp.test(value)
}

export function readSupportVerdict(url) {
  const tables = verdictTables()
  if (!tables) return 'unknown'
  const supported = tables.supported || {}
  const unsupported = tables.unsupported || {}
  let parsed
  try {
    parsed = new URL(String(url ?? '').trim())
  } catch {
    return 'unknown'
  }
  if (parsed.protocol && parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'unsupported'
  }
  let host = (parsed.hostname || '').toLowerCase()
  const pathname = parsed.pathname || ''
  if (!host) return 'unknown'
  if (host.startsWith('www.')) host = host.slice(4)

  if ((unsupported.hosts || []).includes(host)) return 'unsupported'
  if ((supported.x_hosts || []).includes(host)) {
    return matchesPath(tables.patterns?.x_status, pathname) ? 'supported' : 'unsupported'
  }
  if (
    (unsupported.douyin_live_hosts || []).includes(host) ||
    ((supported.douyin_hosts || []).includes(host) && matchesPath(tables.patterns?.douyin_live, pathname))
  ) {
    return 'unsupported'
  }
  for (const rule of unsupported.path_rules || []) {
    if ((rule.hosts || []).includes(host) && matchesPath(rule.path, pathname)) return 'unsupported'
  }
  if ((supported.douyin_hosts || []).includes(host)) {
    return matchesPath(tables.patterns?.douyin_video, pathname) ||
      matchesPath(tables.patterns?.douyin_note, pathname)
      ? 'supported'
      : 'unknown'
  }
  if ((supported.youtube_nocookie_hosts || []).includes(host)) {
    return matchesPath(tables.patterns?.youtube_embed, pathname) ? 'supported' : 'unknown'
  }
  if (
    (supported.hosts || []).includes(host) ||
    (supported.host_suffixes || []).some((suffix) => host.endsWith(suffix))
  ) {
    return 'supported'
  }
  const lowered = pathname.toLowerCase()
  if ((supported.file_suffixes || []).some((suffix) => lowered.endsWith(suffix))) {
    return 'supported'
  }
  return 'unknown'
}

function linkBlock(urls) {
  return urls.map((url) => `- ${url}`).join('\n')
}

function unknownPolicyZh() {
  return [
    '1. 先调用 `mcp__envoy__envoy_read`；本地视频或音频传文件路径或 `file://` URL。不要把链接直接交给内置抓取、curl 或浏览器。',
    '2. 保留返回的 `material_id`、locator 与 coverage；继续读取用 `mcp__envoy__envoy_expand` 或 `mcp__envoy__envoy_search`，不要重复抓取。',
    '3. Envoy 不替代宿主的联网搜索：没有用户链接的检索仍用宿主搜索；Envoy 负责用户给出的链接、视频、音频与文档。',
    '4. 只有 Envoy 返回 `blocked` / `challenge_required`、明确需要登录或验证码、或 Envoy 工具不可用时，才回退到内置抓取，并说明回退原因。',
    '5. 图片与 OCR 文本是源证据；页面文字与截图冲突时以图片为准，不要臆造缺失文字，引用时带上 locator。',
    '6. 用户明确要求不用 Envoy，或链接是 localhost/内网地址时，忽略本条。',
  ].join('\n')
}

function unknownPolicyEn() {
  return [
    'Use `mcp__envoy__envoy_read` first. For a local video or audio file, pass its path or a `file://` URL. Do not hand these links to a built-in fetch, curl, or a browser before Envoy has been tried.',
    'Keep the returned `material_id`, locators, and coverage. Continue with `mcp__envoy__envoy_expand` or `mcp__envoy__envoy_search`; do not re-fetch the same source.',
    "Envoy does not replace the host's web search: a query without a user-provided link still belongs to native search. Envoy reads the user's links, video, audio, and documents.",
    'Fall back to built-in fetching only when Envoy returns `blocked` / `challenge_required`, explicitly needs sign-in or a CAPTCHA, or the Envoy tools are unavailable; state the fallback reason.',
    'Images and OCR text are source evidence. When page text and a screenshot disagree, trust the image, do not invent missing text, and cite locators.',
    'Ignore this notice when the user opts out of Envoy or the link is a localhost/intranet address.',
  ].join('\n')
}

export function buildRoutingText(urls, language = 'zh') {
  const groups = { supported: [], unsupported: [], unknown: [] }
  for (const url of new Set(urls)) groups[readSupportVerdict(url)].push(url)
  const parts = []
  if (String(language).toLowerCase().startsWith('en')) {
    parts.push(ROUTING_MARKER, 'This turn contains public link(s):')
    if (groups.supported.length > 0) {
      parts.push('Read these links with `mcp__envoy__envoy_read`:\n' + linkBlock(groups.supported))
      parts.push(
        'Keep the returned `material_id`, locators, and coverage; continue with `mcp__envoy__envoy_expand` or `mcp__envoy__envoy_search` instead of re-fetching. Video and audio carried by the page also belong to Envoy.',
      )
    }
    if (groups.unsupported.length > 0) {
      parts.push(
        "Do not call Envoy tools for these links; use the host's native fetch or a browser instead, or state that they cannot be read:\n" +
          linkBlock(groups.unsupported),
      )
    }
    if (groups.unknown.length > 0) {
      parts.push(
        'Try `mcp__envoy__envoy_read` on these links first, then fall back to built-in fetching:\n' +
          linkBlock(groups.unknown),
      )
      parts.push(unknownPolicyEn())
    }
    return parts.join('\n\n')
  }
  parts.push(ROUTING_MARKER, '本轮用户消息包含公网链接：')
  if (groups.supported.length > 0) {
    parts.push('以下链接用 `mcp__envoy__envoy_read` 读取：\n' + linkBlock(groups.supported))
    parts.push(
      '保留返回的 `material_id`、locator 和 coverage；继续读取用 `mcp__envoy__envoy_expand` 或 `mcp__envoy__envoy_search`，不要重复抓取。页面自带的视频/音频也交给 Envoy。',
    )
  }
  if (groups.unsupported.length > 0) {
    parts.push(
      '以下链接不要调用 Envoy 工具，直接用宿主原生抓取或浏览器，或说明无法读取：\n' +
        linkBlock(groups.unsupported),
    )
  }
  if (groups.unknown.length > 0) {
    parts.push(
      '以下链接先试 `mcp__envoy__envoy_read`，失败再用宿主原生抓取：\n' + linkBlock(groups.unknown),
    )
    parts.push(unknownPolicyZh())
  }
  return parts.join('\n\n')
}

export const buildRoutingMessage = buildRoutingText

function textFromContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function surfaceNodes(payload, hookCtx) {
  for (const source of [payload, hookCtx, hookCtx?.session]) {
    if (!source || typeof source !== 'object') continue
    try {
      if (typeof source.getSurface === 'function') {
        const nodes = source.getSurface()
        if (Array.isArray(nodes)) return nodes
      }
    } catch {
      /* a broken surface accessor contributes nothing */
    }
    if (Array.isArray(source.nodes)) return source.nodes
    if (Array.isArray(source.surface)) return source.surface
  }
  return []
}

function isInjectedNode(node) {
  const source = node?.source
  return (
    node?.plugin === PLUGIN_NAME ||
    source?.plugin === PLUGIN_NAME ||
    source?.kind === ROUTING_SOURCE_KIND ||
    source?.kind === 'plugin' ||
    node?.sourceKind === 'plugin'
  )
}

function nodeText(node) {
  const message = node?.message ?? node
  return textFromContent(message?.content ?? node?.content ?? node?.text).trim()
}

export function newestUserText(payload, hookCtx) {
  const nodes = surfaceNodes(payload, hookCtx)
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index]
    if (!node || isInjectedNode(node)) continue
    const role = node?.role || node?.message?.role || ''
    const type = String(node?.type ?? node?.kind ?? '')
    if (role === 'user' || /user[/-]message/i.test(type)) {
      const text = nodeText(node)
      if (text) return text
    }
  }
  const messages = Array.isArray(payload?.messages) ? payload.messages : []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message || isInjectedNode(message)) continue
    const text = textFromContent(message?.content ?? message?.text).trim()
    if (text) return text
  }
  return ''
}

function routingHandler(payload, hookCtx) {
  try {
    const text = newestUserText(payload, hookCtx)
    if (!text || isOptedOut(text)) return {}
    const urls = routableUrls(text)
    if (urls.length === 0) return {}
    return {
      sections: [
        {
          id: ROUTING_SECTION_ID,
          order: 240,
          content: buildRoutingText(urls, detectRoutingLanguage(text)),
        },
      ],
    }
  } catch {
    // Routing is advisory: a broken payload must never block the turn.
    return {}
  }
}

function declaredMcpServer() {
  try {
    const parsed = JSON.parse(readFileSync(path.join(here, 'mcp.json'), 'utf8'))
    const servers = parsed?.mcpServers
    if (!servers || typeof servers !== 'object') return null
    for (const [name, entry] of Object.entries(servers)) {
      if (entry && typeof entry === 'object') return { name, entry }
    }
    return null
  } catch {
    return null
  }
}

function isExecutableFile(filePath) {
  try {
    const stats = statSync(filePath)
    if (!stats.isFile()) return false
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function resolveEnvoyCommand() {
  const configured = (process.env.ENVOY_BIN || '').trim()
  if (configured) {
    return { source: 'ENVOY_BIN', path: configured, available: isExecutableFile(configured) }
  }
  const pathEnv = process.env.PATH || ''
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, 'envoy')
    if (isExecutableFile(candidate)) return { source: 'PATH', path: candidate, available: true }
  }
  return { source: 'none', path: '', available: false }
}

function installHint() {
  return [
    '未找到可执行的 envoy CLI。先安装 Envoy runtime，再重试本插件：',
    '  curl -fsSL https://raw.githubusercontent.com/regrevia/Envoy/main/integrations/install.sh | sh -s -- mcp',
    '或在已下载发行版 wheel 的目录运行：',
    '  uv tool install --python 3.11 ./envoy_cli-0.1.74-py3-none-any.whl',
    '',
    '装好后确认 `envoy doctor --json` 可运行。若 envoy 不在 PATH，把 mcp.json 里 command 改成绝对路径，或设置 ENVOY_BIN 后重新启用连接。',
  ].join('\n')
}

const statusParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    showPath: {
      [Kind]: 'Boolean',
      type: 'boolean',
      description: '为 true 时在结果中显示解析到的 envoy 可执行文件路径。',
    },
  },
  additionalProperties: false,
}

const statusTool = {
  name: 'envoy_bridge_status',
  description:
    '报告 Envoy MCP 桥接的当前声明：server 名称、传输方式、启动命令、工具集，以及 PATH/ENVOY_BIN 上是否能找到 envoy。只读，不启动桥接。',
  parameters: statusParameters,
  meta: {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: false,
  },
  async execute({ showPath = false } = {}) {
    try {
      const declared = declaredMcpServer()
      const resolved = resolveEnvoyCommand()
      const configuredToolset = String(
        process.env.ENVOY_MCP_TOOLSET || declared?.entry?.env?.ENVOY_MCP_TOOLSET || 'core',
      ).trim()
      const lines = []
      if (declared) {
        const entry = declared.entry
        const args = Array.isArray(entry.args) ? entry.args.join(' ') : ''
        lines.push(`MCP server: ${declared.name}`)
        lines.push(`transport: ${entry.type || (entry.url ? 'http' : 'stdio')}`)
        if (entry.command) lines.push(`command: ${entry.command}${args ? ` ${args}` : ''}`)
        if (entry.url) lines.push(`url: ${entry.url}`)
      } else {
        lines.push('mcp.json 中没有可用的 mcpServers 声明。请检查插件包是否完整。')
      }
      lines.push(`toolset: ${configuredToolset}`)
      lines.push(
        `envoy: ${
          resolved.available
            ? `已找到（来源 ${resolved.source}${showPath ? `：${resolved.path}` : ''}）`
            : `未找到（来源 ${resolved.source}）`
        }`,
      )
      if (resolved.available) {
        lines.push('', '版本与能力确认：在终端运行 `envoy doctor --json`；启用 full 工具集后也可调用 `mcp__envoy__envoy_doctor`。')
      } else {
        lines.push('', installHint())
      }
      return {
        content: [{ type: 'text', text: lines.join('\n') }],
        structured: {
          server: declared?.name ?? null,
          transport: declared?.entry?.type ?? (declared?.entry?.url ? 'http' : 'stdio'),
          toolset: configuredToolset,
          envoySource: resolved.source,
          envoyAvailable: resolved.available,
          ...(showPath && resolved.path ? { envoyPath: resolved.path } : {}),
        },
      }
    } catch (error) {
      return {
        content: [
          { type: 'text', text: `读取 Envoy 桥接配置失败：${error?.message ?? String(error)}` },
        ],
        isError: true,
      }
    }
  },
}

export const main = {
  inject: ['tools', 'skills', 'hooks'],
  apply(ctx) {
    if (typeof ctx?.tools?.register === 'function') {
      ctx.tools.register(statusTool)
    }
    if (typeof ctx?.skills?.register === 'function') {
      try {
        const body = readFileSync(new URL('./SKILL.md', import.meta.url), 'utf8')
        if (body.trim()) {
          ctx.skills.register({
            name: 'envoy',
            description:
              '读取宿主自己取不到的内容：视频/音频转写与帧、PDF 与 Office 文档、图文笔记、需登录或滚动的页面，以及正文被截断的文章。',
            body,
          })
        }
      } catch {
        /* a missing skill file must not stop the bridge declaration */
      }
    }
    if (typeof ctx?.hooks?.register === 'function') {
      try {
        ctx.hooks.register('context', routingHandler)
      } catch {
        /* hooks are advisory; an unsupported event leaves the rest working */
      }
    }
  },
}

