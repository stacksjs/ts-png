import { expect, test } from 'bun:test'
import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { png } from '../src'
import { CrcCalculator } from '../src/crc'

function chunk(type: string, bytes: Buffer): Buffer {
  const result = Buffer.alloc(bytes.length + 12)
  result.writeUInt32BE(bytes.length, 0)
  result.write(type, 4)
  bytes.copy(result, 8)
  result.writeInt32BE(CrcCalculator.crc32(result.subarray(4, -4)), result.length - 4)
  return result
}

// Actual CRC-valid PNGs. Inflation is kept small so regressions remain safe.
function image(raw: Buffer, interlace = false, width = 1, height = 1): Buffer {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4)
  header[8] = 8; header[9] = 6; header[12] = Number(interlace)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ])
}

function parse(bytes: Buffer, options = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => new png(options).parse(bytes, (error, decoded) => {
    if (error) reject(error)
    else resolve(decoded!.data!)
  }))
}

test.each([false, true])('streaming rejects excess decompressed scanlines (interlaced=%s)', async (interlace) => {
  await expect(parse(image(Buffer.alloc(1024 * 1024), interlace))).rejects.toThrow('PNG inflated data exceeds')
})

test.each([false, true])('sync rejects excess decompressed scanlines (interlaced=%s)', (interlace) => {
  const bytes = image(Buffer.alloc(1024 * 1024), interlace)
  expect(() => png.sync.read(bytes)).toThrow('PNG inflated data exceeds')
})

test('an explicit decode byte budget rejects the header before allocating pixel data', async () => {
  const bytes = image(Buffer.alloc(5))
  expect(() => png.sync.read(bytes, { maxDecodedBytes: 3 })).toThrow('PNG decode byte budget')
  await expect(parse(bytes, { maxDecodedBytes: 3 })).rejects.toThrow('PNG decode byte budget')
  expect(() => png.sync.read(image(Buffer.alloc(5), false, 0x7fffffff, 0x7fffffff))).toThrow('PNG decode byte budget')
  expect(() => png.sync.read(image(Buffer.alloc(5), false, 0, 1))).toThrow('PNG dimensions')
})

test('valid packed, 16-bit and Adam7 fixtures still decode through both public interfaces', async () => {
  for (const name of ['basn0g01.png', 'basn6a16.png', 'basi0g01.png', 'basi6a16.png']) {
    const bytes = readFileSync(join(import.meta.dir, 'in', name))
    const sync = png.sync.read(bytes)
    expect(await parse(bytes)).toEqual(sync.data)
    expect(() => png.sync.read(bytes, { maxDecodedBytes: 1 })).toThrow('PNG decode byte budget')
  }
})

test('truncated scanlines fail instead of reporting a parsed image', async () => {
  const bytes = image(Buffer.alloc(4))
  expect(() => png.sync.read(bytes)).toThrow('PNG inflated data length')
  await expect(parse(bytes)).rejects.toThrow('PNG inflated data length')
})

test('streaming waits for the zlib checksum instead of publishing early pixels', async () => {
  const bytes = image(Buffer.alloc(5))
  const idatLength = bytes.readUInt32BE(33)
  bytes[41 + idatLength - 1] ^= 1
  bytes.writeInt32BE(CrcCalculator.crc32(bytes.subarray(37, 41 + idatLength)), 41 + idatLength)
  expect(() => png.sync.read(bytes)).toThrow()
  await expect(parse(bytes)).rejects.toThrow()
})

test('invalid byte budgets cannot disable the allocation limit', async () => {
  const bytes = image(Buffer.alloc(5))
  for (const maxDecodedBytes of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER, null]) {
    expect(() => Reflect.apply(png.sync.read, undefined, [bytes, { maxDecodedBytes }])).toThrow('PNG decode byte budget')
    await expect(parse(bytes, { maxDecodedBytes })).rejects.toThrow('PNG decode byte budget')
  }
})

function png16(width: number, type: number, samples: number[], transparent?: number[]) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(1, 4)
  header[8] = 16
  header[9] = type
  const be = (values: number[]) => {
    const bytes = Buffer.alloc(2 * values.length)
    values.forEach((value, index) => bytes.writeUInt16BE(value, 2 * index))
    return bytes
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    ...(transparent ? [chunk('tRNS', be(transparent))] : []),
    chunk('IDAT', deflateSync(Buffer.concat([Buffer.from([0]), be(samples)]))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

test('16-bit channels scale as samples, with transparency matched before rounding', async () => {
  const fixtures = [
    { type: 0, samples: [23360, 28992], rgba: [23360, 23360, 23360, 65535, 28992, 28992, 28992, 65535] },
    { type: 0, samples: [257, 258], key: [257], rgba: [0, 0, 0, 0, 258, 258, 258, 65535] },
    { type: 2, samples: [1, 128, 65535, 1, 129, 65535], key: [1, 128, 65535], rgba: [0, 0, 0, 0, 1, 129, 65535, 65535] },
    { type: 4, samples: [32767, 0, 32768, 65534], rgba: [32767, 32767, 32767, 0, 32768, 32768, 32768, 65534] },
    { type: 6, samples: [128, 129, 32768, 32767, 0, 65535, 65534, 4096], rgba: [128, 129, 32768, 32767, 0, 65535, 65534, 4096] },
  ]
  for (const { type, samples, key, rgba } of fixtures) {
    const bytes = png16(2, type, samples, key)
    const scaled = Buffer.from(rgba.map(value => Math.round(value / 257)))
    const native = Buffer.from(Uint16Array.from(rgba).buffer)
    expect(png.sync.read(bytes).data).toEqual(scaled)
    expect(await parse(bytes)).toEqual(scaled)
    expect(png.sync.read(bytes, { skipRescale: true }).data).toEqual(native)
    expect(await parse(bytes, { skipRescale: true })).toEqual(native)
  }
})
