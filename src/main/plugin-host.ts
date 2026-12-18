// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 插件宿主进程（utilityProcess 入口）。
 *
 * ── 为什么要有这个文件 ───────────────────────────────────────────
 *   旧实现把插件代码放在**主进程**里用 `vm.runInNewContext` 跑。vm 不是安全边界：
 *   沙箱里只要摸到一个宿主对象（比如 `api` 的函数），就能顺着
 *   `constructor.constructor` 拿到主进程的 `Function`，进而拿到 `process`、
 *   `require`、`fs` —— 等于任意代码执行（RCE）。
 *
 *   现在插件跑在 Electron 的 utilityProcess 里：就算插件拿到本进程的
 *   `process` / `require` / `fs`，那也只是这个一次性的子进程，
 *   碰不到主进程的窗口、IPC、用户数据目录。插件真正需要的外部能力
 *   （读写文件、联网、弹提示、持久化）一律以消息形式请求主进程，
 *   由主进程按 manifest 里的 permissions 逐条放行。
 *
 * ── 这个进程只做三件事 ──────────────────────────────────────────
 *   1. 收 activate / command 指令；
 *   2. 在本进程内执行插件代码（vm.runInThisContext 包一层函数，
 *      只注入 module / exports / api / console / 定时器，
 *      并把 process / require / global 用同名参数遮蔽掉）；
 *   3. 把 api.* 调用转发给主进程，等待 api-result。
 *
 *   这里**不做任何权限判断**：子进程不可信，权限只认主进程手里的 spec。
 */

import vm from 'node:vm'
import type {
  ApiResultMessage,
  CommandMessage,
  EventMessage,
  HostInbound,
  HostOutbound,
  PluginHostSpec
} from './plugin-protocol'

/* ------------------------------------------------------------------ */
/* 与主进程的通道                                                      */
/* ------------------------------------------------------------------ */

const port = process.parentPort

if (!port) {
  // 只有在 utilityProcess.fork() 里才有 parentPort；直接 node 跑说明用错了入口。
  console.error('[plugin-host] 只能由 utilityProcess 启动，缺少 parentPort')
  process.exit(1)
}

/** 向主进程发送一条消息；主进程已退出时静默忽略。 */
function post(message: HostOutbound): void {
  try {
    port.postMessage(message)
  } catch {
    /* 主进程已经退出，消息发不出去就算了；本进程随后也会被回收 */
  }
}

/** 把任意异常值转成可回传的字符串文案。 */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/* ------------------------------------------------------------------ */
/* api 代理：所有能力都回到主进程执行                                   */
/* ------------------------------------------------------------------ */

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

const pending = new Map<number, PendingCall>()
let nextCallId = 1

/**
 * 发起一次远程 api 调用。
 *
 * 注意：迁移到子进程后 api 全部变成 **Promise**（消息只能异步往返）。
 * 旧插件里 `api.document.getPath()` 直接当字符串用的写法需要改成 await；
 * 这是隔离带来的必然代价，写在这里提醒后续维护者。
 */
