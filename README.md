# X 文章监测

一个给 AI Agent 用的技能：把 X (Twitter) 作者的 Articles 长文或 Substack 专栏文章整理成中文 PDF（每位作者一个，带目录和术语注释），可以发到你的邮箱，也可以每天自动检查新文章。

## 安装

在你的 Agent 里说一句就行：

> 安装这个技能：https://github.com/18235133475-spec/x-article-monitor

或者自己运行一条命令（Claude Code、Codex、Gemini CLI、Cursor 等都适用，会问你装到哪个 Agent）：

```bash
npx skills add 18235133475-spec/x-article-monitor -g
```

也可以直接克隆到 Agent 的技能目录，比如 Claude Code：

```bash
git clone https://github.com/18235133475-spec/x-article-monitor ~/.claude/skills/x-article-monitor
```

装好后对 Agent 说“整理 Substack 专栏 www.oneusefulthing.org 的文章”或“整理 @某作者 的 X 文章”，它会先运行 `node scripts/setup.js` 装好依赖（需要 Node.js 20+ 和 Python 3）。

## 选你要的功能

| 功能 | 能做什么 | 你要做什么 |
|---|---|---|
| ① 基础 | Substack 专栏公开文章 → 你的 Agent 翻译 → 本机中文 PDF | 什么都不用填 |
| ② X 作者 | 加上 X 作者的长文 | 在弹出的窗口里登录一次 X |
| ③ 发到邮箱 | PDF 自动发到你的邮箱 | 注册免费的 Resend，粘贴密钥和收件邮箱 |
| ④ 每天自动检查 | 每天 8:47 检查关注的作者，有新文章就自动翻译、出 PDF、发邮件（仅 Mac） | 开好 ② ③，装好并登录 Codex 和 Gemini 命令行 |

② ③ ④ 在设置页里开：让 Agent 运行 `node scripts/setup.js config`，浏览器会打开一个本机页面，每一项怎么拿、填在哪里都写在上面。填的内容只存在你的电脑上（`~/.x-article-monitor/.env`），不经过聊天。

## 数据放在哪

设置、监测记录、抓下来的文章和 PDF 都在 `~/.x-article-monitor/`，更新或重装技能不会动它们。

## 使用范围

翻译和 PDF 只供个人学习阅读。PDF 每篇开头带版权声明和原文链接，请勿转发或公开发布。
