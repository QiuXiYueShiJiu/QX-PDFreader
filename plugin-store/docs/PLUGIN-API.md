# 插件运行时 API（`.qxplugin`）

> 版本：客户端 **26B1V03**（插件 API v2）。本文与 `src/main/plugins.ts`、
> `plugin-host.ts`、`plugin-broker.ts` 一一对应；类型声明见
> [`../schema/qxplugin.d.ts`](../schema/qxplugin.d.ts)。
>
> ★ **所有 API 方法都是异步的（返回 Promise），调用必须 `await`。**
> 2.0.1 时代插件跑在 vm 里所以是同步返回；现在插件运行在独立
> utilityProcess 里，每次调用都要跨进程往返。旧示例里 `api.document.getPath()`
> 不 await 拿到的是 Promise，`api.ui.notify` 不声明权限也不 await 会被拒绝 ——
> 这就是「示例插件跑不起来」的原因，已随示例一起修正。

## 0. 包结构

`.qxplugin` 就是一个 zip（根目录平铺，不要多套一层目录）：

```
clock-widget.qxplugin
├── manifest.json     必需
├── main.js           必需（或 manifest.main 指定的文件名）
└── icon.png          可选
```

入口 `main.js` 必须导出 `activate(api)`：

```js
module.exports = {
  async activate(api) {
    // 注册命令、添加小组件、订阅事件……
    api.commands.register({
      id: 'hello',
      label: '打个招呼',
      async run() {
        await api.ui.toast('你好', 'success')
      }
    })
  }
}
```

- `activate` 可以是 `async`：客户端会等它完成（含内部 `await`）后才把插件标为就绪，
  之后命令才会出现在工具栏；
- 启动阶段限时 5 秒，超时或抛错都会判启动失败，并在插件商店「已装」里显示原因。

## 1. manifest.json

```json
{
  "id": "clock-widget",
  "name": "右下角时钟",
  "version": "1.0.0",
  "author": "秋夕月拾旧",
  "description": "在屏幕右下角显示当前时间与日期",
  "permissions": ["ui.widget"],
  "main": "main.js"
}
```

| 字段 | 必填 | 约束 |
|---|---|---|
| `id` | ✅ | `^[a-z0-9][a-z0-9._-]{1,63}$`，全局唯一，装上后不要改 |
| `name` | ✅ | 展示名，建议 ≤ 20 字 |
| `version` | ✅ | `MAJOR.MINOR.PATCH` |
| `author` / `description` | | 商店展示用 |
| `minAppVersion` | | 清单筛选用 |
| `permissions` | | 不写 = 无任何权限，见 §2 |
| `allowedHosts` | | 联网域名白名单（主机名，自动含子域，仅 https） |
| `main` | | 入口文件名，默认 `main.js` |
| `icon` | | 图标文件名 |

## 2. 七项权限

**不声明就调不了**：调用时 Promise 直接 reject，错误文案带接口名与所需权限。
权限由主进程按磁盘上的 manifest 判定，插件子进程里宣称什么都不作数。

| 权限 | 放行接口 | 说明 |
|---|---|---|
| `document.read` | `document.*`、`events.*`、`files.read/readBytes`、`zip.readText`、`pdf.createFromText` | 读当前文档、当前页文本与事件 |
| `files.write` | `files.save` | 只能写到用户在系统保存框里亲自选的路径 |
| `network` | `net.fetchText` | 只允许 https + 白名单域名；5MB / 30 秒上限 |
| `ui.dialog` | `ui.notify` / `ui.confirm` / `ui.toast` | 原生提示框与界面轻提示 |
| `ui.widget` | `ui.addWidget` / `updateWidget` / `removeWidget` / `clearWidgets` | 窗口四角的悬浮小组件 |
| `ui.style` | `ui.setStyle` / `resetStyle` | 覆盖 7 个主题颜色变量（自动恢复） |
| `settings.write` | `settings.get` / `settings.set` | 读设置快照；只允许改 accentColor / pageBackground / uiScale |

`api.storage.*`、`api.app.getVersion()`、`api.commands.register`、`api.events.on` 不需要权限。

