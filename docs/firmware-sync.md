# 本地固件目录同步规则

需要项目要求的 Node.js。在仓库根目录运行以下命令。

```bash
npm run sync:firmware
```

指定其他目录时运行 `npm run sync:firmware -- --catalog-dir /path/to/board-catalog`。如果 GitHub API 达到匿名访问限额，可通过环境变量 `GITHUB_TOKEN` 提供令牌。

**换机器或清理目录前，请保留以下文件。**

- `board-catalog/boards.json` 是同步输入，包含平台、板型和已有版本记录。该目录由 Git 忽略，首次启动时使用仓库根目录的 `boards.json` 作为初始目录。
- 要在上游缺少匹配附件时恢复固件，请保留 `board-catalog/firmware/` 中的现用文件或项目 `releases/**/firmware/` 中的原始归档。脚本会按目录记录的 SHA-256 核对后恢复。

首次运行或目录内容有变化时，输出一个 UTC 时间命名的快照，例如 `board-catalog/boards-2026-11-27T07-30-45.123456Z.json`。脚本验证每个镜像的大小、SHA-256，并用工作台的目录解析器检查快照。通过后原子替换同目录的 `boards.json`。版本退出当前目录后，旧快照和 `firmware/` 中的原文件仍保留。下载先写入临时目录，只有大小和 SHA-256 均通过才写入 `firmware/`；校验失败时丢弃本次临时下载。

下次运行仍会检查两个仓库的 Release。已通过大小和 SHA-256 校验的文件直接复用。每个仓库按发布时间从新到旧筛选正式 Release，按板型各自保留最近两个匹配固件；某次 Release 仅包含部分板型时，其余板型不受影响。若某个板型在对应仓库本轮没有匹配到线上固件，则校验并保留本地目录中已有的该仓库版本记录，不会清空旧版本。生成内容与最近一次快照一致时，命令显示“固件和目录已是最新”并返回已有快照路径。已有同名文件的摘要有冲突时，脚本报出具体路径并停止，以保护旧快照引用的内容。

每条固件记录用 `source_url` 保存重命名前的附件地址，供核对来源。工作台仍通过 `bin_url` 下载已校验的本地文件。

## 核对 ESP32 固件来源

同步后选择「小钛固件」和开发板型号。版本号后的 `xiaotai` 表示固件来自 `tangeai/xiaotai`。例如下图中的立创实战派 ESP32-S3 推荐版本为 `v3.0.0`。如需核对实际附件，请查看目录中该版本的 `source_url`。

![立创 ESP32-S3 选择小钛仓库固件](esp32-firmware-source.png)

## 验证记录（旧版脚本）

2026-11-27 使用 Python 3.10.12 在临时目录实测。保留现用 `boards.json` 和两份 C3 原始归档，从空的 `firmware/` 开始运行。

| 场景 | 实测结果 |
| --- | --- |
| 首次同步 | 从三个仓库下载 13 个固件，从归档恢复 Xmini 和四博各 1 个。生成的快照包含 13 款板、15 个文件，逐项 SHA-256 均匹配。 |
| 再运行一次 | 复用同一份日期快照，固件下载数为 0。 |
| 用新快照作输入，再删除 C3 的本地 BIN | 按 `source_url` 中的原文件名找到备份，校验后恢复到 `bin_url` 指定的位置。 |
| 模拟下载截断或摘要错误 | 保留上一份快照，未完成的文件不会出现在 `firmware/`。修复下载源后，重跑同一命令即可。 |

在仓库根目录可运行离线回归测试，覆盖版本筛选、旧名映射、缓存复用、归档恢复和下载失败重试。

```bash
node --test test/sync-firmware.test.mjs
```

## 选择 Release 和附件

