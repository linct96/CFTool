const bestCF = 'https://bestcf.pages.dev'
const edgeTunnel = 'https://raw.githubusercontent.com/cmliu/cmliu/main'
const edgeTunnelOfficial = 'https://api.check.proxyip.cmliussss.net'
const ipverse = 'https://raw.githubusercontent.com/ipverse/asn-ip/master/as'

export const ipLibraries = [
  { name: 'CF官方列表v4', url: `${edgeTunnelOfficial}/ips-v4`, format: 'cidr' },
  { name: 'CF官方列表v6', url: `${edgeTunnelOfficial}/ips-v6`, format: 'cidr' },
  { name: 'CM优选列表v4', url: `${edgeTunnel}/CF-CIDR.txt`, format: 'cidr' },
  { name: 'AS13335列表v4', url: `${ipverse}/13335/ipv4-aggregated.txt`, format: 'cidr' },
  { name: 'AS13335列表v6', url: `${ipverse}/13335/ipv6-aggregated.txt`, format: 'cidr' },
  { name: 'AS209242列表v4', url: `${ipverse}/209242/ipv4-aggregated.txt`, format: 'cidr' },
  { name: 'AS209242列表v6', url: `${ipverse}/209242/ipv6-aggregated.txt`, format: 'cidr' },
  { name: '天诚-新加坡', url: `${bestCF}/tiancheng/sg.txt`, format: 'ip' },
] as const

type Library = (typeof ipLibraries)[number]

function withoutComment(line: string) {
  return line.split('#', 1)[0].trim()
}

function ipv4Octets(ip: string) {
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(ip)) return
  const octets = ip.split('.').map(Number)
  if (octets.every((octet) => octet <= 255)) return octets
}

function parseIpEndpoint(entry: string) {
  const match = /^(\d+\.\d+\.\d+\.\d+|\[[\da-f:.]+\])(?::(\d{1,5}))?$/i.exec(entry)
  const host =
    match?.[1] ?? (entry.includes(':') && /^[\da-f:.]+$/i.test(entry) ? `[${entry}]` : '')
  const port = match?.[2]
  if (!host || (port && (Number(port) < 1 || Number(port) > 65535))) return

  if (!host.startsWith('[')) {
    if (!ipv4Octets(host)) return
    return { address: host, port: port ? Number(port) : undefined }
  }

  try {
    const address = new URL(`http://${host}`).hostname.slice(1, -1)
    return { address, port: port ? Number(port) : undefined }
  } catch {
    return
  }
}

function parseCidr(cidr: string) {
  const ipv6 = cidr.includes(':')
  const match = /^(\S+)\/(\d+)$/.exec(cidr)
  if (!match) return
  let [, address] = match
  const prefix = Number(match[2])
  const bits = ipv6 ? 128 : 32
  if (prefix < 1 || prefix > bits) return

  if (ipv6) {
    if (!/^[\da-f:.]+$/i.test(address)) return
    try {
      address = new URL(`http://[${address}]`).hostname.slice(1, -1)
    } catch {
      return
    }
  } else if (!ipv4Octets(address)) {
    return
  }

  let groups = address.split('.')
  if (ipv6) {
    const [head, tail] = address.split('::')
    groups = head ? head.split(':') : []
    if (address.includes('::')) {
      const end = tail ? tail.split(':') : []
      groups = [...groups, ...Array<string>(8 - groups.length - end.length).fill('0'), ...end]
    }
  }
  const start = groups.reduce(
    (value, group) => (value << (ipv6 ? 16n : 8n)) | BigInt(ipv6 ? `0x${group}` : group),
    0n,
  )
  const size = 1n << BigInt(bits - prefix)
  return { start: start - (start % size), size, ipv6 }
}

export type IpListSummary = {
  total: number
  ips: number
  cidrs: number
  subscriptions: number
}

export function summarizeIpList(text: string): IpListSummary {
  let total = 0
  let ips = 0
  let cidrs = 0
  let subscriptions = 0

  for (const line of text.split('\n')) {
    const entry = withoutComment(line)
    if (!entry) continue
    total += 1
    if (/^https:\/\//i.test(entry)) {
      subscriptions += 1
    } else if (parseCidr(entry)) {
      cidrs += 1
    } else if (parseIpEndpoint(entry)) {
      ips += 1
    }
  }

  return { total, ips, cidrs, subscriptions }
}

export function countCoveredIps(lines: string[]) {
  const ranges = lines.flatMap((line) => {
    const entry = withoutComment(line)
    const endpoint = parseIpEndpoint(entry)
    const range = parseCidr(
      endpoint ? `${endpoint.address}/${endpoint.address.includes(':') ? 128 : 32}` : entry,
    )
    return range ? [range] : []
  })

  let count = 0n
  for (const ipv6 of [false, true]) {
    let coveredUntil = 0n
    const ordered = ranges
      .filter((range) => range.ipv6 === ipv6)
      .sort((a, b) => (a.start < b.start ? -1 : Number(a.start > b.start)))
    for (const { start, size } of ordered) {
      const end = start + size
      if (end <= coveredUntil) continue
      count += end - (start > coveredUntil ? start : coveredUntil)
      coveredUntil = end
    }
  }
  return count
}

export function parseCidrLibrary(text: string) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => parseCidr(withoutComment(line)))
}

function remark(line: string) {
  const index = line.indexOf('#')
  return index === -1 ? '' : line.slice(index + 1).trim()
}

export function appendIpEntries(value: string, entries: string[]) {
  const seen = new Map<string, Set<string>>()
  function add(line: string) {
    const entry = withoutComment(line)
    const cidr = parseCidr(entry)
    const endpoint = cidr ? undefined : parseIpEndpoint(entry)
    const key = cidr
      ? `${cidr.ipv6}:${cidr.start}/${cidr.size}`
      : endpoint && `${endpoint.address}/${endpoint.port ?? ''}`
    if (!key) return false
    const note = remark(line)
    const notes = seen.get(key)
    if (notes) {
      if (!note || notes.has(note)) return false
      notes.add(note)
    } else {
      seen.set(key, new Set([note]))
    }
    return true
  }
  value.split('\n').forEach(add)
  const added = entries.filter(add)
  if (!added.length) return value
  const separator = value && !value.endsWith('\n') ? '\n' : ''
  return value + separator + added.join('\n')
}

export async function fetchIpLibrary(library: Library) {
  const response = await fetch(library.url, {
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok || !response.body) throw new Error('IP library unavailable')

  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let text = ''
  let bytes = 0
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      bytes += chunk.value.byteLength
      if (bytes > 128 * 1024) {
        await reader.cancel()
        throw new Error('IP library too large')
      }
      text += decoder.decode(chunk.value, { stream: true })
    }
    return text + decoder.decode()
  } finally {
    reader.releaseLock()
  }
}
