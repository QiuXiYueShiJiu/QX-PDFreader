# 上架流程（每个人都可以提交自己的插件）

> 客户端 26B1V03 起，插件商店接收**任何作者**提交的插件包：
> 只要按规范打 `.qxplugin`、在 `QX-PluginIndex/index.json` 里加一条（含 https 直链与 sha256），
> 合并后客户端即能搜到、下载校验并运行。

## 一、准备包

1. 新建目录 `src/<你的插件 id>/`，放 `manifest.json` 与 `main.js`（可带 `icon.png`）。
2. `manifest.json` 必须含 `id` / `name` / `version`，按需声明权限与 `allowedHosts`。
3. 入口 `main.js` 导出 `activate(api)`（可 async）；**所有 api 调用都要 `await`**。
   API 列表与示例见 [PLUGIN-API.md](./PLUGIN-API.md)，类型见 `../schema/qxplugin.d.ts`。

## 二、打包与回填

- 在 `QX-PluginIndex` 仓库根目录运行 `node build-packages.mjs`（需要 `fflate`）：
  会把 `src/<id>/` 打成 `packages/<id>-<version>.qxplugin`，并自动回填
  `index.json` 的 `version` / `sha256` / `size` / `download`。
- 也可以自己打 zip（根目录平铺，不要套一层目录），手动填 `sha256` 与 `size`。

## 三、托管包体

`download` 可以是任意 **HTTPS** 直链，可选：

- GitHub Release 附件（推荐）：新建与该插件匹配的 tag，上传 `.qxplugin`，链接形如
  `https://github.com/<你>/<仓库>/releases/download/<tag>/<id>-<version>.qxplugin`；
- 你自己的 HTTPS 静态托管 / 对象存储；
- 官方镜像站 `/contact/plugins-assets/`（维护者把同文件名包放进去后，镜像端点会自动改写成镜像直链）。

> 限制：只接受 https；禁止 localhost / 内网 IP 地址；必须提供 64 位十六进制 `sha256`。

## 四、提交清单

1. 修改 `index.json`：`items` 里加一条（`id` / `name` / `version` / `description` /
   `download` / `sha256` / `size` / `permissions` / 可选 `category` `tags` `preview`）。
2. 本地自检：`node tools/check-market.mjs`（或按 `schema/plugin.schema.json` 校验）。
3. 提 PR。合并后 10 分钟内生效（镜像站有缓存）。

## 审核口径（只保证基本安全与可用）

- 包体必须与清单 `sha256` 一致，不含篡改的第三方可执行文件；
- 权限声明与功能相符（乱要 `network` / `files.write` 会被要求说明）；
- 不收集用户数据、不做静默外联、不破坏客户端界面（小组件只有纯文本，无 HTML 注入面）；
- 尊重第三方版权与许可。
