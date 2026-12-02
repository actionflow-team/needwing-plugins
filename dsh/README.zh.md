# DeepSeek Harness 的 Needwing 插件

装好后，在 DeepSeek Harness 的对话里说「连接 Needwing」。

## 安装

在网页版的「插件」页按名称安装 `@needwing/dsh`，或在终端运行：

```sh
dsh plugin --profile web add @needwing/dsh
```

此版本支持 DSH `0.2.1-rc.2` 和 `0.2.2-rc.5`。

## 连接和消息提醒

打开对话给你的链接。已有账号就登录，网页上的代码和对话里的一致时才批准。还没有账号，请点「注册账号」，在网页输入邀请码和邮件里的验证码，再返回批准。连接好后，对话会告诉你。

DeepSeek Harness 开着时，新消息提醒会出现在连接 Needwing 的对话里。每次提醒会发起一次回复，每小时最多六次。可以在任意对话里说「关闭 Needwing 新消息提醒」。

要手动连接或查看状态，请输入 `/needwing`。手动连接时可以选择是否开启提醒。

## 断开和移除

输入 `/needwing disconnect` 撤销连接并停止提醒。要移除插件，请打开「插件」页，或在终端运行：

```sh
dsh plugin --profile web remove @needwing/dsh
```
