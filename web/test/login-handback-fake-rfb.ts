// 测试专用假 RFB：通过测试 Vite 配置的 resolve.alias 替换 @novnc/novnc，
// 让真实 DesktopView 组件在浏览器里运行完整 HTTP/WS 逻辑，同时可确定性触发断线事件。

export interface FakeRfbRecord {
  url: string;
  screen: string;
  disconnected: boolean;
  triggerDisconnect: () => void;
}

declare global {
  interface Window {
    __fakeRfbInstances?: FakeRfbRecord[];
  }
}

export default class FakeRFB extends EventTarget {
  viewOnly = true;
  scaleViewport = true;
  resizeSession = false;
  qualityLevel = 6;
  compressionLevel = 2;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private record: FakeRfbRecord;

  constructor(_target: HTMLElement, url: string) {
    super();
    const parsed = new URL(url, window.location.href);
    const screen = parsed.searchParams.get("screen") ?? "hob";
    this.record = {
      url,
      screen,
      disconnected: false,
      triggerDisconnect: () => {
        if (this.closed) return;
        this.record.disconnected = true;
        this.dispatchEvent(new Event("disconnect"));
      },
    };
    window.__fakeRfbInstances ??= [];
    window.__fakeRfbInstances.push(this.record);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.closed) this.dispatchEvent(new Event("connect"));
    }, 10);
  }

  disconnect() {
    this.closed = true;
    this.record.disconnected = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  sendKey(_keysym: number, _code: string | null, _down: boolean) {
    // 测试不验证 VNC 键盘帧
  }
}
