# Your first request in AgentHUD

[简体中文](first-run.zh-CN.md) · [Back to README](../README.md)

Start with a coding agent you already use. You can check local activity without buying a subscription or setting up sync. Screenshots show sample data and may differ from the release you installed.

## 1. Choose an installer

Open [GitHub Releases](https://github.com/codez-yydd/AgentHUD/releases/latest) or [Gitee Releases](https://gitee.com/codezwx/AgentHUD/releases) and expand the release assets.

| Device | Download | Install and launch |
| --- | --- | --- |
| Windows x64 | File ending in `-setup.exe` | Run the installer, launch AgentHUD and look in the notification area |
| Apple silicon Mac | `.dmg` containing `aarch64` | Open the disk image, drag AgentHUD to Applications and launch it from there. Look in the menu bar |
| Intel Mac | `.dmg` containing `x64` | Follow the same Mac steps. Check the chip or processor in About This Mac |
| Linux | [Build from source](../README.md#build-from-source) | Install the dependencies and launch the desktop app |

## 2. Check local activity

For example, complete a short request in a signed-in Codex CLI session. Click the tray icon, choose **Codex → Today** and refresh at the bottom right. The default shortcuts are Alt + Shift + Z on Windows and Option + Shift + Z on macOS.

<img src="img/en/tray-codex.png" width="360" alt="Codex tray showing two quota periods, 133 requests today and the current model">

Look at **Requests** and **Current model**. This example shows 133 requests today. Check that your count changes and the model matches the one you just used.

The quota card shows 8% left for five hours and 61% left for the week. These limits reset independently. Choosing **30d** at the top changes the local activity range. The new quota card shows a separate 30-day allowance only if the service explicitly reports that period.

## 3. Find the request

Right-click the tray icon and open the main window. In **Request logs**, select today, your agent and the local device. Find the request by time, then open **Quota cockpit** to see how the subscription changes. A new installation will have few samples.

![Time, agent and model filters in Request logs](img/en/dashboard-logs.png)

| What you see | What to check |
| --- | --- |
| Agent tab missing | Enable the source under Settings |
| Requests but no quota card | Check the official client’s subscription sign-in. API proxies, local session files and some plans may only provide usage |
| Quotas but no requests | Check that you ran a supported local client. Web chats do not automatically create local CLI files |
| Service needs a manual credential | In Credentials, choose the supported service, follow the instructions and refresh |
| Different numbers on the provider site | Match the period, time zone and used or remaining units. Follow the [reporting guide](../CONTRIBUTING.md#english) and omit logs and screenshots |

[Supported services](../README.md#supported-services) · [Security contact](../SECURITY.md)
