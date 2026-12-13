# Melos

一个 DSH 插件，用来看清一首曲子的构成：调式、和弦、速度、段落，以及每一帧的频谱重心。

它分两层，而且这两层不互相商量。C 内核只测量样本 —— 解码 PCM、做 STFT、折叠出色度、算光谱通量、RMS、频谱重心，然后交出 JSON。JS 层只负责解释这些数字 —— 调式、和弦、速度、段落。测量与假设分开写，是因为把假设混进测量之后，你再也分不清哪个数字是听来的、哪个是猜的。

谱面文件（MOD、XM）走另一条路：音符本来就在文件里，不需要反推。这条路是精确的，音频那条是统计的，报告里会写明这一次读的是哪一条。

## 支持什么

| 输入 | 怎么读 |
| --- | --- |
| WAV | 直接读 PCM。8/16/24/32 位整数与浮点，含 `WAVE_FORMAT_EXTENSIBLE` 的子格式 |
| AIFF / AIFC | 直接读。大端 PCM；采样率是一个 80 位扩展浮点而不是整数；`NONE`/`twos`/`sowt`/`fl32`/`fl64` 这几种编码都认 |
| 任意其它音频 | 经 ffmpeg 转成 44100 Hz 单声道再分析。flac、mp3、ogg 都走过这条路 |
| ProTracker MOD | 读谱面。31 样本布局，解析 pattern 数据里的 note 与 effect |
| FastTracker II XM | 读谱面。解包 pattern 数据，读到 instrument 之前为止 |
| Standard MIDI | 读谱面。VLQ 解码、重叠音栈、按 tempo 变化建出时间轴 |

## 用法

工具名 `audio_analyze`，参数 `path` 与 `op`。

`op` 取值：`report`（默认，全份报告）、`key`、`chords`、`tempo`、`structure`、`chroma`。

```
audio_analyze { path: "theme.wav" }
audio_analyze { path: "song.xm", op: "tempo" }
```

## 它是怎么判断的

**调式** 不看整首曲子的色度平均值。平均值只有 12 个数，而 Mixolydian 与 Ionian 的差别只在第七级 —— 12 个数压平之后这个差别就没了。所以它先定出和弦根音（C、A♯、F 这样的序列），再拿七个教会调式乘十二个根音一共八十四种候选去对：得分是「音阶覆盖住的和弦时间」减去「音阶外时间的 0.8 倍」，再加一点主音强度。只有一种音阶同时容得下那三个根音。

**速度** 用光谱通量的自相关，再做抛物线插值把峰挪到帧与帧之间。一帧是 11.61 ms，在 162.5 BPM 附近大约等于 5 BPM，不插值就只能报一个粗值。

**段落** 用色度自相似矩阵加对称 novelty。它对和声一直在动曲子有效；和声从不移动的曲子它看不见切分点，代码里写明了这一条，报告里也会给一句注。

**色度折叠** 有三个容易踩的坑，都在代码注释里留了原因：取线性幅度而不是 `log1p`（否则色度近乎全平，一首从不弹 B 的曲子会把 B 排到第一）；不做 1/f 倾斜（否则大提琴的 F2 会被拉起来盖过主音）；分析上限设 1500 Hz（C2 的第十五泛音在 981 Hz，落到 B 上）。同一音级内取最大值而不是求和 —— 低音的泛音会一路累积，压过旋律音。

## 谱面这条路的代价

MOD 与 XM 存的都是音符编号，与频率无关。note 0 的意思是「用 period 856 播放这个采样」，而 856 是 7093789.2 / 856 ≈ 8287 Hz 的播放率 —— 听起来是不是 C，完全取决于采样里录了什么。多数 tracker 用 C 调采样，所以音符列一般读得成音名，代码也照这个假设报名字，但同时单独报一个 `pitchClass`，并在 `tuning` 字段里说明这个假设。以相对音级做的和声分析不受影响；绝对调性的断言会受影响。

XM 读到哪里为止：header、pattern。instrument 与采样数据在 pattern 之后，占一个真实模块的大半体积，却一个音符也不携带，所以解析到 pattern 结束。这一点写在结果的 `sampleData` 字段里，不会假装读过了。

## MIDI 这条路的代价

MIDI 的解析逻辑移植自 KID 的 `readMidiScore`，而不是 import 它 —— 那个函数住在一个五千行的模块里，模块顶层会做事，拖一个函数出来等于把整个引擎拽进一个要独立存在的插件。移植保留了它的判断：note-off 既是 `0x8n` 也是力度为零的 note-on；同一个音在前一个还没松开时重触发是持续声部里的常态，所以每个音高维持一个栈，覆盖式写法会静悄悄吞掉这些音；sysex 与定宽通道消息按真实长度跳过，因为一个错位的读码器不会报错，它会报出编造的音符。

补上的是时间轴。原版只保留一个 `tempo`，被每个 set-tempo 事件覆盖 —— 用来画瀑布图正好，用在一首会变速的曲子上就错了：变化之前的每个音都会被之后的那个速度计时。这里把 meta 事件收进一张按 tick 排序的表，再分段换算，`duration` 与每个音的 `at` 才算得对。测试为此专门造了一个中途变速的文件：前半段 120 BPM 走 1920 tick，后半段 150 BPM，正确答案 3.6 秒；只认一个速度的读法会给出 4 秒或 3.2 秒，两者都不是 3.6。

