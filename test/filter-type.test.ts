import { Buffer } from 'node:buffer'
import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'bun:test'
import png from '../src'

const width = 16
const height = 8
const data = Buffer.alloc(width * height * 4)
for (let i = 0; i < data.length; i++)
  data[i] = (i * 7 + (i >> 5) * 13) & 0xFF

/** The filter byte that starts each line of the written image. */
function lineFilters(options: object): number[] {
  const file = png.sync.write({ width, height, data } as never, options)
  const start = file.indexOf('IDAT') + 4
  const lines = inflateSync(file.subarray(start, start + file.readUInt32BE(start - 8)))
  expect(Buffer.compare(png.sync.read(file).data, data)).toBe(0)
  return Array.from({ length: height }, (_, line) => lines[line * (width * 4 + 1)]!)
}

describe('filterType', () => {
  it('uses the filter that was asked for on every line', () => {
    for (const filterType of [0, 1, 2, 3, 4])
      expect(lineFilters({ filterType })).toEqual(Array.from({ length: height }, () => filterType))
  })

  it('chooses line by line from a list, and from all five by default', () => {
    expect(lineFilters({ filterType: [1, 2] }).every(type => type === 1 || type === 2)).toBe(true)
    expect(lineFilters({ filterType: -1 })).toEqual(lineFilters({}))
  })

  it('refuses a filter PNG does not have', () => {
    expect(() => lineFilters({ filterType: 5 })).toThrow('filter type')
    expect(() => lineFilters({ filterType: [] })).toThrow('filter type')
  })
})
