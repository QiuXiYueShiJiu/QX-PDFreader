// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 加载 PDF 文档的 hook（从 components/DocumentView.tsx 拆出）。
 *
 * 为什么拆：pdfjs-dist 是这个应用里最大的一块依赖（约 1.2 MB）。
 * 首屏（没有打开文档时）只是标题栏 / 工具栏 / 最近文件，
 * 不需要它；此前它被静态 import 进主包，窗口要先解析完 pdf.js 才画第一帧，
 * 低配一体机上「点开图标到看见界面」要等好几秒。
 * 现在 pdfjs 改为真正需要打开文档时才动态 import（见 effect 内），
 * 首屏主包不再包含它。
 */

import { useEffect, useState } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { useViewer } from './store'

/**
 * 把磁盘路径转成自定义协议 URL（不能用 file://，理由见主进程注释）。
 *
 * ★ 盘符里的冒号**必须保持原样**，不能编码成 %3A。
 *   踩坑记录：把 `C:` 编码成 `C%3A` 后，浏览器报
 *     Failed to parse URL from pdf-file:///C%3A/Users/...
 *   pdf.js 收到无法解析的 URL 会抛出
 *     "Invalid PDF url data: either string or URL-object is expected"
 *   ——这个错误信息完全没提编码问题，排查时极易误判成参数没传。
 *   因此这里逐段编码时显式放开冒号。
 */
export function toPdfUrl(filePath: string): string {
  /*
   * 去掉开头的斜杠再拼到 pdf-file:/// 后面。
   * POSIX 绝对路径 /home/a.pdf 若原样拼接会得到 pdf-file:////home/a.pdf，
   * Chromium 会把第一段 home 当成主机名并转成小写（/home 变 /Home 就 404）。
   */
  const normalized = filePath.replace(/\\/g, '/').replace(/^\/+/, '')
  const encoded = normalized
    .split('/')
    .map((seg) => encodeURIComponent(seg).replace(/%3A/gi, ':'))
    .join('/')
  return `pdf-file:///${encoded}`
}

/** 判断路径是否可用于加载（空串与纯空白都算无效） */
function isLoadablePath(filePath: string): boolean {
  return typeof filePath === 'string' && filePath.trim().length > 0
}

export interface DocState {
  doc: PDFDocumentProxy | null
  error: string | null
  loading: boolean
  /** 这份 PDF 加密了，需要用户输入打开密码 */
  needPassword: boolean
  /** 上一次输入的密码不对（pdf.js 回的是 INCORRECT_PASSWORD） */
  wrongPassword: boolean
  /** 提交密码后重新加载文档 */
  submitPassword: (password: string) => void
  /** 26B1V12：错误看起来是文件结构损坏，可能可以自动修复 */
  repairable: boolean
  /** 正在修复 */
  repairing: boolean
  /** 修复失败的原因 */
  repairError: string | null
  /** 点击「修复」：修好后自动用修复副本重新加载 */
  repair: () => void
  /** 放弃修复并关掉提示 */
  dismissRepair: () => void
}

