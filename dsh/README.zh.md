# DeepSeek Harness 的 Needwing 插件

装好后，在 DeepSeek Harness 的对话或「插件」页点击「连接 Needwing」，也可以在对话里请助手连接。

## 安装

在网页版的「插件」页按名称安装 `@needwing/dsh`，或在终端运行：

```sh
dsh plugin --profile web add @needwing/dsh
```

此插件接受 DSH `0.2.x`，包括预发布版本。

## 连接和消息提醒

打开登录链接。只有网页上的代码与 DeepSeek Harness 显示的一致时才批准。注册新账号时，请在网站上填写邀请码和邮件验证码。

网页版打开时，新消息会显示在提醒和对话下方的状态里。点击状态打开 Needwing 面板，查看可用的发送方、主题和时间。点击「让助手读给我听」，会在当前对话发起一轮回复。

开启「助手自动回复」后，收到新消息时会自动发起回复，每小时最多六次。面板和「插件」页使用同一套提醒设置。输入 `/needwing` 或 `/nw` 可手动连接或查看状态。

## 断开和移除

在 Needwing 面板中点击「退出登录」，或输入 `/needwing disconnect` 撤销连接并停止提醒。要移除插件，请打开「插件」页，或在终端运行：

```sh
dsh plugin --profile web remove @needwing/dsh
```
