import { fireEvent, screen } from '@testing-library/react'

/**
 * 自绘下拉（components/Select）的测试助手。
 *
 * 原生 `<select>` 的 `fireEvent.change` / `toHaveValue` 不再适用：
 * 选项在 portal 里，必须先点开触发按钮，再点 `role="option"` 的按钮。
 * 当前值统一读触发按钮的 `data-value`。
 */

function optionButtons(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
}

/** 点开触发按钮后按 value 选中；选完菜单自动关闭。 */
export function pickOption(trigger: HTMLElement, value: string) {
  fireEvent.click(trigger)
  const hit = optionButtons().find((el) => el.dataset.value === value)
  if (!hit) {
    const seen = optionButtons()
      .map((el) => el.dataset.value)
      .join(', ')
    throw new Error(`下拉里没有 value=${value} 的选项（现有：${seen || '空'}）`)
  }
  fireEvent.click(hit)
}

export function selectOption(testId: string, value: string) {
  pickOption(screen.getByTestId(testId), value)
}

/**
 * 面板里第一个 combobox。历史上每个面板只有一个下拉；R90 起图片/视频节点
 * 还有比例/分辨率/时长下拉，但模型下拉始终是 DOM 里第一个，无 testId 的
 * 旧断言一律指它（`getAllByRole(...)[0]`，多个时也不炸）。
 */
function firstCombobox(): HTMLElement {
  return screen.getAllByRole('combobox')[0]
}

export function selectOptionByRole(value: string) {
  pickOption(firstCombobox(), value)
}

/** 当前值：没有 data-value 时按空串处理，和原生 select 的 `.value` 对齐。 */
export function selectValue(testId: string): string {
  return screen.getByTestId(testId).getAttribute('data-value') ?? ''
}

export function comboboxValue(): string {
  return firstCombobox().getAttribute('data-value') ?? ''
}

/** 展开下拉读取全部 option 的 value，读完按 Esc 收起。 */
function readOptions(trigger: HTMLElement): string[] {
  fireEvent.click(trigger)
  const values = optionButtons().map((el) => el.dataset.value ?? '')
  fireEvent.keyDown(window, { key: 'Escape' })
  return values
}

export function optionValues(testId: string): string[] {
  return readOptions(screen.getByTestId(testId))
}

export function comboboxOptionValues(): string[] {
  return readOptions(firstCombobox())
}

/** 展开下拉读取选项的 [value, 文案] 列表，读完收起。 */
export function optionEntries(testId: string): [string, string][] {
  fireEvent.click(screen.getByTestId(testId))
  const entries = optionButtons().map(
    (el) => [el.dataset.value ?? '', el.textContent ?? ''] as [string, string],
  )
  fireEvent.keyDown(window, { key: 'Escape' })
  return entries
}

/** 展开下拉读取全部 option 的可见文案，读完收起。 */
export function optionLabels(testId: string): string[] {
  fireEvent.click(screen.getByTestId(testId))
  const labels = optionButtons().map((el) => el.textContent ?? '')
  fireEvent.keyDown(window, { key: 'Escape' })
  return labels
}
