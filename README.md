# 微信公众号正文读取

一个让 Agent 识别微信公众号文章链接、读取公开文章正文的 Skill。

## 功能

- **识别链接**：支持 `mp.weixin.qq.com` 的文章短链和带参数的原始长链。
- **读取正文**：提取公开文章的标题和正文，保存为 Markdown。
- **批量处理**：支持链接清单，也可以从 Excel 或 CSV 的链接列读取。批量结果会记录在 `manifest.json` 中。
- **识别读取状态**：遇到仅含图片、已删除或需要微信验证的页面时，会返回对应状态。

## 在 Agent 中使用

1. 下载仓库，将 [`skills/wechat-article-reader`](skills/wechat-article-reader) 整个目录按所用 Agent 的方式导入。
2. 在 Agent 中粘贴完整文章链接，也可以明确指定这个 Skill。

```text
请用 wechat-article-reader 读取这篇公众号文章，把正文保存为 Markdown。
文章链接：<完整原文链接>
```

适用于支持 Agent Skills 且能运行本地脚本的 Agent。需要 Node.js 22 或更新版本，读取 Excel 或 CSV 还需要 Python 3。更多用法见 [SKILL.md](skills/wechat-article-reader/SKILL.md)。

## 联系作者

作者：云涛。欢迎扫码交流使用反馈。

<img src="assets/yuntao-wechat-qr.png" alt="云涛的微信好友二维码" width="320">
