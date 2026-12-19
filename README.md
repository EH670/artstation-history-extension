# ArtStation 浏览历史插件（带缩略图）

适用于 **Chrome / Edge / Brave / Arc** 等 Chromium 内核浏览器的 Manifest V3 扩展，为 ArtStation 补齐原生缺失的**缩略图浏览历史**功能。

## 主要功能

- **自动采集作品与缩略图**：支持 ArtStation 单页应用（SPA）跳转与新标签页打开；通过点击预捕获 + 同源官方 JSON 接口 + DOM 兜底三重机制，稳定获取作品缩略图、标题、画师名/头像、多图数量（如 `4P`）、标签。
- **三种查看方式**：
  1. **工具栏弹窗**：点击扩展图标即看，支持缩略图网格 / 列表切换、实时搜索、按时间分组。
  2. **站内悬浮抽屉**：在 ArtStation 网页右下角点击「浏览历史」或按快捷键 `Alt + H` 随时拉出右侧缩略图抽屉，不离开当前页面就能捞回刚看过的图。
  3. **大屏历史缩略图墙**：点击弹窗右上角「大屏」按钮打开完整页面，支持小/中/大缩略图尺寸、按时间筛选、按画师一键筛选、Mature 内容模糊、JSON 导入/导出备份。
- **一键导入浏览器已有历史**：刚安装时可一键扫描浏览器过去 90 天访问过的 ArtStation 作品页，并自动补全缩略图与画师信息。
- **星标固定（Pin）**：清空普通历史记录时默认保留已星标作品。

## 安装方法（无需编译，10 秒搞定）

1. 打开浏览器扩展管理页面：
   - Chrome：地址栏输入 `chrome://extensions/`
   - Edge：地址栏输入 `edge://extensions/`
2. 打开右上角（或左侧）的 **「开发者模式」** 开关。
3. 点击 **「加载已解压的扩展程序」**，选择本文件夹（包含 `manifest.json` 的目录）即可生效。
4. 建议在浏览器右上角拼图图标中把 **ArtStation 历史记录** 固定到工具栏，随时点开。

## 权限说明

所有数据均仅存储在浏览器本地（`chrome.storage.local`），不上传任何第三方服务器：
- `storage`：本地存储浏览历史与偏好设置。
- `webNavigation`：监听 ArtStation 单页应用内的路由切换。
- `history`：仅在点击「导入浏览器历史」时读取浏览器中 ArtStation 作品页记录。
- `tabs`、`scripting` & `https://*.artstation.com/*`：用于在同源 ArtStation 页面内热注入脚本、采集作品元信息与补全缩略图。
- `declarativeNetRequest`：仅对 `*.artstation.com/p/*` 静态图片请求补齐 `Referer: https://www.artstation.com/`，避免缩略图加载被 CDN 防盗链拦截。
