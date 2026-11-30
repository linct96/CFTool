import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createOperationController } from '../src/operation.ts'
import { createQueue, createWriter } from '../src/write-queue.ts'
import {
  applyProbeEvents,
  cfstRowKey,
  collectSelectedCfstRows,
  filterCfstResults,
  filterXrayResults,
  formatCfstCsv,
  projectCfstResults,
  projectXrayResults,
  replaceXrayReading,
} from '../src/result-model.ts'
import { appendXrayTargets, countActiveNodes, formatCfstHandoffEntry } from '../src/xray-targets.ts'

test('early stop is sent exactly once after acceptance; stale and foreign controls do nothing', async () => {
  const stopped = [],
    approved = []
  let state
  const task = createOperationController(
    (s) => {
      state = s
    },
    {
      stop_probe: (id) => {
        stopped.push(id)
        return Promise.resolve()
      },
      approve_probe: (id) => {
        approved.push(id)
        return Promise.resolve()
      },
    },
  )
  const first = task.begin('xray', null, assert.fail)
  assert.equal(
    task.begin(
      'favorites',
      { target: { kind: 'xray', node: 1, endpoint: '192.0.2.1:443' }, historyId: null },
      assert.fail,
    ),
    null,
  )
  task.stop('xray')
  assert.deepEqual(stopped, [])
  task.accept(first)
  task.accept(first)
  assert.deepEqual(stopped, [first])
  task.finish(first)
  const second = task.begin(
    'favorites',
    { target: { kind: 'xray', node: 1, endpoint: '192.0.2.1:443' }, historyId: null },
    assert.fail,
  )
  task.warn(first, 'late')
  task.finish(first)
  task.stop('cfst')
  assert.equal(state[0].warning, null)
  task.accept(second)
  task.warn(second, '没有中文前缀的警告')
  await task.approve('favorites')
  assert.deepEqual(approved, [second])
  assert.equal(state[0].warning, null)
  task.finish(second)
  assert.deepEqual(state, [])
})

test('concurrent Xray rows deduplicate, respect the limit, and keep controls isolated', async () => {
  const stopped = [],
    approved = []
  let active
  const task = createOperationController(
    (s) => {
      active = s
    },
    {
      stop_probe(id) {
        stopped.push(id)
        return Promise.resolve()
      },
      approve_probe(id) {
        approved.push(id)
        return Promise.resolve()
      },
    },
  )
  const row = (node) => ({
    historyId: 'history',
    target: { kind: 'xray', node, endpoint: '192.0.2.1:443' },
  })
  const begin = (node) => task.begin('xray', row(node), assert.fail, 2)
  const first = begin(1)
  assert.ok(first)
  assert.equal(begin(1), null)
  const second = begin(2)
  assert.ok(second)
  assert.equal(begin(3), null)
  assert.equal(task.begin('xray', null, assert.fail), null)
  assert.equal(task.begin('cfst', null, assert.fail), null)
  task.stop('xray', second)
  task.accept(first)
  assert.deepEqual(stopped, [])
  task.accept(second)
  assert.deepEqual(stopped, [second])
  task.warn(first, '确认网络')
  await task.approve('xray', first)
  assert.deepEqual(approved, [first])
  task.finish(second)
  task.rowProgress(second, 'late progress')
  assert.deepEqual(
    active.map(({ id, stopping }) => [id, stopping]),
    [[first, false]],
  )
  assert.ok(begin(3))
})

test('close flush waits for newest committed value and propagates a failure until retry', async () => {
  const values = []
  let release
  const gate = new Promise((r) => {
    release = r
  })
  let fail = true
  const writer = createWriter(async (v) => {
    values.push(v)
    if (v === 'a') await gate
    else if (fail) throw Error('disk full')
  })
  writer.seed('')
  const saving = writer.save('a')
  assert.equal(writer.save('b'), saving)
  const closing = writer.save('c')
  assert.equal(saving, closing)
  release()
  await assert.rejects(closing, /disk full/)
  assert.deepEqual(values, ['a', 'c'])
  fail = false
  await writer.flush()
  await writer.flush()
  assert.deepEqual(values, ['a', 'c', 'c'])
})

