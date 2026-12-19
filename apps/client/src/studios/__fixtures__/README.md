# studios 测试夹具（__fixtures__）

两个**纯合成**媒体文件，只给 `apps/client/src/studios/**` 的单元测试 / 集成测试当输入用。

| 文件 | 规格 | 字节数 |
|---|---|---|
| `tiny.png` | 8×8、8-bit RGB、不透明、无 EXIF/文本块 | 205 |
| `tiny.mp4` | 1.00 s、320×180、15 fps、H.264 (yuv420p) + AAC 32 kbps、faststart | 18 689 |

合计 18 894 字节。

## 来源与版权

- `tiny.png`：用纯 Python（`zlib` + `struct` 手写 PNG 数据块）在仓库内生成，**未使用 PIL**，内容是按坐标算出来的渐变像素。生成脚本逻辑见本目录提交说明 / `git log`。
- `tiny.mp4`：用 ffmpeg 的 `testsrc2` 测试图 + `sine` 440 Hz 正弦音合成，命令：

  ```bash
  ffmpeg -y -f lavfi -i testsrc2=size=320x180:rate=15 \
         -f lavfi -i sine=frequency=440 -t 1 \
         -c:v libopenh264 -b:v 100k -g 15 -pix_fmt yuv420p \
         -c:a aac -b:a 32k -movflags +faststart tiny.mp4
  ```

  > 本机 Fedora 的 ffmpeg 没有 `libx264`（授权原因），改用 `libopenh264`（同为 H.264/AVC 编码），
  > 因此用 `-b:v 100k` 代替 `-crf 40`；输出仍是标准 h264+aac 的 mp4。

两个文件都是**算法生成的测试信号**：

- 不含任何版权素材（无音乐、无影片片段、无字体、无摄影作品）；
- 不含任何用户数据（无人脸、无声音、无元数据、无设备指纹）；
- 可随时用上面两条命令重新生成，字节级不完全可复现（编码器版本差异），因此测试只断言「能被解码 / 尺寸 / 时长」这类语义属性，不硬编码 sha256。

体积预算 80 KB，实际远低于上限，保证进版本库也不撑大仓库。
