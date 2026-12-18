// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * ZIP 解压前限额检查（纯函数）。
 *
 * fflate 的 unzipSync 会先解压再返回，等检查条目大小时内存已经被炸弹吃掉了。
 * 这里先扫 local file header 里的 uncompressed size，超限直接拒绝解压。
 */

const LOCAL_SIGNATURE = 0x04034b50

/** 返回 null 表示格式无法静态判定（这种情况调用方应拒绝解压）。 */
export function zipUncompressedSize(bytes: Uint8Array): number | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let total = 0
  let offset = 0

  while (offset + 30 <= bytes.length) {
    if (view.getUint32(offset, true) !== LOCAL_SIGNATURE) break
    const flags = view.getUint16(offset + 6, true)
    const compressed = view.getUint32(offset + 18, true)
    const uncompressed = view.getUint32(offset + 22, true)
    const nameLength = view.getUint16(offset + 26, true)
    const extraLength = view.getUint16(offset + 28, true)

    /* bit 3 = 大小写在 data descriptor 里；静态检查拿不到，拒绝 */
    if (flags & 0x08) return null
    /* ZIP64：真实大小在额外字段里，本工具链不产生；拒绝避免误判 */
    if (uncompressed === 0xffffffff || compressed === 0xffffffff) return null

    total += uncompressed
    if (!Number.isSafeInteger(total)) return null
    offset += 30 + nameLength + extraLength + compressed
  }

  return offset > 0 ? total : null
}
