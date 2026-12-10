---
name: hob-cards
description: 卡片里要用标题、分栏、折叠、输入框、选择、日期、开关、按钮或表单之前读：send_card 里这些组件的写法。只放普通 Markdown（列表、表格）的卡片不用读。
metadata:
  title: 写卡片
  sources: server/src/card-markdown.ts server/src/cards.ts
---

# 写卡片

send_card 的 markdown 里，普通的 Markdown 照常写（小标题、列表、表格、代码块、链接），另外有这些写法：

- 卡片标题：第一行写 `# 标题`；紧跟着的一行普通文字是副标题，可以不写。
- 单独一行 `---` 是分割线；单独一行 `![说明](https://…)` 是图片。
- 分栏：单独一行 `::: columns` 开始，单独一行 `:::` 结束，栏和栏之间单独一行 `+++`。手机上会竖着排。各栏宽度不一样时写 `::: columns{weights="2 1"}`。
- 折叠：`<details><summary>标题</summary>` 开始，`</details>` 结束，中间是默认收起的内容；写成 `<details open>` 默认展开。
- 能操作的组件一行一个，写成 `::组件[文字]{属性}`，属性之间用空格隔开，带空格的值加引号：
  - `::input[标签]{name=… placeholder="…" default="…" required}`：输入框，一行字。加 `type=multiline` 是一段话，`type=number` 是数字，可以加 `min=`、`max=`。
  - `::select[标签]{name=… options="选项1|选项2|选项3" default="选项1" required}`：单选。`::multiselect` 是多选，`default` 里几个默认选中的也用 `|` 隔开。
  - `::date[标签]{name=… required}`、`::time[标签]{…}`、`::datetime[标签]{…}`：日期、时间、日期和时间。
  - `::checkbox[文字]{name=… checked}`：开关，写 `checked` 默认打开。
  - `::button[文字]{primary}`：按钮，`primary` 是主按钮，`danger` 是危险操作。写 `url=https://…` 是打开网址；在表单里写 `submit` 是提交表单；其余的点了就算一次操作。
- 表单：单独一行 `:::form{name=…}` 开始，单独一行 `:::` 结束，里面的输入在点 `submit` 按钮时一起交回。表单里的每个输入都要有不重复的 `name`。

## 发之前看一眼

- 要用户填的每一项都有不重复的 name，交回来的结果按 name 对应。
- 卡片里有能操作的东西时，这一轮在发出卡片的地方结束，要说的话放在发卡片之前。
- 密码、密钥这类值不放进你发的卡片。
