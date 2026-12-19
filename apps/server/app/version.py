"""产品版本的唯一来源。

服务端没有 package.json，版本就写在这个常量里；构建元数据（revision/built_at/dirty）
随镜像冻结在 ``build_info.json``，但**不允许**覆盖这里的版本号 ——
否则三个组件可以被构建参数“改成同一个号”，冒充成同一次构建。
"""

VERSION = "0.3.0"
