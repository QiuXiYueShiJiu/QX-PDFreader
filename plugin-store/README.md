# 秋夕-PDF阅读器 · 插件与主题扩展（Plugin Store）

> 状态：客户端 **26B1V03（26B1V02 重发）** 起。

本目录是客户端仓库里的**扩展协议文档与类型声明**，不执行任何插件代码：

```
docs/PLUGIN-API.md         # 插件运行时 API（.qxplugin，API v2）
docs/API.md                # 商店清单与包体协议
docs/PUBLISHING.md         # 上架流程
schema/qxplugin.d.ts       # 插件 manifest + api 类型声明
schema/plugin.schema.json  # 商店条目 JSON Schema
index.example.json         # 清单示例
```

## 两种扩展，别混

| | 主题包（theme） | 插件（plugin） |
|---|---|---|
| 能做什么 | 只换配色与形态，纯数据 | 执行代码，调用受控 API |
| 入口 | 右栏「主题商店」/ 设置 → 外观 | 右栏「插件商店」 |
| 清单 | 主题清单（`plugins.php` / 主题仓库） | 独立插件库 `QX-PluginIndex` |
| 权限 | 无（不执行代码） | 七项权限，安装前展示 |

## 插件商店

- **发现**：从 `QX-PluginIndex`（GitHub 默认，镜像站兜底）拉清单，支持搜索、分类、排序、详情、一键安装 / 更新全部；
- **已装**：启停、卸载、查看加载错误；启停与安装**立即生效**，不需要重启；
- **从文件安装**：任意 `.qxplugin` 本地包；
- **每个人上传的插件都能运行**：任何作者的包只要按 `docs/PUBLISHING.md` 打 zip、填好
  `manifest.json` 并在清单里给出 https 直链 + `sha256`，客户端即下载、校验、安装并运行；
  下载域名不限于官方站（禁止内网地址，且强制 SHA-256 校验）。

### 插件怎么执行

- 每个插件跑在独立的 Electron `utilityProcess` 子进程里；没有 `require` / `process` / DOM / `fetch`；
- 真正需要的能力（读文档、写文件、联网、弹框、小组件、改配色）全部通过消息请主进程代办，
  主进程按**磁盘上的 manifest** 逐项校验权限，插件子进程自称有权限不作数；
- 插件崩溃只影响自己的宿主进程，记录 `crash.log`，不会带崩应用；命令抛错会弹框问「禁用 / 重试一次」；
- 插件文件、启用状态与私有存储都在用户本机 `userData` 下，服务器不保存任何用户数据。

## 许可

- 清单与文档：CC BY 4.0
- 插件包与其资源：随 `manifest.json` 声明，缺省为 PolyForm Noncommercial 1.0.0
