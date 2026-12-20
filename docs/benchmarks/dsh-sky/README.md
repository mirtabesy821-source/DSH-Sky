# DSH-Sky · Excel ↔ Word

[中文首页](../../../README.md) · [English README](../../../README.en.md) · [English method](#english) · [CSV](office.csv) · [MP4](../../media/dsh-sky-replay.mp4)

## 测试方法

测量的问题是「给定应用和导航顺序，逐步请求模型选择，跨窗口操作相隔多久？」单台 Windows x64 电脑，DeepSeek Harness Desktop `0.3.0-rc.4`，两个真实的中文版 Office 窗口并排显示。Excel 在安全模式下只读打开合成表格，Word 打开离线文本。没有用麦克风或发送截图。

隔离测试入口预先核对进程、路径和窗口，仅为本轮样本预授权。每轮新建任务，使用真实 Harness 服务、内置 CUA MCP 和 Rust 后台。DeepSeek Flash 关闭深度思考，每步从 8 个真实候选中选一个。Rust 检查选择是否符合当前目标。切回同一个窗口时复查上一次的选中状态，最后再复查两个窗口。CSV 中的 `verified` 表示已经复查通过。

同一路线可以在中文功能区、控件可见的条件下手动尝试。点「电脑操作」并按提示逐个核对应用，选择仅控件授权。手动复现会产生实际模型请求，可能计费。点击确认、系统负载和网络都会影响耗时。不要使用个人文档。

```text
在 EXCEL.EXE 点击表示数据的选项卡，然后在 WINWORD.EXE 点击表示视图的选项卡，然后在 EXCEL.EXE 点击表示视图的选项卡，然后在 WINWORD.EXE 点击表示审阅的选项卡，然后在 EXCEL.EXE 点击表示审阅的选项卡，然后在 WINWORD.EXE 点击表示插入的选项卡，然后在 EXCEL.EXE 点击表示开始的选项卡
```

## English

The benchmark asks how quickly two apps can alternate when the route is specified and a model selects each tab. One Windows x64 PC ran DeepSeek Harness Desktop `0.3.0-rc.4` with two real Chinese-language Office windows side by side. Excel opened a synthetic read-only workbook in safe mode. Word displayed an offline text fixture. No microphone or screenshots were used.

An isolated test entry point checked process identities, paths and windows before granting access to the two fixtures for each run. Each task used the actual Harness services, bundled CUA MCP and Rust backend. DeepSeek Flash selected from eight live candidates per step with reasoning off. Rust checked the choice against the current target. The next visit to each window or a final check confirmed the selected tab, recorded as `verified`.

To try the same route manually, use the Chinese command above with both ribbons visible, select 电脑操作 and approve only the intended controls-only windows. Use disposable fixtures. Live requests may incur charges. Approval waits, system load and network conditions can change the observed time.

## 结果 · Results

单位为秒。首步从提交算起，后六步为相邻回执之差。末列含最后核验。

Seconds. The first column after the run measures submission to first receipt. The next six are gaps between receipts. The total includes final verification.

| 版本 / Run | Excel 数据 Data | Word 视图 View | Excel 视图 View | Word 审阅 Review | Excel 审阅 Review | Word 插入 Insert | Excel 开始 Home | 总计 Total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| beta.3 · 1 | 3.820 | 1.587 | 2.113 | 1.121 | 2.169 | 1.167 | 2.159 | 15.139 |
| beta.3 · 2 | 3.808 | 1.570 | 2.090 | 1.322 | 2.315 | 1.084 | 2.098 | 15.254 |
| beta.4 · 1 | 3.293 | 1.471 | 0.915 | 0.809 | 0.748 | 0.717 | 0.805 | 9.497 |
| beta.4 · 2 | 3.839 | 2.037 | 1.076 | 0.842 | 0.744 | 1.074 | 0.976 | 11.252 |
| beta.4 · 3 | 3.694 | 1.598 | 0.787 | 0.733 | 0.653 | 0.833 | 0.734 | 9.709 |
| beta.4 · 4 | 4.009 | 1.342 | 0.811 | 0.687 | 0.796 | 0.737 | 0.720 | 9.770 |

**样本选择**　[beta.3](https://github.com/mirtabesy821-source/DSH-Sky/commit/4fbe434e95589a6ff38d28d822979e96e6199301) 取最后构建的 2 轮，[beta.4](https://github.com/mirtabesy821-source/DSH-Sky/commit/06f8cd9fd84f3ec2c8f05df682bb410394398828) 取最后构建连续 4 轮。beta.4 开发期间另有 6 轮共 12 次请求，均在第二步中断，涉及输入检测、焦点、遮挡或回执不明。这里将早期构建与最终构建分列。小样本不支持推断长期成功率，两个版本的差异也无法单独归因于 Rust。

**Sample selection**　The CSV contains both final-build runs of beta.3 and all four consecutive final-build runs of beta.4. Six other runs on earlier development builds of beta.4 stopped at step two after 12 model calls in total. Causes included input detection, focus, occlusion and uncertain dispatch. Those runs are outside the final-build samples. These small samples cannot establish long-term reliability or isolate the effect of Rust.

**beta.4 · Rust SHA-256**　`599deedd888024006fbee5a687a32c188100c4c49c2c4bc2782d30f36d9802f5`

## 离线复算 · Offline calculations

[CSV](office.csv) 仅保留路线、候选数、核验结果和毫秒计时。`receipt_ms` 与 `finished_ms` 都从提交起算，`gap_ms` 为同轮相邻回执间隔，`prewarm_ms` 单列。第 3–7 步用 `observe_ms`、`model_ms`、`dispatch_ms` 分解控件观察、请求模型到取得动作、复核与执行的耗时，其余为切换、检查和记录。首步、预热和最终核验不计入相邻间隔。回执时刻不保证界面已经绘制完毕。

Times are in milliseconds. `receipt_ms` and `finished_ms` start at submission. `gap_ms` measures consecutive receipts within a run. Warm-up (`prewarm_ms`), first action and final checks are outside these gaps. The breakdown uses observation, model request through action response, and validation plus dispatch. The remainder includes switching, checks and logging. A receipt can precede the final screen repaint.

在仓库根目录用 PowerShell 运行以下命令，不会调用模型。P95 采用最近秩。

Run in PowerShell from the repository root. The calculation uses nearest-rank P95 and makes no model calls.

```powershell
$rows = Import-Csv -LiteralPath './docs/benchmarks/dsh-sky/office.csv'
foreach ($version in '0.9.0-beta.3', '0.9.0-beta.4') {
  foreach ($start in 2, 3) {
    $gaps = @($rows | Where-Object {
      $_.version -eq $version -and [int]$_.step -ge $start
    } | ForEach-Object { [double]$_.gap_ms } | Sort-Object)
    $n = $gaps.Count
    $middle = ($gaps[[math]::Floor(($n-1)/2)] + $gaps[[math]::Floor($n/2)]) / 2
    [pscustomobject]@{
      Version = $version
      FromStep = $start
      Count = $n
      Mean_s = [math]::Round(($gaps | Measure-Object -Average).Average / 1000, 3)
      Median_s = [math]::Round($middle / 1000, 3)
      P95_s = [math]::Round($gaps[[math]::Ceiling(0.95*$n)-1] / 1000, 3)
      InRange = @($gaps | Where-Object { $_ -ge 500 -and $_ -le 1000 }).Count
    }
  }
}
```
