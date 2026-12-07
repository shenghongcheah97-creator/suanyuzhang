---
description: 算鱼账项目的架构约束、常见避坑要点与发布上线流程。
---

# 算鱼账项目规则

## 界面与数据原则
- **老人友好**：所有面向用户的文字必须使用白话中文，不出现技术名词；遵循大字、大按钮、高对比度规范。
- **本机优先与软删除**：同步表（`boats`、`items`、`receipts`、`photos`）一律软删除（`deleted = 1`），永不真删；修改同步表后依赖 `db.putRow` 触发自动同步。
- **不引入外部依赖与 `innerHTML`**：界面全部使用 `ui.js` 的 `h()` 创建节点，绝不用 `innerHTML`。

## 已踩过的坑（必须遵守）
1. **Cloudflare Worker 导出限制**：`worker.js` 除了 `export default` 之外，**只能导出函数（`export function`）**，绝不能 `export const` 导出常量，否则 `workerd` 启动直接报错。
2. **严格 CSP 策略**：`index.html` 开启了严格 Content-Security-Policy。播放本地/下载的媒体须保留 `media-src 'self' blob:`；base64 解码直接用 `base64ToAb`，绝不用 `fetch('data:...')`（会被 `connect-src` 拦截）。
3. **文件编码**：在 Windows PowerShell 修改 JS 文件时避免写入 UTF-8 BOM（优先用 `edit_file` / `write_file`）。

## 发版与部署检查清单
1. 修改网页文件后，同步把 `app.js` 的 `APP_VERSION` 与 `sw.js` 的 `VERSION` 一起加 1。
2. 本地检查所有 `.js` 语法与模块链接无误；改动 `worker.js` 时需用本机 D1 跑通测试。
3. 把最新版本文件同步复制到 `上传用/` 文件夹。
4. 若改了 `schema.sql`（仅允许 `IF NOT EXISTS` 安全变更），先跑：
   `npx.cmd wrangler d1 execute suanyuzhang --remote --file=schema.sql -y`
5. 若改了 `worker.js` 或 `wrangler.toml`，跑：`npx.cmd wrangler deploy`
6. 网页推送到 `https://github.com/shenghongcheah97-creator/suanyuzhang.git`（包含 `上传用/*` 与 `README.md`；**绝对不要**把 `.dev.vars`、`测试照片`、`.wrangler` 传上去）。
