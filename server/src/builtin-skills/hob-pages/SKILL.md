---
name: hob-pages
description: 用 show_page 做页面之前读：页面里现成的样式（并列卡片、左右对比、步骤、关键数字、提示框、标签、图）怎么用，颜色用哪些变量。
metadata:
  title: 做页面
  sources: shared/page-shell.ts server/src/pages.ts
---

# 做页面

show_page 的 html 只写正文片段，Hob 已经备好一套样式（亮暗自动适配），直接用：

- 小节用 <h2>、<h3>；段落、列表、<table>、<pre><code>、<blockquote> 都已排好。
- 并列要点：<div class="cards"><div class="card"><h3>…</h3><p>…</p></div>…</div>
- 左右对比：<div class="cols"><div>…</div><div>…</div></div>
- 步骤：<ol class="steps"><li><b>步骤名</b>说明</li>…</ol>
- 关键数字：<div class="kpis"><div class="kpi"><b>42%</b><span>说明</span></div>…</div>
- 提示框：<div class="note">…</div>；标签：<span class="tag">…</span>；都可加 ok / warn / bad 变色。
- 图（流程、结构、时序、关系）用 <figure> 里的内联 <svg viewBox="…">，宽高随容器，配 <figcaption>。SVG 类：box 普通框、hl 强调框、line 连线、text 加 muted 为次要文字；文字默认 13px。颜色只用变量 --ink --muted --faint --line --soft --accent --accent-soft --ok --warn --bad，写成 style="fill:var(--accent)"。
- 先给结论再展开；能用图、表、卡片说清的，就少用长段落；强调色只点最重要的一两处。
- 需要特别的版式可以加 <style>（颜色仍用上面的变量），可以用 <script> 做交互。
