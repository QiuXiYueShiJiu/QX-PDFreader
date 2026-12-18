# 商店清单与包体协议

> 版本：客户端 **26B1V03** 起（`schemaVersion: 2`）。插件清单独立托管在
> `QiuXiYueShiJiu/QX-PluginIndex` 仓库的 `main/index.json`；镜像兜底为
> `https://xn--6rso4u4lc86ad09c.top/contact/plugins-index.php`。

## 1. 插件清单（`index.json`）

```json
{
  "schemaVersion": 2,
  "updatedAt": "2026-12-18T02:00:00Z",
  "items": [
    {
      "id": "clock-widget",
      "name": "右下角时钟",
      "version": "1.0.0",
      "author": "秋夕月拾旧",
      "description": "在屏幕右下角显示当前时间与日期（悬浮小组件示例插件）。",
      "category": "示例",
      "tags": ["时钟", "示例"],
      "download": "https://github.com/QiuXiYueShiJiu/QX-PluginIndex/releases/download/v1.1.0/clock-widget-1.0.0.qxplugin",
      "sha256": "64 位小写十六进制",
      "size": 1234,
      "permissions": ["ui.widget"]
    }
  ]
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | 全局唯一，`^[a-z0-9][a-z0-9._-]{1,63}$`，装上后不可改 |
| `name` | 是 | 展示名，≤ 60 字 |
| `version` | 是 | 语义化版本 `MAJOR.MINOR.PATCH` |
| `author` | 否 | 作者署名 |
| `description`（兼容 `summary`） | 否 | 一句话说明，≤ 400 字 |
| `download` | 是 | **https 直链**，指向 `.qxplugin` 文件本身；域名任意（禁止内网/本机地址） |
| `sha256` | 是 | 包体 SHA-256（64 位小写十六进制）；缺失或非法条目不进商店 |
| `size` | 否 | 包体字节数（上限 32 MB） |
| `permissions` | 否 | 权限声明（用于安装前展示）：`document.read` / `files.write` / `network` / `ui.dialog` / `ui.widget` / `ui.style` / `settings.write` |
| `minAppVersion` | 否 | 最低客户端版本 |
| `category` / `tags` / `preview` / `requires` / `deps` / `versions` | 否 | 商店展示与详情信息 |

客户端拉取时会对每条做归一与过滤：必填字段缺失、非 https 直链或 sha256 不合法的条目直接丢弃。

## 2. 包体（`.qxplugin`）

- 格式：zip，根目录平铺 `manifest.json` + 入口 `main.js`（或 `manifest.main` 指定文件）；
- 大小上限：32 MB；解压时拒绝绝对路径与 `..` 路径穿越；
- `manifest.json` 字段与运行时 API 见 [`PLUGIN-API.md`](./PLUGIN-API.md) 与 `../schema/qxplugin.d.ts`。

## 3. 校验与失败处理

1. 下载完成先算 SHA-256，与清单 `sha256` 不一致 → 丢弃并提示「校验失败」；
2. 没有 sha256 的远程条目**不允许安装**；
3. 下载超时 20 秒；包体上限 32 MB；
4. 解包后必须含合法 `manifest.json` 与入口文件，否则拒装并显示原因；
5. 同 id 旧版本目录会被整体替换；安装完立即重载宿主，无需重启。

## 4. 主题商店清单

主题商店（右栏「主题商店」/ 设置 → 外观）读取另一份清单：

- GitHub：`https://raw.githubusercontent.com/QiuXiYueShiJiu/QX-PDFreader/main/plugins/index.json`
- 镜像：`https://xn--6rso4u4lc86ad09c.top/contact/plugins.php`

条目为纯配色数据（不执行代码）：

```json
{
  "id": "qinglan",
  "name": "青岚",
  "version": "1.0.0",
  "author": "秋夕月拾旧",
  "desc": "青灰纸感 + 竹青强调色",
  "theme": {
    "accent": "46 125 109", "bg": "238 241 235", "surface": "250 251 247",
    "text": "28 36 33", "muted": "104 118 110", "border": "206 214 205",
    "readerBg": "245 247 242"
  }
}
```

7 个颜色键必须齐全且为 0–255 的 `R G B`（也接受 `#rgb` / `#rrggbb`）；
`name` ≤ 24 字、`desc` ≤ 120 字；任一颜色不合法整条丢弃。
