"""节点品类 → 生成通道（真正去调用的 ``Model.kind``）。

为什么需要这张表：``script`` 节点在模型目录里没有自己的品类（模型表只有
text / image / video / audio / transcribe 等），它借用 text 模型生成剧本正文。
旧实现用 ``model.kind != node.kind`` 直接拒绝，导致剧本节点永远生成不了。

客户端有一份同义实现（``packages/shared/src/nodeKind.ts`` 的 ``MODEL_CHANNEL``），
两边含义必须一致：只改一边就会出现"前端能选、后端 400"。

这里刻意只登记真正改道的键（``script`` 与 ``director`` 借 text 模型，
``character`` 借 image 模型产定妆照）——其余节点的通道就是它自己，不写恒等项，
是为了让「谁改道了」一眼可见（测试也钉住了"表里只有这几个键"，并与客户端同义表逐键比对）。

``character`` 曾经漏登记，导致角色卡节点点「生成」必 400 ``model_kind_mismatch``
（前端按 image 通道选图模型，后端按恒等通道要求 character 品类模型，而模型表里没有
这个品类）。补这一行不是"偷偷加转义"，是让服务端追上早已写在
``packages/shared/src/nodeKind.ts`` 里的契约。
"""

MODEL_CHANNEL: dict[str, str] = {"script": "text", "director": "text", "character": "image"}


def model_channel(kind: str) -> str:
    """取节点品类的生成通道。

    未登记的 kind 原样返回：本函数只负责"改道"，不做品类白名单校验——
    节点与模型品类的权威校验在 schema 与 model_lookup 那边。遇到脏值原样带回，
    让既有的 kind 校验去拒绝，别把一个业务 400 伪装成 500。
    """
    return MODEL_CHANNEL.get(kind, kind)
