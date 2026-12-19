/* eslint-disable */
/*
 * 本文件是生成物，请勿手改。
 * 源码：apps/client/src/studios/director3d/history.ts
 * 生成：node integrations/studios/build-bridges.mjs
 * 说明：3D 导演台：three.js 在页面内本地渲染站位/机位，导出 PNG 字节回传画布。
 *       不发任何网络请求，不携带任何凭证。
 */
/**
 * 页内撤销栈（只管场景文档，不碰画布历史）。
 *
 * 为什么进不了画布历史：画布撤销只认 `HISTORY_EDIT_FIELDS` 里那几个字段，而且
 * `applyHistorySnapshot` 是整份 nodes 替换 —— 把场景塞进节点 data 会让"撤销一次
 * 挪图片节点"把十分钟前的场景一起带回来。所以撤销在页内自己做，粒度也更合适：
 * 一次拖拽 / 一次松手 = 一条，而不是每帧一条。
 *
 * 存的是**改变之前的文档**（push previous），这样 undo 只要弹出栈顶即可，
 * 不必关心当前文档长什么样。
 */
/** 栈上限：一次布景通常几十步，60 条足够回溯，也不会无限涨内存。 */
export const SCENE_HISTORY_LIMIT = 60;
function pushBounded(stack, item, limit) {
    stack.push(item);
    if (stack.length > limit)
        stack.splice(0, stack.length - limit);
}
export function createSceneHistory(limit = SCENE_HISTORY_LIMIT) {
    let undoStack = [];
    let redoStack = [];
    const cap = Math.max(1, Math.floor(limit));
    return {
        push(previous) {
            // 文档是 immutable 的：同一个引用说明这次操作没改任何东西，不值得占一格
            if (undoStack[undoStack.length - 1] === previous)
                return;
            pushBounded(undoStack, previous, cap);
            // 走出了新分支，原来那条 redo 再也回不去了
            redoStack = [];
        },
        undo(current) {
            const target = undoStack.pop();
            if (!target)
                return null;
            pushBounded(redoStack, current, cap);
            return target;
        },
        redo(current) {
            const target = redoStack.pop();
            if (!target)
                return null;
            pushBounded(undoStack, current, cap);
            return target;
        },
        depth() {
            return { undo: undoStack.length, redo: redoStack.length };
        },
        clear() {
            undoStack = [];
            redoStack = [];
        },
    };
}
export function createEditSession(history, current, onCommit) {
    let before = null;
    return {
        begin() {
            if (!before)
                before = current();
        },
        commit() {
            const changed = before !== null && before !== current();
            if (changed && before)
                history.push(before);
            before = null;
            if (onCommit)
                onCommit(changed);
            return changed;
        },
        pending() {
            return before !== null;
        },
        adopt() {
            before = null;
        },
    };
}
