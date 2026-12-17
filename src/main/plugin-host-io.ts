// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 插件 ↔ 应用的一个极小的回调登记处。
 *
 * 为什么单开一个文件：
 *   plugin-broker.ts 需要「把插件生成的 PDF 交给应用打开」，而打开文档的
 *   实现在 index.ts 里；index.ts 又 import 了 plugins.ts → broker。
 *   直接在 broker 里 import index 会形成循环依赖（打包后表现为 undefined）。
 *   所以用一个没有依赖的中间文件做登记：index 启动时塞进实现，broker 取用。
 */

/** 打开 PDF 的处理器签名：路径 + 可选显示标题。 */
type PdfOpenHandler = (filePath: string, title?: string) => Promise<void>

/** 全局唯一的处理器，由主进程入口在启动阶段注入。 */
let openHandler: PdfOpenHandler | null = null

/** 注册「打开 PDF」处理器；重复调用以最后一次为准。 */
export function setPdfOpenHandler(handler: PdfOpenHandler): void {
  openHandler = handler
}

/**
 * 供插件 broker 调用：把插件产出的 PDF 交给宿主应用打开。
 * 尚未注册处理器时直接抛错，让调用方把失败反馈给插件。
 */
export async function openPdfFromPlugin(filePath: string, title?: string): Promise<void> {
  if (!openHandler) throw new Error('应用还没准备好打开文档')
  await openHandler(filePath, title)
}
