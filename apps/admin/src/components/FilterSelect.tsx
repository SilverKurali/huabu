import { Select } from 'antd'
import type { SelectProps } from 'antd'

/**
 * 筛选下拉的唯一实现。
 *
 * 为什么有这个东西：原生 `<select>` 的下拉弹层由浏览器绘制，主题里改不到它
 * （Linux 下白底浅字，看不见），而后台里同一种"选一个值来筛列表"的控件
 * 不该出现三种长相。所有页面的筛选下拉一律走这里，宽度、清空、搜索、
 * 空值占位都统一，样式来自 ConfigProvider 的 dark algorithm，不额外写死颜色。
 *
 * 需要多选就传 `mode="multiple"`；需要按文字搜索就 `searchable`（默认开）。
 */
export type FilterSelectProps<V extends string | number = string> = {
  value: V | undefined
  onChange: (value: V | undefined) => void
  options: { label: string; value: V; disabled?: boolean }[]
  /** 未选择时显示的占位文案 */
  placeholder?: string
  /** 允许清空（默认 true） */
  allowClear?: boolean
  /** 允许按文字搜索（默认 true） */
  searchable?: boolean
  /** 宽度，默认 168 */
  width?: number | string
  disabled?: boolean
  'aria-label'?: string
  id?: string
} & Pick<SelectProps, 'mode' | 'maxTagCount' | 'loading' | 'status' | 'onSearch'>

export function FilterSelect<V extends string | number = string>({
  value,
  onChange,
  options,
  placeholder = '全部',
  allowClear = true,
  searchable = true,
  width = 168,
  disabled,
  mode,
  maxTagCount,
  loading,
  status,
  onSearch,
  ...rest
}: FilterSelectProps<V>) {
  return (
    <Select<V>
      value={value}
      onChange={(next) => onChange(next as V | undefined)}
      options={options}
      placeholder={placeholder}
      allowClear={allowClear}
      showSearch={searchable}
      // 中文标签按文字匹配时忽略大小写，比默认的 value 匹配更符合直觉
      optionFilterProp="label"
      filterOption={
        searchable
          ? (input, option) =>
              String(option?.label ?? '')
                .toLowerCase()
                .includes(input.toLowerCase())
          : false
      }
      style={{ width }}
      disabled={disabled}
      mode={mode}
      maxTagCount={maxTagCount}
      loading={loading}
      status={status}
      onSearch={onSearch}
      aria-label={rest['aria-label']}
      id={rest.id}
    />
  )
}

export default FilterSelect