1. 依次读取 [xiaotai](https://github.com/tangeai/xiaotai/releases)（ESP32 和 BK7258）和 [xiaotai-lierda](https://github.com/tangeai/xiaotai-lierda/releases)。每个仓库跳过草稿和预发布，按发布时间从新到旧为每块板各自取最近两个有匹配附件的正式 Release。一次 Release 可以只包含部分板型，未包含的板型不会因此被清空或挤掉旧版本。
2. ESP32 只收完整的 merged 或旧版 full 镜像，BK7258 收 all-app，利尔达收 BINPKG。在选中的 Release 内，同板型、同固件版本有多个 IDF 构建时，按数字版本选最高的一份，例如 6.10 高于 6.9。部分旧包的默认构建省略 IDF 后缀，脚本从发布说明中该附件对应的表格行读取版本。
3. ESP32 只从 `tangeai/xiaotai` 同步。没有匹配的附件时，只恢复可确认来自该仓库的版本。其他来源的文件仍保存在磁盘上，不进入新目录。每块板的第一个已发布条目标为推荐。
4. 固件文件名使用附件自身版本。例如利尔达同一个 Release 中的 Lite 和 Pro 可以有不同版本。旧版时间戳 BINPKG 从可识别的标签取版本。文件大小和 SHA-256 均须与 GitHub 附件一致，校验通过才写入快照。相同内容可从本地复用。
5. 原样沿用本地的平台定义和已有板型的 `platform`、`platform_name`。已有板型即使本轮没有匹配的附件也保留；某块板在对应仓库没有匹配到线上固件时，脚本按原始目录记录检查本地 `firmware/` 和同项目 `releases/**/firmware/`（若输入的 `boards.json` 已采用新文件名，也会从 `source_url` 识别对应的原始附件名），摘要一致则继续保留其原有版本记录，并保留原发布标签和测试版标记。无法匹配的固件或本地板型在终端列出，下载或校验失败时不发布快照。

## 板型、旧名称与存储名

表中的 `vX.Y.Z` 表示实际固件版本。所有文件都在快照的同级 `firmware/` 下，JSON 使用相对路径 `./firmware/<存储名>`。

| 正式 slug | 型号 | 存储名 | 兼容的其他标识 |
| --- | --- | --- | --- |
| lckfb-esp32s3 | 立创实战派开发板 · ESP32-S3 | `vX.Y.Z_lckfb-esp32s3_merged.bin` | szpi-s3、lckfb-szpi-esp32s3 |
| m5stack-esp32s3-cores3-lite | M5Stack开发板 · ESP32-S3(CoreS3-Lite) | `vX.Y.Z_m5stack-esp32s3-cores3-lite_merged.bin` | m5stack-cores3-lite、cores3-lite、m5stack-cores3-lite_ili9342c |
| waveshare-p4-3.5 | 微雪开发板 · ESP32-P4(3.5寸屏) | `vX.Y.Z_waveshare-esp32p4-3.5_merged.bin` | waveshare-esp32p4-3.5、waveshare-p4-rev3、waveshare-esp32-p4-wifi6-touch-lcd-3-5 |
| waveshare-p4-4.3 | 微雪开发板 · ESP32-P4(4.3寸屏) | `vX.Y.Z_waveshare-esp32p4-4.3_merged.bin` | waveshare-esp32p4-4.3、waveshare-esp32p4-touch-lcd-43c-v10 |
| waveshare-esp32-c6-touch-amoled-1-8-v2 | 微雪 ESP32-C6-Touch-AMOLED-1.8 V2 | `vX.Y.Z_waveshare-esp32-c6-touch-amoled-1-8-v2_merged.bin` | — |
| qiming-esp32p4 | 启明开发板 · ESP32-P4 | `vX.Y.Z_qiming-esp32p4_merged.bin` | wt99p461-s1-1v1 |
| xmini-esp32c3 | Xmini-esp32c3 · ESP32-C3 | `vX.Y.Z_xmini-esp32c3_merged.bin` | xmini-c3-v3 |
| sibo-esp32c3 | 四博-ESP32-C3 | `vX.Y.Z_sibo-esp32c3_merged.bin` | mz28-ai-ppd-v12、mz28 |
| guition-esp32s31 | 晶彩开发板 · ESP32-S31（7寸屏） | `vX.Y.Z_guition-esp32s31_merged.bin` | esp32s31、eps32s31、jc1060f570c（GUITION-JC1060F570C-V1.0） |
| lckfb-bk7258 | 立创实战派开发板 · BK7258 | `vX.Y.Z_lckfb-bk7258_all-app.bin` | — |
| mgkfb-bk7258 | 觅感 AI 玩具开发板 · BK7258（双屏眼睛） | `vX.Y.Z_mgkfb-bk7258_all-app.bin` | — |
| lierda-ec718pm-lite | EC718PM-Lite语音板 | `vX.Y.Z_lierda-ec718pm-lite.binpkg` | 旧时间戳附件的 lite 后缀 |
| lierda-ec718pm-pro | EC718PM-Pro语音板 | `vX.Y.Z_lierda-ec718pm-pro.binpkg` | 0.2.0 标签的时间戳 pro 附件 |
| lierda-ec718hm-pro | EC718HM-Pro视频板 | `vX.Y.Z_lierda-ec718hm-pro.binpkg` | — |

旧式 ESP32 镜像可用 `xiaotai-<标识>-vX.Y.Z-full-16MB.bin` 等名称发布；旧式利尔达附件可用 `vX.Y.Z-<slug>.binpkg`。同步后均使用表中的存储名。利尔达条目的 `source_filename` 仍记录实际发布附件名。

例如 `v0.4.0_cores3-lite_idf6.0_merged.bin` 对应的正式 slug 为 `m5stack-esp32s3-cores3-lite`，在目录中保存为 `./firmware/v0.4.0_m5stack-esp32s3-cores3-lite_merged.bin`。

同一 Release 中，`v0.4.0_szpi-s3_idf6.0_merged.bin` 对应的正式 slug 为 `lckfb-esp32s3`，保存为 `./firmware/v0.4.0_lckfb-esp32s3_merged.bin`。

`v0.4.0_wt99p461-s1-1v1_idf5.5_merged.bin` 和对应的 IDF 6.0 构建都归入 `qiming-esp32p4`。两者同时发布时，选用 IDF 6.0，保存为 `./firmware/v0.4.0_qiming-esp32p4_merged.bin`。
