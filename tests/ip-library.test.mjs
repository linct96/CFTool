import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import {
  appendIpEntries,
  countCoveredIps,
  fetchIpLibrary,
  ipLibraries,
  parseCidrLibrary,
} from '../src/ip-library.ts'

test('CIDR imports retain all valid networks and deduplicate equivalent entries', () => {
  const body = '# IPv4\r\n203.0.113.19/24\r\n198.51.100.0/24 # note\r\n1.2.3.4/0\r\ninvalid/24'
  const cidrs = parseCidrLibrary(body)
  assert.deepEqual(cidrs, ['203.0.113.19/24', '198.51.100.0/24 # note'])
  const existing = '203.0.113.0/24\n192.0.2.8:8443#manual\nhttps://example.com/ips.txt'
  const list = appendIpEntries(existing, cidrs)
  assert.equal(list, `${existing}\n198.51.100.0/24 # note`)
  assert.equal(appendIpEntries(list, cidrs), list)
  const v6 = parseCidrLibrary('# AS13335\n2001:db8:1::/48\n2001:db8:2::1/128')
  assert.deepEqual(v6, ['2001:db8:1::/48', '2001:db8:2::1/128'])
  assert.equal(appendIpEntries('2001:db8:1::/48', ['2001:0DB8:1::1234/48']), '2001:db8:1::/48')

  const many = Array.from({ length: 256 }, (_, i) => `198.51.100.${i}/32`).join('\n')
  assert.equal(parseCidrLibrary(many).length, 256)
})

test('merging keeps existing edits and distinct remarks for the same endpoint', () => {
  const existing = '203.0.113.1:443#manual\n[2001:0DB8::1]:443\n\n'
  const entries = [
    '203.0.113.1:443',
    '[2001:db8::1]:443',
    '203.0.113.1:80',
    '203.0.113.1:443#移动 | HKG#note',
    '203.0.113.1:443#联通 | HKG',
  ]
  const updated = appendIpEntries(existing, [...entries, entries[3]])
  assert.equal(updated, `${existing}${entries.slice(2).join('\n')}`)
  assert.equal(appendIpEntries(updated, entries), updated)
  assert.equal(appendIpEntries('', entries), entries.join('\n'))
})

test('counts unique addresses across overlapping networks, ports, and address families', () => {
  assert.equal(
    countCoveredIps([
      '198.51.100.128/25',
      '198.51.100.0/24',
      '198.51.100.0/24 # duplicate',
      '198.51.100.1:443',
      '203.0.113.1:443',
      '203.0.113.1:80 # different port',
      '::1/128',
      '0.0.0.1',
      '2001:db8::/32',
      '[2001:0DB8::f]:443',
      'https://example.com/ips.txt',
    ]),
    (1n << 96n) + 259n,
  )
})

test('an IP library response preserves UTF-8 remarks across chunk boundaries', async ({ mock }) => {
  const body = '1.1.1.1:443#移动 | HKG\n[2606:4700::1111]:443#联通'
  const encoded = new TextEncoder().encode(body)
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoded.slice(0, 13))
        controller.enqueue(encoded.slice(13))
        controller.close()
      },
    }),
  )
  mock.method(globalThis, 'fetch', () => Promise.resolve(response))
  assert.equal(await fetchIpLibrary(ipLibraries[0]), body)
})

test('Tauri only allows the maintained library URLs for HTTPS connections', () => {
  const config = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url)))
  const remotes = config.app.security.csp['connect-src']
    .split(' ')
    .filter((url) => url.startsWith('https:'))
  assert.deepEqual(remotes.sort(), ipLibraries.map(({ url }) => url).sort())
})
