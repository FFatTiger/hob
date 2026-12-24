// 未读提示走 favicon 红点徽标（Slack / Telegram 的做法），标题保持干净的 "Hob"，
// 不再把 "(1)" 挂在标题前面。徽标画在原图标右上角，数字超过 99 显示 99+；
// 未读清零时恢复原图标。原图标地址只记第一次，免得把带徽标的图当原图叠画。
let originalHref: string | null = null;
let currentCount = -1;

export function badgeLabel(count: number): string {
  return count > 99 ? "99+" : String(count);
}

export function setFaviconBadge(count: number): void {
  if (count === currentCount || typeof document === "undefined") return;
  currentCount = count;
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) return;
  if (originalHref === null) originalHref = link.href;
  if (count <= 0) {
    link.href = originalHref;
    return;
  }
  const img = new Image();
  img.onload = () => {
    if (currentCount !== count) return; // 画图期间未读又变了，别把旧数字盖上去
    const size = 64;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(img, 0, 0, size, size);
    const label = badgeLabel(count);
    const fontSize = label.length > 2 ? 22 : label.length > 1 ? 26 : 30;
    ctx.font = `bold ${fontSize}px -apple-system, sans-serif`;
    const textWidth = ctx.measureText(label).width;
    const badgeWidth = Math.max(30, textWidth + 14);
    const badgeHeight = 30;
    const x = size - badgeWidth;
    const y = 0;
    ctx.fillStyle = "#e5484d";
    ctx.beginPath();
    ctx.roundRect(x, y, badgeWidth, badgeHeight, badgeHeight / 2);
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, x + badgeWidth / 2, y + badgeHeight / 2 + 1);
    link.href = canvas.toDataURL("image/png");
  };
  img.src = originalHref;
}