test('favorite intents retain disk order across a rejected write', async () => {
  const enqueue = createQueue(),
    order = []
  let release
  const gate = new Promise((r) => {
    release = r
  })
  const first = enqueue(async () => {
    await gate
    order.push(1)
  })
  const failed = enqueue(() => {
    order.push(2)
    return Promise.reject(Error('failed'))
  })
  const read = enqueue(() => Promise.resolve([...order]))
  release()
  await first
  await assert.rejects(failed, /failed/)
  assert.deepEqual(await read, [1, 2])
})

test('xray projection preserves same-name node identities and selects endpoints once', () => {
  const endpoint = '192.0.2.1:443',
    row = {
      endpoint,
      notes: [],
      sent: 3,
      received: 3,
      loss: 0,
      latency: 12,
      speed: null,
      colo: null,
      latency_min: null,
      latency_max: null,
    }
  const groups = ['a', 'b'].map((fp, i) => ({
    node: i + 1,
    node_name: 'same',
    node_fingerprint: fp,
    cfst: [],
    xray: [row],
  }))
  const refreshedB = replaceXrayReading(groups, 2, { ...row, latency: 22 })
  const refreshedBoth = replaceXrayReading(refreshedB, 1, { ...row, latency: 11 })
  const model = projectXrayResults(refreshedBoth, undefined)
  assert.deepEqual(
    model.buildFavoriteSnapshot(endpoint).xray.map((x) => x.row.latency),
    [11, 22],
  )
  assert.deepEqual(
    model.buildFavoriteSnapshot(endpoint).xray.map((x) => x.nodeFingerprint),
    ['a', 'b'],
  )
  const view = filterXrayResults(model, {
    search: '192.',
    typeFilter: 'all',
    nodeFilter: null,
    availabilityFilter: 'all',
    sort: { key: 'default', dir: 'asc' },
  })
  assert.equal(view.tableRows.length, 2)
  assert.deepEqual(view.visibleSelectable, [endpoint])
})

test('cfst projection and handoff helper preserve colo, notes, and target deduplication', () => {
  const row = {
    endpoint: '104.16.0.1:443',
    notes: ['自选', 'HKG'],
    sent: 4,
    received: 4,
    loss: 0,
    latency: 25,
    speed: 10,
    colo: 'HKG',
    latency_min: null,
    latency_max: null,
  }
  const groups = [{ node: null, cfst: [row], xray: [] }]
  const model = projectCfstResults(groups, undefined)
  const view = filterCfstResults(model, '104.', null, true, true, { key: 'default', dir: 'asc' })
  assert.deepEqual(view.visibleSelectable, ['104.16.0.1:443'])
  assert.equal(view.sortedRows[0].speed, 10)
  const archive = projectCfstResults(
    [
      { ...groups[0], archive_port: 443 },
      { ...groups[0], archive_port: 8443, cfst: [{ ...row, latency: 15 }] },
    ],
    undefined,
  )
  assert.deepEqual(archive.rows.map(cfstRowKey), [`443/${row.endpoint}`, `8443/${row.endpoint}`])
  assert.equal(archive.bestKey, `8443/${row.endpoint}`)
  const entry = formatCfstHandoffEntry(row)
  assert.equal(entry, '104.16.0.1:443#HKG · 自选')
  const merged = appendXrayTargets('104.16.0.1:443#旧备注\nedge.example', [
    entry,
    'edge.example',
    '104.16.0.2:443#NRT',
  ])
  assert.equal(merged.added, 1)
  assert.equal(merged.value, '104.16.0.1:443#旧备注\nedge.example\n104.16.0.2:443#NRT')
  assert.equal(countActiveNodes('# vless://disabled\nvless://active\n\n'), 1)
})

