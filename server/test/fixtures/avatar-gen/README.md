# 头像生成的测试样图

都是真实生成过的图（缩小一半，像素块仍是整块），给假的图像生成服务按顺序返回用：

- `pixel-pass.png`：像素狮子，脸部留空足，规整后四个方向眼睛都能动，应一次通过。原型规整结果见 `.scratch/v2/ref/avatar-gen/pixel16/lion.json`（原图是 2 倍大小，网格结果应一致）。
- `pixel-panda.png`：像素熊猫，白眼睛在黑眼罩上（浅眼深底）。原型结果见 `pixel16/panda.json`。
- `pixel-tight-face.png`：早期的像素狮子，眼睛下面一行就是鼻子：往下动不了，其他方向能动。用来测检查里按方向写出的原因。
- `pixel-not-pixel.png`：一张扁平插画风的猫贴在品红底上，模拟模型没按像素画：找不到 2×2 眼睛，检查不过，应触发重画。
- `image-flat-raw.png`：扁平插画系列的一格原始生成图（从 `sheet-flat.png` 左上角裁下），给图片系列的规整用。
- `pixel-visor.png`：真实评测里出的「戴绿色遮阳帽檐的海狸」，透明背景：规整能过，但眼睛被帽檐围住，往左、往右、往下都动不了，`eyeReach` 检查不过。用来测第 3 次重画前换主体（原图见 `.scratch/v2/ref/avatar-gen/real-296/taxes-1-fail.png`）。
