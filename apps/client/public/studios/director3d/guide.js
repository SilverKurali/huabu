/* eslint-disable */
/*
 * 本文件是生成物，请勿手改。
 * 源码：apps/client/src/studios/director3d/guide.ts
 * 生成：node integrations/studios/build-bridges.mjs
 * 说明：3D 导演台：three.js 在页面内本地渲染站位/机位，导出 PNG 字节回传画布。
 *       不发任何网络请求，不携带任何凭证。
 */
/** 教程对话框里的可聚焦元素（教程内容是静态的，不需要过滤动态隐藏项）。 */
const FOCUSABLE = 'button, [href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])';
/**
 * 原生 dialog 的焦点圈只在本文档内成立：页面嵌在 iframe 里时（本台的真实运行方式），
 * 从首/尾元素再按一次 Tab 会把焦点交给宿主页面的按钮 —— Chromium 实测，
 * 顶层打开同页则正常循环。这里在两端各接管一次，保证教程打开期间键盘不滑出工作台。
 */
function trapTabAtEdges(dialog) {
    dialog.addEventListener('keydown', (event) => {
        if (event.key !== 'Tab' || !dialog.open)
            return;
        const items = [...dialog.querySelectorAll(FOCUSABLE)]
            .filter((item) => !item.hasAttribute('disabled'));
        if (items.length === 0)
            return;
        const first = items[0];
        const last = items[items.length - 1];
        const active = dialog.ownerDocument.activeElement;
        if (event.shiftKey && active === first) {
            event.preventDefault();
            last.focus();
        }
        else if (!event.shiftKey && active === last) {
            event.preventDefault();
            first.focus();
        }
    });
}
export function createDirectorGuide(dialog) {
    trapTabAtEdges(dialog);
    return {
        open() {
            dialog.showModal();
        },
        close() {
            dialog.close();
        },
        dispose() {
            dialog.close();
        },
    };
}