## 3. API 一览

### 3.1 `api.manifest`

只读快照：`{ id, name, version, permissions }`。

### 3.2 `api.document`（需 `document.read`）

| 方法 | 返回 | 说明 |
|---|---|---|
| `await getPath()` | `string` | 当前文档路径；未打开时为空串 |
| `await getText()` | `string` | 当前页纯文本 |
| `await getInfo()` | `{ path, fileName, text, page, pageCount }` | 一次取全 |

### 3.3 `api.events`（事件只推给声明了 `document.read` 的插件）

| 方法 | 说明 |
|---|---|
| `const off = api.events.on('document:change', fn)` | 切换文档时触发 `{ path, fileName, page, pageCount }` |
| `api.events.on('page:change', fn)` | 翻页 / 总页数变化时触发 `{ path, page, pageCount }` |

`off()` 取消订阅。

### 3.4 `api.app`

| 方法 | 返回 | 说明 |
|---|---|---|
| `await getVersion()` | `string` | 应用版本号 |

### 3.5 `api.files`

| 方法 | 所需权限 | 返回 | 说明 |
|---|---|---|---|
| `await save(defaultName, content)` | `files.write` | `string` | 系统保存框后写 UTF-8 文本；取消返回 `''` |
| `await read(defaultPath?)` | `document.read` | `string` | 系统打开框读文本（≤10MB）；取消返回 `''` |
| `await readBytes(defaultPath?)` | `document.read` | `{ path, size, base64 } \| null` | 读二进制（≤64MB） |

### 3.6 `api.zip`（需 `document.read`）

| 方法 | 返回 | 说明 |
|---|---|---|
| `await readText(base64, entry)` | `string` | 从 zip/docx/xlsx 取一个文本条目（单条 ≤32MB） |

### 3.7 `api.pdf`（需 `document.read`）

| 方法 | 返回 | 说明 |
|---|---|---|
| `await createFromText(title, text)` | `string` | 文本排成 A4 PDF 并在新标签页打开，返回生成路径 |

### 3.8 `api.net`（需 `network`）

| 方法 | 返回 | 说明 |
|---|---|---|
| `await fetchText(url)` | `string` | 仅 https，域名需在 `allowedHosts` 或内置白名单；非 2xx 抛 `HTTP <status>` |

内置白名单：`raw.githubusercontent.com`、`github.com`、`api.github.com`、`xn--6rso4u4lc86ad09c.top`。

### 3.9 `api.ui`

| 方法 | 所需权限 | 返回 | 说明 |
|---|---|---|---|
| `await notify(message)` | `ui.dialog` | `boolean` | 原生信息框（单个「好」） |
| `await confirm(message)` | `ui.dialog` | `boolean` | 原生取消/确定，确定 `true` |
| `await toast(message, kind?)` | `ui.dialog` | `boolean` | 界面轻提示，`kind`: `info`/`success`/`warn`/`error` |
| `await addWidget(widget)` | `ui.widget` | `boolean` | 添加/覆盖悬浮小组件 |
| `await updateWidget(id, patch)` | `ui.widget` | `boolean` | 局部更新（`title`/`text`/`subtext` 传 `''` 或 `null` 清除） |
| `await removeWidget(id)` | `ui.widget` | `boolean` | 移除小组件 |
| `await clearWidgets()` | `ui.widget` | `boolean` | 清空本插件全部小组件 |
| `await setStyle(style)` | `ui.style` | `boolean` | 覆盖配色变量（`#rrggbb` 或 `"R G B"`） |
| `await resetStyle()` | `ui.style` | `boolean` | 撤销本插件的配色覆盖 |

**小组件** `addWidget` 参数：

```js
await api.ui.addWidget({
  id: 'clock',                    // 1–40 位字母/数字/._-，插件内唯一
  slot: 'bottom-right',           // top-left | top-right | bottom-left | bottom-right，默认右下
  title: '当前时间',               // 可选 ≤40 字
  text: '08:30:05',               // 可选 ≤200 字
  subtext: '2026年12月18日 周五',   // 可选 ≤80 字
  accent: '#4c6ef5',              // 可选强调色
  order: 10                       // 同角落排序，小的靠前
})
```