/** 加载文档 */
export function useDocument(filePath: string): DocState {
  const [rawState, rawSetState] = useState<DocState>({
    doc: null,
    error: null,
    loading: false,
    needPassword: false,
    wrongPassword: false,
    submitPassword: () => {},
    repairable: false,
    repairing: false,
    repairError: null,
    repair: () => {},
    dismissRepair: () => {}
  })
  /* 允许只传变化的字段，其余保持原值（避免每次 setState 都要写全 DocState） */
  const setState = (patch: Partial<DocState>): void => rawSetState((prev) => ({ ...prev, ...patch }))
  const state = rawState

  /* 用户输入的打开密码；null = 还没输过（第一次加载不带密码） */
  const [password, setPassword] = useState<string | null>(null)
  /*
   * 26B1V12：修复后的副本路径。
   * 修复成功后把它设为当前加载路径（覆盖 filePath），这样下面依赖 effectivePath
   * 的 effect 会自动重新 getDocument；换文件时清空，避免把旧副本套到新文件上。
   */
  const [repairedPath, setRepairedPath] = useState<string | null>(null)
  const effectivePath = repairedPath ?? filePath

  /*
   * 换文件时把「上一次的密码」和「上一次的修复副本」一起清掉：
   * 否则新文件会拿旧密码去试，或者继续读上一个文件的修复副本。
   * 依赖 filePath 而不是 effectivePath —— 修复副本切换不算换文件。
   */
  useEffect(() => {
    setPassword(null)
    setRepairedPath(null)
  }, [filePath])
  const setLoading = useViewer((s) => s.setLoading)
  const setError = useViewer((s) => s.setError)

  useEffect(() => {
    /**
     * ★ 必须守卫空路径。
     *
     * 踩坑记录：pdf.js 的 getDocument 在 url 为空字符串时会**同步抛出**
     *   Error: Invalid PDF url data: either string or URL-object is expected...
     * 同步异常发生在 React 的 effect 里，会让整个组件树崩溃、页面全白
     * （现象是 #root 没有任何子元素），而主进程日志完全看不到痕迹。
     * 因此这里先判空直接返回，绝不把空值交给 getDocument。
     */
    if (!isLoadablePath(effectivePath)) {
      /*
       * ★ 这里必须把 needPassword / wrongPassword 一起清掉。
       *
       * 踩坑记录：加密 PDF 弹出密码框后点「取消」= closeActiveTab()，filePath 变空串
       * 走到这里只清了 doc/error/loading，needPassword 仍是 true，于是密码框永远关不掉
       * ——用户看到的现象是「取消键按不了」，其实按了、tab 也关了，框还在。
       *
       * 26B1V15：同理补齐 repairable / repairing / repairError。否则损坏 PDF 弹出
       * 修复提示后直接关掉标签页，修复弹框会残留在空状态界面上。
       */
      setState({
        doc: null,
        error: null,
        loading: false,
        needPassword: false,
        wrongPassword: false,
        repairable: false,
        repairing: false,
        repairError: null
      })
      return
    }

    /*
     * cancelled 标记用于 effect 清理：切换文件 / 卸载时把上一次异步流程的结果丢弃，
     * 避免慢加载的旧文档覆盖新文档状态。loaded / task 供清理函数释放资源。
     */
    let cancelled = false
    let loaded: PDFDocumentProxy | null = null
    let task: { destroy: () => unknown } | null = null

    setState({ doc: null, error: null, loading: true })
    setLoading('正在解析文档…')

    /**
     * 统一处理加载失败：把错误写进状态栏与 DocState。
     * 26B1V12：命中结构类关键词（且不含密码字样）时顺带置 repairable=true，
     * App.tsx 据此弹出「是否自动修复」对话框；其余错误与旧版表现一致。
     */
    const fail = (message: string): void => {
      const lower = message.toLowerCase()
      const repairable =
        /invalid pdf|missing pdf|xref|format ?error|unexpected response|corrupt|no pdf|empty|结构/.test(lower) &&
        !/password|密码/.test(lower)
      setState({ doc: null, error: message, loading: false, repairable })
      setLoading(null)
      setError(`无法打开文档：${message}`)
    }

    /*
     * 用立即执行的 async 函数包住加载流程：React effect 的回调本身不能是 async，
     * 而这里需要 await 动态 import('pdfjs-dist') 与 docTask.promise。
     */
    void (async () => {
      /* 首屏瘦身（26B1V11）：pdfjs-dist 只在真要打开文档时才加载，主包不含它 */
      let pdfjsLib: typeof import('pdfjs-dist')
      try {
        pdfjsLib = await import('pdfjs-dist')
      } catch (error) {
        if (!cancelled) fail(error instanceof Error ? error.message : String(error))
        return
      }
      if (cancelled) return
      /* worker 由 Vite 以 ?url 产出，交给 pdf.js 在独立线程里解析页面 */
      pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl

      let docTask: ReturnType<typeof pdfjsLib.getDocument>
      try {
        docTask = pdfjsLib.getDocument({
          url: toPdfUrl(effectivePath),
          // 允许按 Range 分块读取，大文件不必整份载入内存
          /* ★ 审计 P2：这里原来写 false（= 自动拉完整份文件），大文件会一次性吃掉带宽与内存 */
          disableAutoFetch: true,
          // 关闭字体警告噪音
          verbosity: 0,
          /* 加密文档：第一次不带密码，用户输过之后带上再试 */
          ...(password !== null ? { password } : {})
        })
      } catch (error) {
        // 同步抛出（例如参数非法）也要兜住，不能让渲染崩掉
        if (!cancelled) fail(error instanceof Error ? error.message : String(error))
        return
      }
      task = docTask

      try {
        const doc = await docTask.promise
        if (cancelled) {
          void doc.destroy()
          return
        }
        loaded = doc
        setState({ doc, error: null, loading: false, needPassword: false, wrongPassword: false })
        setLoading(null)
        // 回填页数，供状态栏与翻页使用
        useViewer.setState({ pageCount: doc.numPages })
        /*
         * ★ 测试挂钩：把 pdf.js 文档对象挂到 window，供 tools/ 下的用例
         *   校验夹具本身（页数 / 每页 viewport / 书签 / 内嵌图像 / 文字层）。
         *   这些东西 store 里没有（doc 只在组件内），不给出口就只能靠
         *   DOM 反推，既脆又测不准「文档层面」的事实。
         *   只有主进程带 --test-hooks 时 __testHooks 才为真（见 main.tsx），
         *   正常启动等于没有这个出口。
         */
        if ((window as unknown as { __testHooks?: boolean }).__testHooks) {
          ;(window as unknown as { __pdfDoc?: unknown }).__pdfDoc = doc
        }
      } catch (error: unknown) {
        if (cancelled) return
        /*
         * 加密文档：pdf.js 抛 PasswordException（code 1 = 没给密码，2 = 密码错）。
         * 这时候不该把红字错误甩给用户 —— 弹密码框才是正常路径。
         */
        const name = (error as { name?: string } | null)?.name
        if (name === 'PasswordException') {
          const code = (error as { code?: number }).code
          setState({ doc: null, error: null, loading: false, needPassword: true, wrongPassword: code === 2 })
          setLoading(null)
          setError(null)
          return
        }
        fail(error instanceof Error ? error.message : String(error))
      }
    })()

    return () => {
      cancelled = true
      /*
       * 切换文件 / 卸载时要把测试出口一起清掉：留着会被用例读成
       * 「当前文档」，而它其实已经 destroy 了 —— 用例会拿到已销毁对象的
       * 报错，看起来像产品 bug。顺序上先清出口再销毁。
       */
      if ((window as unknown as { __testHooks?: boolean }).__testHooks) {
        ;(window as unknown as { __pdfDoc?: unknown }).__pdfDoc = null
      }
      // 切换文件时销毁旧文档，释放内存（大文件不销毁会持续占用）
      if (loaded) void loaded.destroy()
      if (task) void task.destroy()
    }
  }, [effectivePath, password, setLoading, setError])
  /* 依赖：换文件/修复副本（effectivePath）或改密码（password）时重新加载；
     setLoading / setError 是 store 的稳定 selector，放进来满足 lint 且不会触发多余重载。 */

  /*
   * submitPassword 用闭包里的 setPassword 覆盖占位实现：
   * 密码一进 state，上面的 effect（依赖里有 password）就会重新 getDocument。
   */
  /*
   * 26B1V12：点「修复」→ 主进程重建 xref 另存副本 → 用副本路径重新加载。
   * 修复失败把原因留在 repairError，弹框里显示。
   * 注意 source 取 effectivePath：如果已经加载过一次修复副本，不会拿副本再修一遍之外的路径。
   */
  const repair = (): void => {
    const source = effectivePath
    setState({ repairing: true, repairError: null })
    void (async () => {
      try {
        /* 走 preload 暴露的 doc.repairPdf → 主进程 pdf:repair IPC */
        const res = await window.pdfApp.doc.repairPdf(source)
        if (!res.ok || !res.path) {
          setState({ repairing: false, repairError: res.error ?? '修复失败' })
          return
        }
        /* 清掉错误标记并进入 loading；setRepairedPath 会触发上面的 effect 重新打开副本 */
        setState({ repairing: false, repairable: false, repairError: null, error: null, loading: true })
        setRepairedPath(res.path)
      } catch (error) {
        /* IPC 异常（如 preload 未就绪）也转成弹框里的文案，不让按钮卡在「正在修复」 */
        setState({ repairing: false, repairError: error instanceof Error ? error.message : String(error) })
      }
    })()
  }

  /** 放弃修复：仅关闭提示与错误文案，原文件保持原样 */
  const dismissRepair = (): void => setState({ repairable: false, repairError: null })

  return {
    /* 状态字段原样透出，三个动作覆写占位实现 */
    ...state,
    submitPassword: (next: string) => setPassword(next),
    repair,
    dismissRepair
  }
}