function callApi(fn: string, args: unknown[]): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    const callId = nextCallId++
    pending.set(callId, { resolve, reject })
    try {
      port.postMessage({ type: 'api', callId, fn, args })
    } catch (error) {
      pending.delete(callId)
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

/* ------------------------------------------------------------------ */
/* 插件代码执行状态                                                     */
/* ------------------------------------------------------------------ */

let spec: PluginHostSpec | null = null
let activated = false
const commandHandlers = new Map<string, () => unknown>()
/** api.events.on 注册的事件监听：事件名 → 回调集合 */
const eventHandlers = new Map<string, Set<(data: unknown) => void>>()

/** 为插件构造 api 代理对象：每个方法都转为向主进程发 api 请求（能力校验在主进程）。 */
function buildApi(current: PluginHostSpec): Record<string, unknown> {
  return {
    /** 静态信息：manifest 由主进程读盘后下发，插件改不了 */
    manifest: {
      id: current.id,
      name: current.name,
      version: current.version,
      permissions: [...current.permissions]
    },
    document: {
      getPath: () => callApi('document.getPath', []),
      getText: () => callApi('document.getText', []),
      /** 一次拿全：路径 / 当前页文本 / 页码 / 总页数 */
      getInfo: () => callApi('document.getInfo', [])
    },
    events: {
      /**
       * 订阅宿主事件（目前有 document:change、page:change）。
       * 返回取消订阅函数；事件只推给声明了 document.read 的插件。
       */
      on(name: string, handler: (data: unknown) => void): () => void {
        if (typeof name !== 'string' || !name) throw new Error('events.on 需要事件名')
        if (typeof handler !== 'function') throw new Error('events.on 需要回调函数')
        let set = eventHandlers.get(name)
        if (!set) {
          set = new Set()
          eventHandlers.set(name, set)
        }
        set.add(handler)
        return () => {
          set?.delete(handler)
        }
      }
    },
    app: {
      getVersion: () => callApi('app.getVersion', [])
    },
    files: {
      /** 文本读取/保存：路径由用户在对话框里选 */
      read: (defaultPath?: string) => callApi('files.read', [defaultPath]),
      save: (defaultName: string, content: string) => callApi('files.save', [defaultName, content]),
      /** 二进制读取（docx/xlsx 这类 zip 容器按文本读会废掉），返回 base64 */
      readBytes: (defaultPath?: string) => callApi('files.readBytes', [defaultPath])
    },
    zip: {
      /** 从 zip/docx 包里取一个文本条目，解压在宿主侧做 */
      readText: (base64: string, entry: string) => callApi('zip.readText', [base64, entry])
    },
    pdf: {
      /** 文本 → PDF 并交给应用打开（插件没法自己生成 PDF 再展示） */
      createFromText: (title: string, text: string) => callApi('pdf.createFromText', [title, text])
    },
    net: {
      /** 仅 https + 域名白名单 + 5MB 响应上限，全部在主进程校验 */
      fetchText: (url: string) => callApi('net.fetchText', [url])
    },
    ui: {
      notify: (message: string) => callApi('ui.notify', [message]),
      confirm: (message: string) => callApi('ui.confirm', [message]),
      /** 渲染层轻提示；主进程负责广播到窗口 */
      toast: (message: string, kind?: string) => callApi('ui.toast', [message, kind]),
      /**
       * 悬浮小组件（需要 ui.widget 权限）。
       * add({ id, slot, title?, text?, subtext?, accent?, order? }) → update(id, patch) → remove(id)
       * 小组件显示在窗口四角，纯展示、点击穿透，不会挡住阅读区操作。
       */
      addWidget: (widget: unknown) => callApi('ui.widget.add', [widget]),
      updateWidget: (id: string, patch: unknown) => callApi('ui.widget.update', [id, patch]),
      removeWidget: (id: string) => callApi('ui.widget.remove', [id]),
      clearWidgets: () => callApi('ui.widget.clear', []),
      /** 覆盖界面配色（需要 ui.style 权限）；resetStyle 恢复 */
      setStyle: (style: unknown) => callApi('ui.style.set', [style]),
      resetStyle: () => callApi('ui.style.reset', [])
    },
    settings: {
      get: () => callApi('settings.get', []),
      set: (key: string, value: unknown) => callApi('settings.set', [key, value])
    },
    storage: {
      get: (key: string) => callApi('storage.get', [key]),
      set: (key: string, value: unknown) => callApi('storage.set', [key, value]),
      delete: (key: string) => callApi('storage.delete', [key]),
      keys: () => callApi('storage.keys', [])
    },
    commands: {
      /**
       * 注册命令。命令表在本进程里保存（run 是函数，无法跨进程传），
       * 同时把 id/label 报给主进程，主进程据此生成工具栏按钮。
       */
      register(input: { id: string; label: string; run: () => unknown }): void {
        if (!input || typeof input !== 'object') {
          throw new Error('commands.register 需要 { id, label, run }')
        }
        const { id, label, run } = input
        if (typeof id !== 'string' || id.length === 0 || id.length > 64) {
          throw new Error('commands.register 的 id 必须是 1–64 字符的字符串')
        }
        if (typeof label !== 'string' || !label.trim() || label.length > 200) {
          throw new Error('commands.register 的 label 必须是 1–200 字符的字符串')
        }
        if (typeof run !== 'function') {
          throw new Error('commands.register 缺少 run')
        }
        commandHandlers.set(id, () => run())
        post({ type: 'command-registered', commandId: id, label })
      }
    }
  }
}

/**
 * 执行插件代码。
 *
 * 用 `vm.runInThisContext` 把代码包成一个函数再调用 —— 这样 `module` /
 * `exports` / `api` 都是函数参数，不会污染本进程的全局对象。
 * 同时把 `process` / `require` / `global` / `globalThis` 也声明成参数并传
 * 空值/受控对象，挡掉最常见的“顺手拿宿主能力”写法。
 *
 * 注意：这不是密码学级别的沙箱（`Function` 构造器仍然能摸到本进程全局），
 * 但本进程是 utilityProcess，摸到也只是子进程 —— 安全边界在进程，不在 vm。
 */
function runPluginCode(code: string, current: PluginHostSpec): void {
  const moduleObject: { exports: Record<string, unknown> } = { exports: {} }

  const pluginConsole = {
    log: (...args: unknown[]) => console.log(`[plugin:${current.id}]`, ...args),
    warn: (...args: unknown[]) => console.warn(`[plugin:${current.id}]`, ...args),
    error: (...args: unknown[]) => console.error(`[plugin:${current.id}]`, ...args)
  }

  const api = buildApi(current)

  // 旧 vm 沙箱里 globalThis 就是 sandbox 本身，这里保持同样的可见面
  const sandboxGlobal: Record<string, unknown> = {
    module: moduleObject,
    exports: moduleObject.exports,
    api,
    console: pluginConsole,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  }

  type PluginFactory = (
    module: { exports: Record<string, unknown> },
    exports: Record<string, unknown>,
    api: Record<string, unknown>,
    console: typeof pluginConsole,
    setTimeout: typeof globalThis.setTimeout,
    clearTimeout: typeof globalThis.clearTimeout,
    setInterval: typeof globalThis.setInterval,
    clearInterval: typeof globalThis.clearInterval,
    process: undefined,
    require: undefined,
    global: Record<string, unknown>,
    globalThis: Record<string, unknown>
  ) => void

  let factory: PluginFactory
  try {
    factory = vm.runInThisContext(
      `(function (module, exports, api, console, setTimeout, clearTimeout, setInterval, clearInterval, process, require, global, globalThis) {\n${code}\n})`,
      { filename: `${current.id}/main.js`, displayErrors: true }
    ) as PluginFactory
  } catch (error) {
    post({ type: 'activate-error', error: `插件代码语法错误：${errorText(error)}` })
    return
  }

  try {
    factory(
      moduleObject,
      moduleObject.exports,
      api,
      pluginConsole,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      undefined,
      undefined,
      sandboxGlobal,
      sandboxGlobal
    )
  } catch (error) {
    post({ type: 'activate-error', error: `插件代码执行失败：${errorText(error)}` })
    return
  }

  const exported = moduleObject.exports as Record<string, unknown>
  const activate = exported?.activate
  if (typeof activate !== 'function') {
    post({ type: 'activate-error', error: '插件没有导出 activate(api)' })
    return
  }

  try {
    const result = (activate as (apiValue: unknown) => unknown)(api)
    /*
     * ★ 26B1V03：等 activate 返回的 Promise 落地后再报 ready。
     *   旧实现同步激活后立刻 ready，异步 activate（例如先 await api.ui.addWidget
     *   再注册命令）会在 ready 之后才注册命令 —— 界面拿到空命令表，
     *   表现为「插件装上但菜单里没有」。现在命令与组件都就绪后才算启动完成。
     */
    Promise.resolve(result).then(
      () => {
        post({ type: 'ready' })
      },
      (error: unknown) => {
        console.error(`[plugin:${current.id}] activate 异步失败`, error)
        post({ type: 'activate-error', error: `activate 抛错：${errorText(error)}` })
      }
    )
  } catch (error) {
    post({ type: 'activate-error', error: `activate 抛错：${errorText(error)}` })
  }
}

/* ------------------------------------------------------------------ */
/* 指令处理                                                            */
/* ------------------------------------------------------------------ */

async function handleActivate(message: Extract<HostInbound, { type: 'activate' }>): Promise<void> {
  if (activated) {
    post({ type: 'activate-error', error: '同一个宿主进程里重复 activate' })
    return
  }
  activated = true
  spec = message.spec
  if (!spec) {
    post({ type: 'activate-error', error: '缺少 manifest 信息' })
    return
  }
  runPluginCode(message.code, spec)
}

/** 处理主进程下发的命令执行请求，把结果或错误以 command-result 回传。 */
async function handleCommand(message: CommandMessage): Promise<void> {
  const handler = commandHandlers.get(message.commandId)
  if (!handler) {
    post({
      type: 'command-result',
      runId: message.runId,
      ok: false,
      error: '命令不存在（插件进程重启后需要重新 activate）'
    })
    return
  }
  try {
    const value = await handler()
    // value 必须是可结构化克隆的；函数/循环引用会让 postMessage 抛错，这里兜住
    post({ type: 'command-result', runId: message.runId, ok: true, value })
  } catch (error) {
    post({ type: 'command-result', runId: message.runId, ok: false, error: errorText(error) })
  }
}

/** 分发主进程发来的消息：激活 / 命令调用 / api 回包 / 停用。 */
function handleMessage(raw: HostInbound): void {
  switch (raw.type) {
    case 'activate':
      void handleActivate(raw)
      break
    case 'command':
      void handleCommand(raw)
      break
    case 'api-result': {
      const message = raw as ApiResultMessage
      const entry = pending.get(message.callId)
      if (!entry) return
      pending.delete(message.callId)
      if (message.ok) entry.resolve(message.value)
      else entry.reject(new Error(message.error ?? '主进程拒绝了这个调用'))
      break
    }
    case 'event': {
      const message = raw as EventMessage
      const handlers = eventHandlers.get(message.name)
      if (!handlers) break
      for (const handler of [...handlers]) {
        try {
          handler(message.data)
        } catch (error) {
          console.error(`[plugin:${spec?.id ?? '?'}] 事件 ${message.name} 回调出错`, error)
        }
      }
      break
    }
    default:
      break
  }
}

port.on('message', (event) => {
  const message = event.data as HostInbound
  if (!message || typeof message !== 'object') return
  handleMessage(message)
})

// 子进程自己兜底：未捕获异常直接打到 stderr，由主进程的 exit 事件记崩溃日志
process.on('uncaughtException', (error) => {
  console.error('[plugin-host] 未捕获异常', error)
  process.exit(1)
})
process.on('unhandledRejection', (reason) => {
  console.error('[plugin-host] 未处理的 Promise 拒绝', reason)
})