- 小组件只渲染纯文本（不支持 HTML/脚本），点击穿透，不挡阅读和工具条；
- 底部两角自动避开状态栏；颜色跟随主题（额外用 `accent` 画顶边）；
- 每个插件最多同时 8 个；插件停用/卸载/崩溃时自动移除。

**配色覆盖** `setStyle` 可写 7 个键：
`accent`、`bg`、`surface`、`text`、`muted`、`border`、`readerBg`；
插件停止或调用 `resetStyle()` 时恢复原主题配色。

### 3.10 `api.settings`（需 `settings.write`）

| 方法 | 返回 | 说明 |
|---|---|---|
| `await get()` | `{ theme, uiScale, accentColor, pageBackground, performanceMode, appVersion }` | 设置快照 |
| `await set(patch)` | `boolean` | 只允许 `accentColor`（`#rrggbb`/空串）、`pageBackground`（`#rrggbb`）、`uiScale`（0.8–1.6） |

### 3.11 `api.storage`

插件私有 JSON 存储（无需额外权限）：单值序列化后 ≤64KB，整文件 ≤1MB。

| 方法 | 说明 |
|---|---|
| `await get(key)` | 不存在返回 `undefined` |
| `await set(key, value)` | 值必须可 JSON 序列化 |
| `await delete(key)` | 返回是否存在并被删除 |
| `await keys()` | 返回当前全部键 |

### 3.12 `api.commands`

```js
api.commands.register({ id: 'ping', label: '打个招呼', run: async () => { ... } })
```

- 注册后出现在上栏「工具 → 插件」组；
- 全局 id 为 `<插件 id>:<id>`；
- `run` 抛错时客户端弹框问「禁用这个插件 / 重试一次」。

## 4. 示例：右下角时钟

完整源码见 `QX-PluginIndex` 仓库的 `src/clock-widget/`：

```js
// manifest.json: { "id": "clock-widget", "name": "右下角时钟", "version": "1.0.0",
//   "permissions": ["ui.widget"], "main": "main.js" }

const pad = (n) => String(n).padStart(2, '0')
const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
let timer = null

function snapshot() {
  const d = new Date()
  return {
    text: `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
    subtext: `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${WEEK[d.getDay()]}`
  }
}

async function mountClock(api) {
  await api.ui.addWidget({ id: 'clock', slot: 'bottom-right', title: '当前时间', ...snapshot(), order: 10 })
  if (timer) clearInterval(timer)
  timer = setInterval(() => {
    api.ui.updateWidget('clock', snapshot()).catch((err) => console.warn('更新时钟失败', err))
  }, 1000)
}

module.exports = {
  async activate(api) {
    await mountClock(api)
    api.commands.register({
      id: 'show-clock',
      label: '时钟：重新显示',
      async run() {
        await mountClock(api)
      }
    })
  }
}
```

## 5. 沙箱边界与运行环境

- 插件代码跑在 Electron `utilityProcess`（独立子进程），**没有** `require`、`process`、
  `document`、`window`、`Buffer`、`fetch`；不能用 npm 包、不能碰 DOM、不能起子进程；
- 可用全局：`module`、`exports`、`console`、`setTimeout` / `clearTimeout`、
  `setInterval` / `clearInterval`、`api`；
- 联网只能走 `api.net.fetchText`，文件只能走 `api.files` / `api.storage`；
- 插件崩溃只影响自己的宿主进程（记录到 crash.log），下次启动自动重试拉起；
- 启用 / 停用 / 安装 / 卸载**立即生效**，不需要重启应用；
- 调试：直接改 `plugins/<id>/<version>/main.js` 后，在插件商店「已装」里点一次
  停用再启用即可重新加载。

## 6. 兼容承诺

- 新增接口只增不改；破坏性变更会提升客户端版本并在本文档标注迁移说明。
- 客户端遇到 manifest 里不认识的字段会忽略，不报错。