test('cfst top 10 after COLO filtering and latency sorting matches CSV and Xray targets', () => {
  const ports = [443, 8443, 2053]
  const targets = Array.from({ length: 13 }, (_, index) => ({
    ip: index < 2 ? '2001:db8::1' : `192.0.2.${index}`,
    port: ports[index % ports.length],
  }))
  const rows = targets.map(({ ip, port }, index) => {
    const host = ip.includes(':') ? `[${ip}]` : ip
    return {
      endpoint: `${host}:${port}`,
      colo: index === 12 ? 'NRT' : 'HKG',
      latency: index === 12 ? 1 : 10 + index,
      sent: 4,
      received: 4,
      loss: 0,
      speed: 5,
      notes: [],
    }
  })
  const group = { node: null, xray: [], cfst: [...rows].reverse() }
  const expected = rows.slice(0, 10).map((row) => row.endpoint)
  for (const groups of [[group], [{ ...group, archive_port: 80 }]]) {
    const model = projectCfstResults(groups, undefined)
    const view = filterCfstResults(model, '', 'HKG', false, true, { key: 'latency', dir: 'asc' })
    const keys = new Set(view.visibleSelectable.slice(0, 10))
    const checked = view.sortedRows.filter((row) => keys.has(cfstRowKey(row)))
    const selected = collectSelectedCfstRows(keys, view.sortedRows, model.rows)
    assert.deepEqual(selected, checked)
    assert.deepEqual(
      selected.map((row) => row.endpoint),
      expected,
    )
    const entries = selected.map(formatCfstHandoffEntry)
    assert.deepEqual(
      entries,
      expected.map((endpoint) => `${endpoint}#HKG`),
    )
    assert.equal(appendXrayTargets('', entries).value, entries.join('\n'))
    assert.deepEqual(
      formatCfstCsv(selected).split('\r\n').slice(1, -1),
      targets.slice(0, 10).map(({ ip, port }, index) => `${ip},${port},HKG,${10 + index},0,5,`),
    )
  }
})

test('cfst archive selects the correct reading and escapes CSV remarks with missing metrics', () => {
  const row = {
    endpoint: '[2001:db8::2]:2053',
    notes: ['香港, "备用"\n线路', '自选'],
    sent: 4,
    received: 3,
    loss: 0.25,
    latency: null,
    speed: null,
    colo: null,
  }
  const model = projectCfstResults(
    [
      { node: null, xray: [], archive_port: 443, cfst: [row] },
      { node: null, xray: [], archive_port: 8443, cfst: [{ ...row, latency: 15 }] },
    ],
    undefined,
  )
  const view = filterCfstResults(model, '', null, false, true, { key: 'latency', dir: 'desc' })
  assert.deepEqual(view.visibleSelectable, [`8443/${row.endpoint}`, `443/${row.endpoint}`])
  const selected = collectSelectedCfstRows(
    new Set([`443/${row.endpoint}`]),
    view.sortedRows,
    model.rows,
  )
  assert.equal(
    formatCfstCsv(selected),
    'IP,实际端口,COLO,延迟 (ms),丢包率,下载速度 (MB/s),备注\r\n' +
      '2001:db8::2,2053,,,0.25,,"香港, ""备用""\n线路 · 自选"\r\n',
  )
})

test('publishing batches preserves order and respects dynamic xray rounds', () => {
  const target = '192.0.2.1:443',
    row = { endpoint: target, sent: 1 },
    omitted = '192.0.2.2:443',
    later = '192.0.2.3:80',
    scan = { ...row, notes: [], latency: 12, received: 1 }
  const start = applyProbeEvents(null, [
    {
      kind: 'candidates',
      groups: [
        {
          node: null,
          default_port: 443,
          items: [target, omitted, later].map((endpoint) => ({ endpoint, notes: [] })),
        },
      ],
      history_id: 'h',
    },
    { kind: 'cfstBatchStart', default_port: 443, endpoints: [target, omitted] },
    { kind: 'xrayTargets', targets: [{ node: 1, endpoints: [target] }], rounds: 5 },
  ])
  const next = applyProbeEvents(start, [
    { kind: 'cfstBatchDone', default_port: 443, rows: [scan], endpoints: [target, omitted] },
    { kind: 'xrayUpdate', node: 1, row },
    { kind: 'xrayUpdate', node: 1, row: { ...row, sent: 5 } },
  ])
  assert.deepEqual(projectCfstResults(undefined, start).rows, [])
  assert.deepEqual(projectCfstResults(undefined, next).rows, [scan])
  const emptyBatch = applyProbeEvents(next, [
    { kind: 'cfstBatchDone', default_port: 443, rows: [], endpoints: [later] },
  ])
  assert.deepEqual(projectCfstResults(undefined, emptyBatch).rows, [scan])
  assert.equal(start.xrayRounds, 5)
  assert.deepEqual(start.xrayRows, {})
  assert.equal(next.xrayRows['1:' + target].sent, 5)
})