SMPTE division 没有四分音符可换算，结果里 `ppq` 报 null、`tempo.note` 写明原因，不会拿一个假的 BPM 顶上。

## 构建与测试

```
node scripts/build.mjs     # 编译 C 内核到 bin/melos-analyse.exe
node scripts/check.mjs     # 24 项，音频路径的端到端检查
node test/aiff.mjs         # 13 项，同一段信号写成 WAV 与 AIFF 后逐帧比对
node test/midi.mjs         # 28 项，MIDI 解析往返，含中途变速的时间轴
node test/mod.mjs          # 21 项，MOD 解析往返
node test/xm.mjs           # 24 项，XM 解析往返
node test/mod-tool.mjs     # 10 项，MOD 走工具接口
```

`scripts/check.mjs` 里钉着四个已经核对过的事实，来自一个 154 秒的测试样本：C Mixolydian、和弦为 A♯maj7 / Cmaj7 / Fmaj7、速度 162.325 BPM（目标 162.5）、时长 154.011 秒。导音（6.59%）弱于降七级（6.97%）—— 方向对了，Mixolydian 才成立。

这个脚本需要一个答案已知的渲染文件，而样本不进仓库 —— 仓库带走的是断言，不是那段音频。路径从命令行第一个参数或 `MELOS_SAMPLE` 取；两处都没有时，音频那半段会按名字跳过去并说清原因，不会退回去读某个人的盘。没有这个文件时那四条事实无从判起，也就不判 —— 换一个文件本该由另一组断言来判，而不是把阈值放宽到谁都能过。

另外两条断言把「81 小节」这句话落到了数字上：5/4 拍、162.5 BPM 的 81 小节是 149.538 秒的音乐，而渲染文件是 154.011 秒，多出的 4.473 秒是混响尾巴。小节数没法从音频里量出来，那需要拍号，所以判的是这两个数字之间的关系：两个都写出来，差异摆在明处。

MOD 与 XM 的测试是往返式的：按格式规范构造一个内容已知的模块，写成文件，读回来，再拿读到的数字与写进去的数字对。这比拿一个来路不明的样本文件测更能说明问题 —— 后者要证明对不对，得先信任另一个解码器。

## 保护

三层，各管一件事。

**规则会被执行，不只写在文档里。** `node scripts/hygiene.mjs` 检四条：没有跟踪的文件提到某人盘上的绝对路径；没有参考克隆、构建产物或依赖树被跟踪；没有超过 1 MiB 的文件；没有凭据形状的名字（`.env`、`id_rsa`、`*.pem`）。它只读 `git ls-files` 的输出，被忽略的东西不在管辖内 —— 这正是「vendor 与 bin 只需要一行规则」的原因，也让例外清单没有存在的必要。这四条各自对应一次真的发生过的事故：drive letter 是那个样本路径，large files 是 11.3 MB 的分析转储，forgotten dirs 是三份参考克隆，credential names 是任何一次手滑。理由写在脚本开头，改规则的人能看见它为什么在。

顺带一提那个盘符正则是带 lookbehind 的：`(?<![\w])[A-Za-z]:[\\/]`。第一次清理时用的朴素版本把 `https://` 里的 `s:/` 也算成了盘符，三条 URL 因此被误报 —— 一条只会误报的规则，最后会被关掉。

**每次 push 与 PR 都跑一遍。** `.github/workflows/verify.yml` 在 Ubuntu runner 上编译 C 内核、跑卫生检查、跑五套格式往返测试、跑自检。自检在没有样本时会让分析半段自报跳过，接口半段照常跑 —— 跳过不是通过，输出里写明了跳的是哪一半、为什么。workflow 只申请 `contents: read`：它不写仓库，所以一个被投毒的依赖也没有可写的东西。

**main 不能被破坏性重写。** 这一层不在仓库里，它在你 GitHub 仓库的设置里：Settings → Branches → Add branch protection rule（或新的 Rulesets），目标 `main`，勾上 Require a pull request before merging、Require status checks to pass 并选 `verify`、Do not allow force pushes、Do not allow deletions。这几项是仓库管理员权限，agent 改不了，得你自己点。开好之后，上面那条 workflow 才真正成为一道门：检查不过是合不进去的。

## 许可与参考

内核与 JS 层是 MIT。

格式知识来自两个仓库，只取了布局数字与已发表的常量表，没有复制代码：

- **pt2-clone**（8bitbubsy，BSD 3-clause）—— MOD 的 header 布局、pattern cell 编码、`periodTable`（`src/pt2_tables.c:101`，16 段 finetune，每段 37 项，第零段从 856 到 113 再跟一个 0）。
- **ft2-clone**（8bitbubsy，BSD 3-clause）—— XM 的 `xmHdr_t` 字段顺序（`src/ft2_replayer.h:98`）、pattern 头的两种版本差异、以及 cell 的位标志解包（`src/modloaders/ft2_load_xm.c:413`、`:500`）。
- **WinUAE**（GPL v2）—— 只读了 `include/custom.h:46` 的 `CHIPSET_CLOCK_PAL 3546895`。这是常量，不是代码；GPL 的部分一行也没有进这个 MIT 仓库。
