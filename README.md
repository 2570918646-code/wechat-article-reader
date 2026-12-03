# 微信公众号正文读取

一个给 Codex 用的 Skill。把公开微信公众号文章链接发给 Codex，就能提取正文并保存为 Markdown。支持单篇、链接清单，以及从 Excel 或 CSV 的链接列批量读取。

## 安装到 Codex

1. 克隆或下载这个仓库。
2. 把 `skills/wechat-article-reader` 整个文件夹复制到项目的 `.agents/skills/`。需要在本机多个项目使用时，复制到用户目录下的 `.agents/skills/`。
3. 在 Codex 中打开目标项目，发送下面的提示词，并粘贴完整原文链接。

```text
用 $wechat-article-reader 读取这篇微信公众号文章，核对标题和正文，把正文保存为 Markdown。
文章链接：<完整原文链接>
```

需要 Node.js 22 或更新版本。读取 Excel、CSV 还需要 Python 3。遇到微信验证时，可在 Windows 上使用 Chrome 或 Edge 手动完成验证。图文贴、已删除或无法取得正文的文章会返回状态。批量读取会生成 `manifest.json`，记录逐条结果。

更多用法见 [SKILL.md](skills/wechat-article-reader/SKILL.md)。

## 联系作者

作者：云涛。欢迎扫码交流使用反馈。

<img src="assets/yuntao-wechat-qr.png" alt="云涛的微信好友二维码" width="320">
