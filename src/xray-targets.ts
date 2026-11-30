import type { ProbeRow } from '@/desktop/contract'

function normalizeTargetKey(line: string) {
  const entry = line.split('#', 1)[0].trim()
  if (!entry || /^https?:\/\//i.test(entry)) return null

  const ipMatch = /^(\d+\.\d+\.\d+\.\d+|\[[\da-f:.]+\])(?::(\d{1,5}))?$/i.exec(entry)
  if (ipMatch) {
    const host = ipMatch[1]
    const port = ipMatch[2] ? `:${Number(ipMatch[2])}` : ''
    if (host.startsWith('[')) {
      try {
        return `${new URL(`http://${host}`).hostname}${port}`
      } catch {
        return null
      }
    }
    return `${host}${port}`
  }

  if (entry.includes(':') && /^[\da-f:.]+$/i.test(entry)) {
    try {
      return new URL(`http://[${entry}]`).hostname.slice(1, -1)
    } catch {
      return null
    }
  }

  const colon = entry.lastIndexOf(':')
  if (colon !== -1) {
    const host = entry.slice(0, colon)
    const port = entry.slice(colon + 1)
    if (/^\d+$/.test(port)) {
      return `${host.toLowerCase()}:${Number(port)}`
    }
  }
  return entry.toLowerCase()
}

export function formatCfstHandoffEntry(row: ProbeRow) {
  const parts: string[] = []
  const seen = new Set<string>()
  for (const raw of [row.colo, ...row.notes]) {
    const text = raw?.trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    parts.push(text)
  }
  return parts.length ? `${row.endpoint}#${parts.join(' · ')}` : row.endpoint
}

export function appendXrayTargets(current: string, entries: string[]) {
  const seen = new Set<string>()
  for (const line of current.split('\n')) {
    const key = normalizeTargetKey(line)
    if (key) seen.add(key)
  }

  const addedLines: string[] = []
  for (const line of entries) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const key = normalizeTargetKey(trimmed)
    if (key) {
      if (seen.has(key)) continue
      seen.add(key)
    }
    addedLines.push(trimmed)
  }

  if (addedLines.length === 0) {
    return { value: current, added: 0 }
  }
  const separator = current && !current.endsWith('\n') ? '\n' : ''
  return {
    value: current + separator + addedLines.join('\n'),
    added: addedLines.length,
  }
}

export function countActiveNodes(text: string) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#')).length
}

export function countActiveTargets(text: string) {
  return text
    .split('\n')
    .map((line) => line.split('#', 1)[0].trim())
    .filter((entry) => entry.length > 0).length
}

export function isIpEndpoint(endpoint: string) {
  const split = endpoint.lastIndexOf(':')
  const host = split === -1 ? endpoint : endpoint.slice(0, split)
  if (host.startsWith('[') && host.endsWith(']')) return true
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)
}
