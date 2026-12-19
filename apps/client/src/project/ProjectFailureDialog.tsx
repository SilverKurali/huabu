import { FormDialog } from '@/components/FormDialog'

import { useProjectStore } from './store'

/**
 * 项目/画布动作的失败出口（复制、删除、重命名）。
 *
 * store 不在 React 树里，不能直接弹窗；这里订阅它记下的标题与原文，
 * 用统一的 FormDialog 展示，用户确认后清空。挂在 App 外壳上，
 * 所以不管失败发生在项目页还是画布的顶栏菜单，都能立刻看到。
 */
export default function ProjectFailureDialog() {
  const failure = useProjectStore((s) => s.failure)
  const dismissFailure = useProjectStore((s) => s.dismissFailure)

  if (!failure) return null
  return (
    <FormDialog
      mode="alert"
      title={failure.title}
      description={failure.message}
      onClose={dismissFailure}
    />
  )
}
